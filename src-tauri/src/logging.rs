//! Application logging: `tracing` with daily rolling files under the OS app
//! log directory and a default filter that `RUST_LOG` overrides.

use std::path::Path;
use std::sync::Mutex;

use tracing_appender::non_blocking::{NonBlocking, NonBlockingBuilder, WorkerGuard};
use tracing_appender::rolling::{InitError, RollingFileAppender, Rotation};
use tracing_subscriber::{EnvFilter, layer::SubscriberExt, util::SubscriberInitExt};

/// Default [`EnvFilter`] directives, used when `RUST_LOG` is unset or unparsable.
///
/// `RUST_LOG` overrides this wholesale; the string only picks the fallback.
///
/// `lopdf` is pinned to `error` because it logs a warning for every font whose
/// encoding `/Differences` array contains a glyph name its parser rejects. Real
/// PDFs do this routinely — a name such as `zero.lp` is legal (`.` is a regular
/// character in a PDF name) and the file is not damaged — and `lopdf` repeats
/// the warning per font instantiation, so one book can emit the same block on
/// nearly every page. Those warnings report a *fallback*: text is decoded
/// through each font's `/ToUnicode` `CMap`, and a genuine parse failure still
/// reaches the user as an `AppError::Document`. Hence `error` rather than `off`,
/// so a real `lopdf` error is still recorded.
const DEFAULT_FILTER: &str = "info,lopdf=error,tale_lib=debug";

/// Daily log files are named `tale.log.YYYY-MM-DD`.
const LOG_FILE_PREFIX: &str = "tale.log";
/// Daily log files kept; older ones are deleted when the app starts or rotates.
const MAX_LOG_FILES: usize = 14;

/// Keeps the background log writer alive until [`LogGuard::flush`].
///
/// The app stores it as managed state and flushes it on `RunEvent::Exit`:
/// Tauri ends the process with `std::process::exit`, so managed state is never
/// dropped and pending lines would otherwise be lost.
pub struct LogGuard {
    worker: Mutex<Option<WorkerGuard>>,
}

impl LogGuard {
    /// Writes every pending line and stops the background writer.
    ///
    /// Later calls do nothing; lines logged after the first call are dropped.
    pub fn flush(&self) {
        // A poisoned lock still holds the guard; flush it anyway.
        let worker = self
            .worker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        drop(worker);
    }
}

/// Builds the lossless background writer over the rotating log file.
fn file_writer(log_dir: &Path) -> Result<(NonBlocking, LogGuard), InitError> {
    // Lossless: block the logging thread rather than drop lines when the queue fills.
    let (writer, worker) = NonBlockingBuilder::default()
        .lossy(false)
        .finish(file_appender(log_dir)?);
    Ok((
        writer,
        LogGuard {
            worker: Mutex::new(Some(worker)),
        },
    ))
}

fn file_appender(log_dir: &Path) -> Result<RollingFileAppender, InitError> {
    RollingFileAppender::builder()
        .rotation(Rotation::DAILY)
        .filename_prefix(LOG_FILE_PREFIX)
        .max_log_files(MAX_LOG_FILES)
        .build(log_dir)
}

/// Initializes the process-wide tracing subscriber.
///
/// Writes daily rotating logs to `log_dir`, keeping the newest
/// [`MAX_LOG_FILES`], and streams to stdout. File writes happen on a background
/// thread; the returned [`LogGuard`] must outlive all logging. Debug builds use
/// ANSI colors on stdout; release builds use plain text.
///
/// # Errors
///
/// Returns an error when the log directory or file cannot be created or a
/// global subscriber is already installed.
pub fn init(log_dir: &Path) -> Result<LogGuard, Box<dyn std::error::Error>> {
    std::fs::create_dir_all(log_dir)?;
    let (file_writer, guard) = file_writer(log_dir)?;
    let filter =
        EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER));
    let file_layer = tracing_subscriber::fmt::layer()
        .with_ansi(false)
        .with_writer(file_writer);
    let stdout_layer = tracing_subscriber::fmt::layer().with_ansi(cfg!(debug_assertions));

    tracing_subscriber::registry()
        .with(filter)
        .with(stdout_layer)
        .with(file_layer)
        .try_init()?;

    Ok(guard)
}

#[cfg(test)]
mod tests {
    use tracing_subscriber::EnvFilter;
    use tracing_subscriber::layer::SubscriberExt;

    use super::{DEFAULT_FILTER, LOG_FILE_PREFIX, MAX_LOG_FILES, file_appender, file_writer};
    use crate::test_support::Capture;

    #[test]
    fn parser_warnings_stay_out_of_the_logs_without_hiding_our_own() {
        let buffer = Capture::default();
        let subscriber = tracing_subscriber::registry()
            .with(EnvFilter::new(DEFAULT_FILTER))
            .with(
                tracing_subscriber::fmt::layer()
                    .with_ansi(false)
                    .with_writer(buffer.clone()),
            );

        tracing::subscriber::with_default(subscriber, || {
            // What lopdf emits per font, per page, for a PDF whose encoding uses a
            // glyph name its parser rejects. It is a fallback warning, not a failure.
            tracing::warn!(
                target: "lopdf::object",
                "Could not parse the encoding, using standard encoding"
            );
            tracing::debug!(target: "tale_lib::content", "reader opened");
        });

        let logs = buffer.contents();
        assert!(
            !logs.contains("Could not parse the encoding"),
            "parser noise buries real signals; DEFAULT_FILTER was {DEFAULT_FILTER:?}, logs: {logs}"
        );
        assert!(
            logs.contains("reader opened"),
            "our own debug logs must still be recorded; logs: {logs}"
        );
    }

    #[test]
    fn keeps_only_the_newest_log_files_and_leaves_other_files_alone() {
        let directory = tempfile::tempdir().expect("temp dir");
        for day in 1..=20 {
            std::fs::write(
                directory
                    .path()
                    .join(format!("{LOG_FILE_PREFIX}.2026-01-{day:02}")),
                "old",
            )
            .expect("seed log");
        }
        std::fs::write(directory.path().join("notes.txt"), "keep").expect("seed other");

        let _appender = file_appender(directory.path()).expect("appender");

        let names: Vec<String> = std::fs::read_dir(directory.path())
            .expect("read dir")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .into_string()
                    .expect("utf-8")
            })
            .collect();
        let logs = names
            .iter()
            .filter(|name| name.starts_with(LOG_FILE_PREFIX))
            .count();
        assert_eq!(logs, MAX_LOG_FILES, "files: {names:?}");
        assert!(names.contains(&"notes.txt".to_string()), "files: {names:?}");
    }

    #[test]
    fn flush_writes_pending_lines_before_returning() {
        use std::io::Write;

        let directory = tempfile::tempdir().expect("temp dir");
        let (mut writer, guard) = file_writer(directory.path()).expect("writer");
        writer.write_all(b"last line before exit\n").expect("write");

        guard.flush();
        guard.flush(); // a second flush is a no-op

        let logs: String = std::fs::read_dir(directory.path())
            .expect("read dir")
            .map(|entry| std::fs::read_to_string(entry.expect("entry").path()).expect("read log"))
            .collect();
        assert!(logs.contains("last line before exit"), "logs: {logs:?}");
    }
}
