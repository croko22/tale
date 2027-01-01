//! PDF adapter backed by `lopdf`: Info metadata for import and per-page text.

use std::path::Path;

use super::document::{MAX_CHAPTERS, MAX_TOTAL_TEXT_CHARS, clean_metadata, collapse_whitespace};
use crate::content::Chapter;
use crate::document::DocumentSource;
use crate::error::AppError;
use crate::infra::db::BookFormat;

/// Largest decompressed content stream accepted for one PDF page.
const MAX_PDF_PAGE_BYTES: usize = 8 * 1024 * 1024;

/// Returns only an embedded first-page JPEG thumbnail, never rendered pixels.
/// Loading bounds object/xref stream expansion; image streams stay encoded.
pub(crate) fn read_thumbnail(bytes: &[u8], limit: usize) -> Result<Option<Vec<u8>>, AppError> {
    let document = lopdf::Document::load_mem_with_options(
        bytes,
        lopdf::LoadOptions::with_max_decompressed_size(MAX_PDF_PAGE_BYTES),
    )
    .map_err(|error| AppError::Document(format!("invalid PDF: {error}")))?;
    let Some((_, page_id)) = document.get_pages().into_iter().next() else {
        return Ok(None);
    };
    let thumbnail = (|| {
        let page = document.get_dictionary(page_id).ok()?;
        let value = page.get(b"Thumb").ok()?;
        let object = if let Ok(id) = value.as_reference() {
            document.get_object(id).ok()?
        } else {
            value
        };
        let stream = object.as_stream().ok()?;
        if stream.content.len() > limit
            || stream.dict.get(b"Subtype").ok()?.as_name().ok()? != b"Image"
        {
            return None;
        }
        // Multi-filter chains and decode transforms are unsupported: copying
        // those bytes would not produce a standalone JPEG.
        if stream.dict.get(b"Filter").ok()?.as_name().ok()? != b"DCTDecode"
            || stream.dict.has(b"Decode")
            || stream.dict.has(b"DecodeParms")
        {
            return None;
        }
        Some(stream.content.clone())
    })();
    Ok(thumbnail)
}

/// Reads the trimmed title and author from the PDF Info dictionary.
pub(crate) fn pdf_metadata(path: &Path) -> Result<(Option<String>, Option<String>), AppError> {
    let metadata = lopdf::Document::load_metadata(path)
        .map_err(|error| AppError::Document(format!("invalid PDF: {error}")))?;
    if metadata.encrypted {
        // Only a full load tells a locked file from one that merely restricts
        // printing and opens without a password.
        open_pdf(path)?;
    }
    Ok((
        clean_metadata(metadata.title),
        clean_metadata(metadata.author),
    ))
}

/// An opened PDF, read one chapter per page with text.
pub(crate) struct PdfSource {
    document: lopdf::Document,
    next_index: usize,
    total_chars: usize,
}

/// Loads a PDF for reading.
///
/// # Errors
///
/// Returns [`AppError::Document`] for a malformed or password-protected PDF.
pub(crate) fn open_pdf(path: &Path) -> Result<PdfSource, AppError> {
    let document = lopdf::Document::load(path)
        .map_err(|error| AppError::Document(format!("invalid PDF: {error}")))?;
    if document.is_encrypted() {
        return Err(AppError::Document(
            "this PDF is password-protected; save a copy without the password to read it here"
                .to_string(),
        ));
    }
    Ok(PdfSource {
        document,
        next_index: 0,
        total_chars: 0,
    })
}

impl DocumentSource for PdfSource {
    fn format(&self) -> BookFormat {
        BookFormat::Pdf
    }

    fn read_sections(&mut self) -> Result<Vec<Chapter>, AppError> {
        read_pages(&self.document)
    }

    fn read_next_section(&mut self) -> Result<(Option<Chapter>, bool), AppError> {
        let pages: Vec<u32> = self
            .document
            .get_pages()
            .keys()
            .copied()
            .take(MAX_CHAPTERS)
            .collect();
        if pages.is_empty() {
            return Err(AppError::Document("the PDF has no pages".to_string()));
        }
        while let Some(&page) = pages.get(self.next_index) {
            let chapter = read_page(&self.document, page, &mut self.total_chars)?;
            self.next_index += 1;
            if chapter.is_some() {
                return Ok((chapter, self.next_index < pages.len()));
            }
        }
        Ok((None, false))
    }
}

/// Extracts the text of each page, one chapter per page with text.
fn read_pages(document: &lopdf::Document) -> Result<Vec<Chapter>, AppError> {
    let page_numbers: Vec<u32> = document
        .get_pages()
        .keys()
        .copied()
        .take(MAX_CHAPTERS)
        .collect();
    if page_numbers.is_empty() {
        return Err(AppError::Document("the PDF has no pages".to_string()));
    }

    let mut chapters = Vec::new();
    let mut total_chars = 0_usize;
    for page in page_numbers {
        if let Some(chapter) = read_page(document, page, &mut total_chars)? {
            chapters.push(chapter);
        }
    }

    Ok(chapters)
}

fn read_page(
    document: &lopdf::Document,
    page: u32,
    total_chars: &mut usize,
) -> Result<Option<Chapter>, AppError> {
    let text = document
        .extract_text_with_limit(&[page], MAX_PDF_PAGE_BYTES)
        .map_err(|error| AppError::Document(format!("cannot read PDF page {page}: {error}")))?;
    *total_chars = total_chars.saturating_add(text.chars().count());
    if *total_chars > MAX_TOTAL_TEXT_CHARS {
        return Err(AppError::Document(
            "the document contains more text than the reader supports".to_string(),
        ));
    }
    let paragraphs: Vec<String> = text
        .lines()
        .map(collapse_whitespace)
        .filter(|line| !line.is_empty())
        .collect();
    if !paragraphs.is_empty() {
        return Ok(Some(Chapter {
            title: format!("Page {page}"),
            paragraphs,
        }));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::write_pdf;

    #[test]
    fn extracts_pdf_page_text() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("book.pdf");
        write_pdf(&path, Some("Hello from PDF"), None);
        let chapters = open_pdf(&path)
            .and_then(|mut source| source.read_sections())
            .expect("pdf text");
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0].title, "Page 1");
        assert!(chapters[0].paragraphs.join(" ").contains("Hello from PDF"));
    }
}
