// 简账 Tauri 2 后端：Windows 只读看板（只能拉取云端数据，不能改写或上传） / Android 主端共用同一套 SQLite 账本与加密同步核心。

mod crypto;
mod db;
mod model;
mod secrets;
mod sync;
mod workarea;

use crate::model::*;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use tauri::Manager;

pub struct AppState {
    pub data_dir: PathBuf,
    pub db_path: PathBuf,
}

fn open_conn(state: &tauri::State<'_, AppState>) -> Result<rusqlite::Connection, String> {
    db::open_db(&state.db_path)
}

/// 电脑端只读硬限制：除仅拉取、读取、外观与同步连接设置外，所有写命令一律拒绝。
fn deny_desktop_write() -> Result<(), String> {
    if cfg!(target_os = "android") {
        Ok(())
    } else {
        Err("电脑端是只读看板，只能拉取云端数据，不能修改、导入或上传".into())
    }
}

fn exports_fallback_dir(state: &tauri::State<'_, AppState>) -> PathBuf {
    state.data_dir.join("exports")
}

/// Windows 导出默认放在「下载\简账」；其他平台放应用数据 exports 目录（Android 由原生桥写「下载/简账」）
fn export_dir(state: &tauri::State<'_, AppState>) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let downloads = PathBuf::from(profile).join("Downloads");
            if downloads.is_dir() {
                return downloads.join("简账");
            }
        }
    }
    exports_fallback_dir(state)
}

#[tauri::command]
fn app_info(state: tauri::State<'_, AppState>) -> Value {
    json!({
        "name": "简账",
        "version": env!("CARGO_PKG_VERSION"),
        "platform": if cfg!(target_os = "android") { "android" } else if cfg!(target_os = "windows") { "windows" } else { "other" },
        "is_desktop": !cfg!(target_os = "android"),
        "read_only": !cfg!(target_os = "android"),
        "data_dir": state.data_dir.to_string_lossy(),
    })
}

#[tauri::command]
fn ledger_load(state: tauri::State<'_, AppState>) -> Result<UiSnapshot, String> {
    let conn = open_conn(&state)?;
    db::snapshot(&conn)
}

#[tauri::command]
fn tx_add(state: tauri::State<'_, AppState>, input: TransactionInput) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::tx_add(&conn, &input)
}

#[tauri::command]
fn tx_update(state: tauri::State<'_, AppState>, id: String, input: TransactionInput) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::tx_update(&conn, &id, &input)
}

#[tauri::command]
fn tx_delete(state: tauri::State<'_, AppState>, id: String) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::tx_delete(&conn, &id)
}

#[tauri::command]
fn account_save(state: tauri::State<'_, AppState>, input: AccountInput) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::account_save(&conn, &input)
}

#[tauri::command]
fn account_archive(state: tauri::State<'_, AppState>, id: String, archived: bool) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::account_archive(&conn, &id, archived)
}

#[tauri::command]
fn category_save(state: tauri::State<'_, AppState>, input: CategoryInput) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::category_save(&conn, &input)
}

#[tauri::command]
fn category_archive(state: tauri::State<'_, AppState>, id: String, archived: bool) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::category_archive(&conn, &id, archived)
}

#[tauri::command]
fn budget_set(state: tauri::State<'_, AppState>, month: String, total_cents: i64) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::budget_set(&conn, &month, total_cents)
}

#[tauri::command]
fn meta_set(state: tauri::State<'_, AppState>, key: String, value: String) -> Result<UiSnapshot, String> {
    // 电脑端只允许保存外观主题和同步连接配置，不允许借设置接口改写账本相关元数据。
    if !cfg!(target_os = "android") && !matches!(key.as_str(), "ui_theme" | "webdav_url" | "webdav_user") {
        return Err("电脑端是只读看板，只能保存外观与同步连接设置".into());
    }
    let conn = open_conn(&state)?;
    db::meta_set(&conn, &key, &value)?;
    db::snapshot(&conn)
}

#[tauri::command]
fn ledger_import_csv(state: tauri::State<'_, AppState>, text: String, replace_existing: bool) -> Result<Value, String> {
    deny_desktop_write()?;
    let mut conn = open_conn(&state)?;
    let summary = db::import_csv(&mut conn, &text, replace_existing)?;
    let snap = db::snapshot(&conn)?;
    Ok(json!({ "summary": summary, "snapshot": snap }))
}

#[tauri::command]
fn ledger_export_csv(state: tauri::State<'_, AppState>) -> Result<String, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::export_csv(&conn)
}

#[tauri::command]
fn backup_create(state: tauri::State<'_, AppState>, passphrase: String) -> Result<Value, String> {
    deny_desktop_write()?;
    if passphrase.is_empty() {
        return Err("请先设置同步口令，备份文件会用这个口令加密".into());
    }
    let conn = open_conn(&state)?;
    let payload = db::build_backup_payload(&conn)?;
    let path = sync::write_encrypted_backup(&state.data_dir, "manual", &payload, &passphrase)?;
    let content = fs::read_to_string(&path).map_err(|e| format!("读取备份文件失败：{e}"))?;
    let file_name = path.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "jiancai_backup.jcbak".into());
    Ok(json!({ "file_name": format!("简账_{}.jcbak", file_name.trim_start_matches("manual_").trim_end_matches(".jcbak")), "content": content }))
}

#[tauri::command]
fn backup_restore(state: tauri::State<'_, AppState>, content: String, passphrase: String) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    if passphrase.is_empty() {
        return Err("请输入备份口令".into());
    }
    let plain = crypto::decrypt_envelope(&passphrase, sync::BACKUP_KIND, &content)
        .map_err(|e| format!("无法解密备份文件：{e}"))?;
    let payload: Value = serde_json::from_str(&plain).map_err(|e| format!("备份文件格式错误：{e}"))?;
    let mut conn = open_conn(&state)?;
    db::restore_backup_value(&mut conn, &payload)?;
    db::snapshot(&conn)
}

#[tauri::command]
fn conflict_resolve(state: tauri::State<'_, AppState>, conflict_id: String, keep: String) -> Result<UiSnapshot, String> {
    deny_desktop_write()?;
    let conn = open_conn(&state)?;
    db::conflict_resolve(&conn, &conflict_id, &keep)
}

#[tauri::command]
fn secret_get(state: tauri::State<'_, AppState>, key: String) -> Result<String, String> {
    secrets::secret_get(&state.data_dir, &key)
}

#[tauri::command]
fn secret_set(state: tauri::State<'_, AppState>, key: String, value: String) -> Result<(), String> {
    secrets::secret_set(&state.data_dir, &key, &value)
}

#[tauri::command]
fn secret_delete(state: tauri::State<'_, AppState>, key: String) -> Result<(), String> {
    secrets::secret_delete(&state.data_dir, &key)
}

#[tauri::command]
fn save_export_file(state: tauri::State<'_, AppState>, file_name: String, content: String) -> Result<String, String> {
    deny_desktop_write()?;
    let safe: String = file_name
        .chars()
        .map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { '_' } else { c })
        .collect();
    let safe = safe.trim().trim_matches('.').to_string();
    if safe.is_empty() { return Err("文件名无效".into()); }
    let dir = export_dir(&state);
    fs::create_dir_all(&dir).map_err(|e| format!("创建导出目录失败：{e}"))?;
    let path = dir.join(&safe);
    let tmp = dir.join(format!(".{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&tmp, content.as_bytes()).map_err(|e| format!("写入导出文件失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存导出文件失败：{e}")
    })?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn open_data_dir(state: tauri::State<'_, AppState>) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer").arg(&state.data_dir).spawn().map_err(|e| format!("打开数据目录失败：{e}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = &state;
        Err("当前平台不支持打开数据目录".into())
    }
}

#[tauri::command]
async fn webdav_test(base_url: String, user: String, password: String) -> Result<String, String> {
    sync::webdav_test(&base_url, &user, &password).await
}

#[tauri::command]
async fn sync_now(
    state: tauri::State<'_, AppState>,
    base_url: String,
    user: String,
    password: String,
    passphrase: String,
) -> Result<sync::SyncOutcome, String> {
    let data_dir = state.data_dir.clone();
    let db_path = state.db_path.clone();
    let mut conn = db::open_db(&db_path)?;
    if cfg!(target_os = "android") {
        sync::sync_full(&mut conn, &data_dir, &base_url, &user, &password, &passphrase).await
    } else {
        // Windows 只读看板：只 GET 拉取云端数据，不合并本机修改，也绝不 PUT 上传。
        sync::sync_pull_only(&mut conn, &base_url, &user, &password, &passphrase).await
    }
}

/// 主窗口是否已经显示过（前端回调与看门狗谁先到谁负责显示，只显示一次）。
static MAIN_REVEALED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 显示主窗口并聚焦。桌面端窗口在 tauri.conf.json 里 visible=false 创建，
/// 等前端真正画出首帧后调这里，避免先弹出白底窗口再等页面加载（启动闪白）。
/// 安卓端 tauri.android.conf.json 里仍是 visible=true，这里再调一次 show 也无害。
fn reveal_main_window(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    if MAIN_REVEALED.swap(true, Ordering::SeqCst) { return; }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 前端首帧就绪回调：立刻显示窗口。
#[tauri::command]
fn frontend_ready(app: tauri::AppHandle) {
    reveal_main_window(&app);
}

/// 看门狗：前端因脚本异常迟迟不回调时，最多等 1.5 秒兜底显示，保证窗口不会一直藏着。
fn spawn_show_watchdog(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    std::thread::spawn(move || {
        for _ in 0..75 {
            if MAIN_REVEALED.load(Ordering::SeqCst) { return; }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !MAIN_REVEALED.load(Ordering::SeqCst) { reveal_main_window(&app); }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            // 首次启动即按当前显示器工作区收口并居中，避免默认窗口下缘被任务栏遮挡
            if let Some(win) = app.get_webview_window("main") {
                workarea::fit_window_to_work_area(&win, true);
            }
            spawn_show_watchdog(app.handle().clone());
            let data_dir = app.path().app_data_dir().map_err(|e| format!("无法定位应用数据目录：{e}"))?;
            fs::create_dir_all(&data_dir)?;
            let db_path = data_dir.join("jiancai.db");
            db::open_db(&db_path)?;
            app.manage(AppState { data_dir, db_path });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_info,
            ledger_load,
            tx_add,
            tx_update,
            tx_delete,
            account_save,
            account_archive,
            category_save,
            category_archive,
            budget_set,
            meta_set,
            ledger_import_csv,
            ledger_export_csv,
            backup_create,
            backup_restore,
            conflict_resolve,
            secret_get,
            secret_set,
            secret_delete,
            save_export_file,
            open_data_dir,
            webdav_test,
            sync_now,
            frontend_ready,
        ])
        .run(tauri::generate_context!())
        .expect("启动简账失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_write_guard_blocks_every_write() {
        assert!(deny_desktop_write().is_err());
    }
}