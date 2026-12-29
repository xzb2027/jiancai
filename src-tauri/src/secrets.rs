// 系统凭据保护：
// - Windows：DPAPI（当前 Windows 用户绑定）加密后保存到应用数据目录 secrets.dat，不落明文。
// - Android：由 MainActivity.kt 的 Android Keystore 桥接接口保管，本模块不落盘明文。
// 前端统一通过 secret_get / secret_set / secret_delete 或安卓桥访问。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(windows)]
use windows::core::PCWSTR;
#[cfg(windows)]
use windows::Win32::Foundation::LocalFree;
#[cfg(windows)]
use windows::Win32::Security::Cryptography::{
    CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN,
};

#[cfg(windows)]
fn protect(plain: &[u8]) -> Result<Vec<u8>, String> {
    let in_blob = CRYPT_INTEGER_BLOB { cbData: plain.len() as u32, pbData: plain.as_ptr() as *mut _ };
    let mut out_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let res = unsafe {
        CryptProtectData(
            &in_blob,
            PCWSTR::null(),
            None,
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut out_blob,
        )
    };
    res.map_err(|e| format!("系统凭据加密失败：{e:?}"))?;
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData as *const u8, out_blob.cbData as usize) };
    let data = slice.to_vec();
    unsafe { LocalFree(windows::Win32::Foundation::HLOCAL(out_blob.pbData as *mut core::ffi::c_void)) };
    Ok(data)
}

#[cfg(windows)]
fn unprotect(blob: &[u8]) -> Result<Vec<u8>, String> {
    let in_blob = CRYPT_INTEGER_BLOB { cbData: blob.len() as u32, pbData: blob.as_ptr() as *mut _ };
    let mut out_blob = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
    let res = unsafe {
        CryptUnprotectData(&in_blob, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out_blob)
    };
    res.map_err(|_| "系统凭据解密失败（可能换了 Windows 用户或数据损坏）".to_string())?;
    let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData as *const u8, out_blob.cbData as usize) };
    let data = slice.to_vec();
    unsafe { LocalFree(windows::Win32::Foundation::HLOCAL(out_blob.pbData as *mut core::ffi::c_void)) };
    Ok(data)
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.is_empty() || s.len() % 2 != 0 {
        return Err("系统凭据内容损坏".into());
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| "系统凭据内容损坏".to_string())).collect()
}

fn secrets_path(data_dir: &Path) -> PathBuf {
    data_dir.join("secrets.dat")
}

fn load_map(data_dir: &Path) -> BTreeMap<String, String> {
    match fs::read_to_string(secrets_path(data_dir)) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_default(),
        Err(_) => BTreeMap::new(),
    }
}

fn save_map(data_dir: &Path, map: &BTreeMap<String, String>) -> Result<(), String> {
    fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
    let path = secrets_path(data_dir);
    let tmp = data_dir.join(format!("secrets.{}.tmp", uuid::Uuid::new_v4()));
    let body = serde_json::to_string(map).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| format!("保存系统凭据失败：{e}"))?;
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("保存系统凭据失败：{e}")
    })?;
    Ok(())
}

/// 仅允许保存同步相关的 3 个键，避免被前端当成任意文件写入。
fn check_key(key: &str) -> Result<(), String> {
    match key {
        "webdav_pass" | "sync_pass" | "sync_user" => Ok(()),
        _ => Err("不支持的凭据项".into()),
    }
}

#[cfg(windows)]
pub fn secret_set(data_dir: &Path, key: &str, value: &str) -> Result<(), String> {
    check_key(key)?;
    if value.is_empty() {
        return secret_delete(data_dir, key);
    }
    let blob = protect(value.as_bytes())?;
    let mut map = load_map(data_dir);
    map.insert(key.to_string(), hex_encode(&blob));
    save_map(data_dir, &map)
}

#[cfg(windows)]
pub fn secret_get(data_dir: &Path, key: &str) -> Result<String, String> {
    check_key(key)?;
    let map = load_map(data_dir);
    match map.get(key) {
        Some(hex) => {
            let blob = hex_decode(hex)?;
            let plain = unprotect(&blob)?;
            String::from_utf8(plain).map_err(|_| "系统凭据不是有效文本".to_string())
        }
        None => Ok(String::new()),
    }
}

#[cfg(windows)]
pub fn secret_delete(data_dir: &Path, key: &str) -> Result<(), String> {
    check_key(key)?;
    let mut map = load_map(data_dir);
    if map.remove(key).is_some() {
        save_map(data_dir, &map)?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn secret_set(_data_dir: &Path, _key: &str, _value: &str) -> Result<(), String> {
    Err("当前平台请使用系统凭据接口".into())
}

#[cfg(not(windows))]
pub fn secret_get(_data_dir: &Path, _key: &str) -> Result<String, String> {
    Err("当前平台请使用系统凭据接口".into())
}

#[cfg(not(windows))]
pub fn secret_delete(_data_dir: &Path, _key: &str) -> Result<(), String> {
    Err("当前平台请使用系统凭据接口".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn dpapi_roundtrip_file() {
        let dir = std::env::temp_dir().join(format!("jiancai_secret_{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        secret_set(&dir, "webdav_pass", "测试密码-abc-123").unwrap();
        assert_eq!(secret_get(&dir, "webdav_pass").unwrap(), "测试密码-abc-123");
        let raw = std::fs::read_to_string(secrets_path(&dir)).unwrap();
        assert!(!raw.contains("测试密码"));
        secret_delete(&dir, "webdav_pass").unwrap();
        assert_eq!(secret_get(&dir, "webdav_pass").unwrap(), "");
        assert!(secret_set(&dir, "../evil", "x").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}