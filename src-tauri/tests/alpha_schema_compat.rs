//! Synthetic library compatibility checks; never opens application data.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::{fs, path::Path};

use rusqlite::{Connection, OpenFlags};
use tale_lib::{
    error::AppError,
    infra::db::{self, Book, BookFormat, Database, NewBook, ReadingStatus},
};

// An independent copy of the shipped v2 schema and the original trash migration,
// not the implementation's migration constants: this catches version-only fixes.
const V2_FIXTURE: &str = "
CREATE TABLE books (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content_hash TEXT NOT NULL UNIQUE,
    format TEXT NOT NULL CHECK (format IN ('epub', 'pdf')),
    path TEXT NOT NULL, title TEXT NOT NULL, author TEXT, cover_path TEXT,
    favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'unread'
        CHECK (status IN ('unread', 'reading', 'finished')),
    added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE reading_progress (
    book_id INTEGER PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
    locator TEXT, locator_version INTEGER NOT NULL DEFAULT 1,
    sentence_index INTEGER, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_books_added_at_id ON books(added_at DESC, id DESC);
INSERT INTO books
    (id, content_hash, format, path, title, author, cover_path,
     favorite, status, added_at, updated_at)
VALUES
    (7, 'shelf', 'epub', '/synthetic/shelf.epub', 'Shelf', 'Ada', '/synthetic/cover.webp',
     1, 'reading', 100, 200),
    (12, 'trash', 'pdf', '/synthetic/trash.pdf', 'Trash', 'Grace', NULL,
     1, 'finished', 300, 400),
    (15, 'tie', 'epub', '/synthetic/tie.epub', 'Tie', NULL, NULL,
     0, 'unread', 100, 150);
INSERT INTO reading_progress
    (book_id, locator, locator_version, sentence_index, updated_at)
VALUES (7, 'chapter:3', 1, 42, 201), (12, 'chapter:9', 2, 81, 401);
PRAGMA user_version = 2;
";

fn fixture(path: &Path, version: i64) -> Connection {
    let connection = Connection::open(path).unwrap();
    connection.execute_batch(V2_FIXTURE).unwrap();
    if version >= 3 {
        connection
            .execute_batch(
                "ALTER TABLE books ADD COLUMN deleted_at INTEGER;
                 UPDATE books SET deleted_at = 123456789 WHERE id = 12;",
            )
            .unwrap();
    }
    connection
        .pragma_update(None, "user_version", version)
        .unwrap();
    connection
}

fn json(book: &Book) -> serde_json::Value {
    serde_json::to_value(book).unwrap()
}

fn assert_saved_book(book: &Book) {
    assert_eq!(
        json(book),
        serde_json::json!({
            "id": 7, "contentHash": "shelf", "format": "epub",
            "path": "/synthetic/shelf.epub", "title": "Shelf", "author": "Ada",
            "coverPath": "/synthetic/cover.webp", "favorite": true, "status": "reading",
            "addedAt": 100, "updatedAt": 200, "available": false, "deletedAt": null,
            "progress": {"locator": "chapter:3", "locatorVersion": 1,
                         "sentenceIndex": 42, "updatedAt": 201}
        })
    );
}

fn assert_not_found(error: AppError, id: i64) {
    assert_eq!(
        serde_json::to_value(error).unwrap(),
        serde_json::json!({"kind": "notFound", "message": format!("book {id} was not found")})
    );
}

fn assert_future_error(error: AppError) {
    assert_eq!(
        serde_json::to_value(error).unwrap(),
        serde_json::json!({"kind": "database", "message":
            "database schema version 5 is newer than supported version 4"})
    );
}

fn sidecar(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn fingerprint(path: &Path) -> blake3::Hash {
    blake3::hash(&fs::read(path).unwrap())
}

fn rows_and_counters(connection: &Connection) -> Vec<Vec<Vec<rusqlite::types::Value>>> {
    ["books", "reading_progress", "sqlite_sequence"]
        .iter()
        .map(|table| {
            let mut statement = connection
                .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
                .unwrap();
            let columns = statement.column_count();
            statement
                .query_map([], |row| (0..columns).map(|index| row.get(index)).collect())
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        })
        .collect()
}

#[test]
fn opens_populated_v3_without_reviving_trash_or_losing_resume_state() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("v3.db");
    let connection = fixture(&path, 3);
    let before = rows_and_counters(&connection);
    drop(connection);

    for _ in 0..2 {
        let database = Database::open(&path).expect("accept the original populated v3 schema");
        database
            .with(|connection| {
                let books = db::list_books(connection)?;
                assert_eq!(
                    books.iter().map(|book| book.id).collect::<Vec<_>>(),
                    [15, 7]
                );
                assert_saved_book(&db::get_book(connection, 7)?);
                assert_saved_book(&db::find_by_hash(connection, "shelf")?.unwrap());
                assert_not_found(db::get_book(connection, 12).unwrap_err(), 12);
                assert!(db::find_by_hash(connection, "trash")?.is_none());
                let deletion: i64 = connection.query_row(
                    "SELECT deleted_at FROM books WHERE id = 12",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(deletion, 123_456_789);
                let progress: (String, i64, i64, i64) = connection.query_row(
                    "SELECT locator, locator_version, sentence_index, updated_at
                     FROM reading_progress WHERE book_id = 12",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )?;
                assert_eq!(progress, ("chapter:9".into(), 2, 81, 401));
                assert_eq!(rows_and_counters(connection), before);
                Ok(())
            })
            .unwrap();
    }
}

#[test]
fn deliberate_reimport_revives_the_same_identity_with_user_state_intact() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("revive.db");
    drop(fixture(&path, 3));
    let database = Database::open(&path).unwrap();
    let revived = database
        .with(|connection| {
            db::upsert_book(
                connection,
                &NewBook {
                    content_hash: "trash".into(),
                    format: BookFormat::Pdf,
                    path: "/synthetic/renamed.pdf".into(),
                    title: "Renamed".into(),
                    author: Some("Grace Hopper".into()),
                },
            )
        })
        .unwrap();
    assert_eq!(revived.id, 12);
    assert_eq!(revived.content_hash, "trash");
    assert_eq!(revived.path, "/synthetic/renamed.pdf");
    assert_eq!(revived.title, "Renamed");
    assert_eq!(revived.author.as_deref(), Some("Grace Hopper"));
    assert!(revived.favorite);
    assert_eq!(revived.status, ReadingStatus::Finished);
    assert_eq!(revived.added_at, 300);
    assert!(revived.updated_at >= 400);
    assert_eq!(
        json(&revived)["progress"],
        serde_json::json!({
            "locator": "chapter:9", "locatorVersion": 2, "sentenceIndex": 81, "updatedAt": 401
        })
    );
    drop(database);
    Database::open(&path)
        .unwrap()
        .with(|connection| {
            let books = db::list_books(connection)?;
            assert_eq!(
                books.iter().map(|book| book.id).collect::<Vec<_>>(),
                [12, 15, 7]
            );
            assert_eq!(json(&db::get_book(connection, 12)?), json(&revived));
            let deletion: Option<i64> =
                connection.query_row("SELECT deleted_at FROM books WHERE id = 12", [], |row| {
                    row.get(0)
                })?;
            assert_eq!(deletion, None);
            Ok(())
        })
        .unwrap();
}

#[test]
fn hidden_book_updates_are_rejected_without_mutating_rows_or_counters() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("hidden.db");
    drop(fixture(&path, 3));
    let database = Database::open(&path).unwrap();
    database
        .with(|connection| {
            // Snapshot every table through SQLite, including AUTOINCREMENT counters.
            let before = rows_and_counters(connection);
            assert_not_found(db::set_favorite(connection, 12, false).unwrap_err(), 12);
            assert_not_found(
                db::set_status(connection, 12, ReadingStatus::Unread).unwrap_err(),
                12,
            );
            assert_not_found(
                db::set_progress(connection, 12, "chapter:0", 1, 0).unwrap_err(),
                12,
            );
            let after = rows_and_counters(connection);
            assert_eq!(before, after);
            Ok(())
        })
        .unwrap();
}

#[test]
fn v2_upgrade_preserves_supported_list_get_upsert_and_progress_behavior() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("v2.db");
    drop(fixture(&path, 2));
    let database = Database::open(&path).unwrap();
    database
        .with(|connection| {
            let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            assert_eq!(version, 4);
            let column: (String, i64, Option<String>) = connection.query_row(
                "SELECT type, [notnull], dflt_value FROM pragma_table_info('books')
                 WHERE name = 'deleted_at'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            assert_eq!(column, ("INTEGER".into(), 0, None));
            let trashed: i64 = connection.query_row(
                "SELECT count(*) FROM books WHERE deleted_at IS NOT NULL",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(trashed, 0);
            let books = db::list_books(connection)?;
            assert_eq!(
                books.iter().map(|book| book.id).collect::<Vec<_>>(),
                [12, 15, 7]
            );
            assert_saved_book(&db::get_book(connection, 7)?);
            assert_saved_book(&db::find_by_hash(connection, "shelf")?.unwrap());
            let updated = db::set_progress(connection, 7, "chapter:4", 1, 43)?;
            assert_eq!(updated.progress.unwrap().sentence_index, Some(43));
            let updated = db::set_favorite(connection, 7, false)?;
            assert!(!updated.favorite);
            assert_eq!(
                db::set_status(connection, 7, ReadingStatus::Finished)?.status,
                ReadingStatus::Finished
            );
            let reimported = db::upsert_book(
                connection,
                &NewBook {
                    content_hash: "shelf".into(),
                    format: BookFormat::Epub,
                    path: "/synthetic/new.epub".into(),
                    title: "New title".into(),
                    author: None,
                },
            )?;
            assert_eq!(reimported.id, 7);
            assert_eq!(reimported.added_at, 100);
            assert!(!reimported.favorite);
            assert_eq!(reimported.status, ReadingStatus::Finished);
            assert_eq!(reimported.progress.unwrap().sentence_index, Some(43));
            Ok(())
        })
        .unwrap();
    drop(database);
    Database::open(&path)
        .unwrap()
        .with(|connection| {
            assert_eq!(
                db::get_book(connection, 7)?
                    .progress
                    .unwrap()
                    .sentence_index,
                Some(43)
            );
            Ok(())
        })
        .unwrap();
}

#[test]
fn refuses_future_rollback_schema_without_changing_bytes_or_creating_sidecars() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("future.db");
    drop(fixture(&path, 5));
    let before = fingerprint(&path);
    assert_future_error(Database::open(&path).err().expect("refuse future schema"));
    assert_eq!(fingerprint(&path), before);
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!sidecar(&path, suffix).exists(), "created {suffix}");
    }
    let connection = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 5);
}

#[test]
fn future_version_in_live_wal_is_not_ignored_or_checkpointed_on_refusal() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("future-wal.db");
    let keeper = fixture(&path, 3);
    keeper
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
             PRAGMA user_version = 5;
             UPDATE books SET title = 'Latest WAL title' WHERE id = 7;",
        )
        .unwrap();
    let before = fingerprint(&path);
    let wal_before = fs::read(sidecar(&path, "-wal")).unwrap();
    assert_ne!(wal_before.len(), 0);
    assert_future_error(
        Database::open(&path)
            .err()
            .expect("read future version from WAL"),
    );
    assert_eq!(
        fingerprint(&path),
        before,
        "no checkpoint into the source database"
    );
    assert_eq!(fs::read(sidecar(&path, "-wal")).unwrap(), wal_before);
    assert!(sidecar(&path, "-shm").exists());
    assert!(!sidecar(&path, "-journal").exists());
    let title: String = keeper
        .query_row("SELECT title FROM books WHERE id = 7", [], |row| row.get(0))
        .unwrap();
    assert_eq!(title, "Latest WAL title");
}

#[test]
fn future_wal_without_shm_preserves_data_while_sqlite_rebuilds_coordination() {
    let directory = tempfile::tempdir().unwrap();
    let source = directory.path().join("synthetic-source.db");
    let keeper = fixture(&source, 3);
    keeper
        .execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
             PRAGMA user_version = 5;",
        )
        .unwrap();
    // Only synthetic, quiescent fixture files are copied. The version bump lives
    // in the WAL, and no connection has ever opened this copy or created its SHM.
    let path = directory.path().join("detached.db");
    fs::copy(&source, &path).unwrap();
    fs::copy(sidecar(&source, "-wal"), sidecar(&path, "-wal")).unwrap();
    assert!(!sidecar(&path, "-shm").exists());
    let before = fingerprint(&path);
    let wal_before = fs::read(sidecar(&path, "-wal")).unwrap();
    assert_future_error(
        Database::open(&path)
            .err()
            .expect("refuse detached future WAL"),
    );
    assert_eq!(fingerprint(&path), before);
    assert_eq!(fs::read(sidecar(&path, "-wal")).unwrap(), wal_before);
    assert!(
        sidecar(&path, "-shm").exists(),
        "SQLite initializes WAL coordination"
    );
    assert!(!sidecar(&path, "-journal").exists());
}
