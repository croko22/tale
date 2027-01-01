use std::sync::Arc;
use std::time::{Duration, Instant};

use tracing_subscriber::layer::SubscriberExt;

use super::{Pending, ProgressWriter, lock};
use crate::error::AppError;
use crate::infra::db::{self, BookFormat, Database, NewBook};
use crate::library;
use crate::test_support::Capture;

/// Long enough that only an explicit flush, a book switch, or drop writes.
const NEVER: Duration = Duration::from_secs(3600);

fn database() -> (tempfile::TempDir, Arc<Database>) {
    let directory = tempfile::tempdir().expect("temp dir");
    let database = Database::open(&directory.path().join("tale.db")).expect("open");
    (directory, Arc::new(database))
}

fn add_book(database: &Database, hash: &str) -> i64 {
    let new_book = NewBook {
        content_hash: hash.to_string(),
        format: BookFormat::Epub,
        path: format!("/books/{hash}.epub"),
        title: hash.to_string(),
        author: None,
    };
    database
        .with(|connection| db::upsert_book(connection, &new_book))
        .expect("insert")
        .id
}

fn stored_index(database: &Database, id: i64) -> Option<i64> {
    database
        .with(|connection| db::get_book(connection, id))
        .expect("book")
        .progress
        .and_then(|progress| progress.sentence_index)
}

fn submit(writer: &ProgressWriter, id: i64, index: i64) -> Result<(), AppError> {
    writer
        .submit(id, format!("chapter:{index}"), 1, index)
        .map(|_| ())
}

#[test]
fn rapid_writes_coalesce_into_one_write_of_the_last_value() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    for index in 0..100 {
        submit(&writer, id, index).expect("submit");
    }
    assert_eq!(writer.write_count(), 0);
    writer.flush().expect("flush");
    assert_eq!(writer.write_count(), 1);
    assert_eq!(stored_index(&database, id), Some(99));
    writer.flush().expect("an empty flush writes nothing");
    assert_eq!(writer.write_count(), 1);
}

#[test]
fn the_debounce_window_writes_without_a_flush() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer =
        ProgressWriter::new(Arc::clone(&database), Duration::from_millis(10)).expect("writer");
    for index in 0..100 {
        submit(&writer, id, index).expect("submit");
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while stored_index(&database, id) != Some(99) {
        assert!(
            Instant::now() < deadline,
            "the debounced write never landed"
        );
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(
        (1..=2).contains(&writer.write_count()),
        "{}",
        writer.write_count()
    );
}

#[test]
fn a_different_book_writes_the_previous_book_immediately() {
    let (_directory, database) = database();
    let first = add_book(&database, "a");
    let second = add_book(&database, "b");
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    submit(&writer, first, 5).expect("first");
    submit(&writer, second, 7).expect("second");
    assert_eq!(stored_index(&database, first), Some(5));
    assert_eq!(stored_index(&database, second), None);
    writer.flush().expect("flush");
    assert_eq!(stored_index(&database, second), Some(7));
    assert_eq!(writer.write_count(), 2);
}

#[test]
fn the_exit_flush_and_drop_write_pending_progress() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    submit(&writer, id, 3).expect("submit");
    writer.flush_on_exit();
    assert_eq!(stored_index(&database, id), Some(3));

    submit(&writer, id, 4).expect("submit");
    drop(writer);
    assert_eq!(stored_index(&database, id), Some(4));
}

#[test]
fn an_older_submission_never_overwrites_a_newer_one() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    submit(&writer, id, 10).expect("submit");
    writer.flush().expect("flush");

    let stale = Pending {
        book_id: id,
        locator: "chapter:0".to_string(),
        locator_version: 1,
        sentence_index: 2,
        sequence: 0,
        deadline: Instant::now(),
    };
    let mut written = lock(&writer.shared.written);
    writer.shared.write(&mut written, &stale).expect("skipped");
    drop(written);
    assert_eq!(stored_index(&database, id), Some(10));
    assert_eq!(writer.write_count(), 1);
}

#[test]
fn writes_land_in_submission_order_while_the_timer_flushes() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer =
        ProgressWriter::new(Arc::clone(&database), Duration::from_millis(1)).expect("writer");
    let mut previous = None;
    for index in 0..500 {
        submit(&writer, id, index).expect("submit");
        let stored = stored_index(&database, id);
        assert!(
            stored >= previous,
            "progress regressed: {previous:?} -> {stored:?}"
        );
        previous = stored;
    }
    writer.flush().expect("flush");
    assert_eq!(stored_index(&database, id), Some(499));
}

#[test]
fn a_deferred_failure_is_logged_once_and_reported_once_on_the_next_submit() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let missing = id + 100;
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    let buffer = Capture::default();
    let subscriber = tracing_subscriber::registry().with(
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_writer(buffer.clone()),
    );
    tracing::subscriber::with_default(subscriber, || {
        submit(&writer, missing, 1).expect("queued");
        // Switching books writes the missing book's position, which fails.
        submit(&writer, id, 2).expect("switch");
    });
    assert_eq!(
        buffer
            .contents()
            .matches("deferred progress write failed")
            .count(),
        1
    );

    let reported = submit(&writer, missing, 3);
    assert!(
        matches!(reported, Err(AppError::NotFound(_))),
        "{reported:?}"
    );
    writer.flush().expect("the failure was already reported");
    assert_eq!(stored_index(&database, id), Some(2));
}

#[test]
fn a_deferred_exit_failure_is_reported_once_by_the_next_flush() {
    let (_directory, database) = database();
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");
    submit(&writer, 404, 1).expect("queued");
    writer.flush_on_exit();
    let reported = writer.flush();
    assert!(
        matches!(reported, Err(AppError::NotFound(_))),
        "{reported:?}"
    );
    writer.flush().expect("reported once");
}

#[test]
fn validation_and_unknown_books_fail_synchronously_without_queuing() {
    let (_directory, database) = database();
    let id = add_book(&database, "a");
    let writer = ProgressWriter::new(Arc::clone(&database), NEVER).expect("writer");

    let negative = library::queue_progress(&database, &writer, id, "c".into(), 1, -1);
    assert!(
        matches!(&negative, Err(AppError::Validation(message)) if message.contains("negative")),
        "{negative:?}"
    );
    let unknown = library::queue_progress(&database, &writer, id + 1, "c".into(), 1, 0);
    assert!(matches!(unknown, Err(AppError::NotFound(_))), "{unknown:?}");
    assert!(lock(&writer.shared.state).pending.is_none());

    let queued = library::queue_progress(&database, &writer, id, "c".into(), 1, 6).expect("ok");
    let progress = queued.progress.expect("queued position is returned");
    assert_eq!(progress.sentence_index, Some(6));
    assert_eq!(stored_index(&database, id), None);
    writer.flush().expect("flush");
    assert_eq!(writer.write_count(), 1);
}
