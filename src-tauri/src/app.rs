//! Tauri application wiring: plugins, IPC handler, setup, and exit flush.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use specta_typescript::Typescript;
use tauri::{Emitter, Manager};

use crate::appearance::Appearance;
use crate::commands::specta_builder;
use crate::display::{self, InterfaceScale};
use crate::infra::db;
use crate::library::{CoverCache, ImportGrants};
use crate::logging;
use crate::narration::{NARRATION_EVENT, Narration};
use crate::progress::{self, ProgressWriter};
use crate::voices::VoiceInstaller;

#[derive(Default)]
pub(crate) struct StartupState(pub Mutex<Option<String>>);

fn bindings_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/bindings.ts")
}

/// Writes the generated TypeScript bindings to `src/bindings.ts`.
///
/// # Errors
///
/// Returns an error when the bindings cannot be serialized or written.
pub fn export_bindings() -> Result<(), Box<dyn std::error::Error>> {
    specta_builder().export(Typescript::default(), bindings_path())?;
    Ok(())
}

/// Brings the running window forward when Tale is launched again.
fn show_main_window(app: &tauri::AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let target = window.clone();
    let queued = window.run_on_main_thread(move || {
        let shown = target
            .unminimize()
            .and_then(|()| target.show())
            .and_then(|()| focus(&target));
        if let Err(error) = shown {
            tracing::warn!(%error, "could not bring the running window forward");
        }
    });
    if let Err(error) = queued {
        tracing::warn!(%error, "could not bring the running window forward");
    }
}

/// Focuses the window as an answer to the user who just launched Tale.
///
/// `set_focus` carries no time, so desktops such as KDE take it for an
/// application stealing focus and leave a covered window where it is.
#[cfg(target_os = "linux")]
fn focus(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use gtk::prelude::{Cast, GtkWindowExt, WidgetExt};

    let gtk_window = window.gtk_window()?;
    let surface = gtk_window.window();
    match surface.and_then(|surface| surface.downcast::<gdkx11::X11Window>().ok()) {
        Some(surface) => {
            gtk_window.present_with_time(gdkx11::functions::x11_get_server_time(&surface));
            Ok(())
        }
        None => window.set_focus(),
    }
}

#[cfg(not(target_os = "linux"))]
fn focus(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    window.set_focus()
}

/// Starts the Tauri application.
///
/// The process exits with a non-zero status when Tauri cannot start.
pub fn run() {
    let specta = specta_builder();

    #[cfg(debug_assertions)]
    if let Err(error) = specta.export(Typescript::default(), bindings_path()) {
        eprintln!("failed to export TypeScript bindings: {error}");
    }

    let app = tauri::Builder::default()
        // First, so a second launch exits before it opens the library, whose
        // progress writer expects to be the only one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .manage(Arc::new(ImportGrants::default()))
        .manage(StartupState::default())
        .manage(InterfaceScale::default())
        // Tauri emits `tauri://drag-drop` to the webview and then runs this
        // listener in the same event-loop callback; drag `Enter` paths are
        // recorded one event earlier, so a dropped path is always granted
        // before the webview can ask to import it.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(drag) = event
                && let Some(grants) = window.try_state::<Arc<ImportGrants>>()
            {
                grants.record_drag(drag);
            }
            // The window may now be on a monitor of another size.
            if let tauri::WindowEvent::Moved(_) | tauri::WindowEvent::ScaleFactorChanged { .. } =
                event
                && let Some(window) = window.get_webview_window(window.label())
            {
                display::refresh_scale(&window);
            }
        })
        .invoke_handler(specta.invoke_handler())
        .setup(|app| {
            let log_dir = app.path().app_log_dir()?;
            app.manage(logging::init(&log_dir)?);
            tracing::info!(path = %log_dir.display(), "logging initialized");

            // Disposable cover thumbnails never share storage with the durable
            // library database, so clearing the OS cache cannot lose books.
            let cache_dir = app.path().app_cache_dir()?;
            tracing::info!(path = %cache_dir.display(), "cover cache initialized");
            let covers = CoverCache::new(&cache_dir);
            covers.remove_outdated();
            app.manage(Arc::new(covers));

            let database_path = app.path().app_data_dir()?.join(db::DB_FILE_NAME);
            let models_root = app.path().app_data_dir()?.join("models");
            app.manage(VoiceInstaller::new(models_root.clone()));
            let initialize = || -> Result<(), crate::error::AppError> {
                let database = Arc::new(db::Database::open(&database_path)?);
                let writer = Arc::new(ProgressWriter::new(Arc::clone(&database), progress::DEFAULT_DEBOUNCE)?);
                let handle = app.handle().clone();
                app.manage(Narration::new(&models_root, Arc::clone(&database), Arc::clone(&writer), move |event| {
                    let _ = handle.emit(NARRATION_EVENT, event);
                }));
                app.manage(writer);
                app.manage(database);
                tracing::info!(path = %database_path.display(), "library database initialized");
                Ok(())
            };
            if let Err(error) = initialize() {
                tracing::error!(%error, "library startup refused; existing data preserved");
                *app.state::<StartupState>().0.lock().unwrap_or_else(std::sync::PoisonError::into_inner) = Some(error.to_string());
            }

            if let Some(window) = app.get_webview_window("main") {
                if let Some(database) = app.try_state::<Arc<db::Database>>() {
                    app.state::<InterfaceScale>().choose(Appearance::load(&database).scale);
                }
                // Hidden until it has its size, so it never opens small and jumps.
                display::size_window(&window);
                display::refresh_scale(&window);
                window.show()?;
            }
            Ok(())
        })
        .build(tauri::generate_context!());

    match app {
        Ok(app) => app.run(|handle, event| {
            if let tauri::RunEvent::Exit = event {
                // Stop producers before flushing their final progress and logs.
                if let Some(narration) = handle.try_state::<Narration>() {
                    narration.shutdown();
                }
                if let Some(writer) = handle.try_state::<Arc<ProgressWriter>>() {
                    writer.flush_on_exit();
                }
                if let Some(guard) = handle.try_state::<logging::LogGuard>() {
                    guard.flush();
                }
            }
        }),
        Err(error) => {
            eprintln!("failed to run Tauri application: {error}");
            std::process::exit(1);
        }
    }
}
