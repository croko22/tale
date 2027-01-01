//! The single reading-progress writer: coalesces per-book position updates
//! and writes them to SQLite in submission order.
//!
//! Text-to-speech saves the cursor once per sentence, and manual reading can
//! submit positions faster than SQLite needs to see them. [`ProgressWriter`]
//! keeps at most one pending position (the latest for one book) and writes it:
//!
//! - after the debounce window measured from the first unwritten submission,
//!   so a steady stream of updates still lands at least once per window;
//! - immediately, on the submitting thread, when a different book's position
//!   arrives;
//! - on [`ProgressWriter::flush`] (the `flush_progress` command);
//! - on [`ProgressWriter::flush_on_exit`] (`RunEvent::Exit`) and on drop.
//!
//! Every write goes through one write lock that also records the newest
//! sequence number written per book, so writes for a book reach SQLite in
//! submission order and an older submission never overwrites a newer one.
//!
//! A write that fails outside a command (timer, book switch, exit) is logged
//! once and recorded for its book. The next [`ProgressWriter::submit`] for that
//! book, or the next [`ProgressWriter::flush`], returns it as an error, and the
//! failure is then cleared, so each deferred failure is reported once.

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::error::AppError;
use crate::infra::db::{self, Database, ReadingProgress};

/// Default debounce window for progress writes.
///
/// Half a second loses at most about one spoken sentence on a crash, caps a
/// burst of manual selections at two SQLite writes per second, and is short
/// enough that a sentence-paced TTS stream (one position every 1–5 s) is still
/// written promptly, sentence by sentence.
pub const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(500);

/// The newest unwritten position for one book.
struct Pending {
    book_id: i64,
    locator: String,
    locator_version: i64,
    sentence_index: i64,
    sequence: u64,
    deadline: Instant,
}

#[derive(Default)]
struct State {
    pending: Option<Pending>,
    next_sequence: u64,
    failures: HashMap<i64, AppError>,
    shutdown: bool,
}

struct Shared {
    database: Arc<Database>,
    debounce: Duration,
    state: Mutex<State>,
    wake: Condvar,
    /// Held for every SQLite write; maps each book to its newest written sequence.
    /// Lock order: `written` before `state`.
    written: Mutex<HashMap<i64, u64>>,
    writes: AtomicU64,
}

/// Locks a mutex whose data stays consistent even if a holder panicked:
/// every critical section here only moves whole values.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Shared {
    /// Writes the pending position, if any, and returns its failure.
    fn write_pending(&self) -> Result<(), (i64, AppError)> {
        let mut written = lock(&self.written);
        let Some(pending) = lock(&self.state).pending.take() else {
            return Ok(());
        };
        self.write(&mut written, &pending)
    }

    fn write(
        &self,
        written: &mut HashMap<i64, u64>,
        pending: &Pending,
    ) -> Result<(), (i64, AppError)> {
        if written
            .get(&pending.book_id)
            .is_some_and(|&newest| newest >= pending.sequence)
        {
            return Ok(());
        }
        self.writes.fetch_add(1, Ordering::Relaxed);
        self.database
            .with(|connection| {
                db::set_progress(
                    connection,
                    pending.book_id,
                    &pending.locator,
                    pending.locator_version,
                    pending.sentence_index,
                )
            })
            .map(|_| {
                written.insert(pending.book_id, pending.sequence);
            })
            .map_err(|error| (pending.book_id, error))
    }

    /// Logs a failure no caller is waiting for and keeps it for its book.
    fn defer_failure(&self, (book_id, error): (i64, AppError)) {
        tracing::error!(book_id, %error, "deferred progress write failed");
        lock(&self.state).failures.insert(book_id, error);
    }

    fn write_deferred(&self) {
        if let Err(failure) = self.write_pending() {
            self.defer_failure(failure);
        }
    }

    /// Background loop: write the pending position when its deadline passes.
    fn run(&self) {
        loop {
            let mut state = lock(&self.state);
            loop {
                if state.shutdown {
                    drop(state);
                    self.write_deferred();
                    return;
                }
                match state.pending.as_ref().map(|pending| pending.deadline) {
                    None => {
                        state = self
                            .wake
                            .wait(state)
                            .unwrap_or_else(PoisonError::into_inner);
                    }
                    Some(deadline) => {
                        let now = Instant::now();
                        if now >= deadline {
                            break;
                        }
                        state = self
                            .wake
                            .wait_timeout(state, deadline - now)
                            .unwrap_or_else(PoisonError::into_inner)
                            .0;
                    }
                }
            }
            drop(state);
            self.write_deferred();
        }
    }
}

/// Coalescing, ordered writer for reading progress, held as managed state.
pub struct ProgressWriter {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl ProgressWriter {
    /// Starts the writer thread over `database` with the given debounce window.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Io`] when the thread cannot be spawned.
    pub fn new(database: Arc<Database>, debounce: Duration) -> Result<Self, AppError> {
        let shared = Arc::new(Shared {
            database,
            debounce,
            state: Mutex::new(State::default()),
            wake: Condvar::new(),
            written: Mutex::new(HashMap::new()),
            writes: AtomicU64::new(0),
        });
        let worker = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("progress-writer".to_string())
            .spawn(move || worker.run())?;
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }

    /// Queues the newest position for `book_id` and returns it as it will be stored.
    ///
    /// The caller validates the index and the book first. A position for a
    /// different book than the pending one writes the pending one immediately.
    ///
    /// # Errors
    ///
    /// Returns the recorded deferred failure for `book_id`, if any; that call
    /// queues nothing, so the caller's next submission retries.
    pub fn submit(
        &self,
        book_id: i64,
        locator: String,
        locator_version: i64,
        sentence_index: i64,
    ) -> Result<ReadingProgress, AppError> {
        if let Some(error) = lock(&self.shared.state).failures.remove(&book_id) {
            return Err(error);
        }
        let progress = ReadingProgress {
            locator: Some(locator.clone()),
            locator_version,
            sentence_index: Some(sentence_index),
            updated_at: db::now_millis(),
        };
        let mut written = lock(&self.shared.written);
        let mut state = lock(&self.shared.state);
        state.next_sequence += 1;
        let previous = state.pending.take();
        let (switched, deadline) = match previous {
            Some(pending) if pending.book_id == book_id => (None, pending.deadline),
            other => (other, Instant::now() + self.shared.debounce),
        };
        state.pending = Some(Pending {
            book_id,
            locator,
            locator_version,
            sentence_index,
            sequence: state.next_sequence,
            deadline,
        });
        drop(state);
        self.shared.wake.notify_one();
        if let Some(previous) = switched
            && let Err(failure) = self.shared.write(&mut written, &previous)
        {
            drop(written);
            self.shared.defer_failure(failure);
        }
        Ok(progress)
    }

    /// Writes the pending position now and reports any unreported failure.
    ///
    /// # Errors
    ///
    /// Returns this flush's own write error, otherwise one recorded deferred
    /// failure. Every recorded failure is cleared.
    pub fn flush(&self) -> Result<(), AppError> {
        let own = self.shared.write_pending();
        let recorded = std::mem::take(&mut lock(&self.shared.state).failures);
        match own {
            Err((_, error)) => Err(error),
            Ok(()) => recorded.into_values().next().map_or(Ok(()), Err),
        }
    }

    /// Writes the pending position at app exit, logging a failure.
    pub fn flush_on_exit(&self) {
        self.shared.write_deferred();
    }

    /// Number of SQLite writes attempted so far.
    #[cfg(test)]
    fn write_count(&self) -> u64 {
        self.shared.writes.load(Ordering::Relaxed)
    }
}

impl Drop for ProgressWriter {
    fn drop(&mut self) {
        lock(&self.shared.state).shutdown = true;
        self.shared.wake.notify_one();
        if let Some(thread) = self.thread.take() {
            // The thread writes the pending position before it exits.
            let _ = thread.join();
        }
    }
}
