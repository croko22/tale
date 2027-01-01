//! Highlights and notes of one book.
//!
//! Each annotation belongs to one book and one section: `section` is an EPUB
//! spine item id or a 1-based PDF page number, and the offsets are half-open
//! UTF-16 offsets into that section's source text. `quote` is the exact
//! highlighted text so a reader can tell when the offsets no longer match.

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::error::AppError;
use crate::infra::db;

const MAX_SECTION_BYTES: usize = 1024;
const MAX_QUOTE_CHARS: usize = 20_000;
const MAX_NOTE_CHARS: usize = 10_000;

/// Highlight color of an annotation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum HighlightColor {
    /// Yellow highlight.
    Yellow,
    /// Green highlight.
    Green,
    /// Blue highlight.
    Blue,
    /// Pink highlight.
    Pink,
    /// Purple highlight.
    Purple,
}

impl HighlightColor {
    /// Returns the lowercase name stored in the `annotations.color` column,
    /// which matches the serialized IPC value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Yellow => "yellow",
            Self::Green => "green",
            Self::Blue => "blue",
            Self::Pink => "pink",
            Self::Purple => "purple",
        }
    }

    /// Parses a stored color name; the inverse of [`Self::as_str`].
    ///
    /// Returns `None` for any other string, including different casing.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "yellow" => Some(Self::Yellow),
            "green" => Some(Self::Green),
            "blue" => Some(Self::Blue),
            "pink" => Some(Self::Pink),
            "purple" => Some(Self::Purple),
            _ => None,
        }
    }
}

/// A stored highlight or note on one section of a book.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Type)]
#[serde(rename_all = "camelCase")]
pub struct Annotation {
    /// Database row id.
    #[specta(type = specta_typescript::Number)]
    pub id: i64,
    /// Library book the annotation belongs to.
    #[specta(type = specta_typescript::Number)]
    pub book_id: i64,
    /// EPUB spine item id or 1-based PDF page number.
    pub section: String,
    /// Start of the highlighted range in UTF-16 code units.
    #[specta(type = specta_typescript::Number)]
    pub start: i64,
    /// Exclusive end of the highlighted range in UTF-16 code units.
    #[specta(type = specta_typescript::Number)]
    pub end: i64,
    /// Exact text covered by the range when the annotation was created.
    pub quote: String,
    /// Highlight color.
    pub color: HighlightColor,
    /// User note, stored without surrounding whitespace.
    pub note: String,
    /// Creation time in Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub created_at: i64,
    /// Last change time in Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub updated_at: i64,
}

/// Input for creating a highlight or note.
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NewAnnotation {
    /// EPUB spine item id or 1-based PDF page number.
    pub section: String,
    /// Start of the highlighted range in UTF-16 code units.
    pub start: u32,
    /// Exclusive end of the highlighted range in UTF-16 code units.
    pub end: u32,
    /// Exact text covered by the range.
    pub quote: String,
    /// Highlight color.
    pub color: HighlightColor,
    /// Initial note; surrounding whitespace is trimmed before storage.
    pub note: String,
}

/// Lists every annotation of one shelved book in creation order.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is unknown or trashed, and
/// [`AppError::Database`] when the query fails.
pub fn list(connection: &Connection, book_id: i64) -> Result<Vec<Annotation>, AppError> {
    db::get_book(connection, book_id)?;
    let mut statement = connection.prepare_cached(
        "SELECT id, book_id, section, start_offset, end_offset, quote, color, note,
                created_at, updated_at
         FROM annotations
         WHERE book_id = ?1
         ORDER BY id",
    )?;
    let rows = statement.query_map([book_id], annotation_from_row)?;
    let mut annotations = Vec::new();
    for row in rows {
        annotations.push(row?);
    }
    Ok(annotations)
}

/// Adds one annotation to a shelved book and returns the stored record.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for invalid annotation fields,
/// [`AppError::NotFound`] when the book is unknown or trashed, and
/// [`AppError::Database`] when the write fails.
pub fn add(
    connection: &Connection,
    book_id: i64,
    annotation: &NewAnnotation,
) -> Result<Annotation, AppError> {
    let note = validate(annotation)?;
    db::get_book(connection, book_id)?;
    let now = db::now_millis();
    let stored = connection
        .prepare_cached(
            "INSERT INTO annotations
                (book_id, section, start_offset, end_offset, quote, color, note,
                 created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             RETURNING id, book_id, section, start_offset, end_offset, quote, color, note,
                       created_at, updated_at",
        )?
        .query_row(
            params![
                book_id,
                annotation.section,
                i64::from(annotation.start),
                i64::from(annotation.end),
                annotation.quote,
                annotation.color.as_str(),
                note,
                now
            ],
            annotation_from_row,
        )?;
    Ok(stored)
}

/// Changes one annotation's color and note and returns the updated record.
///
/// # Errors
///
/// Returns [`AppError::Validation`] when the note is too long,
/// [`AppError::NotFound`] when the annotation is unknown, and
/// [`AppError::Database`] when the update fails.
pub fn update(
    connection: &Connection,
    id: i64,
    color: HighlightColor,
    note: &str,
) -> Result<Annotation, AppError> {
    let note = validate_note(note)?;
    let changed = connection
        .prepare_cached(
            "UPDATE annotations SET color = ?1, note = ?2, updated_at = ?3 WHERE id = ?4",
        )?
        .execute(params![color.as_str(), note, db::now_millis(), id])?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("annotation {id} was not found")));
    }
    find(connection, id)
}

/// Deletes one annotation.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the annotation is unknown and
/// [`AppError::Database`] when the delete fails.
pub fn remove(connection: &Connection, id: i64) -> Result<(), AppError> {
    let changed = connection
        .prepare_cached("DELETE FROM annotations WHERE id = ?1")?
        .execute([id])?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("annotation {id} was not found")));
    }
    Ok(())
}

fn validate(annotation: &NewAnnotation) -> Result<&str, AppError> {
    if annotation.end <= annotation.start {
        return Err(AppError::Validation(
            "the highlight must end after it starts".to_string(),
        ));
    }
    if annotation.section.is_empty() {
        return Err(AppError::Validation(
            "the section cannot be empty".to_string(),
        ));
    }
    if annotation.section.len() > MAX_SECTION_BYTES {
        return Err(AppError::Validation("the section is too long".to_string()));
    }
    if annotation.quote.trim().is_empty() {
        return Err(AppError::Validation(
            "the quote cannot be blank".to_string(),
        ));
    }
    if annotation.quote.chars().count() > MAX_QUOTE_CHARS {
        return Err(AppError::Validation("select a shorter passage".to_string()));
    }
    validate_note(&annotation.note)
}

fn validate_note(note: &str) -> Result<&str, AppError> {
    let trimmed = note.trim();
    if trimmed.chars().count() > MAX_NOTE_CHARS {
        return Err(AppError::Validation("the note is too long".to_string()));
    }
    Ok(trimmed)
}

fn find(connection: &Connection, id: i64) -> Result<Annotation, AppError> {
    connection
        .prepare_cached(
            "SELECT id, book_id, section, start_offset, end_offset, quote, color, note,
                    created_at, updated_at
             FROM annotations
             WHERE id = ?1",
        )?
        .query_row([id], annotation_from_row)
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("annotation {id} was not found")))
}

fn annotation_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Annotation> {
    let color: String = row.get("color")?;
    let color = HighlightColor::parse(&color).ok_or_else(|| {
        let index = row.as_ref().column_index("color").unwrap_or_default();
        rusqlite::Error::InvalidColumnType(
            index,
            format!("color={color}"),
            rusqlite::types::Type::Text,
        )
    })?;
    Ok(Annotation {
        id: row.get("id")?,
        book_id: row.get("book_id")?,
        section: row.get("section")?,
        start: row.get("start_offset")?,
        end: row.get("end_offset")?,
        quote: row.get("quote")?,
        color,
        note: row.get("note")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use rusqlite::Connection;

    use super::{Annotation, HighlightColor, NewAnnotation, add, list, remove, update};
    use crate::error::AppError;
    use crate::infra::db::{self, BookFormat, Database, NewBook};

    const V4_SCHEMA: &str = "
CREATE TABLE books (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    content_hash  TEXT    NOT NULL UNIQUE,
    format        TEXT    NOT NULL CHECK (format IN ('epub', 'pdf')),
    path          TEXT    NOT NULL,
    title         TEXT    NOT NULL,
    author        TEXT,
    cover_path    TEXT,
    favorite      INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    status        TEXT    NOT NULL DEFAULT 'unread'
                          CHECK (status IN ('unread', 'reading', 'finished')),
    added_at      INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    deleted_at    INTEGER
);
CREATE TABLE reading_progress (
    book_id         INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    locator         TEXT,
    locator_version INTEGER NOT NULL DEFAULT 1,
    sentence_index  INTEGER,
    updated_at      INTEGER NOT NULL
);
CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE INDEX idx_books_added_at_id ON books(added_at DESC, id DESC);
PRAGMA user_version = 4;
INSERT INTO books
    (content_hash, format, path, title, author, favorite, status, added_at, updated_at)
VALUES ('v4-hash', 'epub', '/tmp/v4.epub', 'Kept Book', 'Ada Lovelace', 1, 'reading', 10, 10);
INSERT INTO reading_progress
    (book_id, locator, locator_version, sentence_index, updated_at)
VALUES (1, 'chapter:3', 1, 42, 11);
INSERT INTO settings (key, value) VALUES ('voice.id', 'es_MX-claude-high');
";

    fn database() -> (tempfile::TempDir, Database) {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("open");
        (directory, database)
    }

    fn add_book(database: &Database, hash: &str) -> db::Book {
        database
            .with(|connection| {
                db::upsert_book(
                    connection,
                    &NewBook {
                        content_hash: hash.to_string(),
                        format: BookFormat::Epub,
                        path: format!("/tmp/{hash}.epub"),
                        title: "Test Book".to_string(),
                        author: Some("Ada Lovelace".to_string()),
                    },
                )
            })
            .expect("insert book")
    }

    fn new_annotation(section: &str, start: u32, end: u32) -> NewAnnotation {
        NewAnnotation {
            section: section.to_string(),
            start,
            end,
            quote: "highlighted text".to_string(),
            color: HighlightColor::Yellow,
            note: String::new(),
        }
    }

    fn list_annotations(database: &Database, book_id: i64) -> Result<Vec<Annotation>, AppError> {
        database.with(|connection| list(connection, book_id))
    }

    fn annotation_count(database: &Database) -> i64 {
        database
            .with(|connection| {
                connection
                    .query_row("SELECT COUNT(*) FROM annotations", [], |row| row.get(0))
                    .map_err(AppError::from)
            })
            .expect("count annotations")
    }

    fn invalid_annotations(
        valid: &NewAnnotation,
    ) -> Vec<(&'static str, NewAnnotation, Option<&'static str>)> {
        vec![
            (
                "end equals start",
                NewAnnotation {
                    end: valid.start,
                    ..valid.clone()
                },
                None,
            ),
            (
                "end before start",
                NewAnnotation {
                    start: 8,
                    end: 4,
                    ..valid.clone()
                },
                None,
            ),
            (
                "empty section",
                NewAnnotation {
                    section: String::new(),
                    ..valid.clone()
                },
                None,
            ),
            (
                "section over 1024 bytes",
                NewAnnotation {
                    section: "é".repeat(513),
                    ..valid.clone()
                },
                None,
            ),
            (
                "blank quote",
                NewAnnotation {
                    quote: "   ".to_string(),
                    ..valid.clone()
                },
                None,
            ),
            (
                "quote over 20,000 characters",
                NewAnnotation {
                    quote: "a".repeat(20_001),
                    ..valid.clone()
                },
                Some("select a shorter passage"),
            ),
            (
                "note over 10,000 characters",
                NewAnnotation {
                    note: "a".repeat(10_001),
                    ..valid.clone()
                },
                Some("the note is too long"),
            ),
        ]
    }

    fn assert_invalid_annotation_writes_nothing(
        database: &Database,
        book_id: i64,
        label: &str,
        annotation: &NewAnnotation,
    ) -> AppError {
        let error = database
            .with(|connection| add(connection, book_id, annotation))
            .expect_err(label);
        assert!(
            matches!(error, AppError::Validation(_)),
            "{label}: {error:?}"
        );
        assert_eq!(annotation_count(database), 0, "{label} wrote a row");
        error
    }

    #[test]
    fn add_then_list_returns_every_field_and_in_order() {
        let (_directory, database) = database();
        let book = add_book(&database, "list-order");

        let mut first_input = new_annotation("chapter-1", 4, 19);
        first_input.quote = "First passage".to_string();
        first_input.color = HighlightColor::Pink;
        first_input.note = "  remember this  ".to_string();
        let mut second_input = new_annotation("page-2", 0, 6);
        second_input.quote = "Second".to_string();
        second_input.color = HighlightColor::Purple;

        let first = database
            .with(|connection| add(connection, book.id, &first_input))
            .expect("add first");
        let second = database
            .with(|connection| add(connection, book.id, &second_input))
            .expect("add second");

        assert!(first.id > 0);
        assert_eq!(first.book_id, book.id);
        assert_eq!(first.section, "chapter-1");
        assert_eq!(first.start, 4);
        assert_eq!(first.end, 19);
        assert_eq!(first.quote, "First passage");
        assert_eq!(first.color, HighlightColor::Pink);
        assert_eq!(first.note, "remember this");
        assert!(first.created_at > 0);
        assert_eq!(first.updated_at, first.created_at);

        assert!(second.id > first.id);
        assert_eq!(second.book_id, book.id);
        assert_eq!(second.section, "page-2");
        assert_eq!(second.start, 0);
        assert_eq!(second.end, 6);
        assert_eq!(second.quote, "Second");
        assert_eq!(second.color, HighlightColor::Purple);
        assert_eq!(second.note, "");
        assert!(second.created_at > 0);
        assert_eq!(second.updated_at, second.created_at);

        assert_eq!(
            list_annotations(&database, book.id).expect("list"),
            vec![first, second]
        );
    }

    #[test]
    fn update_changes_only_color_note_and_updated_at() {
        let (_directory, database) = database();
        let book = add_book(&database, "update-fields");
        let mut input = new_annotation("chapter-2", 8, 21);
        input.quote = "Quoted words".to_string();
        input.note = "before".to_string();
        let added = database
            .with(|connection| add(connection, book.id, &input))
            .expect("add");

        std::thread::sleep(Duration::from_millis(25));
        let updated = database
            .with(|connection| update(connection, added.id, HighlightColor::Green, "  after  "))
            .expect("update");

        assert_eq!(updated.id, added.id);
        assert_eq!(updated.book_id, added.book_id);
        assert_eq!(updated.section, added.section);
        assert_eq!(updated.start, added.start);
        assert_eq!(updated.end, added.end);
        assert_eq!(updated.quote, added.quote);
        assert_eq!(updated.created_at, added.created_at);
        assert_eq!(updated.color, HighlightColor::Green);
        assert_eq!(updated.note, "after");
        assert!(updated.updated_at > added.updated_at);
        assert_eq!(
            list_annotations(&database, book.id).expect("list"),
            vec![updated]
        );
    }

    #[test]
    fn remove_deletes_only_that_row() {
        let (_directory, database) = database();
        let book = add_book(&database, "remove-target");
        let other_book = add_book(&database, "remove-other");

        let removed = database
            .with(|connection| add(connection, book.id, &new_annotation("a", 0, 1)))
            .expect("add removed");
        let kept = database
            .with(|connection| add(connection, book.id, &new_annotation("b", 0, 2)))
            .expect("add kept");
        let other = database
            .with(|connection| add(connection, other_book.id, &new_annotation("c", 0, 3)))
            .expect("add other");

        database
            .with(|connection| remove(connection, removed.id))
            .expect("remove");

        assert_eq!(
            list_annotations(&database, book.id).expect("list same book"),
            vec![kept]
        );
        assert_eq!(
            list_annotations(&database, other_book.id).expect("list other book"),
            vec![other]
        );
        assert_eq!(annotation_count(&database), 2);
    }

    #[test]
    fn each_validation_error_writes_nothing() {
        let (_directory, database) = database();
        let book = add_book(&database, "validation");
        let valid = new_annotation("chapter-1", 0, 4);

        for (label, annotation, expected) in invalid_annotations(&valid) {
            let error =
                assert_invalid_annotation_writes_nothing(&database, book.id, label, &annotation);
            if let Some(expected) = expected {
                assert!(
                    matches!(&error, AppError::Validation(message) if message == expected),
                    "{label}: {error:?}"
                );
            }
        }

        let added = database
            .with(|connection| add(connection, book.id, &valid))
            .expect("valid annotation");
        let long_note = database
            .with(|connection| {
                update(
                    connection,
                    added.id,
                    HighlightColor::Blue,
                    &"a".repeat(10_001),
                )
            })
            .expect_err("long update note");
        assert!(
            matches!(&long_note, AppError::Validation(message) if message == "the note is too long"),
            "unexpected error: {long_note:?}"
        );
        assert_eq!(
            list_annotations(&database, book.id).expect("list"),
            vec![added]
        );
    }

    #[test]
    fn unknown_book_is_not_found_and_writes_nothing() {
        let (_directory, database) = database();
        let book = add_book(&database, "known-book");
        let missing = book.id + 99;

        let list_error = list_annotations(&database, missing).expect_err("list missing");
        assert!(
            matches!(&list_error, AppError::NotFound(message)
                if message == &format!("book {missing} was not found")),
            "unexpected error: {list_error:?}"
        );

        let add_error = database
            .with(|connection| add(connection, missing, &new_annotation("c", 0, 2)))
            .expect_err("add missing");
        assert!(
            matches!(&add_error, AppError::NotFound(message)
                if message == &format!("book {missing} was not found")),
            "unexpected error: {add_error:?}"
        );
        assert_eq!(annotation_count(&database), 0);
    }

    #[test]
    fn trashed_book_is_not_found_for_listing_and_adding() {
        let (_directory, database) = database();
        let book = add_book(&database, "trashed");
        database
            .with(|connection| add(connection, book.id, &new_annotation("c", 0, 2)))
            .expect("add");
        database
            .with(|connection| db::trash_book(connection, book.id))
            .expect("trash");

        let list_error = list_annotations(&database, book.id).expect_err("list trashed");
        assert!(
            matches!(&list_error, AppError::NotFound(message)
                if message == &format!("book {} was not found", book.id)),
            "unexpected error: {list_error:?}"
        );
        let add_error = database
            .with(|connection| add(connection, book.id, &new_annotation("d", 0, 3)))
            .expect_err("add trashed");
        assert!(
            matches!(&add_error, AppError::NotFound(message)
                if message == &format!("book {} was not found", book.id)),
            "unexpected error: {add_error:?}"
        );
        assert_eq!(annotation_count(&database), 1);
    }

    #[test]
    fn unknown_annotation_id_is_not_found_for_update_and_remove() {
        let (_directory, database) = database();
        let book = add_book(&database, "unknown-annotation");
        let existing = database
            .with(|connection| add(connection, book.id, &new_annotation("c", 0, 2)))
            .expect("add");
        let missing = existing.id + 10;

        let update_error = database
            .with(|connection| update(connection, missing, HighlightColor::Blue, "note"))
            .expect_err("update missing");
        assert!(
            matches!(&update_error, AppError::NotFound(message)
                if message == &format!("annotation {missing} was not found")),
            "unexpected error: {update_error:?}"
        );

        let remove_error = database
            .with(|connection| remove(connection, missing))
            .expect_err("remove missing");
        assert!(
            matches!(&remove_error, AppError::NotFound(message)
                if message == &format!("annotation {missing} was not found")),
            "unexpected error: {remove_error:?}"
        );
        assert_eq!(
            list_annotations(&database, book.id).expect("list"),
            vec![existing]
        );
    }

    #[test]
    fn permanently_deleting_a_book_deletes_its_annotations() {
        let (_directory, database) = database();
        let book = add_book(&database, "deleted-book");
        let other_book = add_book(&database, "kept-book");
        database
            .with(|connection| add(connection, book.id, &new_annotation("a", 0, 1)))
            .expect("add deleted");
        let kept = database
            .with(|connection| add(connection, other_book.id, &new_annotation("b", 0, 2)))
            .expect("add kept");

        database
            .with(|connection| db::trash_book(connection, book.id))
            .expect("trash");
        database
            .with(|connection| db::delete_book_permanently(connection, book.id))
            .expect("delete permanently");

        let remaining: i64 = database
            .with(|connection| {
                connection
                    .query_row(
                        "SELECT COUNT(*) FROM annotations WHERE book_id = ?1",
                        [book.id],
                        |row| row.get(0),
                    )
                    .map_err(AppError::from)
            })
            .expect("count deleted annotations");
        assert_eq!(remaining, 0);
        assert_eq!(
            list_annotations(&database, other_book.id).expect("list other book"),
            vec![kept]
        );
    }

    #[test]
    fn trashing_and_restoring_a_book_keeps_its_annotations() {
        let (_directory, database) = database();
        let book = add_book(&database, "restored-book");
        let annotation = database
            .with(|connection| add(connection, book.id, &new_annotation("a", 0, 1)))
            .expect("add");

        database
            .with(|connection| db::trash_book(connection, book.id))
            .expect("trash");
        database
            .with(|connection| db::restore_book(connection, book.id))
            .expect("restore");

        assert_eq!(
            list_annotations(&database, book.id).expect("list restored"),
            vec![annotation]
        );
    }

    #[test]
    fn reimporting_the_same_content_hash_keeps_annotations() {
        let (_directory, database) = database();
        let book = add_book(&database, "reimported-book");
        let annotation = database
            .with(|connection| add(connection, book.id, &new_annotation("a", 0, 1)))
            .expect("add");

        let reimported = database
            .with(|connection| {
                db::upsert_book(
                    connection,
                    &NewBook {
                        content_hash: "reimported-book".to_string(),
                        format: BookFormat::Epub,
                        path: "/tmp/reimported.epub".to_string(),
                        title: "Updated Title".to_string(),
                        author: Some("Ada Lovelace".to_string()),
                    },
                )
            })
            .expect("reimport");

        assert_eq!(reimported.id, book.id);
        assert_eq!(reimported.title, "Updated Title");
        assert_eq!(
            list_annotations(&database, book.id).expect("list"),
            vec![annotation]
        );
    }

    #[test]
    fn a_version_4_database_with_data_migrates_to_version_5() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(db::DB_FILE_NAME);
        {
            let connection = Connection::open(&path).expect("create fixture");
            connection.execute_batch(V4_SCHEMA).expect("v4 fixture");
        }

        let database = Database::open(&path).expect("migrate v4 database");
        database
            .with(|connection| {
                let version: i64 =
                    connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
                assert_eq!(version, 5);

                let table_count: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                     WHERE type = 'table' AND name = 'annotations'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(table_count, 1);

                let book = db::find_by_hash(connection, "v4-hash")?.expect("book kept");
                assert_eq!(book.id, 1);
                assert_eq!(book.title, "Kept Book");
                assert_eq!(book.author.as_deref(), Some("Ada Lovelace"));
                assert!(book.favorite);
                assert_eq!(book.status, db::ReadingStatus::Reading);
                let progress = book.progress.expect("progress kept");
                assert_eq!(progress.locator.as_deref(), Some("chapter:3"));
                assert_eq!(progress.locator_version, 1);
                assert_eq!(progress.sentence_index, Some(42));
                assert_eq!(
                    db::setting(connection, "voice.id")?.as_deref(),
                    Some("es_MX-claude-high")
                );
                assert_eq!(list(connection, book.id)?, Vec::<Annotation>::new());
                Ok(())
            })
            .expect("checks");
    }
}
