//! Tale's Rust backend: Tauri wiring, typed IPC commands, library use cases,
//! and the SQLite, EPUB, and PDF adapters behind them.
//!
//! Layers, outermost first: `app` (builder and setup), `commands` (thin IPC
//! adapters), [`library`] (use cases), and [`infra`] (persistence and document
//! formats). [`content`] and [`error`] hold the types that cross the IPC boundary.
//! [`document`], [`tts`], and [`audio`] hold the reading, speech-provider, and
//! playback-queue contracts the text-to-speech pipeline builds on, and
//! [`progress`] is the single coalescing writer for reading positions.
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::expect_used, clippy::panic))]

mod app;
pub mod appearance;
pub mod audio;
mod commands;
pub mod content;
#[cfg(test)]
mod cover_regression_tests;
pub mod display;
pub mod document;
pub mod error;
pub mod hash;
pub mod infra;
pub mod library;
pub mod logging;
pub mod narration;
pub mod progress;
#[cfg(test)]
mod test_support;
pub mod tts;
pub mod voices;

pub use app::{export_bindings, run};
