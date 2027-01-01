//! Bounded, identity-checked delivery of an original PDF's bytes by library id.

use std::io::Read;

use crate::error::AppError;
use crate::infra::db::{self, BookFormat, Database};

/// Maximum original PDF size returned in one IPC response.
///
/// This is an explicit initial whole-buffer IPC limit for a single renderer
/// snapshot, analogous to the EPUB structured-reader cap; it is not an import
/// cap. A source larger than this is rejected rather than truncated.
pub const MAX_PDF_SOURCE_BYTES: u64 = 32 * 1024 * 1024;

/// Signature required at the start of every PDF source.
const PDF_SIGNATURE: &[u8] = b"%PDF-";

/// Returns the original PDF bytes for one active library record.
///
/// Only the stored file for `id` is read; no path is accepted and nothing
/// durable is mutated. The book must exist, not be trashed, and be a PDF; the
/// file must still exist, begin with a PDF signature, stay within
/// [`MAX_PDF_SOURCE_BYTES`], and still match its stored BLAKE3 content hash.
/// The file is opened once and read at most [`MAX_PDF_SOURCE_BYTES`] + 1 bytes.
///
/// # Errors
///
/// Returns [`AppError::NotFound`] for an unknown or trashed id,
/// [`AppError::Validation`] for a non-PDF book, [`AppError::Document`] for a
/// missing, changed, invalid-signature, or oversized source, and
/// [`AppError::Io`] for a filesystem failure.
pub fn read_pdf_source(database: &Database, id: i64) -> Result<Vec<u8>, AppError> {
    let book = database.with(|connection| db::get_book(connection, id))?;
    super::ensure_active(&book)?;
    if book.format != BookFormat::Pdf {
        return Err(AppError::Validation(
            "PDF source requires a PDF book".into(),
        ));
    }
    let path = super::book_path(&book)?;

    // One open, one bounded read: at most the cap plus a one-byte sentinel that
    // proves the source is over the limit, so an oversized file is rejected
    // without ever buffering it whole.
    let file = std::fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(MAX_PDF_SOURCE_BYTES + 1)
        .read_to_end(&mut bytes)?;

    if bytes.len() as u64 > MAX_PDF_SOURCE_BYTES {
        return Err(AppError::Document(format!(
            "PDF exceeds the {} MiB source limit",
            MAX_PDF_SOURCE_BYTES / (1024 * 1024)
        )));
    }
    if !bytes.starts_with(PDF_SIGNATURE) {
        return Err(AppError::Document(
            "the file content is not a valid PDF document".into(),
        ));
    }
    if blake3::hash(&bytes).to_hex().as_str() != book.content_hash {
        return Err(AppError::Document(
            "the PDF has changed since import; re-import it before reading".into(),
        ));
    }
    Ok(bytes)
}
