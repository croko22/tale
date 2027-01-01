//! Public-boundary regressions for pagination, source preservation, and hashing.
#![allow(clippy::pedantic, clippy::unwrap_used, clippy::panic)]

use std::{io::Write, path::Path};
use tale_lib::{error::AppError, hash, infra::db::Database, library};

fn epub(path: &Path, chapters: &[String]) {
    let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
    let mut entries = vec![(
        "META-INF/container.xml".to_owned(),
        "<container><rootfiles><rootfile full-path=\"book.opf\"/></rootfiles></container>"
            .to_owned(),
    )];
    let manifest: String = (0..chapters.len())
        .map(|i| {
            format!("<item id=\"s{i}\" href=\"{i}.xhtml\" media-type=\"application/xhtml+xml\"/>")
        })
        .collect();
    let spine: String = (0..chapters.len())
        .map(|i| format!("<itemref idref=\"s{i}\"/>"))
        .collect();
    entries.push(("book.opf".into(), format!("<package><metadata><title>Regression</title></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>")));
    for (i, text) in chapters.iter().enumerate() {
        entries.push((
            format!("{i}.xhtml"),
            format!("<html><body><p>{text}</p></body></html>"),
        ));
    }
    for (name, text) in entries {
        zip.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    zip.finish().unwrap();
}

fn pdf(path: &Path, texts: &[String]) {
    use lopdf::{Object, Stream, dictionary};
    let mut document = lopdf::Document::with_version("1.5");
    let parent = document.new_object_id();
    let font = document.add_object(
        dictionary! {"Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica"},
    );
    let resources = document.add_object(dictionary! {"Font" => dictionary! {"F1" => font}});
    let mut kids = vec![];
    for text in texts {
        let content = document.add_object(Stream::new(
            dictionary! {},
            format!("BT /F1 12 Tf 40 700 Td ({text}) Tj ET").into_bytes(),
        ));
        let page = document.add_object(dictionary! {"Type" => "Page", "Parent" => parent, "Resources" => resources, "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()], "Contents" => content});
        kids.push(Object::Reference(page));
    }
    document.objects.insert(
        parent,
        dictionary! {"Type" => "Pages", "Count" => kids.len() as i64, "Kids" => kids}.into(),
    );
    let root = document.add_object(dictionary! {"Type" => "Catalog", "Pages" => parent});
    document.trailer.set("Root", root);
    document.save(path).unwrap();
}

fn unchanged_on_rejection<T>(
    database_path: &Path,
    run: impl FnOnce() -> Result<T, AppError>,
    expected: serde_json::Value,
) {
    let before = std::fs::read(database_path).unwrap();
    let wal = database_path.with_extension("db-wal");
    let before_wal = std::fs::read(&wal).unwrap_or_default();
    let result = run();
    assert!(result.is_err());
    assert_eq!(
        serde_json::to_value(result.err().unwrap()).unwrap(),
        expected
    );
    assert_eq!(
        hash::hash_bytes(&before),
        hash::hash_file(database_path).unwrap()
    );
    assert_eq!(before_wal, std::fs::read(wal).unwrap_or_default());
}

fn chapters(database: &Database, id: i64) -> Vec<tale_lib::content::Chapter> {
    let mut cursor = None;
    let mut chapters = vec![];
    loop {
        let page = library::read_page_from_library(database, id, cursor).unwrap();
        assert_eq!(page.book_id, id);
        assert_eq!(page.chapter_index, chapters.len() as u32);
        chapters.extend(page.chapter);
        cursor = page.next_cursor;
        if cursor.is_none() {
            return chapters;
        }
    }
}

#[test]
fn pagination_preserves_content_progress_and_rejection_invariants() {
    let directory = tempfile::tempdir().unwrap();
    let database_path = directory.path().join("state.db");
    let database = std::sync::Arc::new(Database::open(&database_path).unwrap());
    for (suffix, write) in [("epub", epub as fn(&Path, &[String])), ("pdf", pdf)] {
        let path = directory.path().join(format!("book.{suffix}"));
        write(
            &path,
            &[
                "Mr. Smith measured 3.14. Next.".into(),
                "".into(),
                "Final chapter!".into(),
                "".into(),
            ],
        );
        let book = library::import_into_library(&database, &path).unwrap();
        let full = library::read_from_library(&database, book.id).unwrap();
        assert_eq!(full.chapters.len(), 2);
        assert_eq!(
            serde_json::to_value(chapters(&database, book.id)).unwrap(),
            serde_json::to_value(&full.chapters).unwrap()
        );
        let writer = tale_lib::progress::ProgressWriter::new(
            std::sync::Arc::clone(&database),
            std::time::Duration::from_secs(60),
        )
        .unwrap();
        unchanged_on_rejection(
            &database_path,
            || library::queue_progress(&database, &writer, book.id, "chapter:0".into(), 1, -1),
            serde_json::json!({"kind":"validation","message":"the sentence index cannot be negative"}),
        );
        library::queue_progress(&database, &writer, book.id, "chapter:1".into(), 1, 2).unwrap();
        writer.flush().unwrap();
        assert_eq!(
            library::list_books(&database)
                .unwrap()
                .into_iter()
                .find(|saved| saved.id == book.id)
                .unwrap()
                .progress
                .unwrap()
                .sentence_index,
            Some(2)
        );
        let first = library::read_page_from_library(&database, book.id, None).unwrap();
        let cursor = first.next_cursor.unwrap();
        let expected = serde_json::json!({"kind":"validation","message":"invalid or expired chapter cursor; reopen the book"});
        unchanged_on_rejection(
            &database_path,
            || library::read_page_from_library(&database, book.id, Some("bogus".into())),
            expected.clone(),
        );
        let wrong = library::list_books(&database)
            .unwrap()
            .into_iter()
            .find(|saved| saved.format == tale_lib::infra::db::BookFormat::Epub)
            .unwrap();
        if wrong.id != book.id {
            unchanged_on_rejection(
                &database_path,
                || library::read_page_from_library(&database, wrong.id, Some(cursor.clone())),
                expected.clone(),
            );
        }
        let second =
            library::read_page_from_library(&database, book.id, Some(cursor.clone())).unwrap();
        assert_eq!(second.chapter_index, 1);
        unchanged_on_rejection(
            &database_path,
            || library::read_page_from_library(&database, book.id, Some(cursor)),
            expected,
        );
        assert_eq!(chapters(&database, book.id).len(), 2);
    }
}

#[test]
fn pagination_enforces_accumulated_limits_and_bounded_sessions() {
    let directory = tempfile::tempdir().unwrap();
    let database_path = directory.path().join("state.db");
    let database = Database::open(&database_path).unwrap();
    for (suffix, write) in [("epub", epub as fn(&Path, &[String])), ("pdf", pdf)] {
        let path = directory.path().join(format!("limit.{suffix}"));
        write(&path, &vec!["a".repeat(2_000_000); 5]);
        let book = library::import_into_library(&database, &path).unwrap();
        let mut cursor = None;
        // PDF extraction appends a newline, crossing the cap one page earlier.
        for _ in 0..if suffix == "epub" { 4 } else { 3 } {
            cursor = library::read_page_from_library(&database, book.id, cursor)
                .unwrap()
                .next_cursor;
        }
        unchanged_on_rejection(
            &database_path,
            || library::read_page_from_library(&database, book.id, cursor),
            serde_json::json!({"kind":"document","message":"the document contains more text than the reader supports"}),
        );
    }
    let path = directory.path().join("sessions.epub");
    epub(&path, &["One.".into(), "Two.".into()]);
    let book = library::import_into_library(&database, &path).unwrap();
    let cursors: Vec<_> = (0..9)
        .map(|_| {
            library::read_page_from_library(&database, book.id, None)
                .unwrap()
                .next_cursor
                .unwrap()
        })
        .collect();
    unchanged_on_rejection(
        &database_path,
        || library::read_page_from_library(&database, book.id, Some(cursors[0].clone())),
        serde_json::json!({"kind":"validation","message":"invalid or expired chapter cursor; reopen the book"}),
    );
    assert!(library::read_page_from_library(&database, book.id, Some(cursors[8].clone())).is_ok());
}

#[test]
fn mapped_hashes_leave_inputs_unchanged_and_error_sources_remain_typed() {
    let directory = tempfile::tempdir().unwrap();
    for length in [
        0,
        4097,
        16 * 1024 * 1024 - 1,
        16 * 1024 * 1024,
        16 * 1024 * 1024 + 31,
    ] {
        let bytes = vec![123; length];
        let path = directory.path().join("hash-input");
        std::fs::write(&path, &bytes).unwrap();
        assert_eq!(hash::hash_file(&path).unwrap(), hash::hash_bytes(&bytes));
        assert_eq!(std::fs::read(path).unwrap(), bytes);
    }
    for error in [
        AppError::from(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "kept detail",
        )),
        AppError::from(rusqlite::Error::InvalidQuery),
    ] {
        let before = error.to_string();
        let wire = serde_json::to_value(&error).unwrap();
        let mut source = std::error::Error::source(&error);
        let mut original = false;
        while let Some(error) = source {
            original |= error.downcast_ref::<std::io::Error>().is_some()
                || error.downcast_ref::<rusqlite::Error>().is_some();
            source = error.source();
        }
        assert!(original);
        assert_eq!(wire["message"], before.split_once(": ").unwrap().1);
    }
}
