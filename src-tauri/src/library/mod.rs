//! Library use cases: import, read, and update books on top of the
//! persistence and document adapters.
//!
//! File availability is decided here, not in the database layer, so listing
//! the library stats each saved path exactly once per returned record.
//!
//! Every use case takes the shared [`Database`] and holds its lock only for the
//! SQL work: hashing, parsing, and file checks run outside it.

mod cover;
mod cover_cache;
mod epub_archive;
mod folder;
mod grants;
mod pdf_source;

pub use cover::{CoverImage, read_book_cover};
pub use cover_cache::{CoverCache, read_cached_cover, write_cached_cover};
pub use epub_archive::read_epub_archive;
pub use folder::{books_in_picked_folder, expand_folders, find_books};
pub use pdf_source::{MAX_PDF_SOURCE_BYTES, read_pdf_source};

use std::collections::VecDeque;
use std::path::Path;
use std::sync::{
    Mutex,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};

pub use grants::ImportGrants;

use crate::content::{BookContent, BookPage};
use crate::document::DocumentSource;
use crate::error::AppError;
use crate::infra::db::{self, Book, Database, ReadingStatus};
use crate::infra::document;
use crate::progress::ProgressWriter;

/// Marks whether the record's saved file still exists.
fn with_availability(mut book: Book) -> Book {
    book.available = Path::new(&book.path).is_file();
    book
}

/// Rejects a record that is in the trash, so shelved-out books cannot be read
/// or changed until they are restored.
fn ensure_active(book: &Book) -> Result<(), AppError> {
    if book.deleted_at.is_some() {
        return Err(AppError::NotFound(format!(
            "book {} was not found",
            book.id
        )));
    }
    Ok(())
}

/// Inspects a user-selected document and upserts it by content hash.
///
/// # Errors
///
/// Returns an [`AppError`] when the selection is invalid, the document cannot
/// be read, or the database write fails.
pub fn import_into_library(database: &Database, source: &Path) -> Result<Book, AppError> {
    let new_book = document::inspect(source)?;
    database
        .with(|connection| db::upsert_book(connection, &new_book))
        .map(with_availability)
}

/// Imports a path only when the user granted it through the dialog or a drop.
///
/// The grant is consumed and its canonical path is imported, so the file the
/// user chose is the file that is read.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for a path that was never granted, and
/// every error of [`import_into_library`].
pub fn import_granted(
    database: &Database,
    grants: &ImportGrants,
    source: &Path,
) -> Result<Book, AppError> {
    let path = grants.take(source)?;
    import_into_library(database, &path)
}

/// Reads the stored document for one library record by id.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and an [`AppError`] when
/// the document cannot be read.
pub fn read_from_library(database: &Database, id: i64) -> Result<BookContent, AppError> {
    let book = database.with(|connection| db::get_book(connection, id))?;
    ensure_active(&book)?;
    read_content(&book)
}

// Sessions retain adapter position and validated cumulative extraction counts,
// never trusting frontend-supplied offsets or text budgets. Abandoned opens are
// bounded and expire; no database connection lock is held during extraction.
static PAGE_READS: Mutex<VecDeque<PageRead>> = Mutex::new(VecDeque::new());
static NEXT_CURSOR: AtomicU64 = AtomicU64::new(1);
const MAX_PAGE_READS: usize = 8;
const PAGE_READ_TTL: Duration = Duration::from_secs(300);

struct PageRead {
    cursor: String,
    book_id: i64,
    path: String,
    content_hash: String,
    source: Box<dyn DocumentSource>,
    chapter_index: u32,
    touched: Instant,
}

/// Reads at most one chapter for IPC. Continuations are single-use, bound to the
/// saved record and expire after five minutes (at most eight active reads).
///
/// # Errors
///
/// Returns the full-read errors, or [`AppError::Validation`] for an expired,
/// reused or mismatched cursor. Rejected reads never write library state.
pub fn read_page_from_library(
    database: &Database,
    id: i64,
    cursor: Option<String>,
) -> Result<BookPage, AppError> {
    let book = database.with(|connection| db::get_book(connection, id))?;
    ensure_active(&book)?;
    let path = book_path(&book)?;
    document::ensure_supported_size(std::fs::metadata(path)?.len())?;
    let mut reads = PAGE_READS
        .lock()
        .map_err(|_| AppError::Internal("document reader lock poisoned".into()))?;
    reads.retain(|read| read.touched.elapsed() < PAGE_READ_TTL);
    let mut read = if let Some(cursor) = cursor {
        let position = reads
            .iter()
            .position(|read| {
                read.cursor == cursor
                    && read.book_id == id
                    && read.path == book.path
                    && read.content_hash == book.content_hash
            })
            .ok_or_else(|| {
                AppError::Validation("invalid or expired chapter cursor; reopen the book".into())
            })?;
        reads
            .remove(position)
            .ok_or_else(|| AppError::Internal("document reader session disappeared".into()))?
    } else {
        PageRead {
            cursor: String::new(),
            book_id: id,
            path: book.path.clone(),
            content_hash: book.content_hash.clone(),
            source: document::open_source(path, book.format)?,
            chapter_index: 0,
            touched: Instant::now(),
        }
    };
    let (chapter, more) = read.source.read_next_section()?;
    if chapter.is_none() && read.chapter_index == 0 {
        return Err(AppError::Document(
            "the document does not contain readable text".into(),
        ));
    }
    let mut page = BookPage {
        book_id: id,
        format: read.source.format(),
        chapter_index: read.chapter_index,
        chapter,
        next_cursor: None,
    };
    if more {
        read.chapter_index += 1;
        read.cursor = NEXT_CURSOR.fetch_add(1, Ordering::Relaxed).to_string();
        read.touched = Instant::now();
        page.next_cursor = Some(read.cursor.clone());
        if reads.len() >= MAX_PAGE_READS {
            reads.pop_front();
        }
        reads.push_back(read);
    }
    Ok(page)
}

/// Reads the document behind a record using only its trusted saved path.
///
/// EPUB content is read as archive bytes and parsed into text, so imported
/// markup never executes in the webview.
fn read_content(book: &Book) -> Result<BookContent, AppError> {
    let path = book_path(book)?;
    Ok(BookContent {
        book_id: book.id,
        format: book.format,
        chapters: document::read_chapters(path, book.format)?,
    })
}

fn book_path(book: &Book) -> Result<&Path, AppError> {
    let path = Path::new(&book.path);
    if !path.is_file() {
        return Err(AppError::Document(format!(
            "the file for “{}” is no longer in its saved location",
            book.title
        )));
    }
    Ok(path)
}

/// Lists the library newest first.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the query fails.
pub fn list_books(database: &Database) -> Result<Vec<Book>, AppError> {
    Ok(database
        .with(|connection| db::list_books(connection))?
        .into_iter()
        .map(with_availability)
        .collect())
}

/// Updates the favorite flag for one record.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and
/// [`AppError::Database`] when the write fails.
pub fn set_favorite(database: &Database, id: i64, favorite: bool) -> Result<Book, AppError> {
    database
        .with(|connection| {
            let book = db::get_book(connection, id)?;
            ensure_active(&book)?;
            db::set_favorite(connection, id, favorite)
        })
        .map(with_availability)
}

/// Updates the reading status for one record.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and
/// [`AppError::Database`] when the write fails.
pub fn set_status(database: &Database, id: i64, status: ReadingStatus) -> Result<Book, AppError> {
    database
        .with(|connection| {
            let book = db::get_book(connection, id)?;
            ensure_active(&book)?;
            db::set_status(connection, id, status)
        })
        .map(with_availability)
}

/// Queues the stable reading position for one record on the progress writer.
///
/// The index and the record are checked here, synchronously; the write itself
/// is coalesced and lands within the writer's debounce window. The returned
/// record carries the queued position.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for a negative index,
/// [`AppError::NotFound`] for an unknown id, [`AppError::Database`] when the
/// lookup fails, and an earlier deferred write failure for this record (see
/// [`ProgressWriter::submit`]).
pub fn queue_progress(
    database: &Database,
    writer: &ProgressWriter,
    id: i64,
    locator: String,
    locator_version: i64,
    sentence_index: i64,
) -> Result<Book, AppError> {
    db::validate_sentence_index(sentence_index)?;
    let mut book = database.with(|connection| db::get_book(connection, id))?;
    ensure_active(&book)?;
    book.progress = Some(writer.submit(id, locator, locator_version, sentence_index)?);
    Ok(with_availability(book))
}

/// Moves one record to the trash and returns it with its progress intact.
///
/// The source file is never moved or deleted.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and
/// [`AppError::Database`] when the write fails.
pub fn trash_book(database: &Database, id: i64) -> Result<Book, AppError> {
    database
        .with(|connection| db::trash_book(connection, id))
        .map(with_availability)
}

/// Returns one trashed record to the shelf.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and
/// [`AppError::Database`] when the write fails.
pub fn restore_book(database: &Database, id: i64) -> Result<Book, AppError> {
    database
        .with(|connection| db::restore_book(connection, id))
        .map(with_availability)
}

/// Permanently removes one trashed record and its reading progress.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id,
/// [`AppError::Validation`] when the record is still on the shelf, and
/// [`AppError::Database`] when the delete fails.
pub fn delete_book_permanently(database: &Database, id: i64) -> Result<(), AppError> {
    database.with(|connection| db::delete_book_permanently(connection, id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::BookFormat;
    use crate::test_support;

    #[test]
    fn epub_archive_returns_original_bytes_for_the_saved_id_only() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("database");
        let path = directory.path().join("book.epub");
        write_test_epub(&path);
        let book = import_into_library(&database, &path).expect("import");
        assert_eq!(
            read_epub_archive(&database, book.id).expect("archive"),
            std::fs::read(&path).expect("bytes")
        );
        assert!(matches!(
            read_epub_archive(&database, book.id + 1),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn rejected_epub_archive_preserves_saved_progress() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("database");
        let path = directory.path().join("book.epub");
        write_test_epub(&path);
        let book = import_into_library(&database, &path).expect("import");
        database
            .with(|connection| db::set_progress(connection, book.id, "chapter:0", 1, 2))
            .expect("progress");
        let before = database
            .with(|connection| db::get_book(connection, book.id))
            .expect("book");
        std::fs::write(&path, b"replaced book").expect("replace file");
        assert!(matches!(
            read_epub_archive(&database, book.id),
            Err(AppError::Document(_))
        ));
        let after = database
            .with(|connection| db::get_book(connection, book.id))
            .expect("book");
        assert_eq!(
            serde_json::to_value(before.progress).expect("serialize"),
            serde_json::to_value(after.progress).expect("serialize")
        );
    }

    #[test]
    fn epub_archive_rejects_pdf_without_changing_its_reader() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("database");
        let path = directory.path().join("book.pdf");
        test_support::write_pdf(&path, Some("Original PDF text"), None);
        let book = import_into_library(&database, &path).expect("import");
        assert!(matches!(
            read_epub_archive(&database, book.id),
            Err(AppError::Validation(_))
        ));
        assert!(read_from_library(&database, book.id).is_ok());
    }

    fn write_test_epub(path: &Path) {
        test_support::write_epub(
            path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Renamed Book</dc:title>
    <dc:creator>Ada Lovelace</dc:creator>
  </metadata>
  <manifest>
    <item id="chapter" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="chapter"/>
  </spine>
</package>"#,
                ),
                (
                    "OEBPS/chapter1.xhtml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Sample Chapter</h1>
    <p>Sample chapter text from the stored document.</p>
  </body>
</html>"#,
                ),
            ],
        );
    }

    #[test]
    fn import_pipeline_preserves_hash_identity_and_reports_missing_files() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database_path = directory.path().join(db::DB_FILE_NAME);
        let database = Database::open(&database_path).expect("initialize");
        let original = directory.path().join("original.epub");
        write_test_epub(&original);

        let first = import_into_library(&database, &original).expect("first import");
        assert_eq!(first.title, "Renamed Book");
        assert_eq!(first.author.as_deref(), Some("Ada Lovelace"));
        assert_eq!(first.format, BookFormat::Epub);
        assert!(first.available);
        {
            let connection = db::open_connection(&database_path).expect("open");
            db::set_favorite(&connection, first.id, true).expect("favorite");
            db::set_status(&connection, first.id, ReadingStatus::Reading).expect("status");
        }

        let moved = directory.path().join("moved.epub");
        std::fs::rename(&original, &moved).expect("move");
        let second = import_into_library(&database, &moved).expect("reimport");
        assert_eq!(second.id, first.id);
        assert_eq!(
            second.path,
            moved
                .canonicalize()
                .expect("canonical")
                .to_string_lossy()
                .to_string()
        );
        assert!(second.favorite);
        assert_eq!(second.status, ReadingStatus::Reading);

        let connection = db::open_connection(&database_path).expect("reopen");
        let persisted = db::list_books(&connection).expect("list");
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].id, first.id);
        std::fs::remove_file(&moved).expect("remove");
        drop(connection);

        let missing = list_books(&database).expect("list after delete");
        assert_eq!(missing.len(), 1);
        assert!(!missing[0].available);
    }

    #[test]
    fn imports_a_granted_path_once_and_refuses_an_ungranted_one() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("granted.epub");
        write_test_epub(&path);
        let grants = ImportGrants::default();

        let refused = import_granted(&database, &grants, &path).expect_err("not granted");
        assert!(matches!(refused, AppError::Validation(_)), "{refused:?}");
        assert!(list_books(&database).expect("list").is_empty());

        grants.grant([directory.path().join("./granted.epub")]);
        let book = import_granted(&database, &grants, &path).expect("granted import");
        assert_eq!(book.title, "Renamed Book");
        assert_eq!(list_books(&database).expect("list").len(), 1);
        assert!(matches!(
            import_granted(&database, &grants, &path),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn paginated_reads_skip_empty_sections_and_preserve_full_reads() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("pages.epub");
        write_paged_epub(&path, &["<p>First.</p>", "", "<p>Second.</p>", ""]);
        let book = import_into_library(&database, &path).expect("import");
        let other_path = directory.path().join("other.pdf");
        test_support::write_pdf(&other_path, Some("Other."), None);
        let other = import_into_library(&database, &other_path).expect("other import");
        let before = serde_json::to_value(list_books(&database).expect("list")).expect("json");
        let database_hash =
            crate::hash::hash_file(&directory.path().join(db::DB_FILE_NAME)).expect("db hash");
        let first = read_page_from_library(&database, book.id, None).expect("first");
        assert_eq!(first.book_id, book.id);
        assert_eq!(first.format, BookFormat::Epub);
        assert_eq!(first.chapter_index, 0);
        assert_eq!(first.chapter.expect("chapter").paragraphs, ["First."]);
        let cursor = first.next_cursor.expect("continuation");
        let invalid = read_page_from_library(&database, other.id, Some(cursor.clone()));
        assert!(matches!(invalid, Err(AppError::Validation(_))));
        let second =
            read_page_from_library(&database, book.id, Some(cursor.clone())).expect("second");
        assert_eq!(second.chapter_index, 1);
        assert_eq!(second.chapter.expect("chapter").paragraphs, ["Second."]);
        assert!(matches!(
            read_page_from_library(&database, book.id, Some(cursor)),
            Err(AppError::Validation(_))
        ));
        let end = read_page_from_library(&database, book.id, second.next_cursor).expect("end");
        assert!(end.chapter.is_none());
        assert!(end.next_cursor.is_none());
        assert!(matches!(
            read_page_from_library(&database, book.id, Some("invalid".into())),
            Err(AppError::Validation(_))
        ));
        assert_eq!(
            serde_json::to_value(list_books(&database).expect("list")).expect("json"),
            before
        );
        assert_eq!(
            crate::hash::hash_file(&directory.path().join(db::DB_FILE_NAME)).expect("db hash"),
            database_hash
        );
        let full = read_from_library(&database, book.id).expect("full read");
        assert_eq!(full.chapters.len(), 2);
        assert_eq!(full.chapters[0].paragraphs, ["First."]);
        assert_eq!(full.chapters[1].paragraphs, ["Second."]);
    }

    #[test]
    fn pagination_enforces_the_total_text_budget_across_pages_without_eager_extraction() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("limit.epub");
        let large = format!("<p>{}</p>", "a".repeat(2_000_000));
        write_paged_epub(&path, &[&large, &large, &large, &large, "<p>x</p>"]);
        let book = import_into_library(&database, &path).expect("import");
        let before = serde_json::to_value(list_books(&database).expect("list")).expect("json");
        let mut cursor = None;
        for index in 0..4 {
            let page = read_page_from_library(&database, book.id, cursor).expect("within budget");
            assert_eq!(page.chapter_index, index);
            assert_eq!(
                page.chapter.expect("chapter").paragraphs[0].len(),
                2_000_000
            );
            cursor = page.next_cursor;
            assert!(cursor.is_some());
        }
        let error =
            read_page_from_library(&database, book.id, cursor.clone()).expect_err("over budget");
        assert_eq!(
            serde_json::to_value(error).expect("json"),
            serde_json::json!({
                "kind": "document", "message": "the document contains more text than the reader supports"
            })
        );
        assert!(matches!(
            read_page_from_library(&database, book.id, cursor),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            read_from_library(&database, book.id),
            Err(AppError::Document(_))
        ));
        assert_eq!(
            serde_json::to_value(list_books(&database).expect("list")).expect("json"),
            before
        );
    }

    #[test]
    fn paginated_reads_preserve_empty_missing_and_oversize_errors() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("empty.epub");
        write_paged_epub(&path, &[""]);
        let book = import_into_library(&database, &path).expect("import");
        let error = read_page_from_library(&database, book.id, None).expect_err("empty");
        assert_eq!(
            serde_json::to_value(error).expect("json"),
            serde_json::json!({
                "kind": "document", "message": "the document does not contain readable text"
            })
        );
        std::fs::rename(&path, directory.path().join("moved.epub")).expect("move fixture");
        let page_error = read_page_from_library(&database, book.id, None).expect_err("missing");
        let full_error = read_from_library(&database, book.id).expect_err("missing full");
        assert_eq!(
            serde_json::to_value(page_error).expect("json"),
            serde_json::to_value(full_error).expect("json")
        );
        test_support::write_sparse_pdf(&path, document::MAX_BOOK_FILE_BYTES + 1);
        let error = read_page_from_library(&database, book.id, None).expect_err("grown");
        assert_eq!(
            serde_json::to_value(error).expect("json"),
            serde_json::json!({
                "kind": "validation", "message": "the file is larger than the 256 MiB supported limit"
            })
        );
        write_paged_epub(&path, &[&"x".repeat(4 * 1024 * 1024 + 1)]);
        let error = read_page_from_library(&database, book.id, None).expect_err("entry limit");
        assert_eq!(
            serde_json::to_value(error).expect("json"),
            serde_json::json!({
                "kind": "document", "message": "EPUB chapter OEBPS/c0.xhtml is larger than the supported limit"
            })
        );
        let unchanged = list_books(&database).expect("list");
        assert_eq!(unchanged.len(), 1);
        assert_eq!(unchanged[0].content_hash, book.content_hash);
        assert!(unchanged[0].progress.is_none());
    }

    #[test]
    fn paginated_pdf_reads_preserve_page_titles_and_skip_blank_pages() {
        use lopdf::{Object, dictionary};
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("pages.pdf");
        test_support::write_pdf(&path, Some("PDF sentence."), None);
        let mut pdf = lopdf::Document::load(&path).expect("pdf");
        let first_id = pdf.get_pages()[&1];
        let first = pdf.get_dictionary(first_id).expect("page").clone();
        let parent = first
            .get(b"Parent")
            .expect("parent")
            .as_reference()
            .expect("reference");
        let blank_id = pdf.add_object(dictionary! {
            "Type" => "Page", "Parent" => parent,
            "MediaBox" => vec![Object::Integer(0), 0.into(), 612.into(), 792.into()],
        });
        let last_id = pdf.add_object(first);
        let pages = pdf
            .get_object_mut(parent)
            .expect("pages")
            .as_dict_mut()
            .expect("dict");
        pages.set(
            "Kids",
            vec![Object::Reference(first_id), blank_id.into(), last_id.into()],
        );
        pages.set("Count", 3);
        pdf.save(&path).expect("save");
        let book = import_into_library(&database, &path).expect("import");
        let first = read_page_from_library(&database, book.id, None).expect("first");
        assert_eq!(first.format, BookFormat::Pdf);
        assert_eq!(first.chapter.expect("chapter").title, "Page 1");
        let last = read_page_from_library(&database, book.id, first.next_cursor).expect("last");
        assert_eq!(last.chapter_index, 1);
        assert_eq!(last.chapter.expect("chapter").title, "Page 3");
        assert!(last.next_cursor.is_none());
        assert_eq!(
            read_from_library(&database, book.id)
                .expect("full")
                .chapters
                .len(),
            2
        );
    }

    fn write_paged_epub(path: &Path, chapters: &[&str]) {
        use std::fmt::Write;

        let mut manifest = String::new();
        let mut spine = String::new();
        for i in 0..chapters.len() {
            write!(
                manifest,
                r#"<item id="c{i}" href="c{i}.xhtml" media-type="application/xhtml+xml"/>"#
            )
            .expect("write manifest");
            write!(spine, r#"<itemref idref="c{i}"/>"#).expect("write spine");
        }
        let opf = format!(
            "<package><metadata><title>Paged</title></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>"
        );
        let contents: Vec<_> = chapters
            .iter()
            .enumerate()
            .map(|(i, text)| {
                (
                    format!("OEBPS/c{i}.xhtml"),
                    format!("<html><body>{text}</body></html>"),
                )
            })
            .collect();
        let mut entries = vec![("OEBPS/content.opf", opf.as_bytes())];
        entries.extend(
            contents
                .iter()
                .map(|(name, text)| (name.as_str(), text.as_bytes())),
        );
        test_support::write_epub(path, &entries);
    }

    #[test]
    fn reads_imported_epub_content_through_the_library() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database_path = directory.path().join(db::DB_FILE_NAME);
        let database = Database::open(&database_path).expect("initialize");
        let path = directory.path().join("readable.epub");
        write_test_epub(&path);
        let imported = import_into_library(&database, &path).expect("import");

        let content = read_from_library(&database, imported.id).expect("content");
        assert_eq!(content.book_id, imported.id);
        assert_eq!(content.chapters.len(), 1);
        assert_eq!(content.chapters[0].title, "Sample Chapter");
        assert_eq!(
            content.chapters[0].paragraphs,
            vec!["Sample chapter text from the stored document."]
        );

        std::fs::remove_file(&path).expect("remove");
        assert!(read_from_library(&database, imported.id).is_err());
    }

    #[test]
    fn a_rejected_import_preserves_existing_library_records() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database_path = directory.path().join(db::DB_FILE_NAME);
        let database = Database::open(&database_path).expect("initialize");
        {
            let mut connection = db::open_connection(&database_path).expect("open");
            db::upsert_book(
                &mut connection,
                &db::NewBook {
                    content_hash: "existing".to_string(),
                    format: db::BookFormat::Epub,
                    path: "/tmp/existing.epub".to_string(),
                    title: "Existing Book".to_string(),
                    author: None,
                },
            )
            .expect("existing book");
        }

        let malformed = directory.path().join("broken.epub");
        std::fs::write(&malformed, b"not an archive").expect("write malformed");
        assert!(import_into_library(&database, Path::new(&malformed)).is_err());

        let connection = db::open_connection(&database_path).expect("open");
        let listed = db::list_books(&connection).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].title, "Existing Book");
    }

    #[test]
    fn marks_a_missing_file_as_unavailable() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database_path = directory.path().join(db::DB_FILE_NAME);
        let database = Database::open(&database_path).expect("initialize");
        let book = {
            let mut connection = db::open_connection(&database_path).expect("open");
            db::upsert_book(
                &mut connection,
                &db::NewBook {
                    content_hash: "missing".to_string(),
                    format: BookFormat::Epub,
                    path: "/definitely/not/here.epub".to_string(),
                    title: "Test Book".to_string(),
                    author: Some("Ada Lovelace".to_string()),
                },
            )
            .expect("insert")
        };

        let listed = list_books(&database).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, book.id);
        assert!(!listed[0].available);
    }

    #[test]
    fn reports_a_missing_document_file() {
        let book = Book {
            id: 1,
            content_hash: "hash".to_string(),
            format: BookFormat::Epub,
            path: "/nonexistent/tale-book.epub".to_string(),
            title: "Gone Book".to_string(),
            author: None,
            cover_path: None,
            favorite: false,
            status: ReadingStatus::Unread,
            added_at: 0,
            updated_at: 0,
            deleted_at: None,
            available: false,
            progress: None,
        };

        let error = read_content(&book).expect_err("missing file");
        assert!(matches!(error, AppError::Document(message) if message.contains("Gone Book")));
    }

    #[test]
    fn refuses_to_read_a_stored_file_larger_than_the_limit() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("grown.pdf");
        test_support::write_sparse_pdf(&path, crate::infra::document::MAX_BOOK_FILE_BYTES + 1);
        let book = Book {
            id: 1,
            content_hash: "hash".to_string(),
            format: BookFormat::Pdf,
            path: path.to_str().expect("utf-8 path").to_string(),
            title: "Grown Book".to_string(),
            author: None,
            cover_path: None,
            favorite: false,
            status: ReadingStatus::Unread,
            added_at: 0,
            updated_at: 0,
            deleted_at: None,
            available: true,
            progress: None,
        };

        let error = read_content(&book).expect_err("oversized file");
        assert!(
            matches!(&error, AppError::Validation(message) if message.contains("256 MiB")),
            "unexpected error: {error:?}"
        );
    }

    #[test]
    fn trashed_books_cannot_be_read_or_changed_until_restored() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = std::sync::Arc::new(
            Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("database"),
        );
        let path = directory.path().join("book.epub");
        write_test_epub(&path);
        let book = import_into_library(&database, &path).expect("import");
        let writer =
            ProgressWriter::new(std::sync::Arc::clone(&database), Duration::from_secs(3600))
                .expect("writer");

        trash_book(&database, book.id).expect("trash");
        assert!(
            read_book_cover(&database, book.id).is_ok(),
            "covers stay readable"
        );
        assert!(matches!(
            read_from_library(&database, book.id),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            read_page_from_library(&database, book.id, None),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            read_epub_archive(&database, book.id),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            set_favorite(&database, book.id, true),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            set_status(&database, book.id, ReadingStatus::Reading),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            queue_progress(&database, &writer, book.id, "chapter:0".to_string(), 1, 0),
            Err(AppError::NotFound(_))
        ));

        restore_book(&database, book.id).expect("restore");
        assert!(read_from_library(&database, book.id).is_ok());
        assert!(set_favorite(&database, book.id, true).is_ok());
    }
}
