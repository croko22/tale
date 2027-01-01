//! Disposable, versioned WebP thumbnail cache shared by cover producers.
//!
//! The cache is keyed by a book's imported content hash and lives under the OS
//! application cache directory. It never participates in durable library data:
//! a missing, stale, corrupt or unwritable entry simply falls back to the
//! existing cover extraction path.

use std::io::Read;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::error::AppError;
use crate::infra::db::{self, Book, Database};

use super::CoverImage;

/// Cache version. A new encoder or payload contract starts a new one, and so does a
/// rendering fix: stored covers are drawn again only under a new version.
pub(super) const CACHE_VERSION: &str = "v2";
/// Earlier versions, whose thumbnails are never read again.
const OUTDATED_VERSIONS: [&str; 1] = ["v1"];
/// Largest accepted thumbnail payload.
pub(super) const MAX_CACHED_COVER_BYTES: usize = 256 * 1024;
/// Largest accepted thumbnail edge in pixels.
pub(super) const MAX_CACHED_COVER_EDGE: u32 = 256;
/// Largest source snapshot inspected to validate a cached identity.
const MAX_CACHE_SOURCE_BYTES: u64 = 32 * 1024 * 1024;

// Unique staging suffixes keep concurrent first-time cover writers from
// observing or deleting each other's partial files.
static STAGING_COUNTER: AtomicU64 = AtomicU64::new(0);

/// WebP thumbnail cache rooted under the OS application cache directory.
#[derive(Debug, Clone)]
pub struct CoverCache {
    root: PathBuf,
}

impl CoverCache {
    /// Creates a cache under `cache_dir`, using only internally derived paths.
    #[must_use]
    pub fn new(cache_dir: &std::path::Path) -> Self {
        Self {
            root: cache_dir.join("cover-thumbnails"),
        }
    }

    /// Deletes thumbnails stored by earlier versions of Tale.
    ///
    /// Best effort: whatever cannot be deleted is only unused disk space.
    pub fn remove_outdated(&self) {
        for version in OUTDATED_VERSIONS {
            let directory = self.root.join(version);
            match std::fs::remove_dir_all(&directory) {
                Ok(()) => tracing::info!(path = %directory.display(), "outdated covers removed"),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    tracing::warn!(path = %directory.display(), %error, "outdated covers kept");
                }
            }
        }
    }

    fn version_dir(&self) -> PathBuf {
        self.root.join(CACHE_VERSION)
    }

    fn read(&self, book: &Book) -> Option<CoverImage> {
        let file = std::fs::File::open(self.version_dir().join(cache_key(book)?)).ok()?;
        let bytes = read_capped(file, MAX_CACHED_COVER_BYTES)?;
        // A complete file is only visible after an atomic rename; validate the
        // payload anyway so a truncated or replaced entry falls back cleanly.
        validate_cached_payload("image/webp", &bytes).ok()?;
        Some(CoverImage {
            mime_type: "image/webp".to_string(),
            bytes,
        })
    }

    fn write(&self, book: &Book, bytes: &[u8]) -> Result<(), AppError> {
        let Some(name) = cache_key(book) else {
            return Ok(());
        };
        let directory = self.version_dir();
        std::fs::create_dir_all(&directory)?;
        let staging = directory.join(format!(
            ".{name}.{}.{}.tmp",
            std::process::id(),
            STAGING_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        write_atomic(&directory, &name, &staging, bytes)?;
        Ok(())
    }
}

// Read at most one byte past the cap so an oversized or growing app-cache file
// never becomes an unbounded allocation; over-limit entries fall back.
fn read_capped(reader: impl Read, limit: usize) -> Option<Vec<u8>> {
    let bound = u64::try_from(limit).unwrap_or(u64::MAX).saturating_add(1);
    let mut bytes = Vec::new();
    reader.take(bound).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}

// Cleanup is installed only after create_new succeeds: a losing writer must
// never remove a staging path owned by another writer or process.
fn write_atomic(
    directory: &std::path::Path,
    name: &str,
    staging: &std::path::Path,
    bytes: &[u8],
) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(staging)?;
    let written = (move || -> std::io::Result<()> {
        std::io::Write::write_all(&mut file, bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(staging, directory.join(name))?;
        Ok(())
    })();
    if written.is_err() {
        // This attempt owns the staging path, so remove only that exact file.
        let _ = std::fs::remove_file(staging);
    }
    written
}

/// Derives the only writable file name from the stored content hash.
fn cache_key(book: &Book) -> Option<String> {
    let hash = &book.content_hash;
    (hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| format!("{hash}.webp"))
}

fn validate_cached_payload(mime_type: &str, bytes: &[u8]) -> Result<(), AppError> {
    if mime_type != "image/webp" {
        return Err(AppError::Validation(
            "the cover cache accepts only WebP thumbnails".into(),
        ));
    }
    if bytes.is_empty() || bytes.len() > MAX_CACHED_COVER_BYTES {
        return Err(AppError::Validation(format!(
            "a cached cover must be between 1 byte and {MAX_CACHED_COVER_BYTES} bytes"
        )));
    }
    let (width, height) =
        super::cover::raster_dimensions("image/webp", bytes).ok_or_else(|| {
            AppError::Validation("the cached cover is not a structurally valid WebP image".into())
        })?;
    if width == 0 || height == 0 || width.max(height) > MAX_CACHED_COVER_EDGE {
        return Err(AppError::Validation(format!(
            "cached cover edges must be at most {MAX_CACHED_COVER_EDGE} pixels"
        )));
    }
    Ok(())
}

// The cache entry is only valid while the saved source still matches the
// imported identity, so a changed or replaced file falls back to extraction.
fn source_matches(book: &Book) -> bool {
    let Ok(path) = super::book_path(book) else {
        return false;
    };
    let Ok(metadata) = std::fs::metadata(path) else {
        return false;
    };
    if metadata.len() > MAX_CACHE_SOURCE_BYTES {
        return false;
    }
    let Ok(file) = std::fs::File::open(path) else {
        return false;
    };
    // Stream the bounded snapshot into the hasher instead of buffering a
    // second copy of a source the caller may already hold.
    let mut hasher = blake3::Hasher::new();
    let Ok(read) = std::io::copy(&mut file.take(MAX_CACHE_SOURCE_BYTES + 1), &mut hasher) else {
        return false;
    };
    read <= MAX_CACHE_SOURCE_BYTES && hasher.finalize().to_hex().as_str() == book.content_hash
}

/// Reads a cached thumbnail only for the validated saved book content.
///
/// # Errors
///
/// Returns [`AppError`] for an unknown record or a database failure. Any cache
/// or source failure is reported as `None` so the reader falls back.
pub fn read_cached_cover(
    database: &Database,
    cache: &CoverCache,
    id: i64,
    content_hash: &str,
) -> Result<Option<CoverImage>, AppError> {
    let book = database.with(|connection| db::get_book_record(connection, id))?;
    if book.content_hash != content_hash {
        return Ok(None);
    }
    // Read the small entry first so an ordinary cache miss never hashes the
    // whole source; a hit is still rejected unless the source still matches.
    let Some(cover) = cache.read(&book) else {
        return Ok(None);
    };
    if !source_matches(&book) {
        return Ok(None);
    }
    Ok(Some(cover))
}

/// Stores a bounded WebP thumbnail for the validated saved book content.
///
/// Stale identities, changed sources and sources over the bounded snapshot are
/// ignored, and invalid payloads are rejected before any cache path is created.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown record,
/// [`AppError::Validation`] for a payload outside the cache contract, and
/// [`AppError`] for a database or filesystem failure.
pub fn write_cached_cover(
    database: &Database,
    cache: &CoverCache,
    id: i64,
    content_hash: &str,
    mime_type: &str,
    bytes: &[u8],
) -> Result<(), AppError> {
    let book = database.with(|connection| db::get_book_record(connection, id))?;
    // A stale card or concurrent re-import must never seed another identity.
    if book.content_hash != content_hash {
        return Ok(());
    }
    validate_cached_payload(mime_type, bytes)?;
    // Use the exact eligibility guard reads use: changed or over-cap sources
    // must never seed an entry that could never be served.
    if !source_matches(&book) {
        return Ok(());
    }
    cache.write(&book, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db;
    use crate::library::{import_into_library, read_book_cover, trash_book};
    use crate::test_support;
    use std::io;
    use std::path::{Path, PathBuf};

    const WEBP: &[u8] = include_bytes!("cover-thumbnail-fixture.webp");

    fn book_file(path: &Path) {
        test_support::write_epub(
            path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<package><metadata><title>Cached book</title></metadata><manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c"/></spine></package>"#,
                ),
                (
                    "OEBPS/c.xhtml",
                    b"<html><body><p>Still readable.</p></body></html>",
                ),
            ],
        );
    }

    fn data_hashes(directory: &Path) -> Vec<Option<String>> {
        [db::DB_FILE_NAME, "tale.db-wal"]
            .into_iter()
            .map(|name| {
                let file = directory.join(name);
                file.exists()
                    .then(|| crate::hash::hash_file(&file).expect("database hash"))
            })
            .collect()
    }

    fn stored(database: &Database) -> serde_json::Value {
        serde_json::to_value(
            database
                .with(|connection| db::list_books(connection))
                .expect("stored books"),
        )
        .expect("json")
    }

    fn root(directory: &Path) -> PathBuf {
        directory.join("cache")
    }

    fn thumbnail_path(directory: &Path, book: &Book) -> PathBuf {
        root(directory)
            .join("cover-thumbnails")
            .join(CACHE_VERSION)
            .join(format!("{}.webp", book.content_hash))
    }

    fn files(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(directory)
            .map(|entries| {
                entries
                    .filter_map(Result::ok)
                    .map(|entry| entry.file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[allow(clippy::cast_possible_truncation)]
    fn webp_header(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = vec![0_u8; 30];
        bytes[0..4].copy_from_slice(b"RIFF");
        bytes[4..8].copy_from_slice(&22_u32.to_le_bytes());
        bytes[8..12].copy_from_slice(b"WEBP");
        bytes[12..16].copy_from_slice(b"VP8X");
        bytes[16..20].copy_from_slice(&10_u32.to_le_bytes());
        let (low_w, mid_w) = (
            width.saturating_sub(1) as u8,
            (width.saturating_sub(1) >> 8) as u8,
        );
        let (low_h, mid_h) = (
            height.saturating_sub(1) as u8,
            (height.saturating_sub(1) >> 8) as u8,
        );
        bytes[24..27].copy_from_slice(&[low_w, mid_w, 0]);
        bytes[27..30].copy_from_slice(&[low_h, mid_h, 0]);
        bytes
    }

    #[test]
    fn cache_round_trips_a_webp_for_the_validated_book_identity() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let before = stored(&database);
        let hashes = data_hashes(directory.path());

        let cache = CoverCache::new(&root(directory.path()));
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("missing cache")
                .is_none()
        );
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");

        // A new handle over the same app-cache directory is a durable hit.
        let reopened = CoverCache::new(&root(directory.path()));
        let cover = read_cached_cover(&database, &reopened, book.id, &book.content_hash)
            .expect("durable read")
            .expect("cache hit");
        assert_eq!(cover.mime_type, "image/webp");
        assert_eq!(cover.bytes, WEBP);
        assert_eq!(
            files(&reopened.version_dir()),
            [format!("{}.webp", book.content_hash)]
        );
        assert!(thumbnail_path(directory.path(), &book).is_file());
        assert_eq!(stored(&database), before, "library record changed");
        assert_eq!(data_hashes(directory.path()), hashes, "SQLite/WAL changed");
        assert!(book.cover_path.is_none(), "cover_path must stay untouched");
    }

    #[test]
    fn covers_from_an_earlier_version_are_drawn_again_and_removed() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let covers = root(directory.path()).join("cover-thumbnails");
        let name = format!("{}.webp", book.content_hash);
        // Version 1 drew the soft shadows of PDF pages as gray boxes.
        std::fs::create_dir_all(covers.join("v1")).expect("old covers");
        std::fs::write(covers.join("v1").join(&name), WEBP).expect("old cover");
        std::fs::write(covers.join("notes.txt"), b"keep").expect("unrelated file");

        let cache = CoverCache::new(&root(directory.path()));
        let read = || {
            read_cached_cover(&database, &cache, book.id, &book.content_hash).expect("cover read")
        };
        assert!(read().is_none(), "an old cover is not reused");

        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");
        cache.remove_outdated();
        assert_eq!(files(&covers), ["notes.txt", CACHE_VERSION]);
        assert!(read().is_some(), "the new cover stays");
        // Nothing is left to remove at the next start.
        cache.remove_outdated();
        assert!(read().is_some());
    }

    #[test]
    fn stale_identities_and_absent_sources_miss_without_writing() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        let before = stored(&database);
        let hashes = data_hashes(directory.path());
        let wrong = "0".repeat(64);

        write_cached_cover(&database, &cache, book.id, &wrong, "image/webp", WEBP)
            .expect("stale write is ignored");
        assert!(
            read_cached_cover(&database, &cache, book.id, &wrong)
                .expect("stale read")
                .is_none()
        );
        assert!(!thumbnail_path(directory.path(), &book).exists());
        for hostile in ["../../evil", "../c", "x/y", "", "not-hex"] {
            write_cached_cover(&database, &cache, book.id, hostile, "image/webp", WEBP)
                .expect("hostile identity ignored");
        }
        assert!(
            !root(directory.path()).exists(),
            "hostile identity wrote a cache"
        );
        assert!(!directory.path().join("evil").exists());
        assert_eq!(stored(&database), before);
        assert_eq!(data_hashes(directory.path()), hashes);

        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");
        std::fs::rename(&path, directory.path().join("moved.epub")).expect("move source");
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("missing source")
                .is_none()
        );
        assert_eq!(stored(&database), before);
        assert_eq!(data_hashes(directory.path()), hashes);
        assert!(matches!(
            read_cached_cover(&database, &cache, book.id + 99, &book.content_hash),
            Err(AppError::NotFound(_))
        ));
    }

    #[test]
    fn changed_source_content_misses_even_while_the_cache_entry_exists() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");
        std::fs::write(&path, b"replaced contents").expect("change source");
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("changed source")
                .is_none()
        );
        assert!(thumbnail_path(directory.path(), &book).is_file());
        assert!(
            read_book_cover(&database, book.id)
                .expect("legacy")
                .is_none()
        );
    }

    #[test]
    fn invalid_payloads_are_rejected_before_any_cache_path_is_created() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        let before = stored(&database);
        let hashes = data_hashes(directory.path());
        let oversized = vec![0_u8; MAX_CACHED_COVER_BYTES + 1];
        let oversized_edge = webp_header(MAX_CACHED_COVER_EDGE + 44, 10);
        let mut riff_mismatch = webp_header(8, 6);
        riff_mismatch[4..8].copy_from_slice(&99_u32.to_le_bytes());
        let cases: [(&str, &str, &[u8]); 7] = [
            ("png", "image/png", WEBP),
            ("empty", "image/webp", &[]),
            ("cap", "image/webp", &oversized),
            ("malformed", "image/webp", b"not a webp"),
            ("riff-mismatch", "image/webp", &riff_mismatch),
            ("edge", "image/webp", &oversized_edge),
            ("jpeg", "image/jpeg", WEBP),
        ];
        for (name, mime, bytes) in cases {
            let error =
                write_cached_cover(&database, &cache, book.id, &book.content_hash, mime, bytes)
                    .expect_err(name);
            assert!(
                matches!(error, AppError::Validation(_)),
                "{name}: {error:?}"
            );
            assert!(
                !root(directory.path()).exists(),
                "{name} created cache dirs"
            );
        }
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            &webp_header(MAX_CACHED_COVER_EDGE, MAX_CACHED_COVER_EDGE),
        )
        .expect("exact maximum edge accepted");
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("max edge read")
                .is_some()
        );
        assert_eq!(stored(&database), before);
        assert_eq!(data_hashes(directory.path()), hashes);
    }

    #[test]
    fn corrupt_and_missing_cache_entries_fall_back_without_touching_unrelated_files() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");
        let version_dir = cache.version_dir();
        std::fs::write(version_dir.join("keep.txt"), b"unrelated").expect("unrelated file");
        let thumbnail = thumbnail_path(directory.path(), &book);
        let corrupt_payloads: [(&str, &[u8]); 3] = [
            ("corrupt", b"corrupt"),
            ("truncated", &WEBP[..20]),
            ("wrong-magic", b"RIFFxxxxWEBP"),
        ];
        for (label, payload) in corrupt_payloads {
            std::fs::write(&thumbnail, payload).expect("corrupt cache");
            assert!(
                read_cached_cover(&database, &cache, book.id, &book.content_hash)
                    .expect("corrupt read")
                    .is_none(),
                "{label} entry served"
            );
            assert!(
                version_dir.join("keep.txt").is_file(),
                "{label} pruned keep.txt"
            );
        }
        std::fs::remove_file(&thumbnail).expect("remove cache");
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("missing read")
                .is_none()
        );
        assert!(
            read_book_cover(&database, book.id)
                .expect("legacy")
                .is_none()
        );
    }

    #[test]
    fn cache_stays_usable_for_trashed_books_and_the_pdf_contract() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        trash_book(&database, book.id).expect("trash");
        let cache = CoverCache::new(&root(directory.path()));
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write trashed");
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("trashed read")
                .is_some()
        );

        let pdf_path = directory.path().join("book.pdf");
        test_support::write_pdf(&pdf_path, Some("PDF text remains."), None);
        let pdf = import_into_library(&database, &pdf_path).expect("import pdf");
        write_cached_cover(
            &database,
            &cache,
            pdf.id,
            &pdf.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("future PDF producer");
        assert!(
            read_cached_cover(&database, &cache, pdf.id, &pdf.content_hash)
                .expect("pdf read")
                .is_some()
        );
        assert!(
            read_book_cover(&database, pdf.id)
                .expect("legacy pdf cover")
                .is_none(),
            "embedded JPEG behavior is unchanged"
        );
    }

    #[test]
    fn concurrent_writes_leave_one_complete_entry_and_only_owned_staging_files() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("write cache");
        let version_dir = cache.version_dir();
        let unrelated = version_dir.join(".keep.1.0.tmp");
        std::fs::write(&unrelated, b"not ours").expect("unrelated staging-looking file");

        let alternative = webp_header(8, 6);
        let allowed: [&[u8]; 2] = [WEBP, &alternative];
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let cache = cache.clone();
                let database = &database;
                let book = book.clone();
                let payload = if writer % 2 == 0 {
                    WEBP.to_vec()
                } else {
                    alternative.clone()
                };
                scope.spawn(move || {
                    for _ in 0..20 {
                        write_cached_cover(
                            database,
                            &cache,
                            book.id,
                            &book.content_hash,
                            "image/webp",
                            &payload,
                        )
                        .expect("concurrent write");
                    }
                });
            }
            for _ in 0..4 {
                let cache = cache.clone();
                let database = &database;
                let book = book.clone();
                scope.spawn(move || {
                    for _ in 0..100 {
                        if let Some(cover) =
                            read_cached_cover(database, &cache, book.id, &book.content_hash)
                                .expect("concurrent read")
                        {
                            assert!(
                                allowed.contains(&cover.bytes.as_slice()),
                                "reader saw a torn payload of {} bytes",
                                cover.bytes.len()
                            );
                        }
                    }
                });
            }
        });

        let final_read = read_cached_cover(&database, &cache, book.id, &book.content_hash)
            .expect("read")
            .expect("hit");
        assert!(allowed.contains(&final_read.bytes.as_slice()));
        assert!(unrelated.is_file(), "unrelated files must survive");
        let leftovers: Vec<String> = files(&version_dir)
            .into_iter()
            .filter(|name| {
                std::path::Path::new(name)
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("tmp"))
                    && name != ".keep.1.0.tmp"
            })
            .collect();
        assert!(leftovers.is_empty(), "staging files left: {leftovers:?}");
        assert_eq!(
            files(&version_dir),
            [
                ".keep.1.0.tmp".to_string(),
                format!("{}.webp", book.content_hash)
            ]
        );
    }

    struct CountingReader {
        remaining: usize,
        read: usize,
    }

    impl io::Read for CountingReader {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let count = self.remaining.min(buffer.len());
            if count == 0 {
                return Ok(0);
            }
            buffer[..count].fill(0);
            self.remaining -= count;
            self.read += count;
            Ok(count)
        }
    }

    #[test]
    fn cache_read_never_buffers_more_than_the_payload_cap() {
        let mut exact = CountingReader {
            remaining: MAX_CACHED_COVER_BYTES,
            read: 0,
        };
        assert_eq!(
            read_capped(&mut exact, MAX_CACHED_COVER_BYTES)
                .expect("exact cap reads")
                .len(),
            MAX_CACHED_COVER_BYTES
        );
        assert_eq!(exact.read, MAX_CACHED_COVER_BYTES);

        let mut over = CountingReader {
            remaining: MAX_CACHED_COVER_BYTES + 4096,
            read: 0,
        };
        assert!(read_capped(&mut over, MAX_CACHED_COVER_BYTES).is_none());
        assert_eq!(over.read, MAX_CACHED_COVER_BYTES + 1);
    }

    #[test]
    fn created_oversized_cache_entries_are_rejected() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        let version_dir = cache.version_dir();
        std::fs::create_dir_all(&version_dir).expect("cache dir");
        let thumbnail = thumbnail_path(directory.path(), &book);
        std::fs::write(&thumbnail, vec![0_u8; MAX_CACHED_COVER_BYTES + 1024])
            .expect("oversized entry");
        std::fs::write(version_dir.join("keep.txt"), b"unrelated").expect("unrelated file");

        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("oversized read")
                .is_none()
        );
        assert!(version_dir.join("keep.txt").is_file());
        assert!(
            thumbnail.is_file(),
            "a read-only fallback must not prune the entry"
        );
    }

    #[test]
    fn changed_sources_are_never_seeded_into_the_cache() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join(db::DB_FILE_NAME)).expect("db");
        let path = directory.path().join("book.epub");
        book_file(&path);
        let book = import_into_library(&database, &path).expect("import");
        let cache = CoverCache::new(&root(directory.path()));
        std::fs::write(&path, b"replaced contents").expect("change source");

        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("best effort");
        assert!(
            !root(directory.path()).exists(),
            "changed source was cached"
        );
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("changed read")
                .is_none()
        );
        assert!(
            read_book_cover(&database, book.id)
                .expect("raw fallback")
                .is_none()
        );
    }

    #[test]
    fn sources_over_the_cache_snapshot_cap_are_never_cached_and_fall_back() {
        let directory = tempfile::tempdir().expect("scratch");
        let database_path = directory.path().join(db::DB_FILE_NAME);
        let database = Database::open(&database_path).expect("db");
        let path = directory.path().join("large.epub");
        std::fs::File::create(&path)
            .expect("large source")
            .set_len(MAX_CACHE_SOURCE_BYTES + 1)
            .expect("size");
        let hash = {
            let mut hasher = blake3::Hasher::new();
            let mut file = std::fs::File::open(&path).expect("open large");
            std::io::copy(&mut file, &mut hasher).expect("hash large");
            hasher.finalize().to_hex().to_string()
        };
        let book = {
            let mut connection = db::open_connection(&database_path).expect("connection");
            db::upsert_book(
                &mut connection,
                &db::NewBook {
                    content_hash: hash,
                    format: db::BookFormat::Epub,
                    path: path.to_string_lossy().into_owned(),
                    title: "Large".to_string(),
                    author: None,
                },
            )
            .expect("large record")
        };
        let cache = CoverCache::new(&root(directory.path()));

        write_cached_cover(
            &database,
            &cache,
            book.id,
            &book.content_hash,
            "image/webp",
            WEBP,
        )
        .expect("over-cap write is best effort");
        assert!(
            !root(directory.path()).exists(),
            "over-cap source was cached"
        );
        assert!(
            read_cached_cover(&database, &cache, book.id, &book.content_hash)
                .expect("over-cap read")
                .is_none()
        );
        assert!(
            read_book_cover(&database, book.id)
                .expect("raw fallback")
                .is_none()
        );
    }

    #[test]
    fn a_losing_staging_writer_leaves_an_existing_file_untouched() {
        let directory = tempfile::tempdir().expect("scratch");
        let staging = directory.path().join(".loser.tmp");
        std::fs::write(&staging, b"owned elsewhere").expect("existing staging");

        assert!(write_atomic(directory.path(), "final.webp", &staging, WEBP).is_err());
        assert_eq!(
            std::fs::read(&staging).expect("staging remains"),
            b"owned elsewhere"
        );
        assert!(!directory.path().join("final.webp").exists());
    }

    #[test]
    fn owned_staging_file_is_removed_when_the_install_fails() {
        let directory = tempfile::tempdir().expect("scratch");
        let staging = directory.path().join(".owned.tmp");
        std::fs::create_dir(directory.path().join("final.webp")).expect("target directory");

        assert!(write_atomic(directory.path(), "final.webp", &staging, WEBP).is_err());
        assert!(!staging.exists(), "owned staging file was left behind");
        assert!(directory.path().join("final.webp").is_dir());
    }
}
