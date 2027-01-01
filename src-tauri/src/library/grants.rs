//! Import grants: `import_book` accepts only paths that Rust itself received
//! from the native file dialog or a drop on the window, never an arbitrary path
//! string from the webview.
//!
//! Paths are stored canonicalized, so `..` segments and symlinks that resolve to
//! a granted file match its grant. A grant is consumed by the import that uses
//! it: each pick or drop authorizes one import attempt, a retry needs a new
//! gesture, and the store cannot grow into a standing allow-list.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::DragDropEvent;

use crate::error::AppError;

/// Paths the user handed to the app through the dialog or a drop.
#[derive(Debug, Default)]
pub struct ImportGrants {
    inner: Mutex<GrantSet>,
}

#[derive(Debug, Default)]
struct GrantSet {
    /// Paths picked in the dialog or dropped on the window.
    granted: HashSet<PathBuf>,
    /// Paths of the drag currently over the window. Recorded on `Enter`, which
    /// the event loop handles before `Drop`, so a drop's paths are importable
    /// no matter when the webview learns about the drop.
    hovering: HashSet<PathBuf>,
}

/// Resolves a path to the key grants are stored under. A path that cannot be
/// resolved (for example, already deleted) is kept as given, so it matches only
/// itself and the import then reports the missing file.
fn grant_key(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

impl ImportGrants {
    // The set stays consistent after a panic (every update is one insert or
    // clear), so a poisoned lock is safe to keep using.
    fn lock(&self) -> MutexGuard<'_, GrantSet> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Grants the given paths and returns the keys they were stored under.
    pub fn grant(&self, paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
        let keys: Vec<PathBuf> = paths.into_iter().map(|path| grant_key(&path)).collect();
        self.lock().granted.extend(keys.iter().cloned());
        keys
    }

    /// Records a drag-and-drop event from the window: a drop grants its paths,
    /// and the paths of a drag in progress stay importable until it leaves.
    pub fn record_drag(&self, event: &DragDropEvent) {
        match event {
            DragDropEvent::Enter { paths, .. } => {
                let keys = paths.iter().map(|path| grant_key(path)).collect();
                self.lock().hovering = keys;
            }
            DragDropEvent::Drop { paths, .. } => {
                let keys: Vec<PathBuf> = paths.iter().map(|path| grant_key(path)).collect();
                let mut set = self.lock();
                set.hovering.clear();
                set.granted.extend(keys);
            }
            DragDropEvent::Leave => self.lock().hovering.clear(),
            _ => {}
        }
    }

    /// Consumes the grant for `path` and returns the canonical path to import.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] when the path was not picked in the
    /// dialog or dropped on the window.
    pub fn take(&self, path: &Path) -> Result<PathBuf, AppError> {
        let key = grant_key(path);
        let mut set = self.lock();
        if set.granted.remove(&key) || set.hovering.remove(&key) {
            Ok(key)
        } else {
            Err(AppError::Validation(
                "only a book chosen with Add book or dropped on the window can be imported"
                    .to_string(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use tauri::PhysicalPosition;

    use super::*;

    fn file(directory: &Path, name: &str) -> PathBuf {
        let path = directory.join(name);
        std::fs::write(&path, b"x").expect("write");
        path
    }

    fn is_refused(result: Result<PathBuf, AppError>) -> bool {
        matches!(result, Err(AppError::Validation(message)) if message.contains("Add book"))
    }

    #[test]
    fn an_ungranted_path_is_refused() {
        let directory = tempfile::tempdir().expect("temp dir");
        let grants = ImportGrants::default();
        assert!(is_refused(grants.take(&file(directory.path(), "a.epub"))));
        assert!(is_refused(grants.take(Path::new("/does/not/exist.epub"))));
    }

    #[test]
    fn a_grant_is_consumed_by_one_import() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = file(directory.path(), "a.epub");
        let grants = ImportGrants::default();
        let keys = grants.grant([path.clone()]);
        assert_eq!(keys, vec![path.canonicalize().expect("canonical")]);
        assert_eq!(grants.take(&path).expect("granted"), keys[0]);
        assert!(is_refused(grants.take(&path)));
    }

    #[test]
    fn dot_dot_and_symlink_spellings_match_the_same_grant() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = file(directory.path(), "a.epub");
        std::fs::create_dir(directory.path().join("sub")).expect("sub");
        let dotted = directory.path().join("sub/../a.epub");
        let grants = ImportGrants::default();

        grants.grant([dotted.clone()]);
        assert_eq!(
            grants.take(&path).expect("plain spelling"),
            path.canonicalize().expect("canonical")
        );

        #[cfg(unix)]
        {
            let link = directory.path().join("link.epub");
            std::os::unix::fs::symlink(&path, &link).expect("symlink");
            grants.grant([path.clone()]);
            assert!(grants.take(&link).is_ok(), "symlink resolves to the grant");
            grants.grant([link]);
            assert!(grants.take(&dotted).is_ok(), "grant through a symlink");
        }
    }

    #[test]
    fn a_granted_path_that_is_not_canonical_elsewhere_is_still_refused() {
        let directory = tempfile::tempdir().expect("temp dir");
        let granted = file(directory.path(), "a.epub");
        let other = file(directory.path(), "b.epub");
        let grants = ImportGrants::default();
        grants.grant([granted]);
        assert!(is_refused(grants.take(&other)));
        assert!(is_refused(
            grants.take(&directory.path().join("sub/../b.epub"))
        ));
    }

    #[test]
    fn a_drop_grants_its_paths_and_a_drag_grants_only_while_over_the_window() {
        let directory = tempfile::tempdir().expect("temp dir");
        let dropped = file(directory.path(), "dropped.epub");
        let hovered = file(directory.path(), "hovered.epub");
        let position = PhysicalPosition::new(0.0, 0.0);
        let grants = ImportGrants::default();

        grants.record_drag(&DragDropEvent::Enter {
            paths: vec![hovered.clone()],
            position,
        });
        grants.record_drag(&DragDropEvent::Leave);
        assert!(
            is_refused(grants.take(&hovered)),
            "a drag that left grants nothing"
        );

        grants.record_drag(&DragDropEvent::Enter {
            paths: vec![dropped.clone()],
            position,
        });
        assert!(
            grants.take(&dropped).is_ok(),
            "importable before the drop event"
        );

        grants.record_drag(&DragDropEvent::Enter {
            paths: vec![dropped.clone()],
            position,
        });
        grants.record_drag(&DragDropEvent::Drop {
            paths: vec![dropped.clone()],
            position,
        });
        grants.record_drag(&DragDropEvent::Leave);
        assert!(grants.take(&dropped).is_ok(), "the drop survives the leave");
        assert!(is_refused(grants.take(&dropped)));
    }
}
