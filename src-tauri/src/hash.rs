//! BLAKE3 content hashing that gives every book a path-independent identity.

use std::fs::File;
use std::io::{self, Seek};
use std::path::Path;

use crate::error::AppError;

// Avoid snapshot I/O and Rayon setup for ordinary small documents.
const PARALLEL_FILE_THRESHOLD: u64 = 16 * 1024 * 1024;

/// Hashes an in-memory byte slice with BLAKE3 and returns lowercase hexadecimal.
#[must_use]
pub fn hash_bytes(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// Hashes a file's contents with BLAKE3 and returns lowercase hexadecimal.
///
/// Large regular files use parallel mapped hashing of a private temporary
/// snapshot, never of the externally mutable source. Small/nonregular files
/// and snapshot failures retain streaming hashing. See `docs/rust-performance.md`
/// for the extra I/O and concurrent-writer tradeoffs.
///
/// # Errors
///
/// Returns [`AppError::Io`] when the file cannot be opened or read.
pub fn hash_file(path: &Path) -> Result<String, AppError> {
    let mut file = File::open(path)?;
    if file
        .metadata()
        .is_ok_and(|metadata| metadata.is_file() && metadata.len() >= PARALLEL_FILE_THRESHOLD)
    {
        if let Ok(hasher) = hash_private_snapshot(&mut file) {
            return Ok(hasher.finalize().to_hex().to_string());
        }
        // Snapshot creation/copy/mapping can fail (for example, a full temp
        // volume). Do not turn those failures into new source-file errors.
        file.rewind()?;
    }
    let mut hasher = blake3::Hasher::new();
    io::copy(&mut file, &mut hasher)?;
    Ok(hasher.finalize().to_hex().to_string())
}

fn hash_private_snapshot(source: &mut File) -> io::Result<blake3::Hasher> {
    // The private directory prevents other users from replacing the pathname
    // reopened by BLAKE3. Neither owner nor writable handle escapes this call.
    let directory = tempfile::tempdir()?;
    let mut snapshot = tempfile::NamedTempFile::new_in(directory.path())?;
    io::copy(source, snapshot.as_file_mut())?;

    // No writes occur after the copy. Retain both owners until mapping/hash
    // completion: truncating the external source cannot SIGBUS this mapping.
    let mut hasher = blake3::Hasher::new();
    hasher.update_mmap_rayon(snapshot.path())?;
    Ok(hasher)
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::*;

    #[test]
    fn hashes_known_empty_vector() {
        assert_eq!(
            hash_bytes(b""),
            "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"
        );
    }

    #[test]
    fn hashes_file_contents() {
        let mut file = tempfile::NamedTempFile::new().expect("create temp file");
        file.write_all(b"tale").expect("write temp file");
        assert_eq!(
            hash_bytes(b"tale"),
            hash_file(file.path()).expect("hash file")
        );
    }

    #[test]
    fn file_hash_matches_bytes_without_mutating_the_source() {
        // Include both sides of the large-file boundary and a non-aligned tail.
        for size in [
            0,
            4_097,
            16 * 1024 * 1024 - 1,
            16 * 1024 * 1024,
            17 * 1024 * 1024 + 1,
        ] {
            let bytes: Vec<u8> = (0_u8..=250).cycle().take(size).collect();
            let mut file = tempfile::NamedTempFile::new().expect("create source");
            file.write_all(&bytes).expect("write source");
            let before = file.as_file().metadata().expect("metadata");

            assert_eq!(
                hash_file(file.path()).expect("hash source"),
                hash_bytes(&bytes)
            );
            assert_eq!(std::fs::read(file.path()).expect("read source"), bytes);
            let after = file.as_file().metadata().expect("metadata");
            assert_eq!(before.len(), after.len());
            assert_eq!(
                before.modified().expect("mtime"),
                after.modified().expect("mtime")
            );
            assert_eq!(before.permissions(), after.permissions());
        }
    }

    #[test]
    fn missing_file_keeps_the_io_error_and_does_not_create_a_source() {
        let directory = tempfile::tempdir().expect("temp directory");
        let path = directory.path().join("missing.epub");
        let expected = AppError::from(std::fs::File::open(&path).expect_err("missing source"));
        let error = hash_file(&path).expect_err("missing source");
        assert!(matches!(error, AppError::Io(_)));
        assert_eq!(error.to_string(), expected.to_string());
        assert!(!path.exists());
        assert_eq!(
            std::fs::read_dir(directory.path()).expect("list").count(),
            0
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn streams_nonmappable_inputs_even_when_metadata_reports_zero_bytes() {
        let path = Path::new("/proc/self/cmdline");
        let bytes = std::fs::read(path).expect("read process command line");
        assert_ne!(bytes.len(), 0);
        assert_eq!(hash_file(path).expect("hash proc file"), hash_bytes(&bytes));
    }

    #[test]
    fn snapshot_hash() {
        insta::assert_snapshot!(hash_bytes(b"The quick brown fox jumps over the lazy dog."));
    }
}
