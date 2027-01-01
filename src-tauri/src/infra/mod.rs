//! Adapters for persistence (SQLite) and document formats (EPUB, PDF).

pub mod db;
pub(crate) mod document;
pub(crate) mod epub;
pub(crate) mod pdf;
