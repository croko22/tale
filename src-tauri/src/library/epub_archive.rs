//! Bounded, identity-checked EPUB delivery to the structured reader.

use std::collections::HashSet;
use std::io::{Cursor, Read};

use crate::error::AppError;
use crate::infra::db::{self, Book, BookFormat, Database};

const MAX_ARCHIVE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXPANDED_BYTES: u64 = 64 * 1024 * 1024;
const MAX_ENTRIES: usize = 4096;

/// Returns an EPUB's original bytes using only its stored library path.
///
/// The browser receives no general filesystem capability. The delivered
/// snapshot must match the imported content hash, and every archive entry is
/// decompressed with per-entry and cumulative limits before browser parsing.
///
/// # Errors
///
/// Returns [`AppError`] for an unknown record, wrong format, changed or missing
/// source, oversized archive, unsafe entry name, or invalid ZIP contents.
pub fn read_epub_archive(database: &Database, id: i64) -> Result<Vec<u8>, AppError> {
    let book = database.with(|connection| db::get_book(connection, id))?;
    super::ensure_active(&book)?;
    read_archive_bytes(&book)
}

/// Delivers an archive for a record already fetched and authorized by a caller,
/// such as cover extraction for a trashed book.
pub(super) fn read_archive_bytes(book: &Book) -> Result<Vec<u8>, AppError> {
    if book.format != BookFormat::Epub {
        return Err(AppError::Validation(
            "structured reading requires an EPUB".into(),
        ));
    }
    let path = super::book_path(book)?;
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_ARCHIVE_BYTES + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err(AppError::Document(
            "EPUB exceeds the 32 MiB structured-reader limit".into(),
        ));
    }
    if blake3::hash(&bytes).to_hex().as_str() != book.content_hash {
        return Err(AppError::Document(
            "the EPUB has changed since import; re-import it before reading".into(),
        ));
    }
    validate_archive(&bytes)?;
    Ok(bytes)
}

fn validate_archive(bytes: &[u8]) -> Result<(), AppError> {
    let invalid =
        |error: zip::result::ZipError| AppError::Document(format!("invalid EPUB archive: {error}"));
    let mut archive = zip::ZipArchive::new(Cursor::new(bytes)).map_err(invalid)?;
    if archive.len() > MAX_ENTRIES {
        return Err(AppError::Document(
            "EPUB contains too many archive entries".into(),
        ));
    }
    let mut names = HashSet::new();
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(invalid)?;
        if entry.enclosed_name().is_none()
            || !names.insert(entry.name().map_err(invalid)?.into_owned())
        {
            return Err(AppError::Document(
                "EPUB contains an unsafe or duplicate resource name".into(),
            ));
        }
        let count = std::io::copy(&mut entry.take(MAX_ENTRY_BYTES + 1), &mut std::io::sink())?;
        total += count;
        if count > MAX_ENTRY_BYTES || total > MAX_EXPANDED_BYTES {
            return Err(AppError::Document(
                "EPUB expanded contents exceed the structured-reader limit".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn database_hashes(path: &std::path::Path) -> Vec<Option<String>> {
        ["tale.db", "tale.db-wal"]
            .into_iter()
            .map(|name| {
                let file = path.join(name);
                file.exists().then(|| {
                    blake3::hash(&std::fs::read(file).expect("database bytes"))
                        .to_hex()
                        .to_string()
                })
            })
            .collect()
    }

    #[test]
    fn rejected_archives_leave_database_and_wal_byte_identical() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("database");
        let epub = directory.path().join("book.epub");
        crate::test_support::write_epub(&epub, &[
            ("OEBPS/content.opf", br#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Independent</dc:title></metadata><manifest><item id="s" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s"/></spine></package>"#),
            ("OEBPS/one.xhtml", b"<html><body><p>Text.</p></body></html>"),
        ]);
        let book = crate::library::import_into_library(&database, &epub).expect("import EPUB");
        database
            .with(|connection| db::set_progress(connection, book.id, "checkpoint", 2, 0))
            .expect("checkpoint");
        let pdf = directory.path().join("book.pdf");
        crate::test_support::write_pdf(&pdf, Some("Existing PDF text"), None);
        let pdf_book = crate::library::import_into_library(&database, &pdf).expect("import PDF");
        let cases = [
            ("unknown", -1, "not found: book -1 was not found"),
            (
                "wrong-format",
                pdf_book.id,
                "validation error: structured reading requires an EPUB",
            ),
            (
                "changed",
                book.id,
                "document error: the EPUB has changed since import; re-import it before reading",
            ),
            (
                "oversized",
                book.id,
                "document error: EPUB exceeds the 32 MiB structured-reader limit",
            ),
        ];
        for (name, id, expected) in cases {
            if name == "changed" {
                std::fs::write(&epub, b"changed").expect("change fixture");
            }
            if name == "oversized" {
                std::fs::File::create(&epub)
                    .expect("fixture")
                    .set_len(MAX_ARCHIVE_BYTES + 1)
                    .expect("size");
            }
            let before = database_hashes(directory.path());
            let result = read_epub_archive(&database, id).expect_err("must reject");
            assert_eq!(result.to_string(), expected);
            assert_eq!(
                before,
                database_hashes(directory.path()),
                "{name} mutated SQLite/WAL"
            );
        }
        let content =
            crate::library::read_from_library(&database, pdf_book.id).expect("existing PDF read");
        assert!(format!("{content:?}").contains("Existing PDF text"));
    }

    #[test]
    fn rejects_unsafe_names_and_expanded_entries() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("bad.epub");
        crate::test_support::write_epub(&path, &[("../escape.xhtml", b"unsafe")]);
        assert!(validate_archive(&std::fs::read(&path).expect("bytes")).is_err());
        let large = vec![b'x'; usize::try_from(MAX_ENTRY_BYTES + 1).expect("length")];
        crate::test_support::write_epub(&path, &[("large.xhtml", &large)]);
        assert!(validate_archive(&std::fs::read(&path).expect("bytes")).is_err());
    }
}
