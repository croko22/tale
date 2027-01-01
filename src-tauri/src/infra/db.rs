//! SQLite persistence for the library: the shared [`Database`] connection,
//! ordered schema migrations, and the book and reading-progress records.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::error::AppError;

/// Database file name inside the app data directory.
pub const DB_FILE_NAME: &str = "tale.db";

/// The app's single SQLite connection, shared by every command.
///
/// Tauri manages it as `Arc<Database>`. Commands clone the `Arc` into their
/// blocking task and lock the connection only there, so the lock is never held
/// across an `.await`. SQLite serializes writers anyway; one connection behind a
/// mutex removes `SQLITE_BUSY` between commands and keeps the statement cache warm.
pub struct Database {
    connection: Mutex<Connection>,
}

impl Database {
    /// Opens (creating when absent) and migrates the database at `path`.
    ///
    /// Schema v3 retains the original nullable trash timestamp. Opening does not
    /// restore trashed books; only an explicit [`upsert_book`] reimport does.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Database`] when SQLite cannot open the file, apply
    /// pragmas, or migrate it, or when the schema is newer than this build.
    pub fn open(path: &Path) -> Result<Self, AppError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut connection = open_connection(path)?;
        migrate(&mut connection)?;
        Ok(Self::new(connection))
    }

    /// Wraps an already configured connection.
    pub(crate) fn new(connection: Connection) -> Self {
        Self {
            connection: Mutex::new(connection),
        }
    }

    /// Runs `work` with exclusive access to the connection.
    ///
    /// Call this only from blocking code. When an earlier task panicked while
    /// holding the lock, this call reports [`AppError::Internal`] instead of
    /// panicking, rolls back any transaction the panic left open, and clears the
    /// poison so later calls proceed.
    ///
    /// # Errors
    ///
    /// Returns the error from `work`, or [`AppError::Internal`] for a poisoned lock.
    pub fn with<T>(
        &self,
        work: impl FnOnce(&mut Connection) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        let mut connection = match self.connection.lock() {
            Ok(connection) => connection,
            Err(poisoned) => {
                let connection = poisoned.into_inner();
                if !connection.is_autocommit() {
                    // Best effort: the error below is what the caller sees.
                    let _ = connection.execute_batch("ROLLBACK");
                }
                drop(connection);
                self.connection.clear_poison();
                return Err(AppError::Internal(
                    "the database connection was interrupted by an earlier failure; retry"
                        .to_string(),
                ));
            }
        };
        work(&mut connection)
    }
}

/// Opens a connection with the project-wide safety pragmas.
///
/// Existing files are version-checked through a read-only SQLite connection
/// before opening a writer or changing journal mode. SQLite reads committed WAL
/// frames too; this deliberately does not use `immutable` or inspect raw headers.
/// Rejection does not write database/WAL contents, but SQLite may initialize or
/// update the `-shm` coordination file when reading a WAL database. This is not a
/// guarantee against another process concurrently changing the schema or files.
///
/// # Errors
///
/// Returns [`AppError::Database`] when SQLite cannot open the file, apply pragmas,
/// or read a supported schema version, and [`AppError::Io`] for filesystem errors.
pub fn open_connection(path: &Path) -> Result<Connection, AppError> {
    if path.try_exists()? {
        let preflight = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        supported_version(&preflight)?;
    }
    let connection = Connection::open(path)?;
    supported_version(&connection)?;
    connection.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA foreign_keys = ON;
         PRAGMA busy_timeout = 5000;",
    )?;
    Ok(connection)
}

/// Creates the database file when absent and applies versioned migrations.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the schema cannot be created or is newer
/// than this build understands.
pub fn initialize(path: &Path) -> Result<(), AppError> {
    Database::open(path).map(drop)
}

/// Reads one persisted application setting, if present.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the query fails.
pub fn setting(connection: &Connection, key: &str) -> Result<Option<String>, AppError> {
    Ok(connection
        .query_row("SELECT value FROM settings WHERE key = ?1", [key], |row| {
            row.get(0)
        })
        .optional()?)
}

/// Writes one persisted application setting, replacing an earlier value.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the write fails.
pub fn set_setting(connection: &Connection, key: &str, value: &str) -> Result<(), AppError> {
    connection.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )?;
    Ok(())
}

/// Applies every migration past the stored `user_version`.
///
/// `user_version` counts applied entries of [`MIGRATIONS`]. Each migration and
/// its version bump commit in one transaction, so a failure leaves the database
/// at the last complete version.
fn migrate(connection: &mut Connection) -> Result<(), AppError> {
    let version = supported_version(connection)?;
    // A negative version was never written by this app; treat it as empty.
    let applied = usize::try_from(version).unwrap_or(0);
    for (index, migration) in MIGRATIONS.iter().enumerate().skip(applied) {
        let transaction = connection.transaction()?;
        transaction.execute_batch(migration)?;
        let next = i64::try_from(index + 1)
            .map_err(|_| AppError::Database("too many migrations".into()))?;
        transaction.pragma_update(None, "user_version", next)?;
        transaction.commit()?;
    }
    Ok(())
}

/// Reads the version through SQLite (including WAL) without changing the schema.
fn supported_version(connection: &Connection) -> Result<i64, AppError> {
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(AppError::Database(
            format!(
                "database schema version {version} is newer than supported version {SCHEMA_VERSION}"
            )
            .into(),
        ));
    }
    Ok(version)
}

/// Ordered schema migrations. Append only; never edit a shipped entry.
const MIGRATIONS: &[&str] = &[
    SCHEMA_V1,
    MIGRATION_2_LIST_ORDER_INDEX,
    MIGRATION_3_BOOK_TRASH,
    MIGRATION_4_VOICE_SETTINGS,
    MIGRATION_5_ANNOTATIONS,
];

#[allow(clippy::cast_possible_wrap)]
const SCHEMA_VERSION: i64 = MIGRATIONS.len() as i64;

/// Drops `idx_books_title` (no query filters or sorts by title) and replaces the
/// `added_at`-only index with one that serves `ORDER BY b.added_at DESC, b.id DESC`
/// without a temporary sort.
const MIGRATION_2_LIST_ORDER_INDEX: &str = "
DROP INDEX IF EXISTS idx_books_title;
DROP INDEX IF EXISTS idx_books_added_at;
CREATE INDEX IF NOT EXISTS idx_books_added_at_id ON books(added_at DESC, id DESC);
";

/// Marks a book as trashed. The timestamp says when it was moved; `NULL` means
/// the book is on the shelf. The source file is never touched.
const MIGRATION_3_BOOK_TRASH: &str = "
ALTER TABLE books ADD COLUMN deleted_at INTEGER;
";

/// Small durable key/value store for application preferences such as the
/// selected voice. Never used for reading progress.
const MIGRATION_4_VOICE_SETTINGS: &str = "
CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
";

/// Highlights and notes attached to one section of a book. Offsets are half-open
/// UTF-16 coordinates into the section's source text; annotations cascade when
/// their book is permanently deleted.
const MIGRATION_5_ANNOTATIONS: &str = "
CREATE TABLE annotations (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    book_id      INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
    section      TEXT    NOT NULL,
    start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
    end_offset   INTEGER NOT NULL CHECK (end_offset > start_offset),
    quote        TEXT    NOT NULL,
    color        TEXT    NOT NULL CHECK (color IN ('yellow', 'green', 'blue', 'pink', 'purple')),
    note         TEXT    NOT NULL DEFAULT '',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);
CREATE INDEX idx_annotations_book ON annotations(book_id);
";

const SCHEMA_V1: &str = "
CREATE TABLE IF NOT EXISTS books (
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
    updated_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reading_progress (
    book_id         INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    locator         TEXT,
    locator_version INTEGER NOT NULL DEFAULT 1,
    sentence_index  INTEGER,
    updated_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_books_title ON books(title);
CREATE INDEX IF NOT EXISTS idx_books_added_at ON books(added_at DESC);
";

/// Supported document formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum BookFormat {
    /// EPUB 2 or 3 package.
    Epub,
    /// PDF document.
    Pdf,
}

impl BookFormat {
    /// Returns the lowercase name stored in the `books.format` column, which
    /// matches the serialized IPC value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Epub => "epub",
            Self::Pdf => "pdf",
        }
    }

    /// Parses a stored format name; the inverse of [`Self::as_str`].
    ///
    /// Returns `None` for any other string, including different casing.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "epub" => Some(Self::Epub),
            "pdf" => Some(Self::Pdf),
            _ => None,
        }
    }
}

/// User-visible reading status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum ReadingStatus {
    /// Not started; the status of a newly imported book.
    Unread,
    /// In progress.
    Reading,
    /// Read to the end.
    Finished,
}

impl ReadingStatus {
    /// Returns the lowercase name stored in the `books.status` column, which
    /// matches the serialized IPC value.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unread => "unread",
            Self::Reading => "reading",
            Self::Finished => "finished",
        }
    }

    /// Parses a stored status name; the inverse of [`Self::as_str`].
    ///
    /// Returns `None` for any other string, including different casing.
    #[must_use]
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "unread" => Some(Self::Unread),
            "reading" => Some(Self::Reading),
            "finished" => Some(Self::Finished),
            _ => None,
        }
    }
}

/// Durable progress shape reserved for M3/M4.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ReadingProgress {
    /// Opaque position string written by the reader.
    pub locator: Option<String>,
    /// Version of the locator scheme, so old locators can be migrated.
    #[specta(type = specta_typescript::Number)]
    pub locator_version: i64,
    /// Index of the current sentence; never negative.
    #[specta(type = Option<specta_typescript::Number>)]
    pub sentence_index: Option<i64>,
    /// Last write time in Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub updated_at: i64,
}

/// A library record returned to the frontend.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    /// Database row id.
    #[specta(type = specta_typescript::Number)]
    pub id: i64,
    /// Lowercase hexadecimal BLAKE3 hash of the file; the book's identity.
    pub content_hash: String,
    /// Document format.
    pub format: BookFormat,
    /// Canonical path of the file as last imported.
    pub path: String,
    /// Title from the document metadata, or the file stem.
    pub title: String,
    /// Author from the document metadata, when present.
    pub author: Option<String>,
    /// Cached cover thumbnail path; not populated yet.
    pub cover_path: Option<String>,
    /// Whether the user marked the book as a favorite.
    pub favorite: bool,
    /// User-visible reading status.
    pub status: ReadingStatus,
    /// First import time in Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub added_at: i64,
    /// Last change time in Unix milliseconds.
    #[specta(type = specta_typescript::Number)]
    pub updated_at: i64,
    /// When the book was moved to the trash, or `None` while it is on the shelf.
    #[specta(type = Option<specta_typescript::Number>)]
    pub deleted_at: Option<i64>,
    /// Whether the saved file still exists. Set by the library use cases;
    /// records read straight from the database carry `false`.
    pub available: bool,
    /// Saved reading position, when any.
    pub progress: Option<ReadingProgress>,
}

/// Metadata and identity produced by the import inspector.
#[derive(Debug, Clone)]
pub struct NewBook {
    /// Lowercase hexadecimal BLAKE3 hash of the file.
    pub content_hash: String,
    /// Document format.
    pub format: BookFormat,
    /// Canonical path of the inspected file.
    pub path: String,
    /// Title from the document metadata, or the file stem.
    pub title: String,
    /// Author from the document metadata, when present.
    pub author: Option<String>,
}

/// Shared projection for every book read path.
///
/// The column aliases are the interface `book_from_row` reads, so the
/// projection and its mapper stay in one place.
const BOOK_SELECT: &str =
    "SELECT b.id, b.content_hash, b.format, b.path, b.title, b.author, b.cover_path,
            b.favorite, b.status, b.added_at, b.updated_at, b.deleted_at,
            p.locator, p.locator_version, p.sentence_index,
            p.updated_at AS progress_updated_at
     FROM books b
     LEFT JOIN reading_progress p ON p.book_id = b.id";

/// Lists shelved books, newest first, with progress; trashed rows stay hidden.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the query fails.
pub fn list_books(connection: &Connection) -> Result<Vec<Book>, AppError> {
    let mut statement = connection.prepare_cached(&format!(
        "{BOOK_SELECT} WHERE b.deleted_at IS NULL ORDER BY b.added_at DESC, b.id DESC"
    ))?;
    let rows = statement.query_map([], book_from_row)?;
    let mut books = Vec::new();
    for row in rows {
        books.push(row?);
    }
    Ok(books)
}

/// Finds one shelved book by its content hash; trash is not a readable book.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the query fails.
pub fn find_by_hash(connection: &Connection, hash: &str) -> Result<Option<Book>, AppError> {
    let book = connection
        .prepare_cached(&format!(
            "{BOOK_SELECT} WHERE b.content_hash = ?1 AND b.deleted_at IS NULL"
        ))?
        .query_row([hash], book_from_row)
        .optional()?;
    Ok(book)
}

/// Inserts a book or refreshes its path and metadata without touching user state.
///
/// The content hash is the identity. Favorite, status, and progress survive a
/// reimport of the same bytes. An explicit reimport also revives a trashed row;
/// ordinary reads and database opening never clear its deletion timestamp.
///
/// # Errors
///
/// Returns [`AppError::Database`] when the transaction fails.
pub fn upsert_book(connection: &mut Connection, new_book: &NewBook) -> Result<Book, AppError> {
    let now = now_millis();
    let transaction = connection.transaction()?;
    let id: i64 = transaction
        .prepare_cached(
            "INSERT INTO books
            (content_hash, format, path, title, author, favorite, status, added_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 0, 'unread', ?6, ?6)
         ON CONFLICT(content_hash) DO UPDATE SET
            path = excluded.path,
            format = excluded.format,
            title = excluded.title,
            author = excluded.author,
            updated_at = excluded.updated_at,
            deleted_at = NULL
         RETURNING id",
        )?
        .query_row(
            params![
                new_book.content_hash,
                new_book.format.as_str(),
                new_book.path,
                new_book.title,
                new_book.author,
                now
            ],
            |row| row.get(0),
        )?;
    transaction.commit()?;
    get_book(connection, id)
}

/// Returns one shelved book by id without reviving a trashed row.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown or trashed id and
/// [`AppError::Database`] when the query fails.
pub fn get_book(connection: &Connection, id: i64) -> Result<Book, AppError> {
    connection
        .prepare_cached(&format!(
            "{BOOK_SELECT} WHERE b.id = ?1 AND b.deleted_at IS NULL"
        ))?
        .query_row([id], book_from_row)
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("book {id} was not found")))
}

/// Sets the favorite flag and returns the updated record.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is absent or trashed and
/// [`AppError::Database`] when the update fails.
pub fn set_favorite(connection: &Connection, id: i64, favorite: bool) -> Result<Book, AppError> {
    let changed = connection
        .prepare_cached(
            "UPDATE books SET favorite = ?1, updated_at = ?2
             WHERE id = ?3 AND deleted_at IS NULL",
        )?
        .execute(params![i64::from(favorite), now_millis(), id])?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("book {id} was not found")));
    }
    get_book(connection, id)
}

/// Sets the reading status and returns the updated record.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is absent or trashed and
/// [`AppError::Database`] when the update fails.
pub fn set_status(
    connection: &Connection,
    id: i64,
    status: ReadingStatus,
) -> Result<Book, AppError> {
    let changed = connection
        .prepare_cached(
            "UPDATE books SET status = ?1, updated_at = ?2
             WHERE id = ?3 AND deleted_at IS NULL",
        )?
        .execute(params![status.as_str(), now_millis(), id])?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("book {id} was not found")));
    }
    get_book(connection, id)
}

/// Moves a book to the trash and returns the updated record.
///
/// Trashing is idempotent: a book already in the trash keeps its original
/// deletion time. The source file is never touched.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is absent and
/// [`AppError::Database`] when the update fails.
pub fn trash_book(connection: &Connection, id: i64) -> Result<Book, AppError> {
    let changed = connection
        .prepare_cached(
            "UPDATE books
                SET deleted_at = COALESCE(deleted_at, ?1), updated_at = ?2
              WHERE id = ?3",
        )?
        .execute(params![now_millis(), now_millis(), id])?;
    if changed == 0 {
        return Err(AppError::NotFound(format!("book {id} was not found")));
    }
    get_book_record(connection, id)
}

/// Reads one record in any state, for trash, restore, cover, and deletion flows.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown id and [`AppError::Database`]
/// when the query fails.
pub fn get_book_record(connection: &Connection, id: i64) -> Result<Book, AppError> {
    connection
        .prepare_cached(&format!("{BOOK_SELECT} WHERE b.id = ?1"))?
        .query_row([id], book_from_row)
        .optional()?
        .ok_or_else(|| AppError::NotFound(format!("book {id} was not found")))
}

/// Returns a trashed book to the shelf and returns the updated record.
///
/// Restoring is idempotent: a book already on the shelf is returned unchanged.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is absent and
/// [`AppError::Database`] when the update fails.
pub fn restore_book(connection: &Connection, id: i64) -> Result<Book, AppError> {
    let changed = connection
        .prepare_cached(
            "UPDATE books
                SET deleted_at = NULL, updated_at = ?1
              WHERE id = ?2 AND deleted_at IS NOT NULL",
        )?
        .execute(params![now_millis(), id])?;
    if changed == 0 {
        return get_book(connection, id);
    }
    get_book(connection, id)
}

/// Permanently removes a trashed book record and its reading progress.
///
/// Only the database row is deleted. The source file stays where it is, and a
/// book on the shelf must be moved to the trash first.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] when the book is absent,
/// [`AppError::Validation`] when the book is still on the shelf, and
/// [`AppError::Database`] when the delete fails.
pub fn delete_book_permanently(connection: &Connection, id: i64) -> Result<(), AppError> {
    let changed = connection
        .prepare_cached("DELETE FROM books WHERE id = ?1 AND deleted_at IS NOT NULL")?
        .execute([id])?;
    if changed > 0 {
        return Ok(());
    }
    match get_book(connection, id) {
        Ok(_) => Err(AppError::Validation(
            "move the book to the trash before deleting it permanently".to_string(),
        )),
        Err(error) => Err(error),
    }
}

/// Saves the stable document location for one book and returns the updated record.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for a negative sentence index and
/// [`AppError::NotFound`] when the book is absent or trashed, and
/// [`AppError::Database`] when the write fails.
pub fn set_progress(
    connection: &Connection,
    id: i64,
    locator: &str,
    locator_version: i64,
    sentence_index: i64,
) -> Result<Book, AppError> {
    validate_sentence_index(sentence_index)?;
    // Check shelf membership before writing: the foreign key alone would allow
    // progress updates to a hidden trash row. Database::with holds the shared
    // connection lock throughout this operation.
    get_book(connection, id)?;
    let written = connection
        .prepare_cached(
            "INSERT INTO reading_progress
            (book_id, locator, locator_version, sentence_index, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(book_id) DO UPDATE SET
            locator = excluded.locator,
            locator_version = excluded.locator_version,
            sentence_index = excluded.sentence_index,
            updated_at = excluded.updated_at",
        )?
        .execute(params![
            id,
            locator,
            locator_version,
            sentence_index,
            now_millis()
        ]);
    match written {
        Err(error) if is_foreign_key_violation(&error) => {
            Err(AppError::NotFound(format!("book {id} was not found")))
        }
        Err(error) => Err(error.into()),
        Ok(_) => get_book(connection, id),
    }
}

/// Rejects a negative sentence index.
///
/// # Errors
///
/// Returns [`AppError::Validation`] when `sentence_index` is negative.
pub fn validate_sentence_index(sentence_index: i64) -> Result<(), AppError> {
    if sentence_index < 0 {
        return Err(AppError::Validation(
            "the sentence index cannot be negative".to_string(),
        ));
    }
    Ok(())
}

fn is_foreign_key_violation(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(failure, _)
            if failure.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY
    )
}

/// Reads a text column and parses it into an enum, reporting the column by
/// its position in the actual projection when the stored value is unknown.
fn parse_column<T>(
    row: &rusqlite::Row<'_>,
    column: &str,
    parse: fn(&str) -> Option<T>,
) -> rusqlite::Result<T> {
    let value: String = row.get(column)?;
    parse(&value).ok_or_else(|| {
        let index = row.as_ref().column_index(column).unwrap_or_default();
        rusqlite::Error::InvalidColumnType(
            index,
            format!("{column}={value}"),
            rusqlite::types::Type::Text,
        )
    })
}

fn book_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Book> {
    let format = parse_column(row, "format", BookFormat::parse)?;
    let status = parse_column(row, "status", ReadingStatus::parse)?;
    let progress_updated_at: Option<i64> = row.get("progress_updated_at")?;
    let locator: Option<String> = row.get("locator")?;
    let locator_version: Option<i64> = row.get("locator_version")?;
    let sentence_index: Option<i64> = row.get("sentence_index")?;
    let progress = progress_updated_at.map(|updated_at| ReadingProgress {
        locator,
        locator_version: locator_version.unwrap_or(1),
        sentence_index,
        updated_at,
    });

    Ok(Book {
        id: row.get("id")?,
        content_hash: row.get("content_hash")?,
        format,
        path: row.get("path")?,
        title: row.get("title")?,
        author: row.get("author")?,
        cover_path: row.get("cover_path")?,
        favorite: row.get::<_, i64>("favorite")? != 0,
        status,
        added_at: row.get("added_at")?,
        updated_at: row.get("updated_at")?,
        deleted_at: row.get("deleted_at")?,
        // The database cannot know whether the file still exists; the library
        // layer fills this in before a record leaves the backend.
        available: false,
        progress,
    })
}

/// Milliseconds since the Unix epoch, used for stable ordering and timestamps.
#[must_use]
pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new_book(hash: &str, path: &str) -> NewBook {
        NewBook {
            content_hash: hash.to_string(),
            format: BookFormat::Epub,
            path: path.to_string(),
            title: "Test Book".to_string(),
            author: Some("Ada Lovelace".to_string()),
        }
    }

    #[test]
    fn initializes_and_is_idempotent() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("first initialize");
        initialize(&path).expect("second initialize");
        let connection = open_connection(&path).expect("open");
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("version");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn upsert_by_hash_preserves_favorite_status_and_progress() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let original =
            upsert_book(&mut connection, &new_book("abc", "/tmp/first.epub")).expect("insert");
        set_favorite(&connection, original.id, true).expect("favorite");
        set_status(&connection, original.id, ReadingStatus::Reading).expect("status");
        connection
            .execute(
                "INSERT INTO reading_progress
                    (book_id, locator, locator_version, sentence_index, updated_at)
                 VALUES (?1, 'epubcfi(/6/4)', 1, 7, ?2)",
                params![original.id, now_millis()],
            )
            .expect("progress");

        let mut renamed = new_book("abc", "/tmp/renamed.epub");
        renamed.title = "Renamed Book".to_string();
        let updated = upsert_book(&mut connection, &renamed).expect("upsert");

        assert_eq!(updated.id, original.id);
        assert_eq!(updated.path, "/tmp/renamed.epub");
        assert_eq!(updated.title, "Renamed Book");
        assert!(updated.favorite);
        assert_eq!(updated.status, ReadingStatus::Reading);
        let progress = updated.progress.expect("progress preserved");
        assert_eq!(progress.sentence_index, Some(7));
    }

    #[test]
    fn trash_keeps_progress_and_restore_returns_the_book_to_the_shelf() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let source = directory.path().join("source.epub");
        std::fs::write(&source, b"book bytes").expect("source file");
        let inserted = upsert_book(
            &mut connection,
            &new_book("trash", source.to_str().expect("utf8 path")),
        )
        .expect("insert");
        set_progress(&connection, inserted.id, "chapter:2", 1, 9).expect("progress");

        let trashed = trash_book(&connection, inserted.id).expect("trash");
        let deleted_at = trashed.deleted_at.expect("deletion time");
        assert_eq!(
            trashed.progress.as_ref().and_then(|p| p.sentence_index),
            Some(9),
            "trashing keeps reading progress"
        );
        assert!(source.exists(), "trashing must not touch the source file");

        let again = trash_book(&connection, inserted.id).expect("trash twice");
        assert_eq!(again.deleted_at, Some(deleted_at), "trashing is idempotent");

        let restored = restore_book(&connection, inserted.id).expect("restore");
        assert_eq!(restored.deleted_at, None);
        assert_eq!(
            restored.progress.as_ref().and_then(|p| p.sentence_index),
            Some(9),
            "restoring keeps reading progress"
        );
        assert!(source.exists());

        let unchanged = restore_book(&connection, inserted.id).expect("restore twice");
        assert_eq!(unchanged.deleted_at, None, "restoring is idempotent");
    }

    #[test]
    fn permanent_deletion_removes_only_the_record_and_its_progress() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let source = directory.path().join("source.epub");
        std::fs::write(&source, b"book bytes").expect("source file");
        let inserted = upsert_book(
            &mut connection,
            &new_book("delete", source.to_str().expect("utf8 path")),
        )
        .expect("insert");
        set_progress(&connection, inserted.id, "chapter:1", 1, 4).expect("progress");
        trash_book(&connection, inserted.id).expect("trash");

        delete_book_permanently(&connection, inserted.id).expect("permanent delete");

        assert!(matches!(
            get_book(&connection, inserted.id),
            Err(AppError::NotFound(_))
        ));
        let progress_rows: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM reading_progress WHERE book_id = ?1",
                [inserted.id],
                |row| row.get(0),
            )
            .expect("progress count");
        assert_eq!(progress_rows, 0, "progress cascades with the record");
        assert!(
            source.exists(),
            "permanent deletion must not touch the source file"
        );
    }

    #[test]
    fn a_shelf_book_must_be_trashed_before_permanent_deletion() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let inserted =
            upsert_book(&mut connection, &new_book("shelf", "/tmp/shelf.epub")).expect("insert");

        let error = delete_book_permanently(&connection, inserted.id).expect_err("refused");
        assert!(
            matches!(&error, AppError::Validation(message)
                if message == "move the book to the trash before deleting it permanently"),
            "unexpected error: {error:?}"
        );
        assert!(get_book(&connection, inserted.id).is_ok(), "the book stays");

        assert!(matches!(
            trash_book(&connection, inserted.id + 1),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            restore_book(&connection, inserted.id + 1),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            delete_book_permanently(&connection, inserted.id + 1),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn reimporting_identical_content_revives_a_trashed_book() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let source = directory.path().join("source.epub");
        std::fs::write(&source, b"book bytes").expect("source file");
        let inserted = upsert_book(
            &mut connection,
            &new_book("revive", source.to_str().expect("utf8 path")),
        )
        .expect("insert");
        set_favorite(&connection, inserted.id, true).expect("favorite");
        set_progress(&connection, inserted.id, "chapter:3", 1, 2).expect("progress");
        trash_book(&connection, inserted.id).expect("trash");

        let revived = upsert_book(
            &mut connection,
            &new_book("revive", source.to_str().expect("utf8 path")),
        )
        .expect("re-import");

        assert_eq!(revived.id, inserted.id, "the identity is the content hash");
        assert_eq!(revived.deleted_at, None, "a re-import revives the record");
        assert!(revived.favorite);
        assert_eq!(
            revived.progress.as_ref().and_then(|p| p.sentence_index),
            Some(2)
        );
    }

    #[test]
    fn persists_records_across_connections() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        {
            let mut connection = open_connection(&path).expect("open");
            upsert_book(
                &mut connection,
                &new_book("persisted", "/tmp/persisted.epub"),
            )
            .expect("insert");
        }

        let connection = open_connection(&path).expect("reopen");
        let listed = list_books(&connection).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].content_hash, "persisted");
    }

    #[test]
    fn every_read_path_maps_the_same_projection() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let inserted = upsert_book(
            &mut connection,
            &new_book("read-model", "/tmp/read-model.epub"),
        )
        .expect("insert");
        set_favorite(&connection, inserted.id, true).expect("favorite");
        set_status(&connection, inserted.id, ReadingStatus::Finished).expect("status");
        connection
            .execute(
                "INSERT INTO reading_progress
                    (book_id, locator, locator_version, sentence_index, updated_at)
                 VALUES (?1, 'epubcfi(/6/8)', 1, 12, ?2)",
                params![inserted.id, now_millis()],
            )
            .expect("progress");

        let listed = list_books(&connection).expect("list");
        let by_hash = find_by_hash(&connection, "read-model")
            .expect("hash")
            .expect("found by hash");
        let by_id = get_book(&connection, inserted.id).expect("found by id");

        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, by_id.id);
        assert_eq!(by_hash.id, by_id.id);
        assert!(by_id.favorite);
        assert_eq!(by_id.status, ReadingStatus::Finished);
        let progress = by_id.progress.expect("progress");
        assert_eq!(progress.locator.as_deref(), Some("epubcfi(/6/8)"));
        assert_eq!(progress.sentence_index, Some(12));
    }

    #[test]
    fn upserts_progress_instead_of_duplicating_rows() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let inserted = upsert_book(&mut connection, &new_book("progress", "/tmp/progress.epub"))
            .expect("insert");

        let first =
            set_progress(&connection, inserted.id, "chapter:0", 1, 4).expect("first progress");
        assert_eq!(
            first.progress.as_ref().and_then(|item| item.sentence_index),
            Some(4)
        );

        let second =
            set_progress(&connection, inserted.id, "chapter:2", 1, 9).expect("updated progress");
        let progress = second.progress.expect("progress");
        assert_eq!(progress.locator.as_deref(), Some("chapter:2"));
        assert_eq!(progress.locator_version, 1);
        assert_eq!(progress.sentence_index, Some(9));

        let rows: i64 = connection
            .query_row("SELECT COUNT(*) FROM reading_progress", [], |row| {
                row.get(0)
            })
            .expect("count");
        assert_eq!(rows, 1);
    }

    #[test]
    fn reports_corrupt_enum_columns_by_name() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let book = upsert_book(&mut connection, &new_book("corrupt", "/tmp/corrupt.epub"))
            .expect("insert");
        // The schema's CHECK constraints block these values; simulate a file
        // edited outside the app.
        connection
            .pragma_update(None, "ignore_check_constraints", true)
            .expect("disable checks");

        for (column, value) in [("format", "mobi"), ("status", "abandoned")] {
            let original: String = connection
                .query_row(
                    &format!("SELECT {column} FROM books WHERE id = ?1"),
                    [book.id],
                    |row| row.get(0),
                )
                .expect("read original");
            connection
                .execute(
                    &format!("UPDATE books SET {column} = ?1 WHERE id = ?2"),
                    (value, book.id),
                )
                .expect("corrupt column");

            let index = connection
                .prepare(BOOK_SELECT)
                .and_then(|statement| statement.column_index(column))
                .expect("column index");
            let error = list_books(&connection).expect_err("corrupt row");
            assert!(
                matches!(&error, AppError::Database(message)
                    if message.contains(&format!("index: {index}, name: {column}={value}"))),
                "unexpected error for {column}: {error:?}"
            );

            connection
                .execute(
                    &format!("UPDATE books SET {column} = ?1 WHERE id = ?2"),
                    (original, book.id),
                )
                .expect("restore column");
        }
    }

    #[test]
    fn rejects_invalid_progress_writes() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let mut connection = open_connection(&path).expect("open");
        let inserted = upsert_book(
            &mut connection,
            &new_book("progress-errors", "/tmp/progress-errors.epub"),
        )
        .expect("insert");

        let negative =
            set_progress(&connection, inserted.id, "chapter:0", 1, -1).expect_err("negative index");
        assert!(matches!(negative, AppError::Validation(_)));

        let missing = set_progress(&connection, inserted.id + 1, "chapter:0", 1, 0)
            .expect_err("missing book");
        assert!(
            matches!(&missing, AppError::NotFound(message) if message.contains("was not found")),
            "unexpected error: {missing:?}"
        );
        assert!(matches!(
            get_book(&connection, inserted.id + 1),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            set_favorite(&connection, inserted.id + 1, true),
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            set_status(&connection, inserted.id + 1, ReadingStatus::Finished),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn migrates_a_pre_existing_database_without_losing_tables() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        {
            let connection = Connection::open(&path).expect("create fixture");
            connection
                .execute_batch(
                    "PRAGMA user_version = 0;
                     CREATE TABLE legacy_notes (note TEXT NOT NULL);
                     INSERT INTO legacy_notes (note) VALUES ('keep me');",
                )
                .expect("fixture");
        }

        initialize(&path).expect("migrate");
        let connection = open_connection(&path).expect("open");
        let note: String = connection
            .query_row("SELECT note FROM legacy_notes", [], |row| row.get(0))
            .expect("legacy row");
        assert_eq!(note, "keep me");
        assert!(list_books(&connection).expect("list").is_empty());
    }

    fn index_names(connection: &Connection) -> Vec<String> {
        let mut statement = connection
            .prepare(
                "SELECT name FROM sqlite_master
                 WHERE type = 'index' AND tbl_name = 'books' AND sql IS NOT NULL
                 ORDER BY name",
            )
            .expect("prepare");
        statement
            .query_map([], |row| row.get(0))
            .expect("query")
            .collect::<rusqlite::Result<Vec<String>>>()
            .expect("names")
    }

    #[test]
    fn voice_settings_round_trip_across_reopen() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        {
            let connection = open_connection(&path).expect("open");
            assert_eq!(setting(&connection, "voice.id").expect("read"), None);
            set_setting(&connection, "voice.id", "es_MX-claude-high").expect("write id");
            set_setting(&connection, "voice.rate", "1.15").expect("write rate");
        }
        let connection = open_connection(&path).expect("reopen");
        assert_eq!(
            setting(&connection, "voice.id")
                .expect("read id")
                .as_deref(),
            Some("es_MX-claude-high")
        );
        assert_eq!(
            setting(&connection, "voice.rate")
                .expect("read rate")
                .as_deref(),
            Some("1.15")
        );
        set_setting(&connection, "voice.id", "en_US-ljspeech-medium").expect("replace");
        assert_eq!(
            setting(&connection, "voice.id")
                .expect("read replaced")
                .as_deref(),
            Some("en_US-ljspeech-medium")
        );
    }

    #[test]
    fn migrates_a_schema_version_2_database_without_losing_books() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        {
            let connection = Connection::open(&path).expect("create fixture");
            connection.execute_batch(SCHEMA_V1).expect("v1 schema");
            connection
                .execute_batch(
                    "DROP INDEX IF EXISTS idx_books_title;
                     DROP INDEX IF EXISTS idx_books_added_at;
                     CREATE INDEX IF NOT EXISTS idx_books_added_at_id
                         ON books(added_at DESC, id DESC);
                     PRAGMA user_version = 2;
                     INSERT INTO books
                        (content_hash, format, path, title, author, favorite, status, added_at, updated_at)
                     VALUES ('v2-hash', 'epub', '/tmp/v2.epub', 'Migrated Book', 'Ada', 1, 'reading', 20, 20);",
                )
                .expect("v2 fixture");
        }

        initialize(&path).expect("migrate a version 2 database");
        let connection = open_connection(&path).expect("open");
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("version");
        assert_eq!(version, SCHEMA_VERSION);
        assert_eq!(SCHEMA_VERSION, 5);
        assert_eq!(index_names(&connection), ["idx_books_added_at_id"]);

        let book = find_by_hash(&connection, "v2-hash")
            .expect("hash")
            .expect("book kept");
        assert_eq!(book.title, "Migrated Book");
        assert!(book.favorite);
        assert_eq!(book.status, ReadingStatus::Reading);
        assert_eq!(book.deleted_at, None, "existing books stay on the shelf");
    }

    #[test]
    fn migrates_a_version_1_database_to_the_current_schema() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        {
            let connection = Connection::open(&path).expect("create fixture");
            connection.execute_batch(SCHEMA_V1).expect("v1 schema");
            connection
                .execute_batch(
                    "PRAGMA user_version = 1;
                     INSERT INTO books
                        (content_hash, format, path, title, author, favorite, status, added_at, updated_at)
                     VALUES ('v1-hash', 'epub', '/tmp/v1.epub', 'Old Book', 'Ada', 1, 'reading', 10, 10);
                     INSERT INTO reading_progress
                        (book_id, locator, locator_version, sentence_index, updated_at)
                     VALUES (1, 'chapter:3', 1, 42, 11);",
                )
                .expect("v1 data");
            assert_eq!(
                index_names(&connection),
                ["idx_books_added_at", "idx_books_title"]
            );
        }

        let database = Database::open(&path).expect("migrate");
        database
            .with(|connection| {
                let version: i64 =
                    connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
                assert_eq!(version, 5);
                assert_eq!(SCHEMA_VERSION, 5);
                assert_eq!(index_names(connection), ["idx_books_added_at_id"]);

                let book = find_by_hash(connection, "v1-hash")?.expect("book kept");
                assert_eq!(book.title, "Old Book");
                assert!(book.favorite);
                assert_eq!(book.status, ReadingStatus::Reading);
                let progress = book.progress.expect("progress kept");
                assert_eq!(progress.locator.as_deref(), Some("chapter:3"));
                assert_eq!(progress.sentence_index, Some(42));
                Ok(())
            })
            .expect("checks");
    }

    #[test]
    fn lists_newest_first_through_the_order_index_without_a_temp_sort() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        initialize(&path).expect("initialize");
        let connection = open_connection(&path).expect("open");
        let plan = connection
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {BOOK_SELECT} WHERE b.deleted_at IS NULL ORDER BY b.added_at DESC, b.id DESC"
            ))
            .expect("prepare")
            .query_map([], |row| row.get::<_, String>("detail"))
            .expect("plan")
            .collect::<rusqlite::Result<Vec<_>>>()
            .expect("details")
            .join("\n");
        assert!(plan.contains("idx_books_added_at_id"), "plan: {plan}");
        assert!(!plan.contains("TEMP B-TREE"), "plan: {plan}");
    }

    #[test]
    fn refuses_a_database_newer_than_the_known_migrations() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        let newer = SCHEMA_VERSION + 1;
        Connection::open(&path)
            .expect("open")
            .pragma_update(None, "user_version", newer)
            .expect("set version");
        let error = Database::open(&path).err().expect("newer schema refused");
        assert!(
            matches!(&error, AppError::Database(message)
                if **message == format!("database schema version {newer} is newer than supported version {SCHEMA_VERSION}")),
            "unexpected error: {error:?}"
        );
        let version: i64 = Connection::open(&path)
            .expect("reopen")
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("version");
        assert_eq!(version, newer);
    }

    #[test]
    fn serves_concurrent_threads_through_one_shared_connection() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = std::sync::Arc::new(
            Database::open(&directory.path().join(DB_FILE_NAME)).expect("open"),
        );
        let ids: Vec<i64> = (0..8)
            .map(|index| {
                database
                    .with(|connection| {
                        upsert_book(
                            connection,
                            &new_book(&format!("hash-{index}"), "/tmp/b.epub"),
                        )
                    })
                    .expect("insert")
                    .id
            })
            .collect();

        let workers: Vec<_> = ids
            .iter()
            .map(|&id| {
                let database = std::sync::Arc::clone(&database);
                std::thread::spawn(move || {
                    for round in 0..25 {
                        let favorite = round % 2 == 0;
                        let book = database
                            .with(|connection| set_favorite(connection, id, favorite))
                            .expect("favorite");
                        assert_eq!(book.favorite, favorite);
                        database
                            .with(|connection| set_progress(connection, id, "chapter:0", 1, round))
                            .expect("progress");
                        let listed = database
                            .with(|connection| list_books(connection))
                            .expect("list");
                        assert_eq!(listed.len(), 8);
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().expect("worker finished without errors");
        }

        let listed = database
            .with(|connection| list_books(connection))
            .expect("list");
        assert!(
            listed
                .iter()
                .all(|book| { book.progress.as_ref().and_then(|p| p.sentence_index) == Some(24) })
        );
    }

    #[test]
    fn a_poisoned_lock_is_an_error_then_recovers_with_the_transaction_rolled_back() {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = std::sync::Arc::new(
            Database::open(&directory.path().join(DB_FILE_NAME)).expect("open"),
        );
        let poisoner = std::sync::Arc::clone(&database);
        let outcome = std::thread::spawn(move || {
            poisoner.with(|connection| -> Result<(), AppError> {
                connection.execute_batch(
                    "BEGIN;
                     INSERT INTO books
                        (content_hash, format, path, title, added_at, updated_at)
                     VALUES ('half-done', 'epub', '/tmp/half.epub', 'Half', 1, 1);",
                )?;
                panic!("worker died mid-transaction")
            })
        })
        .join();
        assert!(outcome.is_err(), "the worker should have panicked");

        let error = database
            .with(|_| Ok(()))
            .expect_err("poisoned lock reported");
        assert!(
            matches!(error, AppError::Internal(_)),
            "unexpected: {error:?}"
        );

        let listed = database
            .with(|connection| {
                assert!(connection.is_autocommit());
                list_books(connection)
            })
            .expect("usable after the poison is reported");
        assert!(listed.is_empty(), "the half-done write was rolled back");
    }

    #[test]
    fn opening_a_current_schema_database_leaves_every_byte_unchanged() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        {
            // WAL mirrors every database the app creates; a rollback-journal file is
            // converted to WAL by `open_connection` regardless of this change.
            let connection = open_connection(&path).expect("create");
            connection.execute_batch(SCHEMA_V1).expect("v1 schema");
            connection
                .execute_batch(MIGRATION_2_LIST_ORDER_INDEX)
                .expect("v2 schema");
            connection
                .execute_batch(MIGRATION_3_BOOK_TRASH)
                .expect("v3 schema");
            connection
                .execute_batch(MIGRATION_4_VOICE_SETTINGS)
                .expect("v4 schema");
            connection
                .execute_batch(MIGRATION_5_ANNOTATIONS)
                .expect("v5 schema");
            connection
                .execute_batch(
                    "PRAGMA user_version = 5;
                     INSERT INTO books (content_hash, format, path, title, added_at, updated_at)
                     VALUES ('v5-bytes', 'epub', '/tmp/v5.epub', 'Untouched', 1, 1);",
                )
                .expect("v5 fixture");
        }
        let before = std::fs::read(&path).expect("read before");
        initialize(&path).expect("open a migrated database");
        let after = std::fs::read(&path).expect("read after");
        assert_eq!(before, after, "opening a version 5 database rewrote it");
        let connection = open_connection(&path).expect("open");
        let title: String = connection
            .query_row(
                "SELECT title FROM books WHERE content_hash = 'v5-bytes'",
                [],
                |row| row.get(0),
            )
            .expect("row kept");
        assert_eq!(title, "Untouched");
    }

    #[test]
    fn a_refused_newer_database_is_left_byte_identical() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        let newer = SCHEMA_VERSION + 1;
        {
            let connection = open_connection(&path).expect("create");
            connection.execute_batch(SCHEMA_V1).expect("v1 schema");
            connection
                .pragma_update(None, "user_version", newer)
                .expect("newer version");
        }
        let before = std::fs::read(&path).expect("read before");
        let error = initialize(&path).expect_err("newer schema refused");
        assert!(
            matches!(&error, AppError::Database(message)
                if **message == format!("database schema version {newer} is newer than supported version {SCHEMA_VERSION}")),
            "unexpected error: {error:?}"
        );
        let after = std::fs::read(&path).expect("read after");
        assert_eq!(before, after, "a refused database was rewritten");
    }

    #[test]
    fn a_failing_migration_step_leaves_the_database_at_the_previous_version() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join(DB_FILE_NAME);
        {
            let connection = Connection::open(&path).expect("create");
            // A table with the index name makes only the second migration fail.
            connection
                .execute_batch("CREATE TABLE idx_books_added_at_id (blocker INTEGER);")
                .expect("blocking table");
        }
        assert!(
            initialize(&path).is_err(),
            "the blocked migration must fail"
        );
        let connection = open_connection(&path).expect("open");
        let version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("version");
        assert_eq!(version, 1, "step one committed, step two rolled back");
        assert_eq!(
            index_names(&connection),
            ["idx_books_added_at", "idx_books_title"],
            "the rolled-back step must not drop the version 1 indexes"
        );
        let books: bool = connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = 'books')",
                [],
                |row| row.get(0),
            )
            .expect("books table");
        assert!(books, "step one committed its tables");
    }

    #[test]
    fn fresh_and_migrated_databases_end_with_the_same_index_state() {
        let directory = tempfile::tempdir().expect("temp dir");
        let fresh_path = directory.path().join("fresh.db");
        initialize(&fresh_path).expect("fresh initialize");
        let fresh = index_names(&open_connection(&fresh_path).expect("open fresh"));

        let migrated_path = directory.path().join("migrated.db");
        {
            let connection = Connection::open(&migrated_path).expect("create");
            connection.execute_batch(SCHEMA_V1).expect("v1 schema");
            connection
                .execute_batch("PRAGMA user_version = 1;")
                .expect("version 1");
        }
        initialize(&migrated_path).expect("migrate");
        let migrated = index_names(&open_connection(&migrated_path).expect("open migrated"));

        assert_eq!(fresh, ["idx_books_added_at_id"]);
        assert_eq!(fresh, migrated);
    }
}
