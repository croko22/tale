//! Helpers shared by unit tests across modules: a log capture writer and
//! EPUB/PDF fixture writers.

use std::fs::File;
use std::io::Write;
use std::path::Path;
use std::sync::{Arc, Mutex};

use lopdf::{Object, Stream, dictionary};
use zip::write::SimpleFileOptions;

/// A [`tracing_subscriber::fmt::MakeWriter`] that keeps every byte written to it,
/// so a test can assert on what a subscriber actually emitted.
#[derive(Clone, Default)]
pub(crate) struct Capture(Arc<Mutex<Vec<u8>>>);

impl Write for Capture {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        self.0
            .lock()
            .expect("capture lock")
            .extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'writer> tracing_subscriber::fmt::MakeWriter<'writer> for Capture {
    type Writer = Self;

    fn make_writer(&'writer self) -> Self::Writer {
        self.clone()
    }
}

impl Capture {
    pub(crate) fn contents(&self) -> String {
        String::from_utf8_lossy(self.0.lock().expect("capture lock").as_slice()).into_owned()
    }
}

/// `META-INF/container.xml` pointing at `OEBPS/content.opf`, shared by every
/// EPUB fixture.
pub(crate) const CONTAINER_XML: &[u8] = br#"<?xml version="1.0"?>
<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>"#;

/// Writes an uncompressed EPUB: [`CONTAINER_XML`] first, then `entries` in order.
pub(crate) fn write_epub(path: &Path, entries: &[(&str, &[u8])]) {
    let file = File::create(path).expect("create epub");
    let mut archive = zip::ZipWriter::new(file);
    let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    let container: (&str, &[u8]) = ("META-INF/container.xml", CONTAINER_XML);
    for (name, bytes) in std::iter::once(&container).chain(entries) {
        archive.start_file(*name, options).expect("start entry");
        archive.write_all(bytes).expect("write entry");
    }
    archive.finish().expect("finish epub");
}

/// Writes a one-page PDF.
///
/// `page_text` adds a Helvetica content stream that shows the text; `info`
/// adds a document information dictionary with `(title, author)`.
pub(crate) fn write_pdf(path: &Path, page_text: Option<&str>, info: Option<(&str, &str)>) {
    let mut document = lopdf::Document::with_version("1.5");
    let pages_id = document.new_object_id();
    let mut page = dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![
            Object::Integer(0),
            Object::Integer(0),
            Object::Integer(612),
            Object::Integer(792),
        ],
    };
    if let Some(text) = page_text {
        let content = Stream::new(
            dictionary! {},
            format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET").into_bytes(),
        );
        let content_id = document.add_object(content);
        let font_id = document.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        page.set("Contents", content_id);
        page.set(
            "Resources",
            dictionary! {
                "Font" => dictionary! { "F1" => font_id },
            },
        );
    }
    let leaf_id = document.add_object(page);
    document.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![leaf_id.into()],
            "Count" => 1,
        }),
    );
    let catalog_id = document.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    document.trailer.set("Root", catalog_id);
    if let Some((title, author)) = info {
        let info_id = document.add_object(dictionary! {
            "Title" => Object::string_literal(title),
            "Author" => Object::string_literal(author),
        });
        document.trailer.set("Info", info_id);
    }
    document.save(path).expect("save pdf");
}

/// Encrypts a written PDF. An empty `user_password` leaves it readable by
/// anyone, as publishers do to restrict printing.
pub(crate) fn encrypt_pdf(path: &Path, user_password: &str) {
    let mut document = lopdf::Document::load(path).expect("load pdf");
    let id = Object::string_literal("fixture-identifier");
    document.trailer.set("ID", vec![id.clone(), id]);
    let state = lopdf::EncryptionState::try_from(lopdf::EncryptionVersion::V2 {
        document: &document,
        owner_password: "owner",
        user_password,
        key_length: 128,
        permissions: lopdf::Permissions::all(),
    })
    .expect("encryption state");
    document.encrypt(&state).expect("encrypt pdf");
    document.save(path).expect("save encrypted pdf");
}

/// Writes a `%PDF-1.7` header and extends the file to `len` bytes without
/// allocating them, for size-limit tests.
pub(crate) fn write_sparse_pdf(path: &Path, len: u64) {
    let mut file = File::create(path).expect("create");
    file.write_all(b"%PDF-1.7\n").expect("write header");
    file.set_len(len).expect("sparse length");
}
