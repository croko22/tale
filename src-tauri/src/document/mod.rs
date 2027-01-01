//! Format-independent reading interface: the [`DocumentSource`] trait every
//! document adapter (EPUB, PDF) implements, and the stable sentence address
//! the reader and the speech queue share.

use crate::content::Chapter;
use crate::error::AppError;
use crate::infra::db::BookFormat;

/// An opened document that yields its readable sections in reading order.
///
/// Implemented by the EPUB and PDF adapters; the library read path opens a
/// source and reads it through this trait, so a new format only adds an impl.
pub trait DocumentSource: Send {
    /// Format of the underlying file.
    fn format(&self) -> BookFormat;

    /// Reads every readable section (EPUB spine item or PDF page) in order,
    /// skipping sections without text.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Document`] when the document is malformed or
    /// exceeds the reader's size limits.
    fn read_sections(&mut self) -> Result<Vec<Chapter>, AppError>;

    /// Reads the next nonempty section without re-extracting earlier sections.
    /// The boolean indicates whether unexamined sections remain. An empty final
    /// result is possible when only trailing empty sections remained.
    ///
    /// # Errors
    ///
    /// Returns the same parsing and size-limit errors as [`Self::read_sections`],
    /// including the cumulative text limit across successive calls.
    fn read_next_section(&mut self) -> Result<(Option<Chapter>, bool), AppError>;
}

/// Stable address of one sentence: indices into the sections returned by
/// [`DocumentSource::read_sections`], the paragraphs of that section, and the
/// sentences the shared segmenter splits that paragraph into.
///
/// Content-derived rather than offset-derived, so the same book (identified by
/// content hash) always maps a locator to the same sentence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct SentenceLocator {
    /// Section index in reading order.
    pub section: u32,
    /// Paragraph index within the section.
    pub paragraph: u32,
    /// Sentence index within the paragraph.
    pub sentence: u32,
}
