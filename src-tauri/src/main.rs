// 简账 —— 入口（Windows 桌面只读看板与 Android 移动主端共用）
#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

fn main() {
    jiancai_lib::run();
}