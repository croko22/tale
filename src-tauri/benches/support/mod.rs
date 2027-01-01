//! Deterministic document fixtures, prepared outside benchmark iterations.

use std::fs::File;
use std::io::Write;
use std::path::Path;

use lopdf::{Object, Stream, dictionary};
use tale_lib::infra::db::Database;
use tale_lib::library::import_into_library;

type BenchResult<T> = Result<T, Box<dyn std::error::Error>>;

pub struct Documents {
    // Drop SQLite before the directory that contains it (also on Windows).
    pub database: Database,
    pub books: [(i64, &'static str, u64); 2],
    _directory: tempfile::TempDir,
}

impl Documents {
    pub fn new() -> BenchResult<Self> {
        let directory = tempfile::tempdir()?;
        let epub = directory.path().join("fixture.epub");
        let pdf = directory.path().join("fixture.pdf");
        write_epub(&epub)?;
        write_pdf(&pdf)?;
        let database = Database::open(&directory.path().join("bench.sqlite"))?;
        // Use the application import/upsert path, not synthetic SQL records.
        let epub_book = import_into_library(&database, &epub)?;
        let pdf_book = import_into_library(&database, &pdf)?;
        let books = [
            (epub_book.id, "read_epub", epub.metadata()?.len()),
            (pdf_book.id, "read_pdf", pdf.metadata()?.len()),
        ];
        Ok(Self {
            database,
            books,
            _directory: directory,
        })
    }
}

fn write_epub(path: &Path) -> BenchResult<()> {
    let mut archive = zip::ZipWriter::new(File::create(path)?);
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    archive.start_file("META-INF/container.xml", options)?;
    archive.write_all(br#"<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#)?;

    let mut manifest = String::new();
    let mut spine = String::new();
    for chapter in 0..8 {
        use std::fmt::Write as _;
        write!(
            manifest,
            r#"<item id="c{chapter}" href="c{chapter}.xhtml" media-type="application/xhtml+xml"/>"#
        )?;
        write!(spine, r#"<itemref idref="c{chapter}"/>"#)?;
        archive.start_file(format!("c{chapter}.xhtml"), options)?;
        let paragraphs =
            "<p>A deterministic passage for the reader. Another sentence follows.</p>".repeat(128);
        write!(
            archive,
            r#"<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter {chapter}</h1>{paragraphs}</body></html>"#
        )?;
    }
    archive.start_file("content.opf", options)?;
    write!(
        archive,
        r#"<package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Benchmark EPUB</dc:title></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>"#
    )?;
    archive.finish()?;
    Ok(())
}

fn write_pdf(path: &Path) -> BenchResult<()> {
    let mut document = lopdf::Document::with_version("1.5");
    let page_tree = document.new_object_id();
    let font_id = document.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
    });
    let mut kids = Vec::<Object>::new();
    for _ in 0..8 {
        let lines =
            "(A deterministic PDF passage. Another sentence follows.) Tj 0 -14 Td\n".repeat(32);
        let content_id = document.add_object(Stream::new(
            dictionary! {},
            format!("BT /F1 12 Tf 72 720 Td {lines} ET").into_bytes(),
        ));
        let page_id = document.add_object(dictionary! {
            "Type" => "Page", "Parent" => page_tree,
            "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
            "Contents" => content_id,
            "Resources" => dictionary! { "Font" => dictionary! { "F1" => font_id } },
        });
        kids.push(page_id.into());
    }
    document.objects.insert(
        page_tree,
        Object::Dictionary(dictionary! {
            "Type" => "Pages", "Kids" => kids, "Count" => 8,
        }),
    );
    let catalog_id = document.add_object(dictionary! { "Type" => "Catalog", "Pages" => page_tree });
    document.trailer.set("Root", catalog_id);
    document.save(path)?;
    Ok(())
}
