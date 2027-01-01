//! Format-independent document handling: import inspection, the file size
//! cap, and dispatch to the EPUB and PDF adapters.

use std::ffi::OsStr;
use std::fs::File;
use std::io::Read;
use std::path::Path;

use super::db::{BookFormat, NewBook};
use super::{epub, pdf};
use crate::content::Chapter;
use crate::document::DocumentSource;
use crate::error::AppError;
use crate::hash::hash_file;

/// Largest number of EPUB spine items and PDF pages opened for one book.
pub(crate) const MAX_CHAPTERS: usize = 1000;
/// Largest amount of extracted text kept for one book.
pub(crate) const MAX_TOTAL_TEXT_CHARS: usize = 8_000_000;
/// Largest book file accepted, checked before hashing or parsing. `lopdf` loads
/// a whole PDF into memory, so this also bounds reader memory.
pub(crate) const MAX_BOOK_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// Rejects a book file whose size exceeds [`MAX_BOOK_FILE_BYTES`].
pub(crate) fn ensure_supported_size(len: u64) -> Result<(), AppError> {
    if len > MAX_BOOK_FILE_BYTES {
        return Err(AppError::Validation(format!(
            "the file is larger than the {} MiB supported limit",
            MAX_BOOK_FILE_BYTES / (1024 * 1024)
        )));
    }
    Ok(())
}

/// Inspects a user-selected EPUB or PDF and produces durable library metadata.
///
/// The content hash is computed over the complete file with a streaming BLAKE3
/// hasher. Parsing only reads the EPUB container/OPF or the PDF Info dictionary;
/// it never trusts the file extension alone.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for unsupported selections and
/// [`AppError::Document`] for malformed archives or a missing container/OPF.
pub fn inspect(path: &Path) -> Result<NewBook, AppError> {
    let canonical = path.canonicalize().map_err(|error| {
        AppError::Io(crate::error::ErrorMessage::with_source(
            format!("cannot open {}: {error}", path.display()),
            error,
        ))
    })?;
    let metadata = std::fs::metadata(&canonical)?;
    if !metadata.is_file() {
        return Err(AppError::Validation(
            "choose an EPUB or PDF file, not a folder".to_string(),
        ));
    }
    ensure_supported_size(metadata.len())?;

    let format = detect_format(&canonical)?;
    validate_magic(&canonical, format)?;
    let path_string = canonical
        .to_str()
        .ok_or_else(|| AppError::Validation("the selected path is not valid UTF-8".to_string()))?
        .to_string();
    let content_hash = hash_file(&canonical)?;
    let fallback_title = fallback_title(&canonical);

    let (title, author) = match format {
        BookFormat::Epub => {
            let package = epub::open_package(&canonical)?;
            (package.title, package.creator)
        }
        BookFormat::Pdf => pdf::pdf_metadata(&canonical)?,
    };

    Ok(NewBook {
        content_hash,
        format,
        path: path_string,
        title: title.unwrap_or(fallback_title),
        author: clean_metadata(author),
    })
}

/// Extracts the readable chapters of a stored document.
///
/// The path must come from a trusted library record, never from the frontend.
/// The size cap is re-checked because the file may have changed since import.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for an oversized file and
/// [`AppError::Document`] when the document is malformed or has no readable text.
pub(crate) fn read_chapters(path: &Path, format: BookFormat) -> Result<Vec<Chapter>, AppError> {
    ensure_supported_size(std::fs::metadata(path)?.len())?;

    let chapters = open_source(path, format)?.read_sections()?;

    if chapters.is_empty() {
        return Err(AppError::Document(
            "the document does not contain readable text".to_string(),
        ));
    }
    Ok(chapters)
}

/// Opens a stored document with the adapter for its format.
///
/// # Errors
///
/// Returns [`AppError::Document`] for a malformed document and
/// [`AppError::Io`] for filesystem failures.
pub(crate) fn open_source(
    path: &Path,
    format: BookFormat,
) -> Result<Box<dyn DocumentSource>, AppError> {
    Ok(match format {
        BookFormat::Epub => Box::new(epub::open_package(path)?),
        BookFormat::Pdf => Box::new(pdf::open_pdf(path)?),
    })
}

/// Whether the file name says EPUB or PDF. The content is checked on import.
pub(crate) fn is_supported(path: &Path) -> bool {
    detect_format(path).is_ok()
}

fn detect_format(path: &Path) -> Result<BookFormat, AppError> {
    let extension = path
        .extension()
        .and_then(OsStr::to_str)
        .map(str::to_ascii_lowercase);
    match extension.as_deref() {
        Some("epub") => Ok(BookFormat::Epub),
        Some("pdf") => Ok(BookFormat::Pdf),
        _ => Err(AppError::Validation(
            "unsupported format; choose an EPUB or PDF file".to_string(),
        )),
    }
}

fn validate_magic(path: &Path, format: BookFormat) -> Result<(), AppError> {
    let mut file = File::open(path)?;
    let mut header = [0_u8; 5];
    let read = file.read(&mut header)?;
    let header = &header[..read];
    let valid = match format {
        BookFormat::Epub => header.starts_with(b"PK\x03\x04"),
        BookFormat::Pdf => header.starts_with(b"%PDF-"),
    };
    if valid {
        Ok(())
    } else {
        let expected = match format {
            BookFormat::Epub => "EPUB",
            BookFormat::Pdf => "PDF",
        };
        Err(AppError::Document(format!(
            "the file content is not a valid {expected} document"
        )))
    }
}

pub(crate) fn clean_metadata(value: Option<String>) -> Option<String> {
    value
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

pub(crate) fn collapse_whitespace(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn fallback_title(path: &Path) -> String {
    path.file_stem()
        .and_then(OsStr::to_str)
        .map(str::trim)
        .filter(|stem| !stem.is_empty())
        .map_or_else(|| "Untitled".to_string(), str::to_owned)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::test_support;

    fn write_epub(path: &Path, opf: &str) {
        test_support::write_epub(path, &[("OEBPS/content.opf", opf.as_bytes())]);
    }

    fn epub_opf(title: &str, creator: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>{title}</dc:title>
    <dc:creator>{creator}</dc:creator>
  </metadata>
</package>"#
        )
    }

    fn write_pdf(path: &Path, title: &str, author: &str) {
        test_support::write_pdf(path, None, Some((title, author)));
    }

    #[test]
    fn imports_epub_metadata_and_content_hash() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("book.epub");
        write_epub(&path, &epub_opf("A Real Book", "Ada Lovelace"));

        let book = inspect(&path).expect("inspect");
        assert_eq!(book.format, BookFormat::Epub);
        assert_eq!(book.title, "A Real Book");
        assert_eq!(book.author.as_deref(), Some("Ada Lovelace"));
        assert_eq!(book.content_hash, hash_file(&path).expect("hash"));
    }

    #[test]
    fn falls_back_to_filename_when_epub_metadata_is_empty() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("Fallback Name.epub");
        write_epub(
            &path,
            r#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf"><metadata/></package>"#,
        );

        let book = inspect(&path).expect("inspect");
        assert_eq!(book.title, "Fallback Name");
        assert_eq!(book.author, None);
    }

    #[test]
    fn rejects_a_file_renamed_to_epub() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("fake.epub");
        std::fs::write(&path, b"this is not a zip").expect("write");

        let error = inspect(&path).expect_err("must reject");
        assert!(matches!(error, AppError::Document(_)));
    }

    #[test]
    fn rejects_unsupported_extensions() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("notes.txt");
        std::fs::write(&path, b"plain text").expect("write");

        let error = inspect(&path).expect_err("must reject");
        assert!(matches!(error, AppError::Validation(_)));
    }

    #[test]
    fn imports_pdf_metadata() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("paper.pdf");
        write_pdf(&path, "A PDF Book", "Grace Hopper");

        let book = inspect(&path).expect("inspect");
        assert_eq!(book.format, BookFormat::Pdf);
        assert_eq!(book.title, "A PDF Book");
        assert_eq!(book.author.as_deref(), Some("Grace Hopper"));
    }

    #[test]
    fn password_protected_pdfs_are_refused_by_name() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("locked.pdf");
        test_support::write_pdf(&path, Some("Hidden text."), Some(("Secret", "Ada")));
        test_support::encrypt_pdf(&path, "user");

        let import = inspect(&path).expect_err("must refuse to import");
        // A book imported before this check still explains itself when opened.
        let read = read_chapters(&path, BookFormat::Pdf).expect_err("must refuse to open");
        for error in [import, read] {
            assert!(matches!(error, AppError::Document(_)), "{error}");
            assert!(error.to_string().contains("password-protected"), "{error}");
        }
    }

    #[test]
    fn encrypted_pdfs_that_open_without_a_password_still_work() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("restricted.pdf");
        test_support::write_pdf(&path, Some("Readable text."), Some(("Open Title", "Ada")));
        test_support::encrypt_pdf(&path, "");

        assert_eq!(inspect(&path).expect("import").title, "Open Title");
        let chapters = read_chapters(&path, BookFormat::Pdf).expect("read");
        assert_eq!(chapters.len(), 1);
    }

    #[test]
    fn imports_pdf_with_independent_metadata_fallbacks() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("Field Notes.pdf");

        for (info, expected_title, expected_author) in [
            (None, "Field Notes", None),
            (Some(("  ", "  Ada  ")), "Field Notes", Some("Ada")),
            (Some(("  Journal  ", "")), "Journal", None),
        ] {
            test_support::write_pdf(&path, None, info);
            let book = inspect(&path).expect("inspect PDF");
            assert_eq!(book.title, expected_title);
            assert_eq!(book.author.as_deref(), expected_author);
        }
    }

    #[test]
    fn rejects_corrupt_pdf() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("broken.pdf");
        std::fs::write(&path, b"%PDF-1.7\nnot a real document").expect("write");

        let error = inspect(&path).expect_err("must reject");
        assert!(matches!(error, AppError::Document(_)));
    }

    #[test]
    fn rejects_a_file_larger_than_the_supported_limit() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("huge.pdf");
        test_support::write_sparse_pdf(&path, MAX_BOOK_FILE_BYTES + 1);

        let error = inspect(&path).expect_err("must reject");
        assert!(
            matches!(&error, AppError::Validation(message) if message.contains("256 MiB")),
            "unexpected error: {error:?}"
        );
    }

    #[test]
    fn the_size_limit_is_inclusive() {
        assert!(ensure_supported_size(MAX_BOOK_FILE_BYTES).is_ok());
        assert!(matches!(
            ensure_supported_size(MAX_BOOK_FILE_BYTES + 1),
            Err(AppError::Validation(_))
        ));
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(256))]

        #[test]
        fn sizes_up_to_the_limit_pass_and_larger_ones_fail(
            len in proptest::prop_oneof![
                0..=MAX_BOOK_FILE_BYTES + 2,
                MAX_BOOK_FILE_BYTES - 2..=MAX_BOOK_FILE_BYTES + 2,
                proptest::prelude::any::<u64>(),
            ],
        ) {
            let result = ensure_supported_size(len);
            if len <= MAX_BOOK_FILE_BYTES {
                proptest::prop_assert!(result.is_ok());
            } else {
                proptest::prop_assert!(matches!(result, Err(AppError::Validation(_))));
            }
        }
    }

    #[test]
    fn opens_each_format_through_its_document_source() {
        let directory = tempfile::tempdir().expect("temp dir");
        let pdf = directory.path().join("paper.pdf");
        test_support::write_pdf(&pdf, Some("Hello from PDF"), None);
        let mut source = open_source(&pdf, BookFormat::Pdf).expect("open pdf");
        assert_eq!(source.format(), BookFormat::Pdf);
        assert_eq!(source.read_sections().expect("pages")[0].title, "Page 1");

        let epub = directory.path().join("book.epub");
        write_epub(&epub, &epub_opf("Title", "Author"));
        let source = open_source(&epub, BookFormat::Epub).expect("open epub");
        assert_eq!(source.format(), BookFormat::Epub);
    }

    #[test]
    fn rejects_a_missing_path() {
        let path = PathBuf::from("/definitely/not/a/book.epub");
        let error = inspect(&path).expect_err("must reject");
        assert!(matches!(error, AppError::Io(_)));
    }
}
