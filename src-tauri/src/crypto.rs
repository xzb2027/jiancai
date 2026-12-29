// 加密信封：用于云端同步包与导出备份包
// 算法：PBKDF2-HMAC-SHA256 派生 256 位密钥 + ChaCha20-Poly1305 认证加密（ring 实现）
// 云端与备份只保存密文信封；口令不写进任何文件。

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ring::aead;
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use std::num::NonZeroU32;

const ITERATIONS: u32 = 120_000;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const KEY_LEN: usize = 32;

#[derive(Debug, Serialize, Deserialize)]
pub struct Envelope {
    pub app: String,
    pub kind: String, // sync / backup
    pub envelope_version: u32,
    pub kdf: String,
    pub iterations: u32,
    pub salt: String,
    pub nonce: String,
    pub cipher: String,
    pub data: String,
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> Result<[u8; KEY_LEN], String> {
    if passphrase.is_empty() {
        return Err("同步口令不能为空".into());
    }
    let iters = NonZeroU32::new(iterations).ok_or_else(|| "加密参数无效".to_string())?;
    let mut key = [0u8; KEY_LEN];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, iters, salt, passphrase.as_bytes(), &mut key);
    Ok(key)
}

/// 加密为带版本信息的信封 JSON 字符串。
/// kind 会写进认证附加数据（AAD），同步包和备份包不能互相冒用。
pub fn encrypt_envelope(passphrase: &str, kind: &str, plaintext: &str) -> Result<String, String> {
    if passphrase.is_empty() {
        return Err("同步口令不能为空".into());
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut salt).map_err(|_| "生成随机盐失败".to_string())?;
    rng.fill(&mut nonce_bytes).map_err(|_| "生成随机数失败".to_string())?;

    let key_bytes = derive_key(passphrase, &salt, ITERATIONS)?;
    let unbound = aead::UnboundKey::new(&aead::CHACHA20_POLY1305, &key_bytes)
        .map_err(|_| "初始化加密算法失败".to_string())?;
    let key = aead::LessSafeKey::new(unbound);
    let nonce = aead::Nonce::assume_unique_for_key(nonce_bytes);
    let aad = format!("jiancai-v1:{kind}");
    let mut in_out = plaintext.as_bytes().to_vec();
    key.seal_in_place_append_tag(nonce, aead::Aad::from(aad.as_bytes()), &mut in_out)
        .map_err(|_| "加密失败".to_string())?;

    let env = Envelope {
        app: "jiancai".into(),
        kind: kind.into(),
        envelope_version: 1,
        kdf: "pbkdf2-hmac-sha256".into(),
        iterations: ITERATIONS,
        salt: B64.encode(salt),
        nonce: B64.encode(nonce_bytes),
        cipher: "chacha20poly1305".into(),
        data: B64.encode(in_out),
    };
    serde_json::to_string(&env).map_err(|e| format!("生成加密数据失败：{e}"))
}

/// 解密信封；kind 不匹配、口令错误或数据被改动都返回中文错误。
pub fn decrypt_envelope(passphrase: &str, kind: &str, envelope_json: &str) -> Result<String, String> {
    if passphrase.is_empty() {
        return Err("同步口令不能为空".into());
    }
    let env: Envelope = serde_json::from_str(envelope_json)
        .map_err(|_| "不是有效的简账加密数据".to_string())?;
    if env.app != "jiancai" || env.envelope_version != 1 {
        return Err("加密数据版本不受支持".into());
    }
    if env.kind != kind {
        return Err("加密数据类型不匹配".into());
    }
    if env.kdf != "pbkdf2-hmac-sha256" || env.cipher != "chacha20poly1305" {
        return Err("加密算法不受支持".into());
    }
    if env.iterations < 10_000 || env.iterations > 2_000_000 {
        return Err("加密参数超出安全范围".into());
    }
    let salt = B64.decode(env.salt).map_err(|_| "加密数据损坏：盐值无效".to_string())?;
    let nonce_vec = B64.decode(env.nonce).map_err(|_| "加密数据损坏：随机数无效".to_string())?;
    if salt.len() != SALT_LEN || nonce_vec.len() != NONCE_LEN {
        return Err("加密数据损坏：长度不对".into());
    }
    let mut data = B64.decode(env.data).map_err(|_| "加密数据损坏".to_string())?;
    let key_bytes = derive_key(passphrase, &salt, env.iterations)?;
    let unbound = aead::UnboundKey::new(&aead::CHACHA20_POLY1305, &key_bytes)
        .map_err(|_| "初始化解密算法失败".to_string())?;
    let key = aead::LessSafeKey::new(unbound);
    let mut nonce_bytes = [0u8; NONCE_LEN];
    nonce_bytes.copy_from_slice(&nonce_vec);
    let nonce = aead::Nonce::assume_unique_for_key(nonce_bytes);
    let aad = format!("jiancai-v1:{kind}");
    let plain = key
        .open_in_place(nonce, aead::Aad::from(aad.as_bytes()), &mut data)
        .map_err(|_| "口令错误或数据已损坏".to_string())?;
    String::from_utf8(plain.to_vec()).map_err(|_| "解密后的内容不是有效文本".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_sync_and_backup() {
        let text = r#"{"hello":"简财","金额":12345}"#;
        let enc = encrypt_envelope("my-pass-2027", "sync", text).unwrap();
        assert!(!enc.contains("简财"));
        assert_eq!(decrypt_envelope("my-pass-2027", "sync", &enc).unwrap(), text);
        assert!(decrypt_envelope("wrong-pass", "sync", &enc).is_err());
        assert!(decrypt_envelope("my-pass-2027", "backup", &enc).is_err());
    }

    #[test]
    fn tamper_is_rejected() {
        let enc = encrypt_envelope("pass", "backup", "abc").unwrap();
        let mut v: serde_json::Value = serde_json::from_str(&enc).unwrap();
        let data = v["data"].as_str().unwrap().to_string();
        let mut bytes = data.into_bytes();
        let last = bytes.len() - 2;
        bytes[last] = if bytes[last] == b'A' { b'B' } else { b'A' };
        v["data"] = serde_json::Value::String(String::from_utf8(bytes).unwrap());
        assert!(decrypt_envelope("pass", "backup", &v.to_string()).is_err());
    }
}