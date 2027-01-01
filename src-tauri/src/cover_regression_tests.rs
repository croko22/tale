//! Public cover API and unchanged document behavior regressions.

use crate::{infra::db::Database, library::*, test_support};
use std::path::Path;

const GIF: &[u8] = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff\x21\xf9\x04\x01\0\0\0\0\x2c\0\0\0\0\x01\0\x01\0\0\x02\x02\x44\x01\0\x3b";

fn data_hash(path: &Path) -> Vec<Option<String>> {
    [path.to_path_buf(), path.with_file_name("library.db-wal")]
        .iter()
        .map(|p| p.exists().then(|| crate::hash::hash_file(p).unwrap()))
        .collect()
}

fn fixture(path: &Path, legacy: bool, href: &str, mime: &str, art: Option<&[u8]>) {
    let meta = if legacy {
        "<meta name=\"cover\" content=\"art\"/>"
    } else {
        ""
    };
    let prop = if legacy {
        ""
    } else {
        "remote-resources cover-image"
    };
    let opf = format!(
        "<package><metadata><title>Cover regression</title>{meta}</metadata><manifest><item id=\"c\" href=\"c.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"art\" href=\"{href}\" media-type=\"{mime}\" properties=\"{prop}\"/></manifest><spine><itemref idref=\"c\"/></spine></package>"
    );
    let mut entries = vec![
        ("OEBPS/content.opf", opf.as_bytes()),
        (
            "OEBPS/c.xhtml",
            b"<html><body><p>Read independently.</p></body></html>".as_slice(),
        ),
    ];
    if let Some(bytes) = art {
        entries.push(("OEBPS/images/a b.gif", bytes));
    }
    test_support::write_epub(path, &entries);
}

#[test]
fn cover_public_api_preserves_database_and_wal() {
    let dir = tempfile::tempdir().unwrap();
    let dbpath = dir.path().join("library.db");
    let db = Database::open(&dbpath).unwrap();
    let oversized = vec![0; 4 * 1024 * 1024 + 1];
    let mut zero = GIF.to_vec();
    zero[6] = 0;
    for (i, (legacy, href, mime, bytes, expected)) in [
        (true, "images/a%20b.gif", "image/gif", Some(GIF), true),
        (
            false,
            "images/./a%20b.gif#art",
            "image/gif",
            Some(GIF),
            true,
        ),
        (false, "images/a%20b.gif", "image/png", Some(GIF), false),
        (
            false,
            "images/a%20b.gif",
            "image/gif",
            Some(b"<html/>".as_slice()),
            false,
        ),
        (
            false,
            "images/a%20b.gif",
            "image/gif",
            Some(zero.as_slice()),
            false,
        ),
        (
            false,
            "images/a%20b.gif",
            "image/gif",
            Some(oversized.as_slice()),
            false,
        ),
        (false, "images/a%20b.gif", "image/gif", None, false),
        (
            false,
            "%2e%2e/%2e%2e/OEBPS/images/a%20b.gif",
            "image/gif",
            Some(GIF),
            false,
        ),
        (
            false,
            "%2fOEBPS/images/a%20b.gif",
            "image/gif",
            Some(GIF),
            false,
        ),
        (
            false,
            "file:///OEBPS/images/a%20b.gif",
            "image/gif",
            Some(GIF),
            false,
        ),
        (
            false,
            "https://invalid.test/a.gif",
            "image/gif",
            Some(GIF),
            false,
        ),
        (false, "", "image/gif", Some(GIF), false),
    ]
    .into_iter()
    .enumerate()
    {
        let path = dir.path().join(format!("{i}.epub"));
        fixture(&path, legacy, href, mime, bytes);
        let book = import_into_library(&db, &path).unwrap();
        let before = data_hash(&dbpath);
        let result = read_book_cover(&db, book.id).unwrap();
        assert_eq!(result.is_some(), expected, "case {i}");
        if let Some(cover) = result {
            assert_eq!(cover.bytes, GIF);
            assert_eq!(cover.mime_type, "image/gif");
        }
        assert_eq!(data_hash(&dbpath), before, "case {i}");
        assert_eq!(
            read_from_library(&db, book.id).unwrap().chapters[0].paragraphs,
            ["Read independently."]
        );
        std::fs::write(&path, b"changed source").unwrap();
        assert!(read_book_cover(&db, book.id).unwrap().is_none());
        assert_eq!(data_hash(&dbpath), before);
        std::fs::remove_file(&path).unwrap();
        assert!(read_book_cover(&db, book.id).unwrap().is_none());
        assert_eq!(data_hash(&dbpath), before);
    }
}

#[test]
fn cover_unknown_ids_preserve_database_and_wal() {
    let dir = tempfile::tempdir().unwrap();
    let dbpath = dir.path().join("library.db");
    let db = Database::open(&dbpath).unwrap();
    for id in [-1, 0, 2_147_483_647] {
        let before = data_hash(&dbpath);
        assert_eq!(
            serde_json::to_value(read_book_cover(&db, id).unwrap_err()).unwrap(),
            serde_json::json!({"kind":"notFound","message":format!("book {id} was not found")})
        );
        assert_eq!(data_hash(&dbpath), before);
    }
}

#[test]
fn cover_pdf_real_jpeg_hash_and_filter_invariants() {
    use lopdf::{Stream, dictionary};
    let dir = tempfile::tempdir().unwrap();
    let dbpath = dir.path().join("library.db");
    let db = Database::open(&dbpath).unwrap();
    let artwork: serde_json::Value =
        serde_json::from_str(include_str!("../../tests/cover-artwork.json")).unwrap();
    let jpeg: Vec<u8> = serde_json::from_value(artwork["bytes"].clone()).unwrap();
    for (i, filter, decode, expected) in [
        (0, "DCTDecode", false, true),
        (1, "FlateDecode", false, false),
        (2, "DCTDecode", true, false),
    ] {
        let path = dir.path().join(format!("{i}.pdf"));
        test_support::write_pdf(&path, Some("Independent PDF."), None);
        let mut pdf = lopdf::Document::load(&path).unwrap();
        let mut dict = dictionary! {"Type"=>"XObject","Subtype"=>"Image","Width"=>3,"Height"=>2,"ColorSpace"=>"DeviceRGB","BitsPerComponent"=>8,"Filter"=>filter};
        if decode {
            dict.set("Decode", vec![0.into(), 1.into()]);
        }
        let thumb = pdf.add_object(Stream::new(dict, jpeg.clone()));
        let page_id = pdf.get_pages()[&1];
        pdf.get_object_mut(page_id)
            .unwrap()
            .as_dict_mut()
            .unwrap()
            .set("Thumb", thumb);
        pdf.save(&path).unwrap();
        let book = import_into_library(&db, &path).unwrap();
        let before = data_hash(&dbpath);
        let cover = read_book_cover(&db, book.id).unwrap();
        assert_eq!(cover.is_some(), expected);
        if let Some(cover) = cover {
            assert_eq!(cover.mime_type, "image/jpeg");
            assert_eq!(cover.bytes, jpeg);
        }
        assert_eq!(data_hash(&dbpath), before);
        assert_eq!(
            read_from_library(&db, book.id).unwrap().chapters[0].paragraphs,
            ["Independent PDF."]
        );
        std::fs::write(&path, b"%PDF-1.5\nchanged").unwrap();
        assert!(read_book_cover(&db, book.id).unwrap().is_none());
        assert_eq!(data_hash(&dbpath), before);
    }
}

#[test]
fn cover_existing_epub_pdf_outputs_remain_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let db = Database::open(&dir.path().join("db")).unwrap();
    for (index, href) in ["c.xhtml", "dir/../c.xhtml", "c%20one.xhtml"]
        .iter()
        .enumerate()
    {
        let opf = format!(
            "<package><metadata><title>Unchanged</title><meta name=\"cover\" content=\"art\"/></metadata><manifest><item id=\"c\" href=\"{href}\" media-type=\"application/xhtml+xml\"/><item id=\"art\" href=\"../bad.gif\" properties=\"cover-image\" media-type=\"image/gif\"/></manifest><spine><itemref idref=\"c\"/></spine></package>"
        );
        let path = dir.path().join(format!("{index}.epub"));
        test_support::write_epub(
            &path,
            &[
                ("OEBPS/content.opf", opf.as_bytes()),
                (
                    "OEBPS/c.xhtml",
                    b"<html><body><h1>Heading</h1><p>Mr. Smith paid 3.14.</p></body></html>",
                ),
                (
                    "OEBPS/c one.xhtml",
                    b"<html><body><h1>Heading</h1><p>Mr. Smith paid 3.14.</p></body></html>",
                ),
            ],
        );
        let book = import_into_library(&db, &path).unwrap();
        let content = read_from_library(&db, book.id).unwrap();
        assert_eq!(book.title, "Unchanged");
        assert_eq!(content.chapters[0].title, "Heading");
        assert_eq!(content.chapters[0].paragraphs, ["Mr. Smith paid 3.14."]);
        let paged = read_page_from_library(&db, book.id, None).unwrap();
        assert_eq!(
            serde_json::to_value(paged.chapter).unwrap(),
            serde_json::to_value(&content.chapters[0]).unwrap()
        );
    }
    let path = dir.path().join("text.pdf");
    test_support::write_pdf(&path, Some("Unchanged PDF."), Some(("Title", "Author")));
    let book = import_into_library(&db, &path).unwrap();
    assert_eq!(book.title, "Title");
    assert_eq!(book.author.as_deref(), Some("Author"));
    let content = read_from_library(&db, book.id).unwrap();
    assert_eq!(content.chapters[0].title, "Page 1");
    assert_eq!(content.chapters[0].paragraphs, ["Unchanged PDF."]);
    let bad = read_epub_archive(&db, book.id).unwrap_err();
    assert_eq!(
        serde_json::to_value(bad).unwrap(),
        serde_json::json!({"kind":"validation","message":"structured reading requires an EPUB"})
    );
}
