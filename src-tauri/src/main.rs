#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    cacheg_lib::shell::run(tauri::generate_context!());
}
