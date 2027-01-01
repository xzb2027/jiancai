// 简账 SQLite 账本核心：建库、默认数据、增删改、统计、CSV 导入导出、备份恢复。
// 所有金额为整数「分」；流水时间 YYYY-MM-DD HH:mm；同步与删除使用软删除（deleted_at）。
// 浮点边界：Rust 侧金额全程整数运算（解析/汇总/存储都不经过 f64）；只有前端图表的求和、
// 百分比与外币彩蛋换算走 JavaScript IEEE-754 双精度浮点，属于显示层近似——整数分累计
// 超过 2^53 才会丢精度（约 90 万亿元，正常账本远达不到），写回账本/同步的金额始终是整数分。

use crate::model::*;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

pub const VERSION: &str = "2027.1.2";
pub const SEED_TIME: &str = "2026-12-20T00:00:00.000Z";

// ---------- 通用小工具 ----------

/// 稳定哈希（FNV-1a 64 位），用于生成导入分类/账户的确定性 id 与冲突副本 id，跨设备一致。
pub fn fnv1a_hex(s: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

pub fn now_iso(conn: &Connection) -> String {
    conn.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| r.get(0))
        .unwrap_or_else(|_| "2027-01-01T00:00:00.000Z".to_string())
}

pub fn validate_month(month: &str) -> Result<(), String> {
    let b = month.as_bytes();
    if b.len() != 7 || b[4] != b'-' || !b[..4].iter().all(|c| c.is_ascii_digit())
        || !b[5..].iter().all(|c| c.is_ascii_digit())
    {
        return Err("月份格式应为 YYYY-MM".into());
    }
    let m: u32 = month[5..7].parse().unwrap_or(0);
    if !(1..=12).contains(&m) {
        return Err("月份超出范围".into());
    }
    Ok(())
}

pub fn validate_time(t: &str) -> Result<(), String> {
    let b = t.as_bytes();
    if b.len() != 16 || b[4] != b'-' || b[7] != b'-' || b[10] != b' ' || b[13] != b':' {
        return Err("时间格式应为 YYYY-MM-DD HH:mm".into());
    }
    if !b.iter().enumerate().all(|(i, c)| [4, 7, 10, 13].contains(&i) || c.is_ascii_digit()) {
        return Err("时间格式应为 YYYY-MM-DD HH:mm".into());
    }
    let y: u32 = t[0..4].parse().unwrap_or(0);
    let mo: u32 = t[5..7].parse().unwrap_or(0);
    let d: u32 = t[8..10].parse().unwrap_or(0);
    let h: u32 = t[11..13].parse().unwrap_or(0);
    let mi: u32 = t[14..16].parse().unwrap_or(0);
    if !(1970..=9999).contains(&y) || !(1..=12).contains(&mo) || d < 1
        || h > 23 || mi > 59
    {
        return Err("时间数值超出范围".into());
    }
    // 真实日历校验：按月份天数 + 闰年规则拒绝 2026-02-30 / 2026-04-31 这类不存在的日期
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let max_day = match mo {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => if leap { 29 } else { 28 },
        _ => 0,
    };
    if d > max_day {
        return Err("时间数值超出范围".into());
    }
    Ok(())
}

pub fn validate_amount(cents: i64) -> Result<(), String> {
    if cents <= 0 {
        return Err("金额必须大于 0".into());
    }
    if cents > 99_999_999_999 {
        return Err("金额过大".into());
    }
    Ok(())
}

// ---------- 打开数据库与建表 ----------

pub fn open_db(path: &Path) -> Result<Connection, String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建数据目录失败：{e}"))?;
    }
    let conn = Connection::open(path).map_err(|e| format!("打开账本数据库失败：{e}"))?;
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    let _ = conn.pragma_update(None, "journal_mode", "WAL");
    let _ = conn.pragma_update(None, "synchronous", "NORMAL");
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS accounts (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            kind TEXT NOT NULL,
            icon TEXT NOT NULL,
            color TEXT NOT NULL,
            initial_cents INTEGER NOT NULL DEFAULT 0,
            starred INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS categories (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            icon TEXT NOT NULL,
            color TEXT NOT NULL,
            kind TEXT NOT NULL,
            sort_order INTEGER NOT NULL DEFAULT 0,
            archived INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS transactions (
            id TEXT PRIMARY KEY,
            time TEXT NOT NULL,
            type TEXT NOT NULL,
            amount_cents INTEGER NOT NULL,
            category_id TEXT,
            account_id TEXT NOT NULL,
            to_account_id TEXT,
            note TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS budgets (
            month TEXT PRIMARY KEY,
            total_cents INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sync_conflicts (
            id TEXT PRIMARY KEY,
            entity TEXT NOT NULL,
            original_id TEXT NOT NULL,
            primary_id TEXT NOT NULL,
            duplicate_id TEXT,
            local_json TEXT NOT NULL,
            remote_json TEXT NOT NULL,
            note TEXT NOT NULL,
            created_at TEXT NOT NULL,
            resolved INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS sync_base (
            entity TEXT NOT NULL,
            id TEXT NOT NULL,
            json TEXT NOT NULL,
            hash TEXT NOT NULL,
            PRIMARY KEY (entity, id)
        );
        CREATE INDEX IF NOT EXISTS idx_tx_time ON transactions(time);
        "#,
    )
    .map_err(|e| format!("初始化账本表失败：{e}"))?;
    seed_if_needed(&conn)?;
    Ok(conn)
}

pub fn seed_if_needed(conn: &Connection) -> Result<(), String> {
    let seeded: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key='seeded'", [], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if seeded.is_some() {
        return Ok(());
    }
    insert_default_catalog(conn)?;
    meta_set_raw(conn, "seeded", "1")?;
    meta_set_raw(conn, "schema_version", "1")?;
    meta_set_raw(conn, "ui_theme", "follow")?;
    meta_set_raw(conn, "last_sync_at", "")?;
    Ok(())
}

/// 写入默认账户与分类（首次启动；也用于覆盖导入前重建目录）
pub fn insert_default_catalog(conn: &Connection) -> Result<(), String> {
    let accounts = [
        ("acct_alipay", "支付宝", "online", "支", "#a9782f", 1_i64, 0_i64),
        ("acct_cash", "现金", "cash", "现", "#5c8d6b", 0, 1),
        ("acct_bank", "银行卡", "bank", "卡", "#4f7fa8", 0, 2),
    ];
    for (id, name, kind, icon, color, starred, order) in accounts {
        conn.execute(
            "INSERT OR IGNORE INTO accounts (id,name,kind,icon,color,initial_cents,starred,archived,sort_order,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,0,?,0,?,?,?,NULL)",
            params![id, name, kind, icon, color, starred, order, SEED_TIME, SEED_TIME],
        ).map_err(|e| format!("写入默认账户失败：{e}"))?;
    }
    let cats: [(&str, &str, &str, &str, &str, i64); 17] = [
        ("cat_food", "日常餐饮", "餐", "#c26a4a", "expense", 0),
        ("cat_daily", "日用百货", "日", "#9a7b4f", "expense", 1),
        ("cat_snack", "零食饮料", "零", "#c98f3f", "expense", 2),
        ("cat_study", "工作学习", "学", "#5f7f9a", "expense", 3),
        ("cat_transit", "通讯交通", "行", "#4f8a82", "expense", 4),
        ("cat_prepay", "预付充值", "充", "#8a6f9e", "expense", 5),
        ("cat_wear", "穿戴打理", "穿", "#a45b77", "expense", 6),
        ("cat_social", "人情往来", "情", "#b06a58", "expense", 7),
        ("cat_medical", "医疗保障", "医", "#5c8d6b", "expense", 8),
        ("cat_other", "其他", "杂", "#7d776c", "expense", 9),
        ("cat_living", "生活费用", "活", "#5c8d6b", "income", 0),
        ("cat_award", "奖助学金", "奖", "#b08a3e", "income", 1),
        ("cat_salary", "工资收入", "薪", "#4f7fa8", "income", 2),
        ("cat_labor", "劳务报酬", "劳", "#7b6da8", "income", 3),
        ("cat_reimburse", "报销回款", "报", "#4f8a82", "income", 4),
        ("cat_invest", "投资收益", "利", "#a5763a", "income", 5),
        ("cat_other_income", "其他收入", "其", "#7d776c", "income", 6),
    ];
    for (id, name, icon, color, kind, order) in cats {
        conn.execute(
            "INSERT OR IGNORE INTO categories (id,name,icon,color,kind,sort_order,archived,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,0,?,?,NULL)",
            params![id, name, icon, color, kind, order, SEED_TIME, SEED_TIME],
        ).map_err(|e| format!("写入默认分类失败：{e}"))?;
    }
    Ok(())
}

pub fn meta_set_raw(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    ).map_err(|e| format!("写入设置失败：{e}"))?;
    Ok(())
}

/// 把主题值统一成当前版本使用的 8 个选项；旧版的 light / dark 自动兼容成 white / black。
pub fn normalize_theme_value(value: &str) -> Option<&'static str> {
    match value {
        "follow" => Some("follow"),
        "white" | "light" => Some("white"),
        "yellow" => Some("yellow"),
        "green" => Some("green"),
        "chinared" => Some("chinared"),
        "purple" => Some("purple"),
        "black" | "dark" => Some("black"),
        "inkgreen" => Some("inkgreen"),
        _ => None,
    }
}

pub fn meta_set(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
    match key {
        "ui_theme" => {
            let theme = normalize_theme_value(value)
                .ok_or_else(|| "主题只能是 follow / white / yellow / green / chinared / purple / black / inkingreen".to_string())?;
            return meta_set_raw(conn, "ui_theme", theme);
        }
        "webdav_url" => {
            if value.len() > 300 { return Err("WebDAV 地址过长".into()); }
        }
        "webdav_user" => {
            if value.len() > 120 { return Err("账号内容过长".into()); }
        }
        _ => return Err("该设置项不允许修改".into()),
    }
    meta_set_raw(conn, key, value)
}

pub fn load_meta(conn: &Connection) -> Result<BTreeMap<String, String>, String> {
    let mut map = BTreeMap::new();
    let mut stmt = conn.prepare("SELECT key,value FROM meta").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        if k != "seeded" && k != "schema_version" {
            map.insert(k, v);
        }
    }
    Ok(map)
}

// ---------- 行读取 ----------

fn map_account(r: &rusqlite::Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account {
        id: r.get(0)?,
        name: r.get(1)?,
        kind: r.get(2)?,
        icon: r.get(3)?,
        color: r.get(4)?,
        initial_cents: r.get(5)?,
        starred: r.get::<_, i64>(6)? != 0,
        archived: r.get::<_, i64>(7)? != 0,
        sort_order: r.get(8)?,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        deleted_at: r.get(11)?,
    })
}

fn map_category(r: &rusqlite::Row<'_>) -> rusqlite::Result<Category> {
    Ok(Category {
        id: r.get(0)?,
        name: r.get(1)?,
        icon: r.get(2)?,
        color: r.get(3)?,
        kind: r.get(4)?,
        sort_order: r.get(5)?,
        archived: r.get::<_, i64>(6)? != 0,
        created_at: r.get(7)?,
        updated_at: r.get(8)?,
        deleted_at: r.get(9)?,
    })
}

fn map_tx(r: &rusqlite::Row<'_>) -> rusqlite::Result<Transaction> {
    let tags_json: String = r.get(8)?;
    let tags: Vec<String> = serde_json::from_str(&tags_json).unwrap_or_default();
    Ok(Transaction {
        id: r.get(0)?,
        time: r.get(1)?,
        tx_type: r.get(2)?,
        amount_cents: r.get(3)?,
        category_id: r.get(4)?,
        account_id: r.get(5)?,
        to_account_id: r.get(6)?,
        note: r.get(7)?,
        tags,
        created_at: r.get(9)?,
        updated_at: r.get(10)?,
        deleted_at: r.get(11)?,
    })
}

const ACC_COLS: &str = "id,name,kind,icon,color,initial_cents,starred,archived,sort_order,created_at,updated_at,deleted_at";
const CAT_COLS: &str = "id,name,icon,color,kind,sort_order,archived,created_at,updated_at,deleted_at";
const TX_COLS: &str = "id,time,type,amount_cents,category_id,account_id,to_account_id,note,tags_json,created_at,updated_at,deleted_at";

pub fn load_ledger_data(conn: &Connection) -> Result<LedgerData, String> {
    let accounts = {
        let mut stmt = conn.prepare(&format!("SELECT {ACC_COLS} FROM accounts ORDER BY sort_order,id")).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_account).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    let categories = {
        let mut stmt = conn.prepare(&format!("SELECT {CAT_COLS} FROM categories ORDER BY kind,sort_order,id")).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_category).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    let transactions = {
        let mut stmt = conn.prepare(&format!("SELECT {TX_COLS} FROM transactions ORDER BY time,id")).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_tx).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    let budgets = {
        let mut stmt = conn.prepare("SELECT month,total_cents,updated_at FROM budgets ORDER BY month").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok(Budget { month: r.get(0)?, total_cents: r.get(1)?, updated_at: r.get(2)? })).map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?
    };
    Ok(LedgerData { accounts, categories, transactions, budgets })
}

pub fn load_conflicts(conn: &Connection) -> Result<Vec<ConflictView>, String> {
    let mut stmt = conn.prepare(
        "SELECT id,entity,original_id,primary_id,duplicate_id,local_json,remote_json,note,created_at,resolved
         FROM sync_conflicts WHERE resolved=0 ORDER BY created_at DESC,id",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        Ok(ConflictView {
            id: r.get(0)?,
            entity: r.get(1)?,
            original_id: r.get(2)?,
            primary_id: r.get(3)?,
            duplicate_id: r.get(4)?,
            local_json: r.get(5)?,
            remote_json: r.get(6)?,
            note: r.get(7)?,
            created_at: r.get(8)?,
            resolved: r.get::<_, i64>(9)? != 0,
        })
    }).map_err(|e| e.to_string())?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
}

pub fn snapshot(conn: &Connection) -> Result<UiSnapshot, String> {
    let d = load_ledger_data(conn)?;
    Ok(UiSnapshot {
        accounts: d.accounts,
        categories: d.categories,
        transactions: d.transactions,
        budgets: d.budgets,
        conflicts: load_conflicts(conn)?,
        meta: load_meta(conn)?,
    })
}

// ---------- 流水写操作 ----------

fn get_active_account(conn: &Connection, id: &str) -> Result<Account, String> {
    conn.query_row(
        &format!("SELECT {ACC_COLS} FROM accounts WHERE id=? AND deleted_at IS NULL"),
        params![id], map_account,
    ).optional().map_err(|e| e.to_string())?.ok_or_else(|| "账户不存在或已删除".to_string())
}

fn get_active_category(conn: &Connection, id: &str) -> Result<Category, String> {
    conn.query_row(
        &format!("SELECT {CAT_COLS} FROM categories WHERE id=? AND deleted_at IS NULL"),
        params![id], map_category,
    ).optional().map_err(|e| e.to_string())?.ok_or_else(|| "分类不存在或已删除".to_string())
}

fn validate_tx_input(conn: &Connection, input: &TransactionInput) -> Result<(), String> {
    validate_time(&input.time)?;
    validate_amount(input.amount_cents)?;
    if !["expense", "income", "transfer"].contains(&input.tx_type.as_str()) {
        return Err("流水类型只能是支出、收入或转账".into());
    }
    let acc = get_active_account(conn, &input.account_id)?;
    if acc.archived { return Err("所选账户已停用".into()); }
    if input.tx_type == "transfer" {
        let to_id = input.to_account_id.as_deref().unwrap_or("");
        if to_id.is_empty() { return Err("转账必须选择转入账户".into()); }
        if to_id == input.account_id { return Err("转出与转入不能是同一个账户".into()); }
        let to = get_active_account(conn, to_id)?;
        if to.archived { return Err("转入账户已停用".into()); }
    } else {
        let cid = input.category_id.as_deref().unwrap_or("");
        if cid.is_empty() { return Err("请选择分类".into()); }
        let cat = get_active_category(conn, cid)?;
        if cat.kind != input.tx_type { return Err("分类与收支类型不匹配".into()); }
        if cat.archived { return Err("所选分类已停用".into()); }
    }
    if input.note.as_deref().unwrap_or("").chars().count() > 100 {
        return Err("备注最多 100 字".into());
    }
    Ok(())
}

pub fn tx_add(conn: &Connection, input: &TransactionInput) -> Result<UiSnapshot, String> {
    validate_tx_input(conn, input)?;
    let now = now_iso(conn);
    let id = uuid::Uuid::new_v4().to_string();
    let category_id = if input.tx_type == "transfer" { None } else { input.category_id.clone() };
    let to_account_id = if input.tx_type == "transfer" { input.to_account_id.clone() } else { None };
    conn.execute(
        "INSERT INTO transactions (id,time,type,amount_cents,category_id,account_id,to_account_id,note,tags_json,created_at,updated_at,deleted_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)",
        params![
            id, input.time.trim(), input.tx_type, input.amount_cents, category_id, input.account_id,
            to_account_id, input.note.as_deref().unwrap_or("").trim(),
            serde_json::to_string(&input.tags.clone().unwrap_or_default()).unwrap_or_else(|_| "[]".into()),
            now, now
        ],
    ).map_err(|e| format!("保存流水失败：{e}"))?;
    snapshot(conn)
}

pub fn tx_update(conn: &Connection, id: &str, input: &TransactionInput) -> Result<UiSnapshot, String> {
    let exists: Option<String> = conn.query_row(
        "SELECT id FROM transactions WHERE id=? AND deleted_at IS NULL", params![id], |r| r.get(0),
    ).optional().map_err(|e| e.to_string())?;
    if exists.is_none() { return Err("流水不存在或已删除".into()); }
    validate_tx_input(conn, input)?;
    let now = now_iso(conn);
    let category_id = if input.tx_type == "transfer" { None } else { input.category_id.clone() };
    let to_account_id = if input.tx_type == "transfer" { input.to_account_id.clone() } else { None };
    conn.execute(
        "UPDATE transactions SET time=?,type=?,amount_cents=?,category_id=?,account_id=?,to_account_id=?,note=?,tags_json=?,updated_at=? WHERE id=?",
        params![
            input.time.trim(), input.tx_type, input.amount_cents, category_id, input.account_id,
            to_account_id, input.note.as_deref().unwrap_or("").trim(),
            serde_json::to_string(&input.tags.clone().unwrap_or_default()).unwrap_or_else(|_| "[]".into()),
            now, id
        ],
    ).map_err(|e| format!("修改流水失败：{e}"))?;
    snapshot(conn)
}

pub fn tx_delete(conn: &Connection, id: &str) -> Result<UiSnapshot, String> {
    let now = now_iso(conn);
    let n = conn.execute(
        "UPDATE transactions SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL",
        params![now, now, id],
    ).map_err(|e| format!("删除流水失败：{e}"))?;
    if n == 0 { return Err("流水不存在或已删除".into()); }
    snapshot(conn)
}

// ---------- 账户 / 分类 ----------

fn palette_for(seed: &str) -> &'static str {
    const COLORS: [&str; 8] = ["#a9782f", "#5c8d6b", "#4f7fa8", "#8a6f9e", "#b06a58", "#4f8a82", "#a45b77", "#7d776c"];
    let idx = (fnv1a_hex(seed).as_bytes()[0] as usize) % COLORS.len();
    COLORS[idx]
}

fn kind_color(kind: &str) -> &'static str {
    match kind {
        "cash" => "#5c8d6b",
        "bank" => "#4f7fa8",
        _ => "#a9782f",
    }
}

pub fn account_save(conn: &Connection, input: &AccountInput) -> Result<UiSnapshot, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() { return Err("请输入账户名称".into()); }
    if name.chars().count() > 30 { return Err("账户名称最多 30 字".into()); }
    if !["cash", "online", "bank"].contains(&input.kind.as_str()) {
        return Err("账户类型只能是现金、网络账户或银行卡".into());
    }
    if input.initial_cents.abs() > 99_999_999_999 {
        return Err("期初金额过大".into());
    }
    let now = now_iso(conn);
    let icon = input.icon.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| name.chars().next().unwrap_or('账').to_string());
    let icon = icon.chars().take(2).collect::<String>();
    let color = input.color.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| kind_color(&input.kind).to_string());

    if let Some(id) = input.id.as_deref().filter(|s| !s.is_empty()) {
        let existing = get_active_account(conn, id)?;
        let dup: Option<String> = conn.query_row(
            "SELECT id FROM accounts WHERE name=? AND id<>? AND deleted_at IS NULL",
            params![name, id], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if dup.is_some() { return Err("已有同名账户".into()); }
        let starred = input.starred.unwrap_or(existing.starred);
        let archived = input.archived.unwrap_or(existing.archived);
        let sort_order = input.sort_order.unwrap_or(existing.sort_order);
        conn.execute(
            "UPDATE accounts SET name=?,kind=?,icon=?,color=?,initial_cents=?,starred=?,archived=?,sort_order=?,updated_at=? WHERE id=?",
            params![name, input.kind, icon, color, input.initial_cents, starred, archived, sort_order, now, id],
        ).map_err(|e| format!("保存账户失败：{e}"))?;
    } else {
        let dup: Option<String> = conn.query_row(
            "SELECT id FROM accounts WHERE name=? AND deleted_at IS NULL",
            params![name], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if dup.is_some() { return Err("已有同名账户".into()); }
        let max_order: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order),-1) FROM accounts", [], |r| r.get(0)).unwrap_or(-1);
        let sort_order = input.sort_order.unwrap_or(max_order + 1);
        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO accounts (id,name,kind,icon,color,initial_cents,starred,archived,sort_order,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)",
            params![id, name, input.kind, icon, color, input.initial_cents, input.starred.unwrap_or(false), input.archived.unwrap_or(false), sort_order, now, now],
        ).map_err(|e| format!("新建账户失败：{e}"))?;
    }
    snapshot(conn)
}

pub fn account_archive(conn: &Connection, id: &str, archived: bool) -> Result<UiSnapshot, String> {
    let _ = get_active_account(conn, id)?;
    if archived {
        let other: Option<String> = conn.query_row(
            "SELECT id FROM accounts WHERE id<>? AND deleted_at IS NULL AND archived=0 LIMIT 1",
            params![id], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if other.is_none() { return Err("至少保留一个可用账户".into()); }
    }
    let now = now_iso(conn);
    conn.execute("UPDATE accounts SET archived=?,updated_at=? WHERE id=?", params![archived, now, id])
        .map_err(|e| format!("修改账户状态失败：{e}"))?;
    snapshot(conn)
}

pub fn category_save(conn: &Connection, input: &CategoryInput) -> Result<UiSnapshot, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() { return Err("请输入分类名称".into()); }
    if name.chars().count() > 20 { return Err("分类名称最多 20 字".into()); }
    if !["expense", "income"].contains(&input.kind.as_str()) {
        return Err("分类类型只能是支出或收入".into());
    }
    let now = now_iso(conn);
    let icon = input.icon.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| name.chars().next().unwrap_or('类').to_string());
    let icon = icon.chars().take(2).collect::<String>();
    let color = input.color.clone().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| palette_for(&name).to_string());

    if let Some(id) = input.id.as_deref().filter(|s| !s.is_empty()) {
        let existing = get_active_category(conn, id)?;
        let dup: Option<String> = conn.query_row(
            "SELECT id FROM categories WHERE kind=? AND name=? AND id<>? AND deleted_at IS NULL",
            params![input.kind, name, id], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if dup.is_some() { return Err("同类型下已有同名分类".into()); }
        let archived = input.archived.unwrap_or(existing.archived);
        let sort_order = input.sort_order.unwrap_or(existing.sort_order);
        conn.execute(
            "UPDATE categories SET name=?,icon=?,color=?,kind=?,sort_order=?,archived=?,updated_at=? WHERE id=?",
            params![name, icon, color, input.kind, sort_order, archived, now, id],
        ).map_err(|e| format!("保存分类失败：{e}"))?;
    } else {
        let dup: Option<String> = conn.query_row(
            "SELECT id FROM categories WHERE kind=? AND name=? AND deleted_at IS NULL",
            params![input.kind, name], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if dup.is_some() { return Err("同类型下已有同名分类".into()); }
        let max_order: i64 = conn.query_row(
            "SELECT COALESCE(MAX(sort_order),-1) FROM categories WHERE kind=?", params![input.kind], |r| r.get(0),
        ).unwrap_or(-1);
        let sort_order = input.sort_order.unwrap_or(max_order + 1);
        let id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO categories (id,name,icon,color,kind,sort_order,archived,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,NULL)",
            params![id, name, icon, color, input.kind, sort_order, input.archived.unwrap_or(false), now, now],
        ).map_err(|e| format!("新建分类失败：{e}"))?;
    }
    snapshot(conn)
}

pub fn category_archive(conn: &Connection, id: &str, archived: bool) -> Result<UiSnapshot, String> {
    let cat = get_active_category(conn, id)?;
    if archived {
        let other: Option<String> = conn.query_row(
            "SELECT id FROM categories WHERE kind=? AND id<>? AND deleted_at IS NULL AND archived=0 LIMIT 1",
            params![cat.kind, id], |r| r.get(0),
        ).optional().map_err(|e| e.to_string())?;
        if other.is_none() { return Err("该类型至少保留一个可用分类".into()); }
    }
    let now = now_iso(conn);
    conn.execute("UPDATE categories SET archived=?,updated_at=? WHERE id=?", params![archived, now, id])
        .map_err(|e| format!("修改分类状态失败：{e}"))?;
    snapshot(conn)
}

pub fn budget_set(conn: &Connection, month: &str, total_cents: i64) -> Result<UiSnapshot, String> {
    validate_month(month)?;
    if total_cents < 0 { return Err("预算不能为负数".into()); }
    if total_cents > 99_999_999_999 { return Err("预算金额过大".into()); }
    let now = now_iso(conn);
    conn.execute(
        "INSERT INTO budgets(month,total_cents,updated_at) VALUES(?,?,?)
         ON CONFLICT(month) DO UPDATE SET total_cents=excluded.total_cents, updated_at=excluded.updated_at",
        params![month, total_cents, now],
    ).map_err(|e| format!("保存预算失败：{e}"))?;
    snapshot(conn)
}

// ---------- 统计查询（给前端快照也能直接算；Rust 测试与导入校验用） ----------

pub fn account_balance(conn: &Connection, account_id: &str) -> Result<i64, String> {
    let initial: i64 = conn.query_row(
        "SELECT initial_cents FROM accounts WHERE id=? AND deleted_at IS NULL",
        params![account_id], |r| r.get(0),
    ).optional().map_err(|e| e.to_string())?.unwrap_or(0);
    let mut bal = initial;
    let mut stmt = conn.prepare(
        "SELECT type, amount_cents, account_id, to_account_id FROM transactions WHERE deleted_at IS NULL"
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, Option<String>>(3)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (ty, amt, from, to) = row.map_err(|e| e.to_string())?;
        match ty.as_str() {
            "income" if from == account_id => bal += amt,
            "expense" if from == account_id => bal -= amt,
            "transfer" => {
                if from == account_id { bal -= amt; }
                if to.as_deref() == Some(account_id) { bal += amt; }
            }
            _ => {}
        }
    }
    Ok(bal)
}

// ---------- CSV 解析与导出 ----------

pub fn parse_csv(text: &str) -> Result<Vec<Vec<String>>, String> {
    let s = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if in_quotes {
            if c == '"' {
                if chars.peek() == Some(&'"') { chars.next(); field.push('"'); }
                else { in_quotes = false; }
            } else { field.push(c); }
        } else {
            match c {
                '"' if field.is_empty() => in_quotes = true,
                ',' => { row.push(field.trim().to_string()); field.clear(); }
                '\r' => {}
                '\n' => {
                    row.push(field.trim().to_string()); field.clear();
                    if row.iter().any(|x| !x.is_empty()) { rows.push(std::mem::take(&mut row)); } else { row.clear(); }
                }
                _ => field.push(c),
            }
        }
    }
    if in_quotes { return Err("CSV 格式错误：引号没有闭合".into()); }
    if !field.is_empty() || !row.is_empty() {
        row.push(field.trim().to_string());
        if row.iter().any(|x| !x.is_empty()) { rows.push(row); }
    }
    Ok(rows)
}

/// 把「元」字符串转成整数分；最多两位小数，允许前导负号（仅余额变更/期初允许）。
pub fn parse_yuan_to_cents(raw: &str, allow_negative: bool) -> Result<i64, String> {
    let mut s = raw.trim().replace([',', '，', '¥', '￥', ' '], "");
    if s.is_empty() { return Err("金额为空".into()); }
    let neg = if let Some(rest) = s.strip_prefix('-') { s = rest.to_string(); true } else { false };
    if s.starts_with('+') { s = s[1..].to_string(); }
    if neg && !allow_negative { return Err("金额不能为负数".into()); }
    let mut parts = s.split('.');
    let int_part = parts.next().unwrap_or("");
    let dec_part = parts.next().unwrap_or("");
    if parts.next().is_some() || int_part.is_empty() || !int_part.chars().all(|c| c.is_ascii_digit())
        || !dec_part.chars().all(|c| c.is_ascii_digit()) || dec_part.len() > 2
    {
        return Err(format!("金额格式不对：{raw}"));
    }
    let yuan: i64 = int_part.parse().map_err(|_| "金额过大".to_string())?;
    if yuan > 999_999_999 { return Err("金额过大".into()); }
    let fen_str = match dec_part.len() {
        0 => "0".to_string(),
        1 => format!("{dec_part}0"),
        _ => dec_part.to_string(),
    };
    let fen: i64 = fen_str.parse().map_err(|_| "金额格式不对".to_string())?;
    let cents = yuan.checked_mul(100).and_then(|v| v.checked_add(fen)).ok_or_else(|| "金额过大".to_string())?;
    Ok(if neg { -cents } else { cents })
}

pub fn cents_to_yuan_str(cents: i64) -> String {
    let neg = cents < 0;
    let n = cents.abs();
    format!("{}{}.{:02}", if neg { "-" } else { "" }, n / 100, n % 100)
}

pub fn normalize_import_time(raw: &str) -> Result<String, String> {
    let mut s = raw.trim().replace('/', "-").replace('T', " ");
    // 去掉秒（如果有）
    if s.len() >= 19 && s.as_bytes()[16] == b':' && s.as_bytes()[13] == b':' {
        s.truncate(16);
    }
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    validate_time(&s)?;
    Ok(s)
}

#[derive(Debug, Serialize)]
pub struct ImportSummary {
    pub total_rows: usize,
    pub imported: usize,
    pub expense_count: usize,
    pub income_count: usize,
    pub transfer_count: usize,
    pub balance_count: usize,
    pub expense_cents: i64,
    pub income_cents: i64,
    pub accounts_created: usize,
    pub categories_created: usize,
    pub ending_balance_cents: i64,
}

fn known_category_style(name: &str, kind: &str) -> Option<(&'static str, &'static str)> {
    let table: &[(&str, &str, &str, &str)] = &[
        ("日常餐饮", "餐", "#c26a4a", "expense"),
        ("日用百货", "日", "#9a7b4f", "expense"),
        ("零食饮料", "零", "#c98f3f", "expense"),
        ("工作学习", "学", "#5f7f9a", "expense"),
        ("通讯交通", "行", "#4f8a82", "expense"),
        ("预付充值", "充", "#8a6f9e", "expense"),
        ("穿戴打理", "穿", "#a45b77", "expense"),
        ("人情往来", "情", "#b06a58", "expense"),
        ("医疗保障", "医", "#5c8d6b", "expense"),
        ("其他", "杂", "#7d776c", "expense"),
        ("生活费用", "活", "#5c8d6b", "income"),
        ("奖助学金", "奖", "#b08a3e", "income"),
        ("工资收入", "薪", "#4f7fa8", "income"),
        ("劳务报酬", "劳", "#7b6da8", "income"),
        ("报销回款", "报", "#4f8a82", "income"),
        ("投资收益", "利", "#a5763a", "income"),
        ("其他收入", "其", "#7d776c", "income"),
    ];
    table.iter().find(|(n, _, _, k)| *n == name && *k == kind).map(|(_, i, c, _)| (*i, *c))
}

fn default_account_kind(name: &str) -> &'static str {
    if name.contains("现金") { "cash" }
    else if name.contains("银行") || name.contains("卡") { "bank" }
    else { "online" }
}

fn ensure_account(conn: &Connection, name: &str, now: &str, created: &mut usize) -> Result<String, String> {
    if let Some(id) = conn.query_row(
        "SELECT id FROM accounts WHERE name=? AND deleted_at IS NULL ORDER BY sort_order,id LIMIT 1",
        params![name], |r| r.get::<_, String>(0),
    ).optional().map_err(|e| e.to_string())? {
        return Ok(id);
    }
    let kind = default_account_kind(name);
    let id = format!("acct_{}", &fnv1a_hex(&format!("acc:{name}"))[..10]);
    let icon = name.chars().next().unwrap_or('账').to_string();
    let color = kind_color(kind);
    let max_order: i64 = conn.query_row("SELECT COALESCE(MAX(sort_order),-1) FROM accounts", [], |r| r.get(0)).unwrap_or(-1);
    conn.execute(
        "INSERT INTO accounts (id,name,kind,icon,color,initial_cents,starred,archived,sort_order,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,0,0,0,?,?,?,NULL)",
        params![id, name, kind, icon, color, max_order + 1, now, now],
    ).map_err(|e| format!("导入创建账户失败：{e}"))?;
    *created += 1;
    Ok(id)
}

fn ensure_category(conn: &Connection, kind: &str, name: &str, now: &str, created: &mut usize) -> Result<String, String> {
    if let Some(id) = conn.query_row(
        "SELECT id FROM categories WHERE kind=? AND name=? AND deleted_at IS NULL ORDER BY sort_order,id LIMIT 1",
        params![kind, name], |r| r.get::<_, String>(0),
    ).optional().map_err(|e| e.to_string())? {
        return Ok(id);
    }
    let (icon, color) = known_category_style(name, kind).map(|(i, c)| (i.to_string(), c.to_string()))
        .unwrap_or_else(|| (name.chars().next().unwrap_or('类').to_string(), palette_for(name).to_string()));
    let id = format!("cat_{}_{}", if kind == "expense" { "e" } else { "i" }, &fnv1a_hex(&format!("{kind}:{name}"))[..8]);
    let max_order: i64 = conn.query_row(
        "SELECT COALESCE(MAX(sort_order),-1) FROM categories WHERE kind=?", params![kind], |r| r.get(0),
    ).unwrap_or(-1);
    conn.execute(
        "INSERT INTO categories (id,name,icon,color,kind,sort_order,archived,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,0,?,?,NULL)",
        params![id, name, icon, color, kind, max_order + 1, now, now],
    ).map_err(|e| format!("导入创建分类失败：{e}"))?;
    *created += 1;
    Ok(id)
}

pub fn import_csv(conn: &mut Connection, text: &str, replace_existing: bool) -> Result<ImportSummary, String> {
    let rows = parse_csv(text)?;
    if rows.len() < 2 { return Err("CSV 里没有可导入的数据行".into()); }
    let header: HashMap<String, usize> = rows[0].iter().enumerate().map(|(i, h)| (h.trim().to_string(), i)).collect();
    for req in ["日期", "类型", "金额", "账户"] {
        if !header.contains_key(req) {
            return Err(format!("CSV 缺少必需列：{req}（需要表头：日期、类型、金额、账户）"));
        }
    }
    let col = |row: &[String], name: &str| -> String {
        header.get(name).and_then(|&i| row.get(i)).map(|s| s.trim().to_string()).unwrap_or_default()
    };

    // 先完整解析校验，再改数据库，避免导到一半失败留下半截数据。
    #[derive(Debug)]
    enum RowAction {
        Tx { time: String, ty: String, cents: i64, cat: String, acc: String, to_acc: String, note: String, tags: Vec<String> },
        Balance { time: String, cents: i64, acc: String },
    }
    let mut actions: Vec<RowAction> = Vec::new();
    let mut total_rows = 0usize;
    for (idx, row) in rows.iter().enumerate().skip(1) {
        if row.iter().all(|c| c.trim().is_empty()) { continue; }
        total_rows += 1;
        let line = idx + 1;
        let time = normalize_import_time(&col(row, "日期")).map_err(|e| format!("第 {line} 行日期有误：{e}"))?;
        let ty_raw = col(row, "类型");
        let acc = col(row, "账户");
        if acc.is_empty() { return Err(format!("第 {line} 行缺少账户")); }
        let note = col(row, "备注");
        if ty_raw == "余额变更" || ty_raw.eq_ignore_ascii_case("balance") {
            let cents = parse_yuan_to_cents(&col(row, "金额"), true).map_err(|e| format!("第 {line} 行金额有误：{e}"))?;
            actions.push(RowAction::Balance { time, cents, acc });
            continue;
        }
        let ty = match ty_raw.as_str() {
            "支出" | "expense" => "expense",
            "收入" | "income" => "income",
            "转账" | "transfer" => "transfer",
            _ => return Err(format!("第 {line} 行类型无法识别：{ty_raw}")),
        };
        let cents = parse_yuan_to_cents(&col(row, "金额"), false).map_err(|e| format!("第 {line} 行金额有误：{e}"))?;
        validate_amount(cents).map_err(|e| format!("第 {line} 行金额有误：{e}"))?;
        let cat1 = col(row, "一级分类");
        let cat2 = col(row, "二级分类");
        let cat = if ty == "transfer" {
            String::new()
        } else if cat1.is_empty() && cat2.is_empty() {
            "未分类".to_string()
        } else if cat2.is_empty() {
            cat1
        } else if cat1.is_empty() {
            cat2
        } else {
            format!("{cat1}·{cat2}")
        };
        let to_acc = if ty == "transfer" { col(row, "账户2") } else { String::new() };
        if ty == "transfer" {
            if to_acc.is_empty() { return Err(format!("第 {line} 行是转账但缺少「账户2」")); }
            if to_acc == acc { return Err(format!("第 {line} 行转出与转入账户相同")); }
        }
        let tags_raw = col(row, "标签");
        let tags: Vec<String> = tags_raw
            .split(|c: char| [';', '；', ',', '，', '|'].contains(&c))
            .map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
        actions.push(RowAction::Tx { time, ty: ty.to_string(), cents, cat, acc, to_acc, note, tags });
    }

    let now = now_iso(conn);
    let tx = conn.transaction().map_err(|e| format!("开始导入事务失败：{e}"))?;
    if replace_existing {
        tx.execute_batch("DELETE FROM transactions; DELETE FROM accounts; DELETE FROM categories; DELETE FROM budgets; DELETE FROM sync_conflicts; DELETE FROM sync_base;")
            .map_err(|e| format!("清空旧账本失败：{e}"))?;
        insert_default_catalog(&tx)?;
        // 覆盖导入后旧同步基线失效，保留同步配置与主题
    }

    let mut summary = ImportSummary {
        total_rows, imported: 0, expense_count: 0, income_count: 0, transfer_count: 0, balance_count: 0,
        expense_cents: 0, income_cents: 0, accounts_created: 0, categories_created: 0, ending_balance_cents: 0,
    };
    for action in actions {
        match action {
            RowAction::Balance { time: _, cents, acc } => {
                let acc_id = ensure_account(&tx, &acc, &now, &mut summary.accounts_created)?;
                let tx_count: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM transactions WHERE account_id=? AND deleted_at IS NULL",
                    params![acc_id], |r| r.get(0),
                ).unwrap_or(0);
                let cur_initial: i64 = tx.query_row(
                    "SELECT initial_cents FROM accounts WHERE id=?", params![acc_id], |r| r.get(0),
                ).unwrap_or(0);
                // 期初余额语义幂等：仅当该账户还没有流水且期初为 0 时写入余额变更；
                // 其余情况保留既有期初，不再累加——否则同一份 CSV 合并导入两次期初会翻倍。
                let new_initial = if tx_count == 0 && cur_initial == 0 { cents } else { cur_initial };
                tx.execute(
                    "UPDATE accounts SET initial_cents=?,updated_at=? WHERE id=?",
                    params![new_initial, now, acc_id],
                ).map_err(|e| format!("写入期初余额失败：{e}"))?;
                summary.balance_count += 1;
            }
            RowAction::Tx { time, ty, cents, cat, acc, to_acc, note, tags } => {
                let acc_id = ensure_account(&tx, &acc, &now, &mut summary.accounts_created)?;
                let (cat_id, to_id) = if ty == "transfer" {
                    let to_id = ensure_account(&tx, &to_acc, &now, &mut summary.accounts_created)?;
                    (None, Some(to_id))
                } else {
                    let cid = ensure_category(&tx, &ty, &cat, &now, &mut summary.categories_created)?;
                    (Some(cid), None)
                };
                // 导入的流水用 imp_ 前缀，供同步合并识别“CSV 导入副本”并抵消云端已有的同内容记录
                let id = format!("imp_{}", uuid::Uuid::new_v4().simple());
                tx.execute(
                    "INSERT INTO transactions (id,time,type,amount_cents,category_id,account_id,to_account_id,note,tags_json,created_at,updated_at,deleted_at)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)",
                    params![id, time, ty, cents, cat_id, acc_id, to_id, note,
                        serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into()), now, now],
                ).map_err(|e| format!("写入流水失败：{e}"))?;
                summary.imported += 1;
                match ty.as_str() {
                    "expense" => { summary.expense_count += 1; summary.expense_cents += cents; }
                    "income" => { summary.income_count += 1; summary.income_cents += cents; }
                    "transfer" => { summary.transfer_count += 1; }
                    _ => {}
                }
            }
        }
    }

    // 计算全账本净资产（所有未删除账户余额之和）
    let mut stmt = tx.prepare("SELECT id FROM accounts WHERE deleted_at IS NULL").map_err(|e| e.to_string())?;
    let ids: Vec<String> = stmt.query_map([], |r| r.get(0)).map_err(|e| e.to_string())?
        .collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())?;
    drop(stmt);
    let mut net = 0i64;
    for id in ids {
        net += account_balance(&tx, &id)?;
    }
    summary.ending_balance_cents = net;
    tx.commit().map_err(|e| format!("提交导入事务失败：{e}"))?;
    Ok(summary)
}

pub fn export_csv(conn: &Connection) -> Result<String, String> {
    let data = load_ledger_data(conn)?;
    let acc_name: HashMap<&str, &str> = data.accounts.iter().map(|a| (a.id.as_str(), a.name.as_str())).collect();
    let cat_name: HashMap<&str, &str> = data.categories.iter().map(|c| (c.id.as_str(), c.name.as_str())).collect();
    let mut out = String::from("\u{feff}日期,类型,账本,一级分类,二级分类,金额,账户,账户2,备注,标签,手续费,优惠,不计预算,不计收支\r\n");
    let esc = |s: &str| -> String {
        if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else { s.to_string() }
    };
    // 账户期初余额也写进 CSV（类型=余额变更），否则导出的明文账本会漏掉期初，重新导入后余额对不上。
    // 所有未删除账户都写一行（包括期初为 0 的），这样没有流水的账户也不会在 CSV 里消失。
    for a in data.accounts.iter().filter(|a| a.deleted_at.is_none()) {
        let date_part = a.created_at.get(0..10).unwrap_or("2000-01-01");
        let time = format!("{date_part} 00:00");
        let safe_time = if validate_time(&time).is_ok() { time } else { "2000-01-01 00:00".to_string() };
        out.push_str(&format!(
            "{},余额变更,默认账本,,,{},{},,期初余额,,,,\r\n",
            esc(&safe_time), cents_to_yuan_str(a.initial_cents), esc(&a.name)
        ));
    }
    let mut txs: Vec<&Transaction> = data.transactions.iter().filter(|t| t.deleted_at.is_none()).collect();
    txs.sort_by(|a, b| a.time.cmp(&b.time).then(a.id.cmp(&b.id)));
    for t in txs {
        let (type_cn, cat1, cat2, acc2) = match t.tx_type.as_str() {
            "expense" => ("支出", cat_name.get(t.category_id.as_deref().unwrap_or("")).copied().unwrap_or("未分类"), "", ""),
            "income" => ("收入", cat_name.get(t.category_id.as_deref().unwrap_or("")).copied().unwrap_or("未分类"), "", ""),
            "transfer" => ("转账", "", "", acc_name.get(t.to_account_id.as_deref().unwrap_or("")).copied().unwrap_or("")),
            _ => ("支出", "未分类", "", ""),
        };
        let acc = acc_name.get(t.account_id.as_str()).copied().unwrap_or("");
        out.push_str(&format!(
            "{},{},默认账本,{},{},{},{},{},{},{},0,0,,\r\n",
            esc(&t.time), type_cn, esc(cat1), esc(cat2), cents_to_yuan_str(t.amount_cents), esc(acc), esc(acc2), esc(&t.note), esc(&t.tags.join(";"))
        ));
    }
    Ok(out)
}

// ---------- 备份（内层明文载荷；外层由 crypto 加密） ----------

pub fn build_backup_payload(conn: &Connection) -> Result<Value, String> {
    let data = load_ledger_data(conn)?;
    let meta = load_meta(conn)?;
    let theme = meta.get("ui_theme").cloned().unwrap_or_else(|| "follow".into());
    Ok(json!({
        "app": "jiancai",
        "format_version": 1,
        "kind": "backup",
        "exported_at": now_iso(conn),
        "data": {
            "accounts": data.accounts,
            "categories": data.categories,
            "transactions": data.transactions,
            "budgets": data.budgets,
        },
        "preferences": { "ui_theme": theme }
    }))
}

pub fn validate_ledger_data(data: &LedgerData) -> Result<(), String> {
    let mut ids = HashSet::new();
    for a in &data.accounts {
        if a.id.trim().is_empty() || !ids.insert(format!("a:{}", a.id)) { return Err("账户数据中存在空编号或重复编号".into()); }
        if !["cash", "online", "bank"].contains(&a.kind.as_str()) { return Err(format!("账户「{}」类型错误", a.name)); }
        if a.initial_cents.abs() > 99_999_999_999 { return Err("账户期初金额超出范围".into()); }
    }
    let mut cids = HashSet::new();
    for c in &data.categories {
        if c.id.trim().is_empty() || !cids.insert(format!("c:{}", c.id)) { return Err("分类数据中存在空编号或重复编号".into()); }
        if !["expense", "income"].contains(&c.kind.as_str()) { return Err(format!("分类「{}」类型错误", c.name)); }
    }
    let mut tids = HashSet::new();
    for t in &data.transactions {
        if t.id.trim().is_empty() || !tids.insert(t.id.clone()) { return Err("流水数据中存在空编号或重复编号".into()); }
        if !["expense", "income", "transfer"].contains(&t.tx_type.as_str()) { return Err("流水类型错误".into()); }
        validate_amount(t.amount_cents)?;
        validate_time(&t.time).map_err(|e| format!("流水时间错误：{e}"))?;
        if !data.accounts.iter().any(|a| a.id == t.account_id) { return Err(format!("流水引用了不存在的账户：{}", t.account_id)); }
        if matches!(t.tx_type.as_str(), "expense" | "income") {
            if let Some(cid) = t.category_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !cids.contains(&format!("c:{cid}")) {
                    return Err(format!("流水引用了不存在的分类：{cid}"));
                }
            }
        }
        if t.tx_type == "transfer" {
            let to = t.to_account_id.as_deref().unwrap_or("");
            if to.is_empty() || to == t.account_id || !data.accounts.iter().any(|a| a.id == to) {
                return Err("转账流水缺少有效转入账户".into());
            }
        }
    }
    let mut months = HashSet::new();
    for b in &data.budgets {
        validate_month(&b.month)?;
        if b.total_cents < 0 { return Err("预算不能为负数".into()); }
        if !months.insert(b.month.clone()) { return Err("预算月份重复".into()); }
    }
    Ok(())
}

pub fn apply_ledger_data(conn: &mut Connection, data: &LedgerData, clear_base: bool) -> Result<(), String> {
    validate_ledger_data(data)?;
    let tx = conn.transaction().map_err(|e| format!("开始恢复事务失败：{e}"))?;
    write_ledger_rows(&tx, data)?;
    if clear_base {
        tx.execute_batch("DELETE FROM sync_base; DELETE FROM sync_conflicts;").map_err(|e| format!("清空同步状态失败：{e}"))?;
    }
    tx.commit().map_err(|e| format!("提交恢复事务失败：{e}"))?;
    Ok(())
}

/// 在已有事务/连接里整表替换账本数据（调用方自己负责事务与提交）
pub fn write_ledger_rows(conn: &Connection, data: &LedgerData) -> Result<(), String> {
    conn.execute_batch("DELETE FROM transactions; DELETE FROM accounts; DELETE FROM categories; DELETE FROM budgets;")
        .map_err(|e| format!("清空旧数据失败：{e}"))?;
    for a in &data.accounts {
        conn.execute(
            "INSERT INTO accounts (id,name,kind,icon,color,initial_cents,starred,archived,sort_order,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params![a.id, a.name, a.kind, a.icon, a.color, a.initial_cents, a.starred, a.archived, a.sort_order, a.created_at, a.updated_at, a.deleted_at],
        ).map_err(|e| format!("恢复账户失败：{e}"))?;
    }
    for c in &data.categories {
        conn.execute(
            "INSERT INTO categories (id,name,icon,color,kind,sort_order,archived,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            params![c.id, c.name, c.icon, c.color, c.kind, c.sort_order, c.archived, c.created_at, c.updated_at, c.deleted_at],
        ).map_err(|e| format!("恢复分类失败：{e}"))?;
    }
    for t in &data.transactions {
        conn.execute(
            "INSERT INTO transactions (id,time,type,amount_cents,category_id,account_id,to_account_id,note,tags_json,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params![t.id, t.time, t.tx_type, t.amount_cents, t.category_id, t.account_id, t.to_account_id, t.note,
                serde_json::to_string(&t.tags).unwrap_or_else(|_| "[]".into()), t.created_at, t.updated_at, t.deleted_at],
        ).map_err(|e| format!("恢复流水失败：{e}"))?;
    }
    for b in &data.budgets {
        conn.execute("INSERT INTO budgets(month,total_cents,updated_at) VALUES(?,?,?)", params![b.month, b.total_cents, b.updated_at])
            .map_err(|e| format!("恢复预算失败：{e}"))?;
    }
    Ok(())
}

pub fn restore_backup_value(conn: &mut Connection, payload: &Value) -> Result<(), String> {
    if payload.get("app").and_then(|v| v.as_str()) != Some("jiancai") {
        return Err("不是「简账」的备份文件".into());
    }
    if payload.get("format_version").and_then(|v| v.as_u64()) != Some(1) {
        return Err("备份版本不受支持（需要 format_version=1）".into());
    }
    let data_val = payload.get("data").ok_or_else(|| "备份缺少 data 数据块".to_string())?;
    let data: LedgerData = serde_json::from_value(data_val.clone()).map_err(|e| format!("备份数据结构不正确：{e}"))?;
    validate_ledger_data(&data)?;
    apply_ledger_data(conn, &data, true)?;
    if let Some(theme) = payload.pointer("/preferences/ui_theme").and_then(|v| v.as_str()) {
        if let Some(theme) = normalize_theme_value(theme) {
            meta_set_raw(conn, "ui_theme", theme)?;
        }
    }
    meta_set_raw(conn, "last_sync_at", "")?;
    Ok(())
}

// ---------- 同步冲突处理 ----------

fn soft_delete_by_entity(conn: &Connection, entity: &str, id: &str, now: &str) -> Result<(), String> {
    let table = match entity {
        "transaction" => "transactions",
        "account" => "accounts",
        "category" => "categories",
        _ => return Err("这类冲突不支持删除记录".into()),
    };
    let sql = format!("UPDATE {table} SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL");
    conn.execute(&sql, params![now, now, id]).map_err(|e| format!("处理冲突失败：{e}"))?;
    Ok(())
}

pub fn conflict_resolve(conn: &Connection, conflict_id: &str, keep: &str) -> Result<UiSnapshot, String> {
    let row: Option<(String, String, Option<String>, String, String, i64)> = conn.query_row(
        "SELECT entity,primary_id,duplicate_id,local_json,remote_json,resolved FROM sync_conflicts WHERE id=?",
        params![conflict_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
    ).optional().map_err(|e| e.to_string())?;
    let (entity, primary_id, duplicate_id, local_json, remote_json, resolved) = row.ok_or_else(|| "冲突记录不存在".to_string())?;
    if resolved != 0 { return snapshot(conn); }
    let now = now_iso(conn);
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    match keep {
        "both" => {}
        "primary" => {
            if let Some(dup) = duplicate_id.as_deref() {
                soft_delete_by_entity(&tx, &entity, dup, &now)?;
            }
        }
        "duplicate" => {
            let dup = duplicate_id.as_deref().ok_or_else(|| "这条冲突没有第二份副本可选".to_string())?;
            soft_delete_by_entity(&tx, &entity, &primary_id, &now)?;
            let _ = dup;
        }
        "local" | "remote" if entity == "budget" => {
            let js = if keep == "local" { &local_json } else { &remote_json };
            let val: Value = serde_json::from_str(js).map_err(|_| "冲突里的预算数据损坏".to_string())?;
            let b: Budget = serde_json::from_value(val).map_err(|_| "冲突里的预算数据不完整".to_string())?;
            tx.execute(
                "INSERT INTO budgets(month,total_cents,updated_at) VALUES(?,?,?)
                 ON CONFLICT(month) DO UPDATE SET total_cents=excluded.total_cents, updated_at=excluded.updated_at",
                params![primary_id, b.total_cents, now],
            ).map_err(|e| format!("应用预算冲突失败：{e}"))?;
        }
        _ => return Err("不支持的冲突处理方式".into()),
    }
    tx.execute("UPDATE sync_conflicts SET resolved=1 WHERE id=?", params![conflict_id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    snapshot(conn)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE accounts (id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,icon TEXT NOT NULL,color TEXT NOT NULL,initial_cents INTEGER NOT NULL DEFAULT 0,starred INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,sort_order INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
            CREATE TABLE categories (id TEXT PRIMARY KEY,name TEXT NOT NULL,icon TEXT NOT NULL,color TEXT NOT NULL,kind TEXT NOT NULL,sort_order INTEGER NOT NULL DEFAULT 0,archived INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
            CREATE TABLE transactions (id TEXT PRIMARY KEY,time TEXT NOT NULL,type TEXT NOT NULL,amount_cents INTEGER NOT NULL,category_id TEXT,account_id TEXT NOT NULL,to_account_id TEXT,note TEXT NOT NULL DEFAULT '',tags_json TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL,updated_at TEXT NOT NULL,deleted_at TEXT);
            CREATE TABLE budgets (month TEXT PRIMARY KEY,total_cents INTEGER NOT NULL DEFAULT 0,updated_at TEXT NOT NULL);
            CREATE TABLE sync_conflicts (id TEXT PRIMARY KEY,entity TEXT NOT NULL,original_id TEXT NOT NULL,primary_id TEXT NOT NULL,duplicate_id TEXT,local_json TEXT NOT NULL,remote_json TEXT NOT NULL,note TEXT NOT NULL,created_at TEXT NOT NULL,resolved INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE sync_base (entity TEXT NOT NULL,id TEXT NOT NULL,json TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(entity,id));
            "#,
        ).unwrap();
        seed_if_needed(&conn).unwrap();
        conn
    }

    #[test]
    fn theme_meta_accepts_all_presets() {
        let conn = mem();
        for theme in ["follow", "white", "yellow", "green", "chinared", "purple", "black", "inkgreen"] {
            meta_set(&conn, "ui_theme", theme).unwrap();
            let meta = load_meta(&conn).unwrap();
            assert_eq!(meta.get("ui_theme").map(String::as_str), Some(theme));
        }
        meta_set(&conn, "ui_theme", "light").unwrap();
        assert_eq!(load_meta(&conn).unwrap().get("ui_theme").map(String::as_str), Some("white"));
        meta_set(&conn, "ui_theme", "dark").unwrap();
        assert_eq!(load_meta(&conn).unwrap().get("ui_theme").map(String::as_str), Some("black"));
        assert!(meta_set(&conn, "ui_theme", "not-a-theme").is_err());
    }

    #[test]
    fn seed_and_basic_tx() {
        let conn = mem();
        assert_eq!(load_ledger_data(&conn).unwrap().accounts.len(), 3);
        let s = tx_add(&conn, &TransactionInput {
            time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 4390,
            category_id: Some("cat_food".into()), account_id: "acct_alipay".into(),
            to_account_id: None, note: Some("纯牛奶".into()), tags: None,
        }).unwrap();
        assert_eq!(s.transactions.len(), 1);
        assert_eq!(account_balance(&conn, "acct_alipay").unwrap(), -4390);
        assert!(tx_add(&conn, &TransactionInput {
            time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 0,
            category_id: Some("cat_food".into()), account_id: "acct_alipay".into(),
            to_account_id: None, note: None, tags: None,
        }).is_err());
    }

    #[test]
    fn delete_and_transfer_balance() {
        let conn = mem();
        let s = account_save(&conn, &AccountInput { id: Some("acct_alipay".into()), name: "支付宝".into(), kind: "online".into(), icon: None, color: None, initial_cents: 27945, starred: Some(true), archived: None, sort_order: None }).unwrap();
        assert!(s.accounts.iter().any(|a| a.id == "acct_alipay" && a.initial_cents == 27945));
        tx_add(&conn, &TransactionInput { time: "2026-11-04 21:16".into(), tx_type: "income".into(), amount_cents: 100000, category_id: Some("cat_living".into()), account_id: "acct_alipay".into(), to_account_id: None, note: None, tags: None }).unwrap();
        tx_add(&conn, &TransactionInput { time: "2026-11-05 10:00".into(), tx_type: "transfer".into(), amount_cents: 5000, category_id: None, account_id: "acct_alipay".into(), to_account_id: Some("acct_cash".into()), note: None, tags: None }).unwrap();
        assert_eq!(account_balance(&conn, "acct_alipay").unwrap(), 27945 + 100000 - 5000);
        assert_eq!(account_balance(&conn, "acct_cash").unwrap(), 5000);
        let id = load_ledger_data(&conn).unwrap().transactions[0].id.clone();
        tx_delete(&conn, &id).unwrap();
        assert_eq!(account_balance(&conn, "acct_alipay").unwrap(), 27945 - 5000);
    }

    #[test]
    fn legacy_csv_migration_numbers() {
        let csv = "\u{feff}日期,类型,账本,一级分类,二级分类,金额,账户,账户2,备注,标签,手续费,优惠,不计预算,不计收支\r\n\
             2026-11-02 20:07,余额变更,资金监控,,,279.45,支付宝,,,,,,,\r\n\
             2026-11-02 21:42,支出,资金监控,日常餐饮,,43.9,支付宝,,纯牛奶,,,,,\r\n\
             2026-11-04 21:16,收入,资金监控,生活费用,,1000,支付宝,,,,,,,\r\n\
             2026-11-13 08:58,收入,资金监控,劳务报酬,,400,支付宝,,劳务费,,,,,\r\n\
             2026-11-13 09:00,支出,资金监控,工作学习,,35.6,支付宝,,教材,,,,,\r\n";
        let p = std::env::temp_dir().join(format!("jiancai_test_{}.db", uuid::Uuid::new_v4()));
        let mut c = open_db(&p).unwrap();
        let summary = import_csv(&mut c, csv, false).unwrap();
        assert_eq!(summary.total_rows, 5);
        assert_eq!(summary.imported, 4);
        assert_eq!(summary.balance_count, 1);
        assert_eq!(summary.expense_count, 2);
        assert_eq!(summary.income_count, 2);
        assert_eq!(summary.expense_cents, 4390 + 3560);
        assert_eq!(summary.income_cents, 100000 + 40000);
        assert_eq!(account_balance(&c, "acct_alipay").unwrap(), 27945 + 100000 + 40000 - 4390 - 3560);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn legacy_csv_env_file_verify() {
        let Ok(path) = std::env::var("JIANCAI_LEGACY_CSV") else { return; };
        let text = std::fs::read_to_string(&path).expect("读取旧版导出 CSV 失败");
        let p = std::env::temp_dir().join(format!("jiancai_legacy_{}.db", uuid::Uuid::new_v4()));
        let mut c = open_db(&p).unwrap();
        let s = import_csv(&mut c, &text, false).unwrap();
        assert_eq!(s.total_rows, 211);
        assert_eq!(s.imported, 210);
        assert_eq!(s.expense_count, 202);
        assert_eq!(s.income_count, 8);
        assert_eq!(s.balance_count, 1);
        assert_eq!(s.expense_cents, 384_707);
        assert_eq!(s.income_cents, 608_237);
        assert_eq!(s.ending_balance_cents, 251_475);
        let data = load_ledger_data(&c).unwrap();
        let active_tx: Vec<_> = data.transactions.iter().filter(|t| t.deleted_at.is_none()).collect();
        assert_eq!(active_tx.len(), 210);
        let alipay = data.accounts.iter().find(|a| a.name == "支付宝").unwrap();
        assert_eq!(alipay.initial_cents, 27_945);
        assert_eq!(account_balance(&c, &alipay.id).unwrap(), 251_475);
        let exp_cats: HashSet<&str> = active_tx.iter().filter(|t| t.tx_type == "expense").filter_map(|t| t.category_id.as_deref())
            .filter_map(|id| data.categories.iter().find(|c| c.id == id)).map(|c| c.name.as_str()).collect();
        assert_eq!(exp_cats.len(), 9);
        // 再导出一遍并重新导入到新库，金额与笔数不丢
        let exported = export_csv(&c).unwrap();
        let p2 = std::env::temp_dir().join(format!("jiancai_legacy2_{}.db", uuid::Uuid::new_v4()));
        let mut c2 = open_db(&p2).unwrap();
        let s2 = import_csv(&mut c2, &exported, false).unwrap();
        assert_eq!(s2.imported, 210);
        assert_eq!(s2.expense_cents, 384_707);
        assert_eq!(s2.income_cents, 608_237);
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(&p2);
    }

    #[test]
    fn backup_and_restore_roundtrip() {
        let p = std::env::temp_dir().join(format!("jiancai_test_{}.db", uuid::Uuid::new_v4()));
        let mut c = open_db(&p).unwrap();
        tx_add(&c, &TransactionInput { time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 4390, category_id: Some("cat_food".into()), account_id: "acct_alipay".into(), to_account_id: None, note: Some("纯牛奶".into()), tags: None }).unwrap();
        let payload = build_backup_payload(&c).unwrap();
        let text = serde_json::to_string(&payload).unwrap();
        restore_backup_value(&mut c, &serde_json::from_str::<Value>(&text).unwrap()).unwrap();
        assert_eq!(load_ledger_data(&c).unwrap().transactions.len(), 1);
        let exported = export_csv(&c).unwrap();
        assert!(exported.contains("纯牛奶"));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn csv_export_includes_account_initial_balance() {
        let p = std::env::temp_dir().join(format!("jiancai_csv_initial_{}.db", uuid::Uuid::new_v4()));
        let mut c = open_db(&p).unwrap();
        account_save(&c, &AccountInput {
            id: Some("acct_alipay".into()), name: "支付宝".into(), kind: "online".into(),
            icon: None, color: None, initial_cents: 27_945, starred: None, archived: None, sort_order: None,
        }).unwrap();
        tx_add(&c, &TransactionInput {
            time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 4_390,
            category_id: Some("cat_food".into()), account_id: "acct_alipay".into(), to_account_id: None,
            note: Some("纯牛奶".into()), tags: None,
        }).unwrap();
        let exported = export_csv(&c).unwrap();
        assert!(exported.contains("余额变更"));
        assert!(exported.contains("279.45"));
        // 导出的 CSV 重新导入空白库：期初余额、流水和账户余额都要还原
        let p2 = std::env::temp_dir().join(format!("jiancai_csv_initial2_{}.db", uuid::Uuid::new_v4()));
        let mut c2 = open_db(&p2).unwrap();
        let s = import_csv(&mut c2, &exported, false).unwrap();
        assert_eq!(s.imported, 1);
        assert_eq!(s.expense_cents, 4_390);
        let data = load_ledger_data(&c2).unwrap();
        let acc = data.accounts.iter().find(|a| a.name == "支付宝").unwrap();
        assert_eq!(acc.initial_cents, 27_945);
        assert_eq!(account_balance(&c2, &acc.id).unwrap(), 27_945 - 4_390);
        let _ = std::fs::remove_file(&p);
        let _ = std::fs::remove_file(&p2);
    }

    #[test]
    fn repeated_merge_import_keeps_initial_cents() {
        let csv = "\u{feff}日期,类型,账本,一级分类,二级分类,金额,账户,账户2,备注,标签,手续费,优惠,不计预算,不计收支\r\n\
             2026-11-02 20:07,余额变更,资金监控,,,279.45,支付宝,,,,,,,\r\n\
             2026-11-02 21:42,支出,资金监控,日常餐饮,,43.9,支付宝,,纯牛奶,,,,,\r\n";
        let p = std::env::temp_dir().join(format!("jiancai_test_{}.db", uuid::Uuid::new_v4()));
        let mut c = open_db(&p).unwrap();
        let s1 = import_csv(&mut c, csv, false).unwrap();
        assert_eq!(s1.balance_count, 1);
        let initial_after_first = load_ledger_data(&c).unwrap().accounts.iter().find(|a| a.name == "支付宝").unwrap().initial_cents;
        assert_eq!(initial_after_first, 27945);
        // 同一份 CSV 合并导入第二次：流水会重复（合并语义），但期初不能被再次累加
        let s2 = import_csv(&mut c, csv, false).unwrap();
        assert_eq!(s2.balance_count, 1);
        let initial_after_second = load_ledger_data(&c).unwrap().accounts.iter().find(|a| a.name == "支付宝").unwrap().initial_cents;
        assert_eq!(initial_after_second, initial_after_first);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn validate_time_checks_real_calendar() {
        // 非法日历日期一律拒绝
        assert!(validate_time("2026-02-30 10:00").is_err());
        assert!(validate_time("2026-04-31 10:00").is_err());
        assert!(validate_time("2026-02-29 10:00").is_err()); // 平年 2 月
        assert!(validate_time("2100-02-29 10:00").is_err()); // 世纪年但非 400 倍数
        // 合法日期（含闰年 2 月 29）
        assert!(validate_time("2024-02-29 00:00").is_ok());
        assert!(validate_time("2000-02-29 23:59").is_ok());
        assert!(validate_time("2026-12-31 23:59").is_ok());
        // 已有范围校验不回归
        assert!(validate_time("2026-13-01 00:00").is_err());
        assert!(validate_time("2026-01-01 24:00").is_err());
        assert!(validate_time("2026-01-01 00:60").is_err());
        // CSV 导入时错误信息带行号
        let mut c = mem();
        let bad = "\u{feff}日期,类型,账户,金额\r\n2026-02-30 10:00,支出,支付宝,12.00\r\n";
        let err = import_csv(&mut c, bad, false).unwrap_err();
        assert!(err.contains("第 2 行日期有误"), "{err}");
    }

    #[test]
    fn validate_ledger_rejects_unknown_category() {
        let conn = mem();
        tx_add(&conn, &TransactionInput {
            time: "2026-11-02 21:42".into(), tx_type: "expense".into(), amount_cents: 4390,
            category_id: Some("cat_food".into()), account_id: "acct_alipay".into(),
            to_account_id: None, note: None, tags: None,
        }).unwrap();
        let mut d = load_ledger_data(&conn).unwrap();
        d.transactions[0].category_id = Some("cat_ghost".into());
        let err = validate_ledger_data(&d).unwrap_err();
        assert!(err.contains("cat_ghost"), "{err}");
        // 空分类（未分类）仍允许
        d.transactions[0].category_id = None;
        assert!(validate_ledger_data(&d).is_ok());
        // 已存在的分类通过
        d.transactions[0].category_id = Some("cat_food".into());
        assert!(validate_ledger_data(&d).is_ok());
        // 转账流水不要求分类存在
        d.transactions[0].tx_type = "transfer".into();
        d.transactions[0].category_id = Some("cat_ghost".into());
        d.transactions[0].to_account_id = Some("acct_cash".into());
        assert!(validate_ledger_data(&d).is_ok());
    }
}