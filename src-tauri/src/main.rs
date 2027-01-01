// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
//! Desktop entry point; all wiring lives in [`tale_lib::run`].

fn main() {
    tale_lib::run();
}
