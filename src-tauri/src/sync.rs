// 简账同步核心：
// 1. 云端只放 ChaCha20-Poly1305 加密信封，文件路径 <WebDAV基地址>/简账/sync.jce
// 2. 安卓主端三路合并并上传；Windows 只读看板只拉取、覆盖本机看板，绝不上传
// 3. 安卓端先把合并结果上传成功，再写入本地数据库并更新基线；上传失败不动本地
// 4. 安卓端每次同步前自动生成一份加密的本地备份到 data/backups/

use crate::crypto;
use crate::db::{self, fnv1a_hex, now_iso, validate_ledger_data, write_ledger_rows};
use crate::model::*;
use reqwest::{Client, Method, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const SYNC_KIND: &str = "sync";
pub const BACKUP_KIND: &str = "backup";
pub const REMOTE_DIR: &str = "简账";
pub const REMOTE_FILE: &str = "sync.jce";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConflictDraft {
    pub id: String,
    pub entity: String,
    pub original_id: String,
    pub primary_id: String,
    pub duplicate_id: Option<String>,
    pub local_json: String,
    pub remote_json: String,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug)]
pub struct MergeOutcome {
    pub merged: LedgerData,
    pub conflicts: Vec<ConflictDraft>,
}

// ---------- 地址与 WebDAV ----------

pub fn normalize_base(input: &str) -> Result<String, String> {
    let s = input.trim().trim_end_matches('/').to_string();
    if !(s.starts_with("https://") || s.starts_with("http://")) {
        return Err("坚果云地址需要以 https:// 开头".into());
    }
    if !s.contains("://") || s.len() < 10 {
        return Err("WebDAV 地址不完整".into());
    }
    Ok(s)
}

fn remote_url(base: &str, dir: bool) -> Result<String, String> {
    let b = normalize_base(base)?;
    if dir { Ok(format!("{b}/{REMOTE_DIR}/")) } else { Ok(format!("{b}/{REMOTE_DIR}/{REMOTE_FILE}")) }
}

fn http_client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(12))
        .user_agent("JianZhang/2027.1.2")
        .build()
        .map_err(|e| format!("初始化网络失败：{e}"))
}

fn friendly_http_error(status: StatusCode, body: &str) -> String {
    let brief: String = body.chars().filter(|c| !c.is_control()).take(120).collect();
    match status.as_u16() {
        401 | 403 => "坚果云账号或应用密码不正确（应用密码不是登录密码）".into(),
        404 => "坚果云 WebDAV 地址不存在".into(),
        409 => format!("云端目录不存在：请先在坚果云根目录新建 {REMOTE_DIR} 文件夹，再点同步按钮"),
        429 => "请求过于频繁，请稍后再试".into(),
        code if code >= 500 => format!("坚果云服务暂时异常（{code}）"),
        code => format!("坚果云返回错误（{code}）{}{}", if brief.is_empty() { "" } else { "：" }, brief),
    }
}

fn missing_remote_dir_message() -> String {
    format!("坚果云根目录下还没有 {REMOTE_DIR} 文件夹。请先在坚果云里手动新建一个名为 {REMOTE_DIR} 的文件夹，把旧文件夹里的文件复制进去后再同步")
}

/// 查询云端同步目录是否存在：207/2xx 视为存在，404 或 409 视为不存在
async fn remote_dir_exists(client: &Client, base: &str, user: &str, pass: &str) -> Result<bool, String> {
    let method = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let resp = client.request(method, remote_url(base, true)?)
        .basic_auth(user.trim(), Some(pass))
        .header("Depth", "0")
        .send().await.map_err(|e| format!("检查云端目录失败：{e}"))?;
    let status = resp.status();
    if status == StatusCode::MULTI_STATUS || status.is_success() {
        Ok(true)
    } else if status == StatusCode::NOT_FOUND || status == StatusCode::CONFLICT {
        Ok(false)
    } else if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        let body = resp.text().await.unwrap_or_default();
        Err(friendly_http_error(status, &body))
    } else {
        Ok(false)
    }
}

/// 测试 WebDAV 连接：先对基地址发 PROPFIND（Depth: 0），再检查 简账 目录是否已存在
pub async fn webdav_test(base: &str, user: &str, pass: &str) -> Result<String, String> {
    let b = normalize_base(base)?;
    if user.trim().is_empty() || pass.is_empty() {
        return Err("请填写坚果云邮箱和应用密码".into());
    }
    let client = http_client()?;
    let method = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let resp = client.request(method, format!("{b}/"))
        .basic_auth(user.trim(), Some(pass))
        .header("Depth", "0")
        .send().await.map_err(|e| format!("连接坚果云失败：{e}"))?;
    let status = resp.status();
    if status == StatusCode::MULTI_STATUS || status.is_success() {
        if remote_dir_exists(&client, &b, user, pass).await? {
            Ok("连接成功，云端目录已就绪".into())
        } else {
            Ok(format!("连接成功，但云端还没有 {REMOTE_DIR} 文件夹；请在坚果云根目录手动新建 {REMOTE_DIR} 文件夹后再同步"))
        }
    } else {
        let body = resp.text().await.unwrap_or_default();
        Err(friendly_http_error(status, &body))
    }
}

async fn ensure_remote_dir(client: &Client, base: &str, user: &str, pass: &str) -> Result<(), String> {
    let method = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;
    let resp = client.request(method, remote_url(base, true)?)
        .basic_auth(user.trim(), Some(pass))
        .send().await.map_err(|e| format!("创建云端目录失败：{e}"))?;
    let status = resp.status();
    if status.is_success() {
        return Ok(());
    }
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        let body = resp.text().await.unwrap_or_default();
        return Err(friendly_http_error(status, &body));
    }
    // 坚果云等 WebDAV 服务对“目录已存在”可能返回 405，对“父目录不存在/不允许自动建目录”返回 409。
    // 不能直接把 409 当成功，必须用 PROPFIND 确认目录真的存在。
    if status == StatusCode::METHOD_NOT_ALLOWED || status == StatusCode::CONFLICT {
        return if remote_dir_exists(client, base, user, pass).await? {
            Ok(())
        } else {
            Err(missing_remote_dir_message())
        };
    }
    // 其他状态也以目录实际是否存在为准
    if remote_dir_exists(client, base, user, pass).await? {
        Ok(())
    } else {
        let body = resp.text().await.unwrap_or_default();
        Err(friendly_http_error(status, &body))
    }
}

struct RemoteBlob {
    text: String,
    etag: Option<String>,
}

fn clean_etag(raw: &str) -> Option<String> {
    let v = raw.trim().trim_matches('"').trim_matches('\'').replace("&quot;", "");
    let v = v.trim().to_string();
    if v.is_empty() { None } else { Some(v) }
}

/// 读取云端账本文件的 ETag（WebDAV PROPFIND Depth:0）。拿不到时返回 None，不阻断同步。
async fn remote_file_etag(client: &Client, base: &str, user: &str, pass: &str) -> Result<Option<String>, String> {
    let method = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let resp = client.request(method, remote_url(base, false)?)
        .basic_auth(user.trim(), Some(pass))
        .header("Depth", "0")
        .send().await.map_err(|e| format!("检查云端账本状态失败：{e}"))?;
    let status = resp.status();
    if status == StatusCode::NOT_FOUND { return Ok(None); }
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
        let body = resp.text().await.unwrap_or_default();
        return Err(friendly_http_error(status, &body));
    }
    if !(status == StatusCode::MULTI_STATUS || status.is_success()) {
        return Ok(None);
    }
    let body = resp.text().await.unwrap_or_default();
    let lower = body.to_lowercase();
    let Some(pos) = lower.find("getetag") else { return Ok(None); };
    let after = &body[pos..];
    let Some(gt) = after.find('>') else { return Ok(None); };
    let rest = &after[gt + 1..];
    let Some(lt) = rest.find('<') else { return Ok(None); };
    Ok(clean_etag(&rest[..lt]))
}

async fn get_remote(client: &Client, base: &str, user: &str, pass: &str) -> Result<Option<RemoteBlob>, String> {
    let resp = client.get(remote_url(base, false)?)
        .basic_auth(user.trim(), Some(pass))
        .send().await.map_err(|e| format!("下载云端账本失败：{e}"))?;
    let status = resp.status();
    if status == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        let body = resp.text().await.unwrap_or_default();
        return Err(friendly_http_error(status, &body));
    }
    let etag = resp.headers().get("etag").and_then(|v| v.to_str().ok()).and_then(clean_etag);
    let text = resp.text().await.map_err(|e| format!("读取云端账本失败：{e}"))?;
    if text.trim().is_empty() {
        return Err("云端账本文件为空".into());
    }
    Ok(Some(RemoteBlob { text, etag }))
}

/// 判断本机账本相比上次同步基线是否有变化（用于 ETag 未变时直接跳过无意义同步）。
/// 比较两份账本内容是否完全一致（序列化结果逐字节比较，避免给所有模型结构体加 PartialEq）。
fn same_ledger(a: &LedgerData, b: &LedgerData) -> bool {
    match (serde_json::to_vec(a), serde_json::to_vec(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => false,
    }
}

fn local_differs_from_base(local: &LedgerData, base: &BaseMap) -> bool {
    let maps = record_entities(local);
    for &entity in &["account", "category", "transaction", "budget"] {
        let Some(m) = maps.get(entity) else { continue; };
        for (id, v) in m {
            match base.get(&(entity.to_string(), id.clone())) {
                Some(bv) if bv == v => {}
                _ => return true,
            }
        }
        let prefix_absent = base.keys().any(|(be, bid)| {
            be == entity && !m.contains_key(bid)
        });
        if prefix_absent { return true; }
    }
    false
}

async fn put_remote(client: &Client, base: &str, user: &str, pass: &str, encrypted: &str) -> Result<(), String> {
    ensure_remote_dir(client, base, user, pass).await?;
    let resp = client.put(remote_url(base, false)?)
        .basic_auth(user.trim(), Some(pass))
        .header("Content-Type", "application/octet-stream")
        .body(encrypted.to_string())
        .send().await.map_err(|e| format!("上传云端账本失败：{e}"))?;
    let status = resp.status();
    if status.is_success() {
        Ok(())
    } else {
        let body = resp.text().await.unwrap_or_default();
        Err(friendly_http_error(status, &body))
    }
}

// ---------- 同步载荷、基线、三路合并 ----------

pub fn build_sync_payload(data: &LedgerData, now: &str) -> Value {
    serde_json::json!({
        "app": "jiancai",
        "format_version": 1,
        "kind": "sync",
        "exported_at": now,
        "data": {
            "accounts": data.accounts,
            "categories": data.categories,
            "transactions": data.transactions,
            "budgets": data.budgets,
        }
    })
}

pub fn parse_ledger_payload(payload: &Value, kind: &str) -> Result<LedgerData, String> {
    if payload.get("app").and_then(|v| v.as_str()) != Some("jiancai") {
        return Err("不是「简账」的数据包".into());
    }
    if payload.get("format_version").and_then(|v| v.as_u64()) != Some(1) {
        return Err("数据包版本不受支持".into());
    }
    if payload.get("kind").and_then(|v| v.as_str()) != Some(kind) {
        return Err("数据包类型不匹配".into());
    }
    let d = payload.get("data").ok_or_else(|| "数据包缺少 data".to_string())?;
    let data: LedgerData = serde_json::from_value(d.clone()).map_err(|e| format!("数据包结构不正确：{e}"))?;
    validate_ledger_data(&data)?;
    Ok(data)
}

pub type BaseMap = HashMap<(String, String), Value>;

pub fn load_base(conn: &rusqlite::Connection) -> Result<BaseMap, String> {
    let mut stmt = conn.prepare("SELECT entity,id,json FROM sync_base").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
        .map_err(|e| e.to_string())?;
    let mut map = BaseMap::new();
    for row in rows {
        let (entity, id, js) = row.map_err(|e| e.to_string())?;
        if let Ok(v) = serde_json::from_str::<Value>(&js) {
            map.insert((entity, id), v);
        }
    }
    Ok(map)
}

fn record_entities(data: &LedgerData) -> HashMap<&'static str, BTreeMap<String, Value>> {
    let mut out = HashMap::new();
    let mut accounts = BTreeMap::new();
    for a in &data.accounts {
        if let Ok(v) = serde_json::to_value(a) { accounts.insert(a.id.clone(), v); }
    }
    let mut categories = BTreeMap::new();
    for c in &data.categories {
        if let Ok(v) = serde_json::to_value(c) { categories.insert(c.id.clone(), v); }
    }
    let mut transactions = BTreeMap::new();
    for t in &data.transactions {
        if let Ok(v) = serde_json::to_value(t) { transactions.insert(t.id.clone(), v); }
    }
    let mut budgets = BTreeMap::new();
    for b in &data.budgets {
        if let Ok(v) = serde_json::to_value(b) { budgets.insert(b.month.clone(), v); }
    }
    out.insert("account", accounts);
    out.insert("category", categories);
    out.insert("transaction", transactions);
    out.insert("budget", budgets);
    out
}

fn val_updated_at(v: &Value) -> &str {
    v.get("updated_at").and_then(|x| x.as_str()).unwrap_or("")
}

fn val_deleted(v: &Value) -> bool {
    v.get("deleted_at").and_then(|x| x.as_str()).is_some()
}

/// 刚装好的设备会写入同样 id 的默认账户和分类；首次同步（还没有基线）时，
/// 未改动过的默认项应让位给另一端已经自定义/停用的那一份，而不是制造“冲突副本”。
/// 同时兼容早期测试库留下的默认时间戳，避免两端默认项只差时间戳就变成两份。
const LEGACY_SEED_TIME: &str = "2026-12-23T00:00:00.000Z";

fn is_untouched_seed(entity: &str, v: &Value) -> bool {
    let ts = val_updated_at(v);
    (entity == "account" || entity == "category")
        && !val_deleted(v)
        && (ts == db::SEED_TIME || ts == LEGACY_SEED_TIME)
}

fn canonical(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

fn make_conflict_id(entity: &str, id: &str, a: &str, b: &str) -> String {
    let pair = if a <= b { format!("{a}|{b}") } else { format!("{b}|{a}") };
    format!("cf_{entity}_{id}_{}", &fnv1a_hex(&pair)[..10])
}

fn push_conflict(
    conflicts: &mut Vec<ConflictDraft>,
    entity: &str,
    id: &str,
    primary_id: &str,
    duplicate_id: Option<String>,
    local: &Value,
    remote: &Value,
    note: &str,
    now: &str,
) {
    let lj = canonical(local);
    let rj = canonical(remote);
    let cid = make_conflict_id(entity, id, &lj, &rj);
    if conflicts.iter().any(|c| c.id == cid) { return; }
    conflicts.push(ConflictDraft {
        id: cid,
        entity: entity.to_string(),
        original_id: id.to_string(),
        primary_id: primary_id.to_string(),
        duplicate_id,
        local_json: lj,
        remote_json: rj,
        note: note.to_string(),
        created_at: now.to_string(),
    });
}

fn merge_entity(
    entity: &str,
    local: &BTreeMap<String, Value>,
    remote: &BTreeMap<String, Value>,
    base: &BaseMap,
    now: &str,
    out: &mut BTreeMap<String, Value>,
    conflicts: &mut Vec<ConflictDraft>,
) {
    let mut ids: Vec<String> = local.keys().chain(remote.keys()).cloned().collect();
    ids.sort();
    ids.dedup();
    for id in ids {
        let l = local.get(&id);
        let r = remote.get(&id);
        let b = base.get(&(entity.to_string(), id.clone()));
        // 完全相同（或都没了）
        if l == r {
            if let Some(v) = l { out.insert(id, v.clone()); }
            continue;
        }
        match (l, r) {
            (Some(lv), Some(rv)) => {
                if b.is_none() {
                    let lseed = is_untouched_seed(entity, lv);
                    let rseed = is_untouched_seed(entity, rv);
                    if lseed && rseed {
                        // 两边都是没改过的默认项：统一取新版默认时间戳的那份，不算冲突
                        let chosen = if val_updated_at(lv) == db::SEED_TIME {
                            lv
                        } else if val_updated_at(rv) == db::SEED_TIME {
                            rv
                        } else if canonical(lv) >= canonical(rv) {
                            lv
                        } else {
                            rv
                        };
                        out.insert(id, chosen.clone());
                        continue;
                    }
                    if lseed != rseed {
                        out.insert(id, if lseed { rv.clone() } else { lv.clone() });
                        continue;
                    }
                }
                if let Some(bv) = b {
                    if lv == bv {
                        out.insert(id, rv.clone());
                        continue;
                    }
                    if rv == bv {
                        out.insert(id, lv.clone());
                        continue;
                    }
                }
                // 两边都改了（或首次同步就撞车）：冲突处理
                let ldel = val_deleted(lv);
                let rdel = val_deleted(rv);
                if ldel != rdel {
                    // 一边删一边改：保留有内容的一份，记录冲突提醒
                    let active = if ldel { rv } else { lv };
                    out.insert(id.clone(), active.clone());
                    let note = if ldel { "本机已删除，云端有修改，已保留云端这份" } else { "云端已删除，本机有修改，已保留本机这份" };
                    push_conflict(conflicts, entity, &id, &id, None, lv, rv, note, now);
                    continue;
                }
                if ldel && rdel {
                    // 两边都删了但内容/时间不同：留较新的墓碑即可
                    let (w, _) = if (val_updated_at(lv), canonical(lv)) >= (val_updated_at(rv), canonical(rv)) { (lv, rv) } else { (rv, lv) };
                    out.insert(id, w.clone());
                    continue;
                }
                if entity == "budget" {
                    let (w, _) = if (val_updated_at(lv), canonical(lv)) >= (val_updated_at(rv), canonical(rv)) { (lv, rv) } else { (rv, lv) };
                    out.insert(id.clone(), w.clone());
                    push_conflict(conflicts, entity, &id, &id, None, lv, rv, "预算两边都改了，当前先采用较新的一份，请选择保留哪一份", now);
                    continue;
                }
                // 确定性选主：时间更新的为主；时间相同按内容字典序大者为主（两端算出来一致）
                let left_key = (val_updated_at(lv).to_string(), canonical(lv));
                let right_key = (val_updated_at(rv).to_string(), canonical(rv));
                let (winner, loser) = if left_key >= right_key { (lv, rv) } else { (rv, lv) };
                let loser_json = canonical(loser);
                let dup_id = format!("{}__c{}", id, &fnv1a_hex(&loser_json)[..8]);
                let mut dup = loser.clone();
                if let Some(obj) = dup.as_object_mut() {
                    obj.insert("id".into(), Value::String(dup_id.clone()));
                    match entity {
                        "account" | "category" => {
                            let name = obj.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
                            if !name.ends_with("（冲突副本）") {
                                obj.insert("name".into(), Value::String(format!("{name}（冲突副本）")));
                            }
                        }
                        "transaction" => {
                            let note = obj.get("note").and_then(|x| x.as_str()).unwrap_or("").to_string();
                            let new_note = if note.is_empty() { "（冲突副本）".to_string() } else if note.ends_with("（冲突副本）") { note } else { format!("{note}（冲突副本）") };
                            obj.insert("note".into(), Value::String(new_note));
                        }
                        _ => {}
                    }
                }
                out.insert(id.clone(), winner.clone());
                out.insert(dup_id.clone(), dup);
                push_conflict(conflicts, entity, &id, &id, Some(dup_id), lv, rv, "两边都修改了同一条记录，已保留两份", now);
            }
            (Some(lv), None) => {
                match b {
                    Some(bv) if lv != bv => {
                        // 本机有修改但云端没有（且基线是有的）：保留本机并提示
                        out.insert(id.clone(), lv.clone());
                        let empty = Value::Null;
                        push_conflict(conflicts, entity, &id, &id, None, lv, &empty, "云端缺少这条记录但本机有修改，已保留本机这份", now);
                    }
                    Some(_) => { /* 本机未改，云端缺失：按删除传播，不保留 */ }
                    None => { out.insert(id, lv.clone()); }
                }
            }
            (None, Some(rv)) => {
                match b {
                    Some(bv) if rv != bv => {
                        out.insert(id.clone(), rv.clone());
                        let empty = Value::Null;
                        push_conflict(conflicts, entity, &id, &id, None, &empty, rv, "本机缺少这条记录但云端有修改，已保留云端这份", now);
                    }
                    Some(_) => { /* 本机未改，云端缺失：按删除传播 */ }
                    None => { out.insert(id, rv.clone()); }
                }
            }
            (None, None) => {}
        }
    }
}

fn finalize_ledger(maps: &HashMap<&str, BTreeMap<String, Value>>) -> Result<LedgerData, String> {
    let mut accounts = Vec::new();
    for v in maps.get("account").into_iter().flat_map(|m| m.values()) {
        accounts.push(serde_json::from_value::<Account>(v.clone()).map_err(|e| format!("合并账户数据失败：{e}"))?);
    }
    accounts.sort_by(|a, b| a.sort_order.cmp(&b.sort_order).then(a.id.cmp(&b.id)));

    let mut categories = Vec::new();
    for v in maps.get("category").into_iter().flat_map(|m| m.values()) {
        categories.push(serde_json::from_value::<Category>(v.clone()).map_err(|e| format!("合并分类数据失败：{e}"))?);
    }
    categories.sort_by(|a, b| a.kind.cmp(&b.kind).then(a.sort_order.cmp(&b.sort_order)).then(a.id.cmp(&b.id)));

    let mut transactions = Vec::new();
    for v in maps.get("transaction").into_iter().flat_map(|m| m.values()) {
        transactions.push(serde_json::from_value::<Transaction>(v.clone()).map_err(|e| format!("合并流水失败：{e}"))?);
    }
    transactions.sort_by(|a, b| a.time.cmp(&b.time).then(a.id.cmp(&b.id)));

    let mut budgets = Vec::new();
    for v in maps.get("budget").into_iter().flat_map(|m| m.values()) {
        budgets.push(serde_json::from_value::<Budget>(v.clone()).map_err(|e| format!("合并预算失败：{e}"))?);
    }
    budgets.sort_by(|a, b| a.month.cmp(&b.month));

    Ok(LedgerData { accounts, categories, transactions, budgets })
}

// ---------- CSV 导入副本与云端已有记录的归并 ----------
// CSV 不保存内部编号：导入到空白设备时会生成新编号（流水 imp_ 开头，账户/分类按名称哈希生成
// 确定性编号）。如果云端本来就有同一份账本，按编号三路合并会把两边都留下，表现为一笔消费
// 记了两遍。合并前先归并「本机新导入」的副本：
//   1. 本机导入生成、云端已有同名（同类型）的账户/分类：把本机引用改指云端编号并丢弃本机那份；
//   2. 本机导入的流水若与云端已有流水内容一致（时间/类型/金额/分类名/账户名/备注/标签），
//      按出现次数一一抵消（云端有两笔相同的，就抵消本机导入的两笔）。
// 仅处理带导入标记且不在同步基线里的实体；正常记账产生的记录不参与，避免误吞两端各自记的相同消费。

fn is_lower_hex(s: &str, n: usize) -> bool {
    s.len() == n && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_import_tx_id(id: &str) -> bool {
    id.starts_with("imp_") && id.len() > 4
}

fn is_import_account_id(id: &str) -> bool {
    id.strip_prefix("acct_").map(|s| is_lower_hex(s, 10)).unwrap_or(false)
}

fn is_import_category_id(id: &str) -> bool {
    id.strip_prefix("cat_e_").or_else(|| id.strip_prefix("cat_i_"))
        .map(|s| is_lower_hex(s, 8)).unwrap_or(false)
}

fn ledger_names(data: &LedgerData) -> (HashMap<String, String>, HashMap<String, String>) {
    let accounts = data.accounts.iter().map(|a| (a.id.clone(), a.name.clone())).collect();
    let categories = data.categories.iter()
        .map(|c| (c.id.clone(), format!("{}\u{1}{}", c.kind, c.name)))
        .collect();
    (accounts, categories)
}

/// 流水的语义指纹：用账户/分类名称而不是编号，这样 CSV 导入生成的编号也能与云端原记录对上。
fn tx_fingerprint(t: &Transaction, accounts: &HashMap<String, String>, categories: &HashMap<String, String>) -> String {
    let acc = accounts.get(&t.account_id).map(String::as_str).unwrap_or("");
    let to = t.to_account_id.as_ref().and_then(|id| accounts.get(id)).map(String::as_str).unwrap_or("");
    let cat = t.category_id.as_ref().and_then(|id| categories.get(id)).map(String::as_str).unwrap_or("");
    let mut tags = t.tags.clone();
    tags.sort();
    serde_json::to_string(&(t.time.as_str(), t.tx_type.as_str(), t.amount_cents, cat, acc, to, t.note.as_str(), &tags))
        .unwrap_or_default()
}

fn base_has(base: &BaseMap, entity: &str, id: &str) -> bool {
    base.contains_key(&(entity.to_string(), id.to_string()))
}

fn reconcile_import_copies(local: &LedgerData, remote: &LedgerData, base: &BaseMap) -> LedgerData {
    let mut out = local.clone();
    let remote_tx_ids: HashSet<&str> = remote.transactions.iter().map(|t| t.id.as_str()).collect();

    // 1) 导入生成的账户：云端有同名未删除账户时改指云端编号
    let mut remote_accounts_by_name: HashMap<&str, Vec<&str>> = HashMap::new();
    for a in &remote.accounts {
        if a.deleted_at.is_none() {
            remote_accounts_by_name.entry(a.name.as_str()).or_default().push(a.id.as_str());
        }
    }
    for ids in remote_accounts_by_name.values_mut() { ids.sort_unstable(); }
    let mut used_remote_accounts: HashSet<&str> = HashSet::new();
    let mut account_remap: HashMap<String, String> = HashMap::new();
    let mut kept_accounts = Vec::with_capacity(out.accounts.len());
    for a in &out.accounts {
        let can_merge = a.deleted_at.is_none()
            && is_import_account_id(&a.id)
            && !remote.accounts.iter().any(|r| r.id == a.id)
            && !base_has(base, "account", &a.id);
        if can_merge {
            if let Some(pick) = remote_accounts_by_name.get(a.name.as_str())
                .and_then(|ids| ids.iter().find(|id| !used_remote_accounts.contains(**id)).copied())
            {
                used_remote_accounts.insert(pick);
                account_remap.insert(a.id.clone(), pick.to_string());
                continue;
            }
        }
        kept_accounts.push(a.clone());
    }
    out.accounts = kept_accounts;

    // 2) 导入生成的分类：云端有同类型同名的未删除分类时改指云端编号
    let mut remote_cats_by_key: HashMap<(&str, &str), Vec<&str>> = HashMap::new();
    for c in &remote.categories {
        if c.deleted_at.is_none() {
            remote_cats_by_key.entry((c.kind.as_str(), c.name.as_str())).or_default().push(c.id.as_str());
        }
    }
    for ids in remote_cats_by_key.values_mut() { ids.sort_unstable(); }
    let mut used_remote_cats: HashSet<&str> = HashSet::new();
    let mut category_remap: HashMap<String, String> = HashMap::new();
    let mut kept_categories = Vec::with_capacity(out.categories.len());
    for c in &out.categories {
        let can_merge = c.deleted_at.is_none()
            && is_import_category_id(&c.id)
            && !remote.categories.iter().any(|r| r.id == c.id)
            && !base_has(base, "category", &c.id);
        if can_merge {
            if let Some(pick) = remote_cats_by_key.get(&(c.kind.as_str(), c.name.as_str()))
                .and_then(|ids| ids.iter().find(|id| !used_remote_cats.contains(**id)).copied())
            {
                used_remote_cats.insert(pick);
                category_remap.insert(c.id.clone(), pick.to_string());
                continue;
            }
        }
        kept_categories.push(c.clone());
    }
    out.categories = kept_categories;

    // 3) 本机流水里指向被归并账户/分类的引用改到云端编号
    for t in &mut out.transactions {
        if let Some(rid) = account_remap.get(&t.account_id) {
            t.account_id = rid.clone();
        }
        let to_remapped = t.to_account_id.as_ref().and_then(|id| account_remap.get(id)).cloned();
        if let Some(rid) = to_remapped {
            t.to_account_id = Some(rid);
        }
        let cat_remapped = t.category_id.as_ref().and_then(|id| category_remap.get(id)).cloned();
        if let Some(rid) = cat_remapped {
            t.category_id = Some(rid);
        }
    }

    // 4) 导入流水按语义指纹与云端已有流水按次数抵消
    let (remote_acc_names, remote_cat_names) = ledger_names(remote);
    let mut remote_counts: HashMap<String, usize> = HashMap::new();
    for t in &remote.transactions {
        if t.deleted_at.is_none() {
            *remote_counts.entry(tx_fingerprint(t, &remote_acc_names, &remote_cat_names)).or_insert(0) += 1;
        }
    }
    // 本机流水里已被改指云端编号的账户/分类不在本机实体表里，名称需从云端表补齐
    let (mut local_acc_names, mut local_cat_names) = ledger_names(&out);
    for (id, name) in remote_acc_names {
        local_acc_names.entry(id).or_insert(name);
    }
    for (id, name) in remote_cat_names {
        local_cat_names.entry(id).or_insert(name);
    }
    let mut candidates: Vec<&Transaction> = out.transactions.iter()
        .filter(|t| t.deleted_at.is_none()
            && is_import_tx_id(&t.id)
            && !remote_tx_ids.contains(t.id.as_str())
            && !base_has(base, "transaction", &t.id))
        .collect();
    candidates.sort_by(|a, b| a.id.cmp(&b.id));
    let mut drop_ids: HashSet<String> = HashSet::new();
    for t in candidates {
        let fp = tx_fingerprint(t, &local_acc_names, &local_cat_names);
        if let Some(left) = remote_counts.get_mut(&fp) {
            if *left > 0 {
                *left -= 1;
                drop_ids.insert(t.id.clone());
            }
        }
    }
    if !drop_ids.is_empty() {
        out.transactions.retain(|t| !drop_ids.contains(&t.id));
    }
    out
}

/// 纯函数三路合并；remote 为 None 时直接返回本地，不产生冲突。
pub fn merge_ledger(local: &LedgerData, remote: Option<&LedgerData>, base: &BaseMap, now: &str) -> Result<MergeOutcome, String> {
    validate_ledger_data(local)?;
    let Some(remote) = remote else {
        return Ok(MergeOutcome { merged: local.clone(), conflicts: Vec::new() });
    };
    validate_ledger_data(remote)?;
    // 只在本机存在带导入标记的记录时才做归并，普通同步路径保持原样
    let has_import_marks = local.transactions.iter().any(|t| is_import_tx_id(&t.id))
        || local.accounts.iter().any(|a| is_import_account_id(&a.id))
        || local.categories.iter().any(|c| is_import_category_id(&c.id));
    let adjusted = if has_import_marks { Some(reconcile_import_copies(local, remote, base)) } else { None };
    let effective_local = adjusted.as_ref().unwrap_or(local);
    let lm = record_entities(effective_local);
    let rm = record_entities(remote);
    let mut out_maps: HashMap<&'static str, BTreeMap<String, Value>> = HashMap::new();
    let mut conflicts = Vec::new();
    for &entity in &["account", "category", "transaction", "budget"] {
        let mut out = BTreeMap::new();
        merge_entity(
            entity,
            lm.get(entity).unwrap(),
            rm.get(entity).unwrap(),
            base,
            now,
            &mut out,
            &mut conflicts,
        );
        out_maps.insert(entity, out);
    }
    let merged = finalize_ledger(&out_maps)?;
    validate_ledger_data(&merged)?;
    Ok(MergeOutcome { merged, conflicts })
}

/// 上传成功后落库：写入合并后的账本、保存冲突提醒、更新同步基线
pub fn commit_sync_merged(conn: &mut rusqlite::Connection, merged: &LedgerData, conflicts: &[ConflictDraft], now: &str) -> Result<(), String> {
    validate_ledger_data(merged)?;
    let tx = conn.transaction().map_err(|e| format!("开始同步落库失败：{e}"))?;
    write_ledger_rows(&tx, merged)?;
    for c in conflicts {
        tx.execute(
            "INSERT OR IGNORE INTO sync_conflicts (id,entity,original_id,primary_id,duplicate_id,local_json,remote_json,note,created_at,resolved) VALUES (?,?,?,?,?,?,?,?,?,0)",
            rusqlite::params![c.id, c.entity, c.original_id, c.primary_id, c.duplicate_id, c.local_json, c.remote_json, c.note, c.created_at],
        ).map_err(|e| format!("保存冲突提醒失败：{e}"))?;
    }
    // 已处理（resolved=1）的旧冲突不再保留，避免冲突表只增不减
    tx.execute("DELETE FROM sync_conflicts WHERE resolved=1", []).map_err(|e| format!("清理已处理冲突失败：{e}"))?;
    tx.execute("DELETE FROM sync_base", []).map_err(|e| e.to_string())?;
    let insert_base = |entity: &str, id: &str, val: &Value| -> Result<(), String> {
        let js = canonical(val);
        let h = fnv1a_hex(&js);
        tx.execute("INSERT INTO sync_base(entity,id,json,hash) VALUES(?,?,?,?)",
            rusqlite::params![entity, id, js, h]).map_err(|e| format!("更新同步基线失败：{e}"))?;
        Ok(())
    };
    for a in &merged.accounts { insert_base("account", &a.id, &serde_json::to_value(a).unwrap())?; }
    for c in &merged.categories { insert_base("category", &c.id, &serde_json::to_value(c).unwrap())?; }
    for t in &merged.transactions { insert_base("transaction", &t.id, &serde_json::to_value(t).unwrap())?; }
    for b in &merged.budgets { insert_base("budget", &b.month, &serde_json::to_value(b).unwrap())?; }
    db::meta_set_raw(&tx, "last_sync_at", now)?;
    tx.commit().map_err(|e| format!("提交同步结果失败：{e}"))?;
    Ok(())
}

// ---------- 自动备份 ----------

pub fn auto_backup_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("backups")
}

pub fn stamp_millis() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

pub fn write_encrypted_backup(data_dir: &Path, prefix: &str, payload: &Value, passphrase: &str) -> Result<PathBuf, String> {
    let dir = auto_backup_dir(data_dir);
    fs::create_dir_all(&dir).map_err(|e| format!("创建备份目录失败：{e}"))?;
    let inner = serde_json::to_string(payload).map_err(|e| format!("生成备份内容失败：{e}"))?;
    let enc = crypto::encrypt_envelope(passphrase, BACKUP_KIND, &inner)?;
    let path = dir.join(format!("{prefix}_{}.jcbak", stamp_millis()));
    let tmp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&tmp, enc).map_err(|e| format!("写备份文件失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存备份文件失败：{e}")
    })?;
    // 备份轮转：自动备份（auto_*）与手动备份（manual_*）各自最多保留最近 20 份；
    // 只看同前缀的 .jcbak，不碰目录里的其它文件，也不删刚写入的这份
    let prefix_dot = format!("{prefix}_");
    let mut files: Vec<PathBuf> = fs::read_dir(&dir).ok().into_iter().flatten().filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p != &path)
        .filter(|p| p.file_name().and_then(|n| n.to_str()).map(|n| n.starts_with(&prefix_dot) && n.ends_with(".jcbak")).unwrap_or(false))
        .collect();
    files.sort();
    while files.len() >= 20 {
        if let Some(old) = files.first().cloned() { let _ = fs::remove_file(old); files.remove(0); }
    }
    Ok(path)
}

// ---------- 一次同步完整流程 ----------

#[derive(Debug, Serialize)]
pub struct SyncOutcome {
    pub message: String,
    pub remote_existed: bool,
    pub conflicts_added: usize,
    pub transactions: usize,
    pub accounts: usize,
    pub uploaded_bytes: usize,
    pub backup_file: String,
}

pub async fn sync_full(
    conn: &mut rusqlite::Connection,
    data_dir: &Path,
    base_url: &str,
    user: &str,
    pass: &str,
    passphrase: &str,
) -> Result<SyncOutcome, String> {
    if !cfg!(target_os = "android") {
        return Err("电脑端是只读看板，只能拉取云端数据，不能上传或改写".into());
    }
    let base = normalize_base(base_url)?;
    if user.trim().is_empty() || pass.is_empty() {
        return Err("请先在设置里填写坚果云邮箱和应用密码".into());
    }
    if passphrase.is_empty() {
        return Err("请先设置同步口令，云端数据会用这个口令加密".into());
    }
    let now = now_iso(conn);
    let local = db::load_ledger_data(conn)?;
    let base_map = load_base(conn)?;
    let meta = db::load_meta(conn)?;
    let stored_etag = meta.get("sync_remote_etag").cloned().unwrap_or_default();
    let client = http_client()?;

    // 增量校验第一步：先看云端文件的 ETag 是否仍是上次同步后的那一份。
    // 云端没变且本机相对基线也没改动时，直接跳过下载、解密、合并、加密和上传，不产生无意义的备份。
    let probed_etag = remote_file_etag(&client, &base, user, pass).await.unwrap_or(None);
    let local_changed = local_differs_from_base(&local, &base_map);
    if !stored_etag.is_empty() && probed_etag.as_deref() == Some(stored_etag.as_str()) && !local_changed {
        return Ok(SyncOutcome {
            message: "云端和本机都没有变化，已跳过同步".into(),
            remote_existed: true,
            conflicts_added: 0,
            transactions: local.transactions.iter().filter(|t| t.deleted_at.is_none()).count(),
            accounts: local.accounts.iter().filter(|a| a.deleted_at.is_none()).count(),
            uploaded_bytes: 0,
            backup_file: String::new(),
        });
    }

    // 1. 同步前本地自动备份（加密），失败则不联网
    let backup_payload = db::build_backup_payload(conn)?;
    let backup_path = write_encrypted_backup(data_dir, "auto", &backup_payload, passphrase)?;

    // 2. 下载并解密云端（如果有）
    let remote_blob = get_remote(&client, &base, user, pass).await?;
    let get_etag = remote_blob.as_ref().and_then(|b| b.etag.clone());
    let remote_data = if let Some(blob) = &remote_blob {
        let plain = crypto::decrypt_envelope(passphrase, SYNC_KIND, &blob.text)
            .map_err(|e| format!("云端同步包解密失败（{e}），已中止同步，本地数据未改动"))?;
        let val: Value = serde_json::from_str(&plain).map_err(|e| format!("云端同步包结构错误（{e}），已中止同步"))?;
        Some(parse_ledger_payload(&val, "sync").map_err(|e| format!("云端同步包校验失败（{e}），已中止同步"))?)
    } else {
        None
    };

    // 3. 合并（纯内存；失败不动本地）
    let outcome = merge_ledger(&local, remote_data.as_ref(), &base_map, &now)?;
    // 如果合并结果与云端现有内容完全一致（例如只改了空元数据或云端已包含本机改动），跳过整包上传
    let remote_already_current = remote_data.as_ref().map(|r| same_ledger(r, &outcome.merged)).unwrap_or(false);
    let (uploaded_bytes, final_etag): (usize, Option<String>) = if remote_already_current {
        let etag = get_etag.clone().or(probed_etag.clone());
        (0usize, etag)
    } else {
        let merged_payload = build_sync_payload(&outcome.merged, &now);
        let inner = serde_json::to_string(&merged_payload).map_err(|e| format!("生成同步包失败：{e}"))?;
        let encrypted = crypto::encrypt_envelope(passphrase, SYNC_KIND, &inner)?;
        // 4. 先上传；成功后再落本地
        put_remote(&client, &base, user, pass, &encrypted).await?;
        let etag = remote_file_etag(&client, &base, user, pass).await.unwrap_or(get_etag.or(probed_etag));
        (encrypted.len(), etag)
    };
    commit_sync_merged(conn, &outcome.merged, &outcome.conflicts, &now)?;
    if let Some(et) = final_etag.as_deref() {
        let _ = db::meta_set_raw(conn, "sync_remote_etag", et);
    } else if uploaded_bytes > 0 {
        // 刚上传成功但没拿到新 ETag：清掉旧值，避免下次误判“云端未变化”
        let _ = db::meta_set_raw(conn, "sync_remote_etag", "");
    }

    let message = if remote_blob.is_some() {
        if remote_already_current && uploaded_bytes == 0 { "云端账本已是最新，已跳过上传".into() } else { "同步完成".into() }
    } else {
        "云端还没有账本，已把本机账本加密上传".into()
    };
    Ok(SyncOutcome {
        message,
        remote_existed: remote_blob.is_some(),
        conflicts_added: outcome.conflicts.len(),
        transactions: outcome.merged.transactions.iter().filter(|t| t.deleted_at.is_none()).count(),
        accounts: outcome.merged.accounts.iter().filter(|a| a.deleted_at.is_none()).count(),
        uploaded_bytes,
        backup_file: backup_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
    })
}

/// Windows 只读看板专用：只从云端 GET 下载并解密，整表替换本机只读副本。
/// 这里不合并本机修改、不自动备份、不调用 PUT/MKCOL，绝不改动云端数据。
pub async fn sync_pull_only(
    conn: &mut rusqlite::Connection,
    base_url: &str,
    user: &str,
    pass: &str,
    passphrase: &str,
) -> Result<SyncOutcome, String> {
    let base = normalize_base(base_url)?;
    if user.trim().is_empty() || pass.is_empty() {
        return Err("请先在设置里填写坚果云邮箱和应用密码".into());
    }
    if passphrase.is_empty() {
        return Err("请先设置同步口令，云端数据会用这个口令解密".into());
    }
    let client = http_client()?;
    let meta = db::load_meta(conn)?;
    let stored_etag = meta.get("sync_remote_etag").cloned().unwrap_or_default();
    let probed_etag = remote_file_etag(&client, &base, user, pass).await.unwrap_or(None);
    if !stored_etag.is_empty() && probed_etag.as_deref() == Some(stored_etag.as_str()) {
        let local = db::load_ledger_data(conn)?;
        return Ok(SyncOutcome {
            message: "云端账本没有变化".into(),
            remote_existed: true,
            conflicts_added: 0,
            transactions: local.transactions.iter().filter(|t| t.deleted_at.is_none()).count(),
            accounts: local.accounts.iter().filter(|a| a.deleted_at.is_none()).count(),
            uploaded_bytes: 0,
            backup_file: String::new(),
        });
    }
    let remote_blob = get_remote(&client, &base, user, pass).await?;
    let Some(blob) = remote_blob else {
        return Err(format!("云端还没有账本数据；请先在安卓端同步一次到 {REMOTE_DIR} 文件夹"));
    };
    let final_etag = blob.etag.clone().or(probed_etag.clone());
    let enc = &blob.text;
    let plain = crypto::decrypt_envelope(passphrase, SYNC_KIND, enc)
        .map_err(|e| format!("云端同步包解密失败（{e}），本机看板未改动"))?;
    let val: Value = serde_json::from_str(&plain).map_err(|e| format!("云端同步包结构错误（{e}），本机看板未改动"))?;
    let remote_data = parse_ledger_payload(&val, "sync").map_err(|e| format!("云端同步包校验失败（{e}），本机看板未改动"))?;
    let now = now_iso(conn);
    let tx = conn.transaction().map_err(|e| format!("开始写入只读看板失败：{e}"))?;
    write_ledger_rows(&tx, &remote_data)?;
    tx.execute_batch("DELETE FROM sync_conflicts; DELETE FROM sync_base;").map_err(|e| format!("更新只读看板状态失败：{e}"))?;
    db::meta_set_raw(&tx, "last_sync_at", &now)?;
    if let Some(et) = final_etag {
        db::meta_set_raw(&tx, "sync_remote_etag", &et)?;
    }
    tx.commit().map_err(|e| format!("提交只读看板数据失败：{e}"))?;
    Ok(SyncOutcome {
        message: "已拉取云端账本".into(),
        remote_existed: true,
        conflicts_added: 0,
        transactions: remote_data.transactions.iter().filter(|t| t.deleted_at.is_none()).count(),
        accounts: remote_data.accounts.iter().filter(|a| a.deleted_at.is_none()).count(),
        uploaded_bytes: 0,
        backup_file: String::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{self, open_db, tx_add};
    use crate::model::TransactionInput;

    fn temp_db() -> (tempfile_path::TempPath, rusqlite::Connection) {
        let p = std::env::temp_dir().join(format!("jiancai_sync_{}.db", uuid::Uuid::new_v4()));
        let c = open_db(&p).unwrap();
        (tempfile_path::TempPath(p), c)
    }
    mod tempfile_path {
        use std::path::PathBuf;
        pub struct TempPath(pub PathBuf);
        impl Drop for TempPath { fn drop(&mut self) { let _ = std::fs::remove_file(&self.0); } }
    }

    fn tx(id: &str, note: &str, updated_at: &str) -> Transaction {
        Transaction {
            id: id.into(), time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 4390,
            category_id: Some("cat_food".into()), account_id: "acct_alipay".into(), to_account_id: None,
            note: note.into(), tags: vec![], created_at: "2026-11-02T13:42:00.000Z".into(), updated_at: updated_at.into(), deleted_at: None,
        }
    }

    fn fixture_account() -> Account {
        Account {
            id: "acct_alipay".into(), name: "支付宝".into(), kind: "online".into(), icon: "支".into(),
            color: "#a9782f".into(), initial_cents: 0, starred: true, archived: false, sort_order: 0,
            created_at: db::SEED_TIME.into(), updated_at: db::SEED_TIME.into(), deleted_at: None,
        }
    }

    fn fixture_category() -> Category {
        Category {
            id: "cat_food".into(), name: "餐饮".into(), icon: "餐".into(), color: "#c0504d".into(),
            kind: "expense".into(), sort_order: 0, archived: false,
            created_at: db::SEED_TIME.into(), updated_at: db::SEED_TIME.into(), deleted_at: None,
        }
    }

    fn ledger_with_tx(t: Vec<Transaction>) -> LedgerData {
        // 测试流水都挂在 cat_food 上：validate_ledger_data 现在会校验 expense/income 的分类必须存在
        LedgerData { accounts: vec![fixture_account()], categories: vec![fixture_category()], transactions: t, budgets: vec![] }
    }

    fn ledger_with_budget(b: Budget) -> LedgerData {
        LedgerData { accounts: vec![fixture_account()], categories: vec![], transactions: vec![], budgets: vec![b] }
    }

    fn base_of(data: &LedgerData) -> BaseMap {
        let mut m = BaseMap::new();
        for t in &data.transactions { m.insert(("transaction".into(), t.id.clone()), serde_json::to_value(t).unwrap()); }
        m
    }

    #[test]
    fn local_differs_from_base_detects_only_real_changes() {
        let local = ledger_with_tx(vec![tx("t1", "旧", "2026-11-02T14:00:00.000Z")]);
        let mut base = BaseMap::new();
        for (entity, m) in record_entities(&local) {
            for (id, v) in m { base.insert((entity.to_string(), id), v); }
        }
        assert!(!local_differs_from_base(&local, &base));
        let mut changed = local.clone();
        changed.transactions[0].note = "新".into();
        changed.transactions[0].updated_at = "2026-11-02T15:00:00.000Z".into();
        assert!(local_differs_from_base(&changed, &base));
        let mut extra = local.clone();
        extra.transactions.push(tx("t2", "新增", "2026-11-02T15:00:00.000Z"));
        assert!(local_differs_from_base(&extra, &base));
    }

    #[test]
    fn remote_change_propagates_when_local_unchanged() {
        let (_g, _c) = temp_db();
        let local = ledger_with_tx(vec![tx("t1", "本机", "2026-11-02T14:00:00.000Z")]);
        let remote = ledger_with_tx(vec![tx("t1", "云端改了", "2026-11-02T15:00:00.000Z")]);
        let base = base_of(&local);
        let out = merge_ledger(&local, Some(&remote), &base, "2026-11-03T00:00:00.000Z").unwrap();
        assert!(out.conflicts.is_empty());
        assert_eq!(out.merged.transactions[0].note, "云端改了");
    }

    #[test]
    fn local_change_propagates_when_remote_unchanged() {
        let (_g, _c) = temp_db();
        let base_data = ledger_with_tx(vec![tx("t1", "旧", "2026-11-02T14:00:00.000Z")]);
        let local = ledger_with_tx(vec![tx("t1", "本机改了", "2026-11-02T15:00:00.000Z")]);
        let base = base_of(&base_data);
        let out = merge_ledger(&local, Some(&base_data), &base, "2026-11-03T00:00:00.000Z").unwrap();
        assert!(out.conflicts.is_empty());
        assert_eq!(out.merged.transactions[0].note, "本机改了");
    }

    #[test]
    fn both_changed_keeps_two_copies_and_conflict() {
        let (_g, _c) = temp_db();
        let base_data = ledger_with_tx(vec![tx("t1", "旧", "2026-11-02T14:00:00.000Z")]);
        let local = ledger_with_tx(vec![tx("t1", "本机改", "2026-11-02T15:00:00.000Z")]);
        let remote = ledger_with_tx(vec![tx("t1", "云端改", "2026-11-02T16:00:00.000Z")]);
        let base = base_of(&base_data);
        let out = merge_ledger(&local, Some(&remote), &base, "2026-11-03T00:00:00.000Z").unwrap();
        assert_eq!(out.merged.transactions.len(), 2);
        assert_eq!(out.conflicts.len(), 1);
        assert!(out.conflicts[0].duplicate_id.is_some());
        // 两台设备交换本地/云端，合并结果必须一致（确定性）
        let out2 = merge_ledger(&remote, Some(&local), &base, "2026-11-03T00:00:00.000Z").unwrap();
        let mut a: Vec<_> = out.merged.transactions.iter().map(|t| (t.id.clone(), t.note.clone())).collect();
        let mut b: Vec<_> = out2.merged.transactions.iter().map(|t| (t.id.clone(), t.note.clone())).collect();
        a.sort(); b.sort();
        assert_eq!(a, b);
    }

    #[test]
    fn delete_vs_edit_keeps_active_version() {
        let (_g, _c) = temp_db();
        let base_data = ledger_with_tx(vec![tx("t1", "旧", "2026-11-02T14:00:00.000Z")]);
        let mut local_tx = tx("t1", "旧", "2026-11-02T15:00:00.000Z");
        local_tx.deleted_at = Some("2026-11-02T15:00:00.000Z".into());
        let local = ledger_with_tx(vec![local_tx]);
        let remote = ledger_with_tx(vec![tx("t1", "云端改", "2026-11-02T16:00:00.000Z")]);
        let base = base_of(&base_data);
        let out = merge_ledger(&local, Some(&remote), &base, "2026-11-03T00:00:00.000Z").unwrap();
        assert_eq!(out.merged.transactions.len(), 1);
        assert_eq!(out.merged.transactions[0].note, "云端改");
        assert_eq!(out.conflicts.len(), 1);
    }

    #[test]
    fn budget_conflict_keeps_newer_and_notes_conflict() {
        let (_g, _c) = temp_db();
        let local = ledger_with_budget(Budget { month: "2026-11".into(), total_cents: 100000, updated_at: "2026-11-02T15:00:00.000Z".into() });
        let remote = ledger_with_budget(Budget { month: "2026-11".into(), total_cents: 200000, updated_at: "2026-11-02T16:00:00.000Z".into() });
        let out = merge_ledger(&local, Some(&remote), &BaseMap::new(), "2026-11-03T00:00:00.000Z").unwrap();
        assert_eq!(out.merged.budgets[0].total_cents, 200000);
        assert_eq!(out.conflicts.len(), 1);
        assert!(out.conflicts[0].duplicate_id.is_none());
    }

    #[test]
    fn fresh_device_seed_defers_to_customized_remote_without_conflict() {
        let (_g, _c) = temp_db();
        // 新装 Windows：默认账户还是初始状态；安卓已把同一个默认账户改名并停用
        let local = LedgerData { accounts: vec![fixture_account()], categories: vec![], transactions: vec![], budgets: vec![] };
        let mut changed = fixture_account();
        changed.name = "微信零钱".into();
        changed.archived = true;
        changed.updated_at = "2026-12-23T02:00:00.000Z".into();
        let remote = LedgerData { accounts: vec![changed], categories: vec![], transactions: vec![], budgets: vec![] };

        let out = merge_ledger(&local, Some(&remote), &BaseMap::new(), "2026-12-23T03:00:00.000Z").unwrap();
        assert!(out.conflicts.is_empty(), "未改动的默认账户不应产生冲突");
        assert_eq!(out.merged.accounts.len(), 1);
        assert_eq!(out.merged.accounts[0].name, "微信零钱");
        assert!(out.merged.accounts[0].archived);

        // 反向同样成立：本机改过的账户遇到另一端未改动的默认项，保留本机修改
        let out2 = merge_ledger(&remote, Some(&local), &BaseMap::new(), "2026-12-23T03:00:00.000Z").unwrap();
        assert!(out2.conflicts.is_empty());
        assert_eq!(out2.merged.accounts.len(), 1);
        assert_eq!(out2.merged.accounts[0].name, "微信零钱");
    }

    #[test]
    fn both_untouched_seed_with_different_timestamps_merge_to_one() {
        let (_g, _c) = temp_db();
        // 旧测试库默认项（旧时间戳）和新装安卓默认项（新时间戳）首次同步不应生成副本
        let local = LedgerData { accounts: vec![fixture_account()], categories: vec![], transactions: vec![], budgets: vec![] };
        let mut legacy = fixture_account();
        legacy.updated_at = LEGACY_SEED_TIME.into();
        let remote = LedgerData { accounts: vec![legacy], categories: vec![], transactions: vec![], budgets: vec![] };
        let out = merge_ledger(&local, Some(&remote), &BaseMap::new(), "2026-12-23T03:00:00.000Z").unwrap();
        assert!(out.conflicts.is_empty());
        assert_eq!(out.merged.accounts.len(), 1);
        assert_eq!(out.merged.accounts[0].updated_at, db::SEED_TIME);

        let out2 = merge_ledger(&remote, Some(&local), &BaseMap::new(), "2026-12-23T03:00:00.000Z").unwrap();
        assert!(out2.conflicts.is_empty());
        assert_eq!(out2.merged.accounts.len(), 1);
        assert_eq!(out2.merged.accounts[0].updated_at, db::SEED_TIME);
    }

    #[test]
    fn first_sync_both_customized_still_keeps_two_copies() {
        let (_g, _c) = temp_db();
        let mut local_acc = fixture_account();
        local_acc.name = "本机支付宝".into();
        local_acc.updated_at = "2026-12-23T01:00:00.000Z".into();
        let mut remote_acc = fixture_account();
        remote_acc.name = "云端支付宝".into();
        remote_acc.updated_at = "2026-12-23T02:00:00.000Z".into();
        let local = LedgerData { accounts: vec![local_acc], categories: vec![], transactions: vec![], budgets: vec![] };
        let remote = LedgerData { accounts: vec![remote_acc], categories: vec![], transactions: vec![], budgets: vec![] };
        let out = merge_ledger(&local, Some(&remote), &BaseMap::new(), "2026-12-23T03:00:00.000Z").unwrap();
        assert_eq!(out.merged.accounts.len(), 2);
        assert_eq!(out.conflicts.len(), 1);
        assert!(out.merged.accounts.iter().any(|a| a.name == "云端支付宝"));
        assert!(out.merged.accounts.iter().any(|a| a.name.contains("冲突副本")));
    }

    #[test]
    fn url_normalize_and_remote_path() {
        assert_eq!(normalize_base(" https://dav.jianguoyun.com/dav/ ").unwrap(), "https://dav.jianguoyun.com/dav");
        assert_eq!(remote_url("https://dav.jianguoyun.com/dav/", false).unwrap(), "https://dav.jianguoyun.com/dav/简账/sync.jce");
        assert!(normalize_base("dav.jianguoyun.com").is_err());
    }

    #[test]
    fn csv_import_then_sync_does_not_double_existing_remote_records() {
        let (_gr, mut remote_conn) = temp_db();
        let mut remote_data = db::load_ledger_data(&remote_conn).unwrap();
        remote_data.accounts.push(Account {
            id: "remote_acc_wechat".into(), name: "微信".into(), kind: "online".into(), icon: "微".into(),
            color: "#4f8a82".into(), initial_cents: 0, starred: false, archived: false, sort_order: 9,
            created_at: "2026-11-01T00:00:00.000Z".into(), updated_at: "2026-11-01T00:00:00.000Z".into(), deleted_at: None,
        });
        remote_data.categories.push(Category {
            id: "remote_cat_snack".into(), name: "零食".into(), icon: "零".into(), color: "#c98f3f".into(),
            kind: "expense".into(), sort_order: 19, archived: false,
            created_at: "2026-11-01T00:00:00.000Z".into(), updated_at: "2026-11-01T00:00:00.000Z".into(), deleted_at: None,
        });
        let custom_tx = |id: &str, time: &str, cents: i64, note: &str| Transaction {
            id: id.into(), time: time.into(), tx_type: "expense".into(), amount_cents: cents,
            category_id: Some("remote_cat_snack".into()), account_id: "remote_acc_wechat".into(),
            to_account_id: None, note: note.into(), tags: vec!["零食".into()],
            created_at: "2026-11-01T00:00:00.000Z".into(), updated_at: "2026-11-01T00:00:00.000Z".into(), deleted_at: None,
        };
        // 两笔同内容消费（验证按出现次数抵消，而不是只按指纹去重成一条）
        remote_data.transactions.push(custom_tx("remote_tx_1", "2026-11-02 21:42", 1500, "薯片"));
        remote_data.transactions.push(custom_tx("remote_tx_2", "2026-11-02 21:42", 1500, "薯片"));
        remote_data.transactions.push(Transaction {
            id: "remote_tx_3".into(), time: "2026-11-03 09:10".into(), tx_type: "transfer".into(), amount_cents: 5000,
            category_id: None, account_id: "acct_alipay".into(), to_account_id: Some("acct_bank".into()),
            note: "".into(), tags: vec![], created_at: "2026-11-01T00:00:00.000Z".into(),
            updated_at: "2026-11-01T00:00:00.000Z".into(), deleted_at: None,
        });
        db::write_ledger_rows(&remote_conn, &remote_data).unwrap();

        let csv = db::export_csv(&remote_conn).unwrap();
        let (_gl, mut local_conn) = temp_db();
        let summary = db::import_csv(&mut local_conn, &csv, false).unwrap();
        assert_eq!(summary.imported, 3);
        let local_imported = db::load_ledger_data(&local_conn).unwrap();
        assert!(local_imported.transactions.iter().all(|t| t.id.starts_with("imp_")));

        // 空白设备导入 CSV 后与已有账本的云端首次同步：不能被合并成双份
        let out = merge_ledger(&local_imported, Some(&remote_data), &BaseMap::new(), "2026-12-25T00:00:00.000Z").unwrap();
        let active: Vec<_> = out.merged.transactions.iter().filter(|t| t.deleted_at.is_none()).collect();
        assert_eq!(active.len(), 3, "导入副本应与云端原记录抵消，不翻倍");
        assert!(active.iter().all(|t| t.id.starts_with("remote_tx_")), "应保留云端原有记录编号");
        assert!(active.iter().any(|t| t.id == "remote_tx_1" && t.account_id == "remote_acc_wechat"));
        assert_eq!(out.merged.accounts.iter().filter(|a| a.deleted_at.is_none() && a.name == "微信").count(), 1);
        assert_eq!(out.merged.categories.iter().filter(|c| c.deleted_at.is_none() && c.name == "零食").count(), 1);
        assert!(out.merged.accounts.iter().any(|a| a.id == "remote_acc_wechat"));
        assert!(out.merged.categories.iter().any(|c| c.id == "remote_cat_snack"));
        validate_ledger_data(&out.merged).unwrap();
        assert!(out.conflicts.is_empty());
    }

    #[test]
    fn normal_identical_transaction_is_not_swallowed() {
        let (_g, _c) = temp_db();
        let remote = ledger_with_tx(vec![tx("remote_1", "咖啡", "2026-11-02T14:00:00.000Z")]);
        let local = ledger_with_tx(vec![tx("local_1", "咖啡", "2026-11-02T14:00:00.000Z")]);
        let out = merge_ledger(&local, Some(&remote), &BaseMap::new(), "2026-12-25T00:00:00.000Z").unwrap();
        assert_eq!(out.merged.transactions.len(), 2, "普通记账的同内容消费不应被吞掉");
    }

    #[test]
    fn add_tx_then_commit_merged_updates_base() {
        let (_g, mut c) = temp_db();
        tx_add(&c, &TransactionInput { time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 100, category_id: Some("cat_food".into()), account_id: "acct_alipay".into(), to_account_id: None, note: Some("测试".into()), tags: None }).unwrap();
        let local = db::load_ledger_data(&c).unwrap();
        let outcome = merge_ledger(&local, None, &BaseMap::new(), "2026-11-03T00:00:00.000Z").unwrap();
        commit_sync_merged(&mut c, &outcome.merged, &outcome.conflicts, "2026-11-03T00:00:00.000Z").unwrap();
        assert!(load_base(&c).unwrap().len() >= 20);
    }

    #[test]
    fn commit_sync_merged_purges_resolved_conflicts_only() {
        let (_g, mut c) = temp_db();
        c.execute("INSERT INTO sync_conflicts (id,entity,original_id,primary_id,duplicate_id,local_json,remote_json,note,created_at,resolved) VALUES ('old_done','transaction','tx1','tx1',NULL,'{}','{}','旧','2026-11-01T00:00:00.000Z',1)", []).unwrap();
        c.execute("INSERT INTO sync_conflicts (id,entity,original_id,primary_id,duplicate_id,local_json,remote_json,note,created_at,resolved) VALUES ('old_pending','transaction','tx2','tx2',NULL,'{}','{}','未处理','2026-11-01T00:00:00.000Z',0)", []).unwrap();
        let local = db::load_ledger_data(&c).unwrap();
        let outcome = merge_ledger(&local, None, &BaseMap::new(), "2026-11-03T00:00:00.000Z").unwrap();
        commit_sync_merged(&mut c, &outcome.merged, &outcome.conflicts, "2026-11-03T00:00:00.000Z").unwrap();
        let done: i64 = c.query_row("SELECT COUNT(*) FROM sync_conflicts WHERE resolved=1", [], |r| r.get(0)).unwrap();
        assert_eq!(done, 0, "落库后不应残留已处理冲突");
        let pending: i64 = c.query_row("SELECT COUNT(*) FROM sync_conflicts WHERE id='old_pending'", [], |r| r.get(0)).unwrap();
        assert_eq!(pending, 1, "未处理的旧冲突必须保留");
    }

    #[test]
    fn manual_backup_rotates_and_keeps_unrelated_files() {
        let dir = std::env::temp_dir().join(format!("jiancai_bak_test_{}", uuid::Uuid::new_v4()));
        let backups = auto_backup_dir(&dir);
        fs::create_dir_all(&backups).unwrap();
        for i in 1..=25 {
            fs::write(backups.join(format!("manual_{i:013}.jcbak")), b"old").unwrap();
        }
        fs::write(backups.join("manual_keep.txt"), b"x").unwrap();
        fs::write(backups.join("auto_0000000000001.jcbak"), b"x").unwrap();
        let payload = serde_json::json!({"app":"jiancai","format_version":1});
        let path = write_encrypted_backup(&dir, "manual", &payload, "test-pass-123").unwrap();
        assert!(path.exists());
        let mut manual: Vec<String> = fs::read_dir(&backups).unwrap().filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.starts_with("manual_") && n.ends_with(".jcbak")).collect();
        manual.sort();
        assert_eq!(manual.len(), 20, "manual_* 应只保留最近 20 份：{manual:?}");
        assert!(!manual.contains(&"manual_0000000000001.jcbak".to_string()));
        assert!(!manual.contains(&"manual_0000000000006.jcbak".to_string()));
        assert!(manual.contains(&"manual_0000000000007.jcbak".to_string()));
        assert!(manual.contains(&path.file_name().unwrap().to_string_lossy().to_string()));
        assert!(backups.join("manual_keep.txt").exists(), "非 .jcbak 文件不能被误删");
        assert!(backups.join("auto_0000000000001.jcbak").exists(), "自动备份不能被 manual 轮转误删");
        let _ = fs::remove_dir_all(&dir);
    }
}