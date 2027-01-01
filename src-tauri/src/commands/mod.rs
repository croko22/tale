//! Thin IPC adapters: each command converts its arguments, takes the shared
//! [`Database`] from Tauri state, and runs one library use case on the blocking
//! pool.
//!
//! Each command delegates to a `*_with` function that owns the tracing span and
//! takes `Arc<Database>` directly, so tests can drive it without a Tauri app.
//! The `Arc` moves into the blocking task; the connection lock is taken there
//! and never held across an `.await`.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

use tauri_specta::{Builder, collect_commands};

use crate::app::StartupState;
use crate::appearance::{Appearance, Theme};
use crate::audio::{Enhancement, VoiceSettings};
use crate::content::{BookPage, Chapter};
use crate::display::{self, InterfaceScale};
use crate::error;
use crate::infra::annotations::{Annotation, HighlightColor, NewAnnotation};
use crate::infra::db::{self, Database};
use crate::library::{self, CoverCache, ImportGrants};
use crate::narration::{self, Control};
use crate::progress::ProgressWriter;
use crate::voices;

/// Runs blocking library work on the blocking pool and logs a failure once.
///
/// Every command funnels through here, so each `AppError` is recorded exactly
/// once, inside the calling command's span. Expected user-facing outcomes
/// (validation, missing records) log as warnings; everything else as errors.
async fn run_blocking<T, F>(task: F) -> Result<T, error::AppError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, error::AppError> + Send + 'static,
{
    let result = tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| error::AppError::Internal(format!("background task failed: {error}")))
        .and_then(|outcome| outcome);
    if let Err(error) = &result {
        match error {
            error::AppError::Validation(_) | error::AppError::NotFound(_) => {
                tracing::warn!(%error, "command failed");
            }
            _ => tracing::error!(%error, "command failed"),
        }
    }
    result
}

/// A book file delivered to the webview as raw bytes.
///
/// Serializing a `Vec<u8>` instead would send every byte as a JSON number,
/// which takes seconds for a large book. The webview receives an `ArrayBuffer`.
struct BookBytes(Vec<u8>);

impl tauri::ipc::IpcResponse for BookBytes {
    fn body(self) -> tauri::Result<tauri::ipc::InvokeResponseBody> {
        Ok(self.0.into())
    }
}

impl specta::Type for BookBytes {
    fn definition(_: &mut specta::Types) -> specta::datatype::DataType {
        specta_typescript::define("ArrayBuffer").into()
    }
}

/// Returns the greeting used by the template shell.
// Tauri commands deserialize owned arguments; specta exports the owned shape.
#[allow(clippy::needless_pass_by_value)]
#[must_use]
#[tauri::command]
#[specta::specta]
fn greet(name: String) -> String {
    format!("Hello, {name}! You've been greeted from Rust!")
}

/// Opens the native file dialog for EPUB and PDF files and grants the choice
/// for import.
///
/// Returns the chosen paths (canonicalized), or an empty list when the user
/// cancels. The dialog blocks, so it runs on the blocking pool.
///
/// # Errors
///
/// Returns [`error::AppError::Validation`] when the dialog returns a location
/// that is not a local UTF-8 path.
#[tauri::command]
#[specta::specta]
async fn pick_books(
    window: tauri::WebviewWindow,
    grants: State<'_, Arc<ImportGrants>>,
) -> Result<Vec<String>, error::AppError> {
    pick_books_with(Arc::clone(&grants), move || {
        book_dialog(&window, "Add EPUB or PDF books")
            .add_filter("Books", &["epub", "pdf"])
            .blocking_pick_files()
            .unwrap_or_default()
            .into_iter()
            .map(local_path)
            .collect()
    })
    .await
}

/// Opens the native folder dialog and grants every EPUB and PDF in the chosen
/// folder and its subfolders for import.
///
/// Returns the paths of the books, or an empty list when the user cancels.
///
/// # Errors
///
/// Returns [`error::AppError::Validation`] when the folder holds no books or
/// too many, and [`error::AppError::Io`] when it cannot be read.
#[tauri::command]
#[specta::specta]
async fn pick_book_folder(
    window: tauri::WebviewWindow,
    grants: State<'_, Arc<ImportGrants>>,
) -> Result<Vec<String>, error::AppError> {
    pick_books_with(Arc::clone(&grants), move || {
        match book_dialog(&window, "Add every book in a folder").blocking_pick_folder() {
            Some(folder) => library::books_in_picked_folder(&local_path(folder)?),
            None => Ok(Vec::new()),
        }
    })
    .await
}

fn book_dialog(
    window: &tauri::WebviewWindow,
    title: &str,
) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let dialog = window.dialog().file().set_title(title);
    // Matches the dialog plugin: a parent window is only set where it works.
    #[cfg(any(windows, target_os = "macos"))]
    let dialog = dialog.set_parent(window);
    dialog
}

fn local_path(picked: tauri_plugin_dialog::FilePath) -> Result<PathBuf, error::AppError> {
    picked.into_path().map_err(|_| {
        error::AppError::Validation("choose a file or folder on this computer".to_string())
    })
}

fn path_strings(paths: Vec<PathBuf>) -> Result<Vec<String>, error::AppError> {
    paths
        .into_iter()
        .map(|path| {
            path.into_os_string().into_string().map_err(|_| {
                error::AppError::Validation("the selected path is not valid UTF-8".to_string())
            })
        })
        .collect()
}

#[tracing::instrument(name = "pick_books", skip_all)]
async fn pick_books_with<F>(
    grants: Arc<ImportGrants>,
    pick: F,
) -> Result<Vec<String>, error::AppError>
where
    F: FnOnce() -> Result<Vec<PathBuf>, error::AppError> + Send + 'static,
{
    run_blocking(move || path_strings(grants.grant(pick()?))).await
}

/// Replaces each folder in a drop with the EPUB and PDF files inside it.
///
/// Only a folder the user dropped on the window is opened, and only its books
/// become importable. Files are returned unchanged.
///
/// # Errors
///
/// Returns [`error::AppError::Validation`] for a folder that was not dropped,
/// or one that holds no books or too many, and [`error::AppError::Io`] when it
/// cannot be read.
#[tauri::command]
#[specta::specta]
async fn expand_drop(
    grants: State<'_, Arc<ImportGrants>>,
    paths: Vec<String>,
) -> Result<Vec<String>, error::AppError> {
    expand_drop_with(Arc::clone(&grants), paths).await
}

#[tracing::instrument(name = "expand_drop", skip_all)]
async fn expand_drop_with(
    grants: Arc<ImportGrants>,
    paths: Vec<String>,
) -> Result<Vec<String>, error::AppError> {
    run_blocking(move || {
        let paths = paths.into_iter().map(PathBuf::from).collect();
        path_strings(library::expand_folders(&grants, paths)?)
    })
    .await
}

/// Imports one EPUB or PDF the user picked or dropped on the window into the
/// durable library.
///
/// Hashing and metadata parsing run on the blocking pool so the interactive
/// thread stays responsive.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the path was not granted by a pick or a
/// drop, the selection is invalid, the document cannot be read, or the
/// database write fails.
#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
async fn import_book(
    database: State<'_, Arc<Database>>,
    grants: State<'_, Arc<ImportGrants>>,
    path: String,
) -> Result<db::Book, error::AppError> {
    import_book_with(Arc::clone(&database), Arc::clone(&grants), path).await
}

#[tracing::instrument(name = "import_book", skip_all, fields(path = %path))]
async fn import_book_with(
    database: Arc<Database>,
    grants: Arc<ImportGrants>,
    path: String,
) -> Result<db::Book, error::AppError> {
    run_blocking(move || library::import_granted(&database, &grants, Path::new(&path))).await
}

/// Reads one chapter of an imported book. Pass null to start, then the returned
/// single-use cursor until nextCursor is null. Trailing empty sections may
/// produce an empty final response. Expired cursors require reopening the book.
///
/// Only the saved path for the requested book is used; the frontend never
/// supplies a path or receives unrestricted filesystem access.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the book is absent or the document
/// cannot be read.
#[tauri::command]
#[specta::specta]
async fn read_book(
    database: State<'_, Arc<Database>>,
    id: i32,
    cursor: Option<String>,
) -> Result<BookPage, error::AppError> {
    read_book_with(Arc::clone(&database), id, cursor).await
}

#[tracing::instrument(name = "read_book", skip(database, cursor))]
async fn read_book_with(
    database: Arc<Database>,
    id: i32,
    cursor: Option<String>,
) -> Result<BookPage, error::AppError> {
    run_blocking(move || library::read_page_from_library(&database, i64::from(id), cursor)).await
}

/// Delivers the original EPUB archive for one stored library record.
///
/// The file must still match its imported hash. Archive size and expanded
/// contents are bounded; PDF and arbitrary filesystem paths are rejected.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the source is missing, changed, invalid,
/// or exceeds the structured reader's resource limits.
#[tauri::command]
#[specta::specta]
async fn read_epub_archive(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<BookBytes, error::AppError> {
    read_epub_archive_with(Arc::clone(&database), id)
        .await
        .map(BookBytes)
}

#[tracing::instrument(name = "read_epub_archive", skip(database))]
async fn read_epub_archive_with(
    database: Arc<Database>,
    id: i32,
) -> Result<Vec<u8>, error::AppError> {
    run_blocking(move || library::read_epub_archive(&database, i64::from(id))).await
}

/// Delivers the original PDF bytes for one stored library record.
/// Only the saved file for `id` is read; no path is accepted. The book must
/// be an active (non-trashed) PDF whose stored file still exists, begins with
/// a PDF signature, stays within the explicit whole-buffer source limit, and
/// still matches its imported BLAKE3 hash. Nothing durable is mutated. This
/// initial IPC cap bounds one whole-buffer delivery; it is not an import cap.
/// # Errors
/// Returns an [`error::AppError`] when the source is missing, changed, invalid,
/// or exceeds the source limit, or the book is unknown, trashed, or not a PDF.
#[tauri::command]
#[specta::specta]
async fn read_pdf_source(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<BookBytes, error::AppError> {
    read_pdf_source_with(Arc::clone(&database), id)
        .await
        .map(BookBytes)
}

#[tracing::instrument(name = "read_pdf_source", skip(database))]
async fn read_pdf_source_with(
    database: Arc<Database>,
    id: i32,
) -> Result<Vec<u8>, error::AppError> {
    run_blocking(move || library::read_pdf_source(&database, i64::from(id))).await
}

/// Returns optional PNG/JPEG/WebP/GIF artwork for a saved library id.
/// Sources must match their imported hash. Covers are limited to 4 MiB and
/// 4096 pixels per side (16 million pixels total); source snapshots to 32 MiB.
/// Missing, malformed or unsupported artwork returns null without changing the
/// book. PDF support is limited to embedded first-page JPEG thumbnails.
/// # Errors
/// Returns database errors, including `NotFound` for an unknown library id.
#[tauri::command]
#[specta::specta]
async fn read_book_cover(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<Option<library::CoverImage>, error::AppError> {
    read_book_cover_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "read_book_cover", skip(database))]
async fn read_book_cover_with(
    database: Arc<Database>,
    id: i32,
) -> Result<Option<library::CoverImage>, error::AppError> {
    run_blocking(move || library::read_book_cover(&database, i64::from(id))).await
}

/// Returns the bounded WebP thumbnail cached for one saved library record.
/// The entry is used only while the record still matches `contentHash` and its
/// saved source still matches the imported hash. A missing, stale, corrupt or
/// unwritable cache returns null so the caller falls back to
/// [`read_book_cover`]. The cache lives under the OS application cache
/// directory and never changes library data.
/// # Errors
/// Returns database errors, including `NotFound` for an unknown library id.
#[tauri::command]
#[specta::specta]
async fn read_book_cover_cache(
    database: State<'_, Arc<Database>>,
    cache: State<'_, Arc<CoverCache>>,
    id: i32,
    content_hash: String,
) -> Result<Option<library::CoverImage>, error::AppError> {
    read_book_cover_cache_with(Arc::clone(&database), Arc::clone(&cache), id, content_hash).await
}

#[tracing::instrument(name = "read_book_cover_cache", skip(database, cache, content_hash))]
async fn read_book_cover_cache_with(
    database: Arc<Database>,
    cache: Arc<CoverCache>,
    id: i32,
    content_hash: String,
) -> Result<Option<library::CoverImage>, error::AppError> {
    run_blocking(move || {
        library::read_cached_cover(&database, &cache, i64::from(id), &content_hash)
    })
    .await
}

/// Stores one bounded WebP thumbnail for a saved library record.
/// The payload must be a valid WebP image at most 256 KiB and 256 pixels on
/// its longest edge. It is written atomically under the OS application cache
/// directory, keyed by the record's internal content hash. A stale
/// `contentHash`, an absent source, or a failed write is ignored so cover
/// thumbnails stay best-effort. No library or SQLite value is changed.
/// # Errors
/// Returns database errors, including `NotFound` for an unknown library id, and
/// [`error::AppError::Validation`] for a payload outside the cache contract.
#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
async fn write_book_cover_cache(
    database: State<'_, Arc<Database>>,
    cache: State<'_, Arc<CoverCache>>,
    id: i32,
    content_hash: String,
    mime_type: String,
    bytes: Vec<u8>,
) -> Result<(), error::AppError> {
    write_book_cover_cache_with(
        Arc::clone(&database),
        Arc::clone(&cache),
        id,
        content_hash,
        mime_type,
        bytes,
    )
    .await
}

#[tracing::instrument(
    name = "write_book_cover_cache",
    skip(database, cache, content_hash, bytes)
)]
async fn write_book_cover_cache_with(
    database: Arc<Database>,
    cache: Arc<CoverCache>,
    id: i32,
    content_hash: String,
    mime_type: String,
    bytes: Vec<u8>,
) -> Result<(), error::AppError> {
    run_blocking(move || {
        library::write_cached_cover(
            &database,
            &cache,
            i64::from(id),
            &content_hash,
            &mime_type,
            &bytes,
        )
    })
    .await
}

/// Saves the stable reading position for one book.
///
/// The index and the book are validated immediately; the write is coalesced by
/// the progress writer and lands within its debounce window. The returned book
/// carries the saved position.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the index is invalid, the book is absent,
/// or an earlier deferred progress write for this book failed (reported once).
#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
async fn set_book_progress(
    database: State<'_, Arc<Database>>,
    writer: State<'_, Arc<ProgressWriter>>,
    id: i32,
    locator: String,
    locator_version: i32,
    sentence_index: i32,
) -> Result<db::Book, error::AppError> {
    set_book_progress_with(
        Arc::clone(&database),
        Arc::clone(&writer),
        id,
        locator,
        locator_version,
        sentence_index,
    )
    .await
}

#[tracing::instrument(name = "set_book_progress", skip(database, writer, locator))]
async fn set_book_progress_with(
    database: Arc<Database>,
    writer: Arc<ProgressWriter>,
    id: i32,
    locator: String,
    locator_version: i32,
    sentence_index: i32,
) -> Result<db::Book, error::AppError> {
    run_blocking(move || {
        library::queue_progress(
            &database,
            &writer,
            i64::from(id),
            locator,
            i64::from(locator_version),
            i64::from(sentence_index),
        )
    })
    .await
}

/// Writes any pending reading position now.
///
/// The reader calls this when it closes or switches books.
///
/// # Errors
///
/// Returns an [`error::AppError`] when this write fails, or reports one earlier
/// deferred progress write failure that no command has reported yet.
#[tauri::command]
#[specta::specta]
async fn flush_progress(writer: State<'_, Arc<ProgressWriter>>) -> Result<(), error::AppError> {
    flush_progress_with(Arc::clone(&writer)).await
}

#[tracing::instrument(name = "flush_progress", skip(writer))]
async fn flush_progress_with(writer: Arc<ProgressWriter>) -> Result<(), error::AppError> {
    run_blocking(move || writer.flush()).await
}

/// Lists the durable library newest first.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the database query fails.
#[tauri::command]
#[specta::specta]
async fn list_books(database: State<'_, Arc<Database>>) -> Result<Vec<db::Book>, error::AppError> {
    list_books_with(Arc::clone(&database)).await
}

#[tracing::instrument(name = "list_books", skip(database))]
async fn list_books_with(database: Arc<Database>) -> Result<Vec<db::Book>, error::AppError> {
    run_blocking(move || library::list_books(&database)).await
}

/// Updates the favorite flag for one library record.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the record is absent or the write fails.
#[tauri::command]
#[specta::specta]
async fn set_book_favorite(
    database: State<'_, Arc<Database>>,
    id: i32,
    favorite: bool,
) -> Result<db::Book, error::AppError> {
    set_book_favorite_with(Arc::clone(&database), id, favorite).await
}

#[tracing::instrument(name = "set_book_favorite", skip(database))]
async fn set_book_favorite_with(
    database: Arc<Database>,
    id: i32,
    favorite: bool,
) -> Result<db::Book, error::AppError> {
    run_blocking(move || library::set_favorite(&database, i64::from(id), favorite)).await
}

/// Updates the reading status for one library record.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the record is absent or the write fails.
#[tauri::command]
#[specta::specta]
async fn set_book_status(
    database: State<'_, Arc<Database>>,
    id: i32,
    status: db::ReadingStatus,
) -> Result<db::Book, error::AppError> {
    set_book_status_with(Arc::clone(&database), id, status).await
}

#[tracing::instrument(name = "set_book_status", skip(database))]
async fn set_book_status_with(
    database: Arc<Database>,
    id: i32,
    status: db::ReadingStatus,
) -> Result<db::Book, error::AppError> {
    run_blocking(move || library::set_status(&database, i64::from(id), status)).await
}

/// Moves one library record to the trash. The source file is never touched.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the record is absent or the write fails.
#[tauri::command]
#[specta::specta]
async fn trash_book(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<db::Book, error::AppError> {
    trash_book_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "trash_book", skip(database))]
async fn trash_book_with(database: Arc<Database>, id: i32) -> Result<db::Book, error::AppError> {
    run_blocking(move || library::trash_book(&database, i64::from(id))).await
}

/// Returns one trashed record to the shelf with its progress intact.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the record is absent or the write fails.
#[tauri::command]
#[specta::specta]
async fn restore_book(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<db::Book, error::AppError> {
    restore_book_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "restore_book", skip(database))]
async fn restore_book_with(database: Arc<Database>, id: i32) -> Result<db::Book, error::AppError> {
    run_blocking(move || library::restore_book(&database, i64::from(id))).await
}

/// Permanently removes one trashed record and its reading progress. The source
/// file stays on disk.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the record is absent, still on the
/// shelf, or the delete fails.
#[tauri::command]
#[specta::specta]
async fn delete_book_permanently(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<(), error::AppError> {
    delete_book_permanently_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "delete_book_permanently", skip(database))]
async fn delete_book_permanently_with(
    database: Arc<Database>,
    id: i32,
) -> Result<(), error::AppError> {
    run_blocking(move || library::delete_book_permanently(&database, i64::from(id))).await
}

/// Lists every highlight and note stored for one shelved book, ordered by id.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the book is absent or trashed, or when
/// the query fails.
#[tauri::command]
#[specta::specta]
async fn annotations(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<Vec<Annotation>, error::AppError> {
    annotations_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "annotations", skip(database))]
async fn annotations_with(
    database: Arc<Database>,
    id: i32,
) -> Result<Vec<Annotation>, error::AppError> {
    run_blocking(move || {
        database.with(|connection| crate::infra::annotations::list(connection, i64::from(id)))
    })
    .await
}

/// Validates and stores one highlight or note for a shelved book.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the annotation is invalid, the book is
/// absent or trashed, or the write fails.
#[tauri::command]
#[specta::specta]
async fn add_annotation(
    database: State<'_, Arc<Database>>,
    id: i32,
    annotation: NewAnnotation,
) -> Result<Annotation, error::AppError> {
    add_annotation_with(Arc::clone(&database), id, annotation).await
}

#[tracing::instrument(name = "add_annotation", skip(database, annotation))]
async fn add_annotation_with(
    database: Arc<Database>,
    id: i32,
    annotation: NewAnnotation,
) -> Result<Annotation, error::AppError> {
    run_blocking(move || {
        database.with(|connection| {
            crate::infra::annotations::add(connection, i64::from(id), &annotation)
        })
    })
    .await
}

/// Changes an annotation's color and note and returns the updated record.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the note is too long, the annotation is
/// absent, or the write fails.
#[tauri::command]
#[specta::specta]
async fn update_annotation(
    database: State<'_, Arc<Database>>,
    id: i32,
    color: HighlightColor,
    note: String,
) -> Result<Annotation, error::AppError> {
    update_annotation_with(Arc::clone(&database), id, color, note).await
}

#[tracing::instrument(name = "update_annotation", skip(database, note))]
async fn update_annotation_with(
    database: Arc<Database>,
    id: i32,
    color: HighlightColor,
    note: String,
) -> Result<Annotation, error::AppError> {
    run_blocking(move || {
        database.with(|connection| {
            crate::infra::annotations::update(connection, i64::from(id), color, &note)
        })
    })
    .await
}

/// Deletes one annotation.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the annotation is absent or the delete
/// fails.
#[tauri::command]
#[specta::specta]
async fn remove_annotation(
    database: State<'_, Arc<Database>>,
    id: i32,
) -> Result<(), error::AppError> {
    remove_annotation_with(Arc::clone(&database), id).await
}

#[tracing::instrument(name = "remove_annotation", skip(database))]
async fn remove_annotation_with(database: Arc<Database>, id: i32) -> Result<(), error::AppError> {
    run_blocking(move || {
        database.with(|connection| crate::infra::annotations::remove(connection, i64::from(id)))
    })
    .await
}

/// Lists speech providers, their availability, and their installed voices.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the blocking pool rejects the work.
#[tauri::command]
#[specta::specta]
async fn narration_providers(
    app: tauri::AppHandle,
) -> Result<Vec<narration::ProviderInfo>, error::AppError> {
    run_blocking(move || Ok(app.state::<narration::Narration>().providers())).await
}

/// Records the control's intent here, before the blocking pool can delay it, and
/// applies it there.
async fn control(app: tauri::AppHandle, control: Control) -> Result<(), error::AppError> {
    let accepted = app.state::<narration::Narration>().accept(control)?;
    run_blocking(move || app.state::<narration::Narration>().run(accepted)).await
}

/// Starts or replaces narration, speaking `chunks` from `index`.
///
/// # Errors
///
/// Returns an [`error::AppError`] when the provider, voice, device, or queue
/// rejects the start.
#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
async fn narration_start(
    app: tauri::AppHandle,
    request: narration::StartRequest,
) -> Result<(), error::AppError> {
    control(app, Control::Start(request)).await
}

/// Pauses at the current frame; synthesis keeps prefetching within its limits.
///
/// # Errors
///
/// Returns an [`error::AppError`] when narration has not started.
#[tauri::command]
#[specta::specta]
async fn narration_pause(app: tauri::AppHandle) -> Result<(), error::AppError> {
    control(app, Control::Pause).await
}

/// Continues from the paused frame.
///
/// # Errors
///
/// Returns an [`error::AppError`] when narration has not started.
#[tauri::command]
#[specta::specta]
async fn narration_resume(app: tauri::AppHandle) -> Result<(), error::AppError> {
    control(app, Control::Resume).await
}

/// Restarts playback at one chunk in a new generation.
///
/// # Errors
///
/// Returns an [`error::AppError`] for an index outside the loaded chunks.
#[tauri::command]
#[specta::specta]
async fn narration_seek(app: tauri::AppHandle, index: u32) -> Result<(), error::AppError> {
    control(app, Control::Seek(index)).await
}

/// Switches voice or rate, restarting the current sentence with it.
///
/// # Errors
///
/// Returns an [`error::AppError`] for a voice or rate the engine rejects.
#[tauri::command]
#[specta::specta]
#[allow(clippy::needless_pass_by_value)]
async fn narration_set_voice(
    app: tauri::AppHandle,
    voice: String,
    rate: f32,
) -> Result<(), error::AppError> {
    control(app, Control::Voice(VoiceSettings { voice, rate })).await
}

/// Changes the playback volume live and persists it for future sessions.
///
/// # Errors
/// Returns an [`error::AppError`] for a volume over the stored limit, a
/// queue failure, or a database write failure.
#[tauri::command]
#[specta::specta]
async fn narration_set_volume(app: tauri::AppHandle, volume: f32) -> Result<(), error::AppError> {
    run_blocking(move || {
        let narration = app.state::<narration::Narration>();
        narration.set_volume(volume)
    })
    .await
}

/// Changes how far the volume goes, and lowers a louder volume to it.
///
/// # Errors
/// Returns an [`error::AppError`] for a limit other than 1, 1.5, or 2, a
/// database write failure, or a queue failure.
#[tauri::command]
#[specta::specta]
async fn narration_set_volume_limit(
    app: tauri::AppHandle,
    limit: f32,
) -> Result<(), error::AppError> {
    run_blocking(move || {
        let narration = app.state::<narration::Narration>();
        narration.set_volume_limit(limit)
    })
    .await
}

/// Changes the speech enhancement, live and for future sessions.
///
/// # Errors
/// Returns an [`error::AppError`] for a database write or queue failure.
#[tauri::command]
#[specta::specta]
async fn narration_set_enhancement(
    app: tauri::AppHandle,
    enhancement: Enhancement,
) -> Result<(), error::AppError> {
    run_blocking(move || {
        let narration = app.state::<narration::Narration>();
        narration.set_enhancement(enhancement)
    })
    .await
}

/// Stops narration and cancels synthesis.
///
/// # Errors
///
/// Returns an [`error::AppError`] when narration has not started.
#[tauri::command]
#[specta::specta]
async fn narration_stop(app: tauri::AppHandle) -> Result<(), error::AppError> {
    control(app, Control::Stop).await
}

/// Returns a recoverable startup failure without resetting the library.
///
/// # Errors
/// Returns an internal error if startup-state synchronization failed.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
fn startup_status(state: State<'_, StartupState>) -> Result<Option<String>, error::AppError> {
    state
        .0
        .lock()
        .map(|message| message.clone())
        .map_err(|_| error::AppError::Internal("startup state lock poisoned".into()))
}

/// Lists the pinned downloadable voices and verified installed availability.
///
/// # Errors
/// Returns background-task failures.
#[tauri::command]
#[specta::specta]
async fn voice_catalog(app: tauri::AppHandle) -> Result<Vec<voices::VoiceStatus>, error::AppError> {
    run_blocking(move || Ok(app.state::<voices::VoiceInstaller>().catalog())).await
}

/// Installs one catalog voice, emitting bounded progress until completion.
///
/// # Errors
/// Returns transport, cancellation, integrity, or installation errors.
#[tauri::command]
#[specta::specta]
async fn install_voice(app: tauri::AppHandle, id: String) -> Result<(), error::AppError> {
    run_blocking(move || {
        app.state::<voices::VoiceInstaller>()
            .install(&id, |progress| {
                let _ = app.emit("voice-installation", progress);
            })?;
        // The voice is installed even if the running narration cannot restart.
        if let Err(error) = app.state::<narration::Narration>().voice_installed(&id) {
            tracing::warn!(%error, "narration did not reload the installed voice");
        }
        Ok(())
    })
    .await
}

/// Cancels the current installation without damaging any working generation.
#[allow(clippy::needless_pass_by_value)]
#[tauri::command]
#[specta::specta]
fn cancel_voice_install(installer: State<'_, voices::VoiceInstaller>) {
    installer.cancel();
}

/// Reads the voice selected for narration across restarts.
///
/// # Errors
/// Returns database errors.
#[tauri::command]
#[specta::specta]
async fn voice_settings(
    app: tauri::AppHandle,
) -> Result<narration::StoredVoiceSettings, error::AppError> {
    run_blocking(move || app.state::<narration::Narration>().voice_settings()).await
}

/// Persists an installed voice and a supported speaking rate.
///
/// # Errors
/// Returns validation errors when the voice is not installed or the rate is
/// outside the provider range, and database errors when the write fails.
#[tauri::command]
#[specta::specta]
async fn set_voice_settings(
    app: tauri::AppHandle,
    voice: String,
    rate: f32,
) -> Result<(), error::AppError> {
    run_blocking(move || {
        let narration = app.state::<narration::Narration>();
        let supported = narration.providers().iter().any(|provider| {
            provider.available
                && provider
                    .voices
                    .iter()
                    .any(|candidate| candidate.id == voice)
                && (provider.rate_min..=provider.rate_max).contains(&rate)
        });
        if !supported {
            return Err(error::AppError::Validation(
                "Choose an installed voice and a supported speaking rate.".into(),
            ));
        }
        narration.save_voice_settings(&voice, rate)
    })
    .await
}

/// Reads the voice ids starred as favorites.
///
/// # Errors
/// Returns database errors.
#[tauri::command]
#[specta::specta]
async fn favorite_voices(app: tauri::AppHandle) -> Result<Vec<String>, error::AppError> {
    run_blocking(move || app.state::<narration::Narration>().favorite_voices()).await
}

/// Adds or removes one voice id from favorites and returns the new list.
///
/// # Errors
/// Returns validation errors for an invalid id or more than 256 favorites, and
/// database errors when the write fails.
#[tauri::command]
#[specta::specta]
async fn set_favorite_voice(
    app: tauri::AppHandle,
    id: String,
    favorite: bool,
) -> Result<Vec<String>, error::AppError> {
    run_blocking(move || {
        app.state::<narration::Narration>()
            .set_favorite_voice(&id, favorite)
    })
    .await
}

/// Reads the saved appearance, or the defaults when nothing usable is saved.
///
/// # Errors
/// Returns an internal error when the background task fails.
#[tauri::command]
#[specta::specta]
async fn appearance(app: tauri::AppHandle) -> Result<Appearance, error::AppError> {
    run_blocking(move || {
        // A library that could not open still deserves a themed explanation.
        Ok(app
            .try_state::<Arc<Database>>()
            .map_or_else(Appearance::default, |database| Appearance::load(&database)))
    })
    .await
}

/// Applies and saves the appearance.
///
/// # Errors
/// Returns validation errors for a size out of range and database errors when
/// the write fails.
#[tauri::command]
#[specta::specta]
async fn set_appearance(
    app: tauri::AppHandle,
    appearance: Appearance,
) -> Result<(), error::AppError> {
    appearance.validate()?;
    app.state::<InterfaceScale>().choose(appearance.scale);
    if let Some(window) = app.get_webview_window("main") {
        display::refresh_scale(&window);
    }
    run_blocking(move || {
        app.try_state::<Arc<Database>>()
            .map_or(Ok(()), |database| appearance.save(&database))
    })
    .await
}

/// The interface scale in use, in percent.
#[allow(clippy::needless_pass_by_value)]
#[must_use]
#[tauri::command]
#[specta::specta]
fn interface_scale(scale: State<'_, InterfaceScale>) -> u16 {
    scale.applied()
}

/// Registers every IPC command and exported type with tauri-specta.
pub(crate) fn specta_builder() -> Builder<tauri::Wry> {
    Builder::<tauri::Wry>::new()
        .commands(collect_commands![
            greet,
            pick_books,
            pick_book_folder,
            expand_drop,
            import_book,
            list_books,
            read_book,
            read_epub_archive,
            read_pdf_source,
            read_book_cover,
            read_book_cover_cache,
            write_book_cover_cache,
            set_book_favorite,
            set_book_status,
            trash_book,
            restore_book,
            delete_book_permanently,
            annotations,
            add_annotation,
            update_annotation,
            remove_annotation,
            set_book_progress,
            flush_progress,
            narration_providers,
            narration_start,
            narration_pause,
            narration_resume,
            narration_seek,
            narration_set_voice,
            narration_set_volume,
            narration_set_volume_limit,
            narration_set_enhancement,
            narration_stop,
            startup_status,
            voice_catalog,
            install_voice,
            cancel_voice_install,
            voice_settings,
            set_voice_settings,
            favorite_voices,
            set_favorite_voice,
            appearance,
            set_appearance,
            interface_scale
        ])
        .typ::<error::AppError>()
        .typ::<Appearance>()
        .typ::<Enhancement>()
        .typ::<Theme>()
        .typ::<db::Book>()
        .typ::<db::BookFormat>()
        .typ::<db::ReadingStatus>()
        .typ::<db::ReadingProgress>()
        .typ::<Annotation>()
        .typ::<NewAnnotation>()
        .typ::<HighlightColor>()
        .typ::<BookPage>()
        .typ::<Chapter>()
        .typ::<narration::NarrationEvent>()
        .typ::<voices::InstallProgress>()
        .typ::<narration::StoredVoiceSettings>()
}

#[cfg(test)]
mod tests {
    use tracing_subscriber::layer::SubscriberExt;

    use std::sync::Arc;

    use super::{greet, run_blocking};
    use crate::error::AppError;
    use crate::infra::db::Database;
    use crate::infra::db::ReadingStatus;
    use crate::library::ImportGrants;
    use crate::progress::ProgressWriter;
    use crate::test_support::{self, Capture};

    fn capture_logs<T>(work: impl FnOnce() -> T) -> (T, String) {
        let buffer = Capture::default();
        let subscriber = tracing_subscriber::registry().with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(buffer.clone()),
        );
        let result = tracing::subscriber::with_default(subscriber, work);
        (result, buffer.contents())
    }

    #[test]
    fn a_panicking_task_becomes_an_internal_error() {
        let (result, logs) = capture_logs(|| {
            tauri::async_runtime::block_on(run_blocking(|| -> Result<(), AppError> {
                panic!("boom")
            }))
        });
        assert!(
            matches!(&result, Err(AppError::Internal(message)) if message.contains("background task failed")),
            "unexpected result: {result:?}"
        );
        assert_eq!(logs.matches("command failed").count(), 1, "logs: {logs}");
    }

    #[test]
    fn a_failing_task_is_logged_once_with_its_error() {
        let (result, logs) = capture_logs(|| {
            tauri::async_runtime::block_on(run_blocking(|| -> Result<(), AppError> {
                Err(AppError::Database("disk full".into()))
            }))
        });
        assert!(matches!(result, Err(AppError::Database(_))));
        assert_eq!(logs.matches("command failed").count(), 1, "logs: {logs}");
        assert!(logs.contains("disk full"), "logs: {logs}");
        assert!(logs.contains("ERROR"), "logs: {logs}");
    }

    #[test]
    fn expected_user_errors_log_as_warnings() {
        let (_, logs) = capture_logs(|| {
            tauri::async_runtime::block_on(run_blocking(|| -> Result<(), AppError> {
                Err(AppError::NotFound("book 9 was not found".to_string()))
            }))
        });
        assert!(logs.contains("WARN"), "logs: {logs}");
        assert!(!logs.contains("ERROR"), "logs: {logs}");
    }

    #[test]
    fn command_failures_are_logged_inside_the_command_span() {
        // A connection without the schema makes the query fail with a database error.
        let database = Arc::new(Database::new(
            rusqlite::Connection::open_in_memory().expect("in-memory database"),
        ));
        let (result, logs) = capture_logs(|| {
            tauri::async_runtime::block_on(super::read_book_with(database, 42, None))
        });
        assert!(
            matches!(result, Err(AppError::Database(_))),
            "unexpected: {result:?}"
        );
        assert!(logs.contains("read_book{id=42}"), "logs: {logs}");
        assert_eq!(logs.matches("command failed").count(), 1, "logs: {logs}");
    }

    #[test]
    fn importing_an_ungranted_path_is_refused_and_logged_once() {
        let database = Arc::new(Database::new(
            rusqlite::Connection::open_in_memory().expect("in-memory database"),
        ));
        let grants = Arc::new(ImportGrants::default());
        let (result, logs) = capture_logs(|| {
            tauri::async_runtime::block_on(super::import_book_with(
                database,
                grants,
                "/etc/passwd".to_string(),
            ))
        });
        assert!(
            matches!(&result, Err(AppError::Validation(message)) if message.contains("Add book")),
            "unexpected: {result:?}"
        );
        assert_eq!(logs.matches("command failed").count(), 1, "logs: {logs}");
        assert!(logs.contains("WARN"), "logs: {logs}");
    }

    #[test]
    fn a_picked_file_is_granted_and_returned_canonically() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("picked.epub");
        std::fs::write(&path, b"x").expect("write");
        let grants = Arc::new(ImportGrants::default());
        let picked = directory.path().join("./picked.epub");

        let returned = tauri::async_runtime::block_on(super::pick_books_with(
            Arc::clone(&grants),
            move || Ok(vec![picked]),
        ))
        .expect("pick");
        let canonical = path.canonicalize().expect("canonical");
        assert_eq!(
            returned,
            vec![canonical.to_str().expect("utf-8").to_string()]
        );
        assert_eq!(grants.take(&path).expect("granted"), canonical);
    }

    #[test]
    fn a_dropped_folder_becomes_importable_books() {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::write(directory.path().join("dropped.epub"), b"x").expect("write");
        let grants = Arc::new(ImportGrants::default());
        grants.grant([directory.path().to_path_buf()]);

        let files = tauri::async_runtime::block_on(super::expand_drop_with(
            Arc::clone(&grants),
            vec![directory.path().to_str().expect("utf-8").to_string()],
        ))
        .expect("expand");
        assert_eq!(files.len(), 1);
        assert!(grants.take(std::path::Path::new(&files[0])).is_ok());
    }

    #[test]
    fn book_files_cross_ipc_as_raw_bytes() {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};
        let body = super::BookBytes(vec![0, 255, 7]).body().expect("body");
        assert!(matches!(body, InvokeResponseBody::Raw(bytes) if bytes == [0, 255, 7]));
    }

    #[test]
    fn a_cancelled_pick_returns_nothing_and_grants_nothing() {
        let grants = Arc::new(ImportGrants::default());
        let returned =
            tauri::async_runtime::block_on(super::pick_books_with(Arc::clone(&grants), || {
                Ok(Vec::new())
            }))
            .expect("pick");
        assert_eq!(returned, Vec::<String>::new());
    }

    #[test]
    fn a_successful_task_logs_nothing() {
        let (result, logs) =
            capture_logs(|| tauri::async_runtime::block_on(run_blocking(|| Ok::<_, AppError>(7))));
        assert_eq!(result.expect("ok"), 7);
        assert!(logs.is_empty(), "logs: {logs}");
    }

    /// A migrated database in a temporary directory; keep the guard alive.
    fn migrated_database() -> (tempfile::TempDir, Arc<Database>) {
        let directory = tempfile::tempdir().expect("temp dir");
        let database = Database::open(&directory.path().join("tale.db")).expect("open");
        (directory, Arc::new(database))
    }

    /// A progress writer that only writes on an explicit flush or drop.
    fn progress_writer(database: &Arc<Database>) -> Arc<ProgressWriter> {
        Arc::new(
            ProgressWriter::new(Arc::clone(database), std::time::Duration::from_secs(3600))
                .expect("writer"),
        )
    }

    fn block_on<T>(future: impl Future<Output = T>) -> T {
        tauri::async_runtime::block_on(future)
    }

    fn assert_not_found<T: std::fmt::Debug>(result: &Result<T, AppError>, id: i32) {
        assert!(
            matches!(result, Err(AppError::NotFound(message)) if message == &format!("book {id} was not found")),
            "id {id}: {result:?}"
        );
    }

    #[test]
    fn cover_command_keeps_extreme_ids_structured_and_library_unchanged() {
        let (_directory, database) = migrated_database();
        for id in [0, -1, i32::MIN, i32::MAX] {
            let error = block_on(super::read_book_cover_with(Arc::clone(&database), id))
                .expect_err("unknown cover id");
            assert_eq!(
                serde_json::to_value(error).expect("json"),
                serde_json::json!({"kind":"notFound", "message": format!("book {id} was not found")})
            );
        }
        assert!(
            block_on(super::list_books_with(database))
                .expect("unchanged library")
                .is_empty()
        );
    }

    /// Ids are `i32` over IPC and widen losslessly; extremes reach the
    /// database unchanged and come back as `NotFound`, never an overflow.
    #[test]
    fn unknown_negative_and_extreme_ids_map_to_not_found() {
        let (_directory, database) = migrated_database();
        let writer = progress_writer(&database);
        for id in [0, -1, i32::MIN, i32::MAX, 42] {
            assert_not_found(
                &block_on(super::read_book_with(Arc::clone(&database), id, None)),
                id,
            );
            assert_not_found(
                &block_on(super::set_book_favorite_with(
                    Arc::clone(&database),
                    id,
                    true,
                )),
                id,
            );
            assert_not_found(
                &block_on(super::set_book_status_with(
                    Arc::clone(&database),
                    id,
                    ReadingStatus::Finished,
                )),
                id,
            );
            assert_not_found(
                &block_on(super::set_book_progress_with(
                    Arc::clone(&database),
                    Arc::clone(&writer),
                    id,
                    "loc".to_string(),
                    1,
                    0,
                )),
                id,
            );
        }
        assert!(
            block_on(super::list_books_with(database))
                .expect("list")
                .is_empty()
        );
    }

    #[test]
    fn a_negative_sentence_index_is_a_validation_error() {
        let (_directory, database) = migrated_database();
        let writer = progress_writer(&database);
        let result = block_on(super::set_book_progress_with(
            database,
            writer,
            1,
            "loc".to_string(),
            1,
            -1,
        ));
        assert!(
            matches!(&result, Err(AppError::Validation(message)) if message.contains("negative")),
            "unexpected: {result:?}"
        );
    }

    #[test]
    fn a_granted_import_flows_through_every_command() {
        let (directory, database) = migrated_database();
        let path = directory.path().join("granted.epub");
        test_support::write_epub(
            &path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Granted</dc:title></metadata>
  <manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c"/></spine>
</package>"#,
                ),
                (
                    "OEBPS/c.xhtml",
                    br#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello.</p></body></html>"#,
                ),
            ],
        );
        let grants = Arc::new(ImportGrants::default());
        grants.grant([path.clone()]);

        let book = block_on(super::import_book_with(
            Arc::clone(&database),
            Arc::clone(&grants),
            path.to_string_lossy().into_owned(),
        ))
        .expect("import");
        assert_eq!(book.title, "Granted");
        let id = i32::try_from(book.id).expect("small id");

        let archive = block_on(super::read_epub_archive_with(Arc::clone(&database), id))
            .expect("structured EPUB bytes");
        assert_eq!(archive, std::fs::read(&path).expect("source bytes"));
        let missing = block_on(super::read_epub_archive_with(Arc::clone(&database), -1));
        assert!(matches!(missing, Err(AppError::NotFound(_))));

        // A grant is consumed by its import.
        let again = block_on(super::import_book_with(
            Arc::clone(&database),
            grants,
            path.to_string_lossy().into_owned(),
        ));
        assert!(matches!(again, Err(AppError::Validation(_))), "{again:?}");

        let content =
            block_on(super::read_book_with(Arc::clone(&database), id, None)).expect("read");
        assert_eq!(content.book_id, book.id);
        assert_eq!(content.chapter_index, 0);
        assert!(content.next_cursor.is_none());
        assert_eq!(
            content.chapter.expect("chapter").paragraphs,
            vec!["Hello.".to_string()]
        );

        assert_invalid_cursor_preserves_library(&database, id, &directory.path().join("tale.db"));

        let writer = progress_writer(&database);
        let progressed = block_on(super::set_book_progress_with(
            Arc::clone(&database),
            Arc::clone(&writer),
            id,
            "c.xhtml".to_string(),
            i32::MAX,
            i32::MAX,
        ))
        .expect("progress");
        let progress = progressed.progress.expect("progress saved");
        assert_eq!(progress.locator_version, i64::from(i32::MAX));
        assert_eq!(progress.sentence_index, Some(i64::from(i32::MAX)));
        let stored = block_on(super::list_books_with(Arc::clone(&database))).expect("list");
        assert!(stored[0].progress.is_none(), "the write is still pending");
        block_on(super::flush_progress_with(writer)).expect("flush");
        let stored = block_on(super::list_books_with(Arc::clone(&database))).expect("list");
        let flushed = stored[0].progress.as_ref().expect("flushed progress");
        assert_eq!(flushed.sentence_index, Some(i64::from(i32::MAX)));

        assert!(
            block_on(super::set_book_favorite_with(
                Arc::clone(&database),
                id,
                true
            ))
            .expect("favorite")
            .favorite
        );
        assert_eq!(
            block_on(super::set_book_status_with(
                Arc::clone(&database),
                id,
                ReadingStatus::Reading
            ))
            .expect("status")
            .status,
            ReadingStatus::Reading
        );
        let listed = block_on(super::list_books_with(database)).expect("list");
        assert_eq!(listed.len(), 1);
        assert!(listed[0].available);
    }

    fn assert_invalid_cursor_preserves_library(
        database: &Arc<Database>,
        id: i32,
        database_path: &std::path::Path,
    ) {
        let before = serde_json::to_value(
            block_on(super::list_books_with(Arc::clone(database))).expect("list"),
        )
        .expect("json");
        let database_hash = crate::hash::hash_file(database_path).expect("hash");
        let rejected = block_on(super::read_book_with(
            Arc::clone(database),
            id,
            Some("bad cursor".into()),
        ))
        .expect_err("invalid cursor");
        assert_eq!(
            serde_json::to_value(rejected).expect("json"),
            serde_json::json!({
                "kind": "validation", "message": "invalid or expired chapter cursor; reopen the book"
            })
        );
        assert_eq!(
            crate::hash::hash_file(database_path).expect("hash"),
            database_hash
        );
        assert_eq!(
            serde_json::to_value(
                block_on(super::list_books_with(Arc::clone(database))).expect("list")
            )
            .expect("json"),
            before
        );
    }

    // ---- read_pdf_source: bounded, identity-checked original PDF bytes ----

    const PDF_SOURCE_LIMIT: u64 = 32 * 1024 * 1024;

    fn read_pdf_source(database: &Arc<Database>, id: i32) -> Result<Vec<u8>, AppError> {
        block_on(super::read_pdf_source_with(Arc::clone(database), id))
    }

    fn db_and_wal_bytes(directory: &std::path::Path) -> Vec<Option<String>> {
        ["tale.db", "tale.db-wal"]
            .into_iter()
            .map(|name| {
                let file = directory.join(name);
                file.exists()
                    .then(|| crate::hash::hash_file(&file).expect("database bytes"))
            })
            .collect()
    }

    fn import_pdf(
        database: &Arc<Database>,
        directory: &std::path::Path,
        name: &str,
    ) -> crate::infra::db::Book {
        let path = directory.join(name);
        test_support::write_pdf(&path, Some("PDF source body"), Some(("Title", "Author")));
        crate::library::import_into_library(database, &path).expect("import PDF")
    }

    fn write_min_epub(path: &std::path::Path) {
        test_support::write_epub(
            path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB</dc:title></metadata>
  <manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="c"/></spine>
</package>"#,
                ),
                (
                    "OEBPS/c.xhtml",
                    br#"<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Hello.</p></body></html>"#,
                ),
            ],
        );
    }

    #[test]
    fn read_pdf_source_returns_exact_stored_pdf_bytes() {
        let (directory, database) = migrated_database();
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let source_path = std::path::Path::new(&book.path);
        let original_source = std::fs::read(source_path).expect("source bytes");
        let id = i32::try_from(book.id).expect("small id");

        let db_before = db_and_wal_bytes(directory.path());
        let result = read_pdf_source(&database, id).expect("read pdf source");

        assert_eq!(result, original_source, "byte equality with stored file");
        assert_eq!(
            std::fs::read(source_path).expect("source bytes"),
            original_source,
            "source file is unchanged"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "durable data unchanged"
        );

        // The durable record is unchanged and still listable.
        let listed = block_on(super::list_books_with(database)).expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].content_hash, book.content_hash);
        assert_eq!(listed[0].path, book.path);
    }

    #[test]
    fn read_pdf_source_rejects_unknown_and_trashed_ids() {
        let (directory, database) = migrated_database();
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let id = i32::try_from(book.id).expect("small id");

        let db_before = db_and_wal_bytes(directory.path());
        for unknown in [0, -1, i32::MIN, i32::MAX, 987_654] {
            let err = read_pdf_source(&database, unknown).expect_err("unknown id");
            assert!(
                matches!(&err, AppError::NotFound(message) if message == &format!("book {unknown} was not found")),
                "unexpected: {err:?}"
            );
            assert_eq!(
                serde_json::to_value(&err).expect("json"),
                serde_json::json!({ "kind": "notFound", "message": format!("book {unknown} was not found") })
            );
        }

        // Rejected reads of unknown ids did not mutate durable data.
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "unknown-id reads mutated durable data"
        );

        // Trashed books are not readable.
        crate::library::trash_book(&database, book.id).expect("trash");
        let db_after_trash = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("trashed id");
        assert!(matches!(err, AppError::NotFound(_)), "unexpected: {err:?}");
        assert_eq!(
            err.to_string(),
            format!("not found: book {id} was not found")
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_after_trash,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_rejects_non_pdf_books() {
        let (directory, database) = migrated_database();
        let epub_path = directory.path().join("book.epub");
        write_min_epub(&epub_path);
        let book = crate::library::import_into_library(&database, &epub_path).expect("import EPUB");
        let id = i32::try_from(book.id).expect("small id");

        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("non-PDF");
        assert!(
            matches!(err, AppError::Validation(_)),
            "unexpected: {err:?}"
        );
        assert_eq!(
            err.to_string(),
            "validation error: PDF source requires a PDF book"
        );
        assert_eq!(
            serde_json::to_value(&err)
                .expect("json")
                .get("kind")
                .and_then(|k| k.as_str()),
            Some("validation")
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_rejects_changed_source() {
        let (directory, database) = migrated_database();
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let id = i32::try_from(book.id).expect("small id");
        let source_path = std::path::Path::new(&book.path);

        // Keep a valid %PDF- signature but change the bytes so BLAKE3 no longer matches.
        let mut changed = std::fs::read(source_path).expect("source");
        let last = changed.len() - 1;
        changed[last] ^= 0xFF;
        std::fs::write(source_path, &changed).expect("tamper");

        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("changed source");
        assert!(matches!(err, AppError::Document(_)), "unexpected: {err:?}");
        assert_eq!(
            err.to_string(),
            "document error: the PDF has changed since import; re-import it before reading"
        );
        assert_eq!(
            serde_json::to_value(&err)
                .expect("json")
                .get("kind")
                .and_then(|k| k.as_str()),
            Some("document")
        );
        assert_eq!(
            std::fs::read(source_path).expect("source"),
            changed,
            "a rejected read must not rewrite or repair the tampered file"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_rejects_invalid_pdf_signature() {
        let (directory, database) = migrated_database();
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let id = i32::try_from(book.id).expect("small id");
        let source_path = std::path::Path::new(&book.path);

        std::fs::write(source_path, b"not a pdf at all, no signature").expect("overwrite");

        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("invalid signature");
        assert!(matches!(err, AppError::Document(_)), "unexpected: {err:?}");
        assert_eq!(
            err.to_string(),
            "document error: the file content is not a valid PDF document"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_rejects_missing_source() {
        let (directory, database) = migrated_database();
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let id = i32::try_from(book.id).expect("small id");

        std::fs::remove_file(&book.path).expect("remove source");

        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("missing source");
        assert!(matches!(err, AppError::Document(_)), "unexpected: {err:?}");
        assert_eq!(
            err.to_string(),
            format!(
                "document error: the file for “{}” is no longer in its saved location",
                book.title
            )
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_rejects_oversized_source() {
        let (directory, database) = migrated_database();
        assert_eq!(
            PDF_SOURCE_LIMIT,
            crate::library::MAX_PDF_SOURCE_BYTES,
            "exported source limit is the documented 32 MiB IPC cap"
        );
        let book = import_pdf(&database, directory.path(), "book.pdf");
        let id = i32::try_from(book.id).expect("small id");
        let source_path = std::path::Path::new(&book.path);

        let original_len = std::fs::metadata(source_path).expect("metadata").len();
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(source_path)
            .expect("open");
        file.set_len(original_len + PDF_SOURCE_LIMIT + 1)
            .expect("extend sparse");
        drop(file);

        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("oversized source");
        assert!(matches!(err, AppError::Document(_)), "unexpected: {err:?}");
        assert_eq!(
            err.to_string(),
            "document error: PDF exceeds the 32 MiB source limit"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "rejected read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_leaves_epub_and_extracted_text_reading_intact() {
        let (directory, database) = migrated_database();
        let pdf = import_pdf(&database, directory.path(), "book.pdf");
        let pdf_id = i32::try_from(pdf.id).expect("small id");
        let epub_path = directory.path().join("book.epub");
        write_min_epub(&epub_path);
        let epub = crate::library::import_into_library(&database, &epub_path).expect("import EPUB");
        let epub_id = i32::try_from(epub.id).expect("small id");

        // Reading original PDF bytes does not disturb EPUB or extracted-text reading.
        read_pdf_source(&database, pdf_id).expect("read pdf source");

        let epub_bytes = block_on(super::read_epub_archive_with(
            Arc::clone(&database),
            epub_id,
        ))
        .expect("EPUB archive still readable");
        assert_eq!(epub_bytes, std::fs::read(&epub_path).expect("epub bytes"));

        let pdf_text = block_on(super::read_book_with(Arc::clone(&database), pdf_id, None))
            .expect("extracted PDF text still readable");
        assert!(
            pdf_text
                .chapter
                .expect("chapter")
                .paragraphs
                .iter()
                .any(|p| p.contains("PDF source body"))
        );

        let epub_text = block_on(super::read_book_with(Arc::clone(&database), epub_id, None))
            .expect("extracted EPUB text still readable");
        assert_eq!(
            epub_text.chapter.expect("chapter").paragraphs,
            vec!["Hello.".to_string()]
        );
    }

    #[test]
    fn greets_by_name() {
        assert_eq!(
            greet("Ada".to_owned()),
            "Hello, Ada! You've been greeted from Rust!"
        );
    }

    // ---- Ported durable probes: exact size boundary and stored-path binding ----

    /// Inserts a PDF record for an already-written file without parsing it, so a
    /// boundary-sized fixture can be hashed rather than imported.
    fn insert_pdf_record(
        database: &Arc<Database>,
        path: &std::path::Path,
        title: &str,
    ) -> crate::infra::db::Book {
        let new_book = crate::infra::db::NewBook {
            content_hash: crate::hash::hash_file(path).expect("hash"),
            format: crate::infra::db::BookFormat::Pdf,
            path: path.to_string_lossy().into_owned(),
            title: title.to_string(),
            author: None,
        };
        database
            .with(|connection| crate::infra::db::upsert_book(connection, &new_book))
            .expect("insert record")
    }

    fn rewrite_stored_path(database: &Arc<Database>, id: i64, stored: &std::path::Path) {
        let value = stored.to_string_lossy().into_owned();
        database
            .with(|connection| {
                connection.execute(
                    "UPDATE books SET path = ?1 WHERE id = ?2",
                    rusqlite::params![value, id],
                )?;
                Ok(())
            })
            .expect("rewrite stored path");
    }

    /// Writes a real PDF, then extends it to `len` bytes with sparse zero padding.
    fn write_pdf_extended_to(path: &std::path::Path, len: u64) {
        test_support::write_pdf(path, Some("limit body"), None);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("open");
        file.set_len(len).expect("extend");
    }

    #[test]
    fn read_pdf_source_accepts_exactly_the_limit_and_rejects_one_byte_over() {
        let (directory, database) = migrated_database();
        let limit = crate::library::MAX_PDF_SOURCE_BYTES;

        // Exactly the documented cap is delivered whole and hash-verified.
        let at_limit = directory.path().join("at-limit.pdf");
        write_pdf_extended_to(&at_limit, limit);
        let at_limit_book = insert_pdf_record(&database, &at_limit, "At limit");
        let at_limit_id = i32::try_from(at_limit_book.id).expect("small id");
        let db_before = db_and_wal_bytes(directory.path());

        let delivered =
            read_pdf_source(&database, at_limit_id).expect("exact limit must be delivered");
        assert_eq!(delivered.len() as u64, limit, "whole buffer at the cap");
        assert_eq!(
            crate::hash::hash_bytes(&delivered),
            at_limit_book.content_hash,
            "accepted bytes must match the stored identity"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "delivery mutated durable data"
        );

        // One byte over the cap is rejected, never truncated to the cap.
        let over = directory.path().join("over-limit.pdf");
        write_pdf_extended_to(&over, limit + 1);
        let over_book = insert_pdf_record(&database, &over, "Over limit");
        let over_id = i32::try_from(over_book.id).expect("small id");
        let db_before = db_and_wal_bytes(directory.path());

        let err = read_pdf_source(&database, over_id).expect_err("one byte over must be denied");
        assert_eq!(
            err.to_string(),
            "document error: PDF exceeds the 32 MiB source limit"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "denied read mutated durable data"
        );
    }

    #[test]
    fn read_pdf_source_stored_path_redirection_stays_hash_bound() {
        let (directory, database) = migrated_database();
        let first = directory.path().join("first.pdf");
        test_support::write_pdf(&first, Some("first body"), None);
        let book = crate::library::import_into_library(&database, &first).expect("import");
        let id = i32::try_from(book.id).expect("small id");

        // A tampered stored path to a different valid PDF cannot deliver its bytes.
        let other = directory.path().join("other.pdf");
        test_support::write_pdf(&other, Some("totally different body text"), None);
        rewrite_stored_path(&database, book.id, &other);
        let db_before = db_and_wal_bytes(directory.path());
        let err = read_pdf_source(&database, id).expect_err("redirection must be denied");
        assert_eq!(
            err.to_string(),
            "document error: the PDF has changed since import; re-import it before reading"
        );
        assert_eq!(
            db_and_wal_bytes(directory.path()),
            db_before,
            "denied read mutated durable data"
        );

        // A tampered stored path to a non-PDF is rejected by the signature check.
        let text = directory.path().join("plain.txt");
        std::fs::write(&text, b"plain text, not a document").expect("write text");
        rewrite_stored_path(&database, book.id, &text);
        let err = read_pdf_source(&database, id).expect_err("non-PDF stored path must be denied");
        assert_eq!(
            err.to_string(),
            "document error: the file content is not a valid PDF document"
        );
    }
}
