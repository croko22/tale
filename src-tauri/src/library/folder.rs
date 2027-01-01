//! Finds the books inside a folder the user picked or dropped.

use std::path::{Path, PathBuf};

use super::ImportGrants;
use crate::error::AppError;
use crate::infra::document;

/// Most books one folder may add at once.
const MAX_FOLDER_BOOKS: usize = 1000;
/// Most entries looked at, so a whole drive is refused instead of walked.
const MAX_FOLDER_ENTRIES: usize = 50_000;

/// Lists the EPUB and PDF files in `folder` and its subfolders, sorted by path.
///
/// Links are not followed, so the result never leaves the folder. A subfolder
/// that cannot be read is skipped.
///
/// # Errors
///
/// Returns [`AppError::Io`] when the folder itself cannot be read and
/// [`AppError::Validation`] when it holds more than Tale adds at once.
pub fn find_books(folder: &Path) -> Result<Vec<PathBuf>, AppError> {
    find_books_within(folder, MAX_FOLDER_BOOKS, MAX_FOLDER_ENTRIES)
}

fn find_books_within(
    folder: &Path,
    max_books: usize,
    max_entries: usize,
) -> Result<Vec<PathBuf>, AppError> {
    let mut books = Vec::new();
    let mut seen = 0_usize;
    // Paths, not open handles: a wide folder would exhaust the file descriptors.
    let mut folders = vec![folder.to_path_buf()];
    while let Some(next) = folders.pop() {
        let entries = match std::fs::read_dir(&next) {
            Ok(entries) => entries,
            Err(error) if next == folder => return Err(error.into()),
            Err(error) => {
                tracing::warn!(path = %next.display(), %error, "skipped an unreadable folder");
                continue;
            }
        };
        for entry in entries.flatten() {
            seen += 1;
            // Never follows links: a link is neither a file nor a folder here.
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if kind.is_dir() {
                folders.push(path);
            } else if kind.is_file() && document::is_supported(&path) {
                books.push(path);
            }
            if books.len() > max_books || seen > max_entries {
                return Err(AppError::Validation(format!(
                    "that folder is too large to add at once; choose one with up to {max_books} books"
                )));
            }
        }
    }
    books.sort();
    Ok(books)
}

/// Replaces every folder in a drop with the books inside it and grants them.
///
/// A folder must itself be granted, and its grant is consumed; files pass
/// through untouched and still need their own grant to be imported.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for a folder that was not dropped or
/// picked, or when no book is left to import, and every error of
/// [`find_books`].
pub fn expand_folders(
    grants: &ImportGrants,
    paths: Vec<PathBuf>,
) -> Result<Vec<PathBuf>, AppError> {
    let mut files = Vec::new();
    for path in paths {
        if path.is_dir() {
            files.extend(grants.grant(find_books(&grants.take(&path)?)?));
        } else {
            files.push(path);
        }
    }
    ensure_books(files)
}

/// Refuses an empty selection with copy that says what was looked for.
pub(super) fn ensure_books(files: Vec<PathBuf>) -> Result<Vec<PathBuf>, AppError> {
    if files.is_empty() {
        return Err(AppError::Validation(
            "no EPUB or PDF files were found in that folder".into(),
        ));
    }
    Ok(files)
}

/// Finds the books in a folder picked in the native dialog.
///
/// # Errors
///
/// Returns [`AppError::Validation`] when the folder holds no books, and every
/// error of [`find_books`].
pub fn books_in_picked_folder(folder: &Path) -> Result<Vec<PathBuf>, AppError> {
    ensure_books(find_books(folder)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `a.epub`, `B.PDF`, `notes.txt`, and `series/deep/c.pdf`.
    fn shelf() -> tempfile::TempDir {
        let directory = tempfile::tempdir().expect("temp dir");
        std::fs::create_dir_all(directory.path().join("series/deep")).expect("folders");
        for name in ["a.epub", "B.PDF", "notes.txt", "series/deep/c.pdf"] {
            std::fs::write(directory.path().join(name), b"x").expect("write");
        }
        directory
    }

    fn names(paths: &[PathBuf]) -> Vec<String> {
        let mut names: Vec<String> = paths
            .iter()
            .map(|path| path.file_name().expect("name").to_string_lossy().into())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn finds_only_books_and_looks_into_subfolders() {
        let shelf = shelf();
        let books = find_books(shelf.path()).expect("scan");
        assert_eq!(names(&books), ["B.PDF", "a.epub", "c.pdf"]);
    }

    #[test]
    fn a_dropped_folder_grants_each_book_once_and_nothing_else() {
        let shelf = shelf();
        let grants = ImportGrants::default();
        grants.grant([shelf.path().to_path_buf()]);

        let files = expand_folders(&grants, vec![shelf.path().to_path_buf()]).expect("expand");
        assert_eq!(names(&files), ["B.PDF", "a.epub", "c.pdf"]);
        for file in &files {
            assert!(grants.take(file).is_ok());
            assert!(grants.take(file).is_err());
        }
        assert!(grants.take(&shelf.path().join("notes.txt")).is_err());
        assert!(grants.take(shelf.path()).is_err());
    }

    #[test]
    fn a_folder_that_was_not_dropped_is_refused() {
        let shelf = shelf();
        let grants = ImportGrants::default();
        assert!(matches!(
            expand_folders(&grants, vec![shelf.path().to_path_buf()]),
            Err(AppError::Validation(_))
        ));
        assert!(grants.take(&shelf.path().join("a.epub")).is_err());
    }

    #[test]
    fn dropped_files_pass_through_without_gaining_a_grant() {
        let shelf = shelf();
        let grants = ImportGrants::default();
        let file = shelf.path().join("a.epub");
        assert_eq!(
            expand_folders(&grants, vec![file.clone()]).expect("expand"),
            vec![file.clone()]
        );
        assert!(grants.take(&file).is_err());
    }

    #[test]
    fn a_folder_without_books_says_so() {
        let directory = tempfile::tempdir().expect("temp dir");
        let message = books_in_picked_folder(directory.path())
            .expect_err("empty folder")
            .to_string();
        assert!(message.contains("no EPUB or PDF files"), "{message}");
    }

    #[test]
    fn an_oversized_folder_is_refused_rather_than_cut_short() {
        let shelf = shelf();
        assert!(find_books_within(shelf.path(), 3, 100).is_ok());
        assert!(matches!(
            find_books_within(shelf.path(), 2, 100),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            find_books_within(shelf.path(), 3, 2),
            Err(AppError::Validation(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn links_out_of_the_folder_are_not_followed() {
        let outside = shelf();
        let directory = tempfile::tempdir().expect("temp dir");
        std::os::unix::fs::symlink(outside.path(), directory.path().join("linked")).expect("link");
        std::os::unix::fs::symlink(
            outside.path().join("a.epub"),
            directory.path().join("linked.epub"),
        )
        .expect("link");
        assert_eq!(
            find_books(directory.path()).expect("scan"),
            [] as [PathBuf; 0]
        );
    }
}
