//! Optional, bounded cover artwork addressed only by library id.

use crate::error::AppError;
use crate::infra::db::{self, BookFormat, Database};
use crate::infra::{document, epub, pdf};
use std::io::{Cursor, Read};

const MAX_COVER_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PDF_COVER_SOURCE_BYTES: u64 = 32 * 1024 * 1024;

/// Encoded raster artwork; no executable markup or filesystem paths.
#[derive(Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CoverImage {
    /// Verified raster MIME type.
    pub mime_type: String,
    /// Bounded, original encoded image bytes.
    pub bytes: Vec<u8>,
}

/// Reads optional artwork without changing library or reading state.
///
/// # Errors
///
/// Returns database errors, including `NotFound` for an unknown id. Missing,
/// changed, unsupported, oversized or malformed artwork returns `None`.
pub fn read_book_cover(database: &Database, id: i64) -> Result<Option<CoverImage>, AppError> {
    let book = database.with(|connection| db::get_book_record(connection, id))?;
    // SQL has finished before any filesystem or archive work starts. Cover
    // failures are optional; record lookup errors remain structured errors.
    Ok(extract(&book).ok().flatten())
}

fn extract(book: &db::Book) -> Result<Option<CoverImage>, AppError> {
    let path = super::book_path(book)?;
    document::ensure_supported_size(std::fs::metadata(path)?.len())?;
    let image = match book.format {
        BookFormat::Epub => {
            let bytes = super::epub_archive::read_archive_bytes(book)?;
            epub::open_package_reader(Cursor::new(bytes))?.read_cover(MAX_COVER_BYTES)?
        }
        BookFormat::Pdf => {
            let file = std::fs::File::open(path)?;
            if file.metadata()?.len() > MAX_PDF_COVER_SOURCE_BYTES {
                return Ok(None);
            }
            let mut bytes = Vec::new();
            file.take(MAX_PDF_COVER_SOURCE_BYTES + 1)
                .read_to_end(&mut bytes)?;
            if bytes.len() as u64 > MAX_PDF_COVER_SOURCE_BYTES
                || blake3::hash(&bytes).to_hex().as_str() != book.content_hash
            {
                return Ok(None);
            }
            pdf::read_thumbnail(&bytes, usize::try_from(MAX_COVER_BYTES).unwrap_or(0))?
                .map(|bytes| ("image/jpeg".to_string(), bytes))
        }
    };
    Ok(image.and_then(|(mime_type, bytes)| {
        let (width, height) = raster_dimensions(&mime_type, &bytes)?;
        (width > 0
            && height > 0
            && width <= 4096
            && height <= 4096
            && u64::from(width) * u64::from(height) <= 16_000_000)
            .then_some(CoverImage { mime_type, bytes })
    }))
}

// Inspect encoded headers only: never decompress pixels in the backend. The
// webview's image decoder handles truncated/corrupt payloads via onError.
pub(super) fn raster_dimensions(mime: &str, bytes: &[u8]) -> Option<(u32, u32)> {
    let be32 = |offset| {
        Some(u32::from_be_bytes(
            bytes.get(offset..offset + 4)?.try_into().ok()?,
        ))
    };
    let le16 = |offset| {
        Some(u32::from(u16::from_le_bytes(
            bytes.get(offset..offset + 2)?.try_into().ok()?,
        )))
    };
    match mime {
        "image/png"
            if bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
                && bytes.len() >= 45
                && bytes.ends_with(b"IEND\xaeB`\x82") =>
        {
            Some((be32(16)?, be32(20)?))
        }
        "image/gif"
            if (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"))
                && bytes.len() >= 14
                && bytes.last() == Some(&0x3b) =>
        {
            Some((le16(6)?, le16(8)?))
        }
        "image/jpeg" if bytes.starts_with(b"\xff\xd8") && bytes.ends_with(b"\xff\xd9") => {
            jpeg_dimensions(bytes)
        }
        "image/webp" if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") => {
            webp_dimensions(bytes)
        }
        _ => None,
    }
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut offset = 2;
    while offset + 4 <= bytes.len() {
        if bytes[offset] != 0xff {
            return None;
        }
        let marker = bytes[offset + 1];
        if marker == 0xff {
            offset += 1;
            continue;
        }
        let length = usize::from(u16::from_be_bytes([bytes[offset + 2], bytes[offset + 3]]));
        if length < 2 || offset + 2 + length > bytes.len() {
            return None;
        }
        if matches!(marker, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf) && length >= 8 {
            return Some((
                u32::from(u16::from_be_bytes([bytes[offset + 7], bytes[offset + 8]])),
                u32::from(u16::from_be_bytes([bytes[offset + 5], bytes[offset + 6]])),
            ));
        }
        if marker == 0xda || marker == 0xd9 {
            return None;
        }
        offset += 2 + length;
    }
    None
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let size = u32::from_le_bytes(bytes.get(4..8)?.try_into().ok()?);
    if u64::from(size) + 8 != bytes.len() as u64 {
        return None;
    }
    let le24 = |offset| {
        Some(u32::from_le_bytes([
            *bytes.get(offset)?,
            *bytes.get(offset + 1)?,
            *bytes.get(offset + 2)?,
            0,
        ]))
    };
    match bytes.get(12..16)? {
        b"VP8X" if bytes.len() >= 30 => Some((le24(24)? + 1, le24(27)? + 1)),
        b"VP8L" if bytes.get(20) == Some(&0x2f) => {
            let bits = u32::from_le_bytes(bytes.get(21..25)?.try_into().ok()?);
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        b"VP8 " if bytes.get(23..26) == Some(b"\x9d\x01\x2a") => {
            let width = u16::from_le_bytes(bytes.get(26..28)?.try_into().ok()?) & 0x3fff;
            let height = u16::from_le_bytes(bytes.get(28..30)?.try_into().ok()?) & 0x3fff;
            Some((u32::from(width), u32::from(height)))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::ReadingStatus;
    use crate::library::{
        import_into_library, list_books, read_from_library, set_favorite, set_status,
    };
    use crate::test_support;
    use std::path::Path;

    const GIF: &[u8] = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff\x21\xf9\x04\x01\0\0\0\0\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0\x3b";

    fn epub(path: &Path, version: u8, href: &str, mime: &str, bytes: Option<&[u8]>) {
        let meta = if version == 2 {
            r#"<meta name="cover" content="art"/>"#
        } else {
            ""
        };
        let properties = if version == 3 {
            "cover-image remote-resources"
        } else {
            ""
        };
        let opf = format!(
            r#"<package><metadata><title>Real book</title>{meta}</metadata><manifest><item id="c" href="c.xhtml" media-type="application/xhtml+xml"/><item id="art" href="{href}" media-type="{mime}" properties="{properties}"/></manifest><spine><itemref idref="c"/></spine></package>"#
        );
        let mut entries = vec![
            ("OEBPS/content.opf", opf.as_bytes()),
            (
                "OEBPS/c.xhtml",
                b"<html><body><p>Still readable.</p></body></html>".as_slice(),
            ),
        ];
        if let Some(bytes) = bytes {
            entries.push(("OEBPS/art work.gif", bytes));
        }
        test_support::write_epub(path, &entries);
    }

    fn snapshot(database: &Database) -> serde_json::Value {
        serde_json::to_value(list_books(database).expect("list")).expect("json")
    }

    #[test]
    fn cover_artwork_stays_readable_for_a_trashed_book() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join("tale.db")).expect("db");
        let path = directory.path().join("trashed.epub");
        epub(&path, 3, "art%20work.gif", "image/gif", Some(GIF));
        let book = import_into_library(&database, &path).expect("import");
        crate::library::trash_book(&database, book.id).expect("trash");

        let cover = read_book_cover(&database, book.id)
            .expect("cover result")
            .expect("real cover");
        assert_eq!(cover.bytes, GIF);
    }

    #[test]
    fn cover_epub2_and_epub3_use_real_declared_artwork_without_mutating_library() {
        let directory = tempfile::tempdir().expect("scratch");
        let database =
            std::sync::Arc::new(Database::open(&directory.path().join("tale.db")).expect("db"));
        let writer = crate::progress::ProgressWriter::new(
            std::sync::Arc::clone(&database),
            std::time::Duration::from_secs(3600),
        )
        .expect("progress writer");
        for version in [2, 3] {
            let path = directory.path().join(format!("v{version}.epub"));
            epub(&path, version, "art%20work.gif", "image/gif", Some(GIF));
            let book = import_into_library(&database, &path).expect("import");
            set_favorite(&database, book.id, true).expect("favorite");
            set_status(&database, book.id, ReadingStatus::Reading).expect("status");
            crate::library::queue_progress(
                &database,
                &writer,
                book.id,
                "c.xhtml".to_string(),
                1,
                2,
            )
            .expect("progress");
            writer.flush().expect("flush");
            let before = snapshot(&database);
            let cover = read_book_cover(&database, book.id)
                .expect("cover result")
                .expect("real cover");
            assert_eq!(
                serde_json::to_value(&cover).expect("json"),
                serde_json::json!({"mimeType":"image/gif", "bytes":GIF})
            );
            assert_eq!(snapshot(&database), before);
            let content = read_from_library(&database, book.id).expect("existing read");
            assert_eq!(content.chapters[0].paragraphs, ["Still readable."]);
        }
    }

    #[test]
    fn cover_rejects_missing_corrupt_oversized_markup_external_and_escaping_art() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join("tale.db")).expect("db");
        let oversize = vec![0; 4 * 1024 * 1024 + 1];
        let mut huge_dimensions = GIF.to_vec();
        huge_dimensions[6..10].copy_from_slice(&[255, 255, 255, 255]);
        for (name, href, mime, bytes) in [
            ("missing", "missing.gif", "image/gif", None),
            (
                "corrupt",
                "art%20work.gif",
                "image/gif",
                Some(b"not an image".as_slice()),
            ),
            (
                "oversized",
                "art%20work.gif",
                "image/gif",
                Some(oversize.as_slice()),
            ),
            (
                "dimensions",
                "art%20work.gif",
                "image/gif",
                Some(huge_dimensions.as_slice()),
            ),
            (
                "svg",
                "art%20work.gif",
                "image/svg+xml",
                Some(b"<svg/>".as_slice()),
            ),
            (
                "html",
                "art%20work.gif",
                "text/html",
                Some(b"<html/>".as_slice()),
            ),
            ("mismatch", "art%20work.gif", "image/png", Some(GIF)),
            (
                "escape",
                "../../OEBPS/art%20work.gif",
                "image/gif",
                Some(GIF),
            ),
            (
                "encoded-escape",
                "%2e%2e/%2e%2e/art.gif",
                "image/gif",
                Some(GIF),
            ),
            ("absolute", "/OEBPS/art%20work.gif", "image/gif", Some(GIF)),
            (
                "external",
                "https://example.org/art.gif",
                "image/gif",
                Some(GIF),
            ),
            ("data", "data:image/gif;base64,R0lG", "image/gif", Some(GIF)),
        ] {
            let path = directory.path().join(format!("{name}.epub"));
            epub(&path, 3, href, mime, bytes);
            let book = import_into_library(&database, &path).expect("artwork cannot break import");
            let before = snapshot(&database);
            assert!(
                read_book_cover(&database, book.id)
                    .expect("fallback")
                    .is_none(),
                "{name}"
            );
            assert_eq!(snapshot(&database), before, "{name}");
            assert!(read_from_library(&database, book.id).is_ok(), "{name}");
        }
    }

    #[test]
    fn cover_absent_changed_missing_and_large_sources_fall_back_and_unknown_ids_error() {
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join("tale.db")).expect("db");
        let path = directory.path().join("book.epub");
        epub(&path, 0, "art%20work.gif", "image/gif", Some(GIF));
        let book = import_into_library(&database, &path).expect("import");
        assert!(
            read_book_cover(&database, book.id)
                .expect("no declaration")
                .is_none()
        );
        epub(&path, 3, "art%20work.gif", "image/gif", Some(GIF));
        assert!(
            read_book_cover(&database, book.id)
                .expect("changed hash")
                .is_none()
        );
        let moved = directory.path().join("moved.epub");
        std::fs::rename(&path, moved).expect("move");
        assert!(
            read_book_cover(&database, book.id)
                .expect("missing")
                .is_none()
        );
        test_support::write_sparse_pdf(&path, crate::infra::document::MAX_BOOK_FILE_BYTES + 1);
        let before = snapshot(&database);
        assert!(
            read_book_cover(&database, book.id)
                .expect("large")
                .is_none()
        );
        assert_eq!(snapshot(&database), before);
        let error = read_book_cover(&database, -1).expect_err("unknown");
        assert_eq!(
            serde_json::to_value(error).expect("json"),
            serde_json::json!({"kind":"notFound", "message":"book -1 was not found"})
        );
        assert_eq!(snapshot(&database), before);
    }

    #[test]
    fn cover_pdf_uses_only_first_page_jpeg_thumbnail_and_preserves_text() {
        use lopdf::{Stream, dictionary};
        let directory = tempfile::tempdir().expect("scratch");
        let database = Database::open(&directory.path().join("tale.db")).expect("db");
        let path = directory.path().join("book.pdf");
        test_support::write_pdf(&path, Some("PDF remains readable."), None);
        let without = import_into_library(&database, &path).expect("import");
        assert!(
            read_book_cover(&database, without.id)
                .expect("no thumb")
                .is_none()
        );
        let mut pdf = lopdf::Document::load(&path).expect("pdf");
        // Minimal bounded JPEG header with a 1x1 SOF; the browser also validates decoding.
        let jpeg = b"\xff\xd8\xff\xc0\0\x0b\x08\0\x01\0\x01\x01\x01\x11\0\xff\xd9";
        let thumb = pdf.add_object(Stream::new(dictionary! {"Type"=>"XObject", "Subtype"=>"Image", "Width"=>1, "Height"=>1, "Filter"=>"DCTDecode"}, jpeg.to_vec()));
        let page_id = pdf.get_pages()[&1];
        pdf.get_object_mut(page_id)
            .expect("page")
            .as_dict_mut()
            .expect("dict")
            .set("Thumb", thumb);
        pdf.save(&path).expect("save");
        let book = import_into_library(&database, &path).expect("import thumb");
        let before = snapshot(&database);
        let cover = read_book_cover(&database, book.id)
            .expect("result")
            .expect("jpeg thumb");
        assert_eq!(cover.mime_type, "image/jpeg");
        assert_eq!(cover.bytes, jpeg);
        assert_eq!(snapshot(&database), before);
        assert!(
            read_from_library(&database, book.id)
                .expect("text")
                .chapters[0]
                .paragraphs
                .join(" ")
                .contains("PDF remains readable.")
        );
    }
}
