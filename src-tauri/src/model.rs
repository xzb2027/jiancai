// 简账账本数据模型：金额一律用「分」的整数保存；时间：流水用本地时间 YYYY-MM-DD HH:mm，
// 记录元数据用 UTC ISO 字符串（updated_at 用于同步比较新旧与冲突判断）。

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub kind: String, // cash / online / bank
    pub icon: String,
    pub color: String,
    pub initial_cents: i64,
    pub starred: bool,
    pub archived: bool,
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Category {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub kind: String, // expense / income
    pub sort_order: i64,
    pub archived: bool,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Transaction {
    pub id: String,
    pub time: String, // YYYY-MM-DD HH:mm
    #[serde(rename = "type")]
    pub tx_type: String, // expense / income / transfer
    pub amount_cents: i64,
    #[serde(default)]
    pub category_id: Option<String>,
    pub account_id: String,
    #[serde(default)]
    pub to_account_id: Option<String>,
    pub note: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Budget {
    pub month: String, // YYYY-MM
    pub total_cents: i64,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct LedgerData {
    #[serde(default)]
    pub accounts: Vec<Account>,
    #[serde(default)]
    pub categories: Vec<Category>,
    #[serde(default)]
    pub transactions: Vec<Transaction>,
    #[serde(default)]
    pub budgets: Vec<Budget>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Conflict {
    pub id: String,
    pub entity: String, // transaction / account / category / budget
    pub original_id: String,
    pub primary_id: String,
    pub duplicate_id: Option<String>,
    pub local_json: String,
    pub remote_json: String,
    pub note: String,
    pub created_at: String,
    pub resolved: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConflictView {
    pub id: String,
    pub entity: String,
    pub original_id: String,
    pub primary_id: String,
    pub duplicate_id: Option<String>,
    pub local_json: String,
    pub remote_json: String,
    pub note: String,
    pub created_at: String,
    pub resolved: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UiSnapshot {
    pub accounts: Vec<Account>,
    pub categories: Vec<Category>,
    pub transactions: Vec<Transaction>,
    pub budgets: Vec<Budget>,
    pub conflicts: Vec<ConflictView>,
    pub meta: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AccountInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub initial_cents: i64,
    #[serde(default)]
    pub starred: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub sort_order: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CategoryInput {
    pub id: Option<String>,
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub sort_order: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct TransactionInput {
    pub time: String,
    #[serde(rename = "type")]
    pub tx_type: String,
    pub amount_cents: i64,
    #[serde(default)]
    pub category_id: Option<String>,
    pub account_id: String,
    #[serde(default)]
    pub to_account_id: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}