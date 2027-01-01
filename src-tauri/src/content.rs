//! Reader-facing document content returned over IPC.

use serde::Serialize;
use specta::Type;

use crate::infra::db::BookFormat;

/// One readable document section: an EPUB spine item or a PDF page.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    /// Section heading, or a positional fallback such as `Page 3`.
    pub title: String,
    /// Plain-text paragraphs in reading order.
    pub paragraphs: Vec<String>,
}

/// Actual text extracted from one imported document.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BookContent {
    /// Library id of the book this content belongs to.
    #[specta(type = specta_typescript::Number)]
    pub book_id: i64,
    /// Format the text was extracted from.
    pub format: BookFormat,
    /// Sections in reading order.
    pub chapters: Vec<Chapter>,
}

/// One bounded IPC response, with a single-use continuation for the same book.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BookPage {
    /// Library id of the requested book.
    #[specta(type = specta_typescript::Number)]
    pub book_id: i64,
    /// Format of the opened source.
    pub format: BookFormat,
    /// Index among readable (nonempty) chapters, starting at zero.
    pub chapter_index: u32,
    /// At most one chapter; absent only when trailing empty sections end a read.
    pub chapter: Option<Chapter>,
    /// Pass unchanged to read the next chapter; null marks completion.
    pub next_cursor: Option<String>,
}
