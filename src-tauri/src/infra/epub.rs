//! EPUB package adapter: one container/OPF parse shared by import metadata
//! and reading, plus XHTML text extraction for spine chapters.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek};
use std::path::Path;

use roxmltree::Node;
use zip::ZipArchive;

use super::document::{MAX_CHAPTERS, MAX_TOTAL_TEXT_CHARS, collapse_whitespace};
use crate::content::Chapter;
use crate::document::DocumentSource;
use crate::error::AppError;
use crate::infra::db::BookFormat;

/// Upper bound for EPUB XML entries; protects the importer from zip bombs.
const MAX_EPUB_XML_BYTES: u64 = 2 * 1024 * 1024;
/// Largest XHTML chapter entry read from an EPUB, enforced while reading.
const MAX_EPUB_ENTRY_BYTES: u64 = 4 * 1024 * 1024;

/// An opened EPUB: the archive plus what its container and OPF declare.
///
/// The container and package documents are parsed once here; import reads the
/// metadata and the reader reads the spine from the same value.
pub(crate) struct Package<R: Read + Seek = File> {
    archive: ZipArchive<R>,
    /// `dc:title`, trimmed; `None` when absent or blank.
    pub(crate) title: Option<String>,
    /// First `dc:creator`, trimmed; `None` when absent or blank.
    pub(crate) creator: Option<String>,
    /// Directory of the OPF inside the archive; spine hrefs resolve against it.
    base: String,
    /// Hrefs of the linear, readable spine items, fragment removed, in order.
    spine_hrefs: Vec<String>,
    cover: Option<(String, String)>,
    next_index: usize,
    total_chars: usize,
}

/// Opens an EPUB archive and parses its container and package documents.
///
/// # Errors
///
/// Returns [`AppError::Document`] for a malformed archive or a missing or
/// invalid container/OPF, and [`AppError::Io`] for filesystem failures.
pub(crate) fn open_package(path: &Path) -> Result<Package, AppError> {
    open_package_reader(File::open(path)?)
}

/// Parses a previously bounded and identity-checked archive snapshot.
pub(crate) fn open_package_reader<R: Read + Seek>(reader: R) -> Result<Package<R>, AppError> {
    let mut archive = ZipArchive::new(reader)
        .map_err(|error| AppError::Document(format!("invalid EPUB: {error}")))?;

    let container = read_zip_entry(&mut archive, "META-INF/container.xml")?;
    let container_text = decode_xml(&container)?;
    let container_doc = roxmltree::Document::parse(&container_text)
        .map_err(|error| AppError::Document(format!("invalid EPUB container: {error}")))?;

    let opf_path = container_doc
        .descendants()
        .find(|node| node.tag_name().name() == "rootfile")
        .and_then(|node| node.attribute("full-path"))
        .ok_or_else(|| {
            AppError::Document("EPUB container does not declare a package document".to_string())
        })?;

    let opf = read_zip_entry(&mut archive, opf_path)?;
    let opf_text = decode_xml(&opf)?;
    let opf_doc = roxmltree::Document::parse(&opf_text)
        .map_err(|error| AppError::Document(format!("invalid EPUB package: {error}")))?;

    let base = opf_path
        .rsplit_once('/')
        .map_or("", |(directory, _)| directory)
        .to_string();
    Ok(Package {
        title: first_text(&opf_doc, "title"),
        creator: first_text(&opf_doc, "creator"),
        spine_hrefs: spine_hrefs(&opf_doc),
        cover: cover_item(&opf_doc),
        base,
        archive,
        next_index: 0,
        total_chars: 0,
    })
}

impl<R: Read + Seek> Package<R> {
    /// Reads only declared raster artwork, resolved by the shared archive policy.
    pub(crate) fn read_cover(&mut self, limit: u64) -> Result<Option<(String, Vec<u8>)>, AppError> {
        let Some((href, mime)) = &self.cover else {
            return Ok(None);
        };
        let path = resolve_zip_path(&self.base, href)?;
        // URL schemes and network paths are never archive resources, even when
        // a ZIP contains a similarly named entry. Decode before checking.
        let decoded = percent_decode(href);
        if decoded.contains(':') || decoded.starts_with(['/', '\\']) {
            return Ok(None);
        }
        let entry = self
            .archive
            .by_name(&path)
            .map_err(|error| AppError::Document(format!("missing EPUB cover: {error}")))?;
        if entry.size() > limit {
            return Ok(None);
        }
        let mut bytes = Vec::new();
        entry.take(limit + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > limit {
            return Ok(None);
        }
        Ok(Some((mime.clone(), bytes)))
    }

    /// Extracts the text of every readable spine chapter, skipping empty ones.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Document`] when the spine is empty or escapes the
    /// archive, a chapter is missing or too large, or the text exceeds limits.
    pub(crate) fn read_chapters(&mut self) -> Result<Vec<Chapter>, AppError> {
        let spine = self.spine()?;
        let mut chapters = Vec::new();
        let mut total_chars = 0_usize;

        for (index, entry) in spine.iter().enumerate() {
            let bytes = read_chapter_entry(&mut self.archive, entry)?;
            let html = decode_chapter(&bytes);
            let (title, paragraphs) = extract_chapter(&html, index, &mut total_chars)?;
            if paragraphs.is_empty() {
                continue;
            }
            chapters.push(Chapter { title, paragraphs });
        }

        Ok(chapters)
    }

    /// Resolves the spine hrefs to archive entry names.
    fn spine(&self) -> Result<Vec<String>, AppError> {
        let spine = self
            .spine_hrefs
            .iter()
            .map(|href| resolve_zip_path(&self.base, href))
            .collect::<Result<Vec<_>, _>>()?;
        if spine.is_empty() {
            return Err(AppError::Document(
                "EPUB spine does not contain readable chapters".to_string(),
            ));
        }
        Ok(spine)
    }
}

impl<R: Read + Seek + Send> DocumentSource for Package<R> {
    fn format(&self) -> BookFormat {
        BookFormat::Epub
    }

    fn read_sections(&mut self) -> Result<Vec<Chapter>, AppError> {
        self.read_chapters()
    }

    fn read_next_section(&mut self) -> Result<(Option<Chapter>, bool), AppError> {
        let spine = self.spine()?;
        while let Some(entry) = spine.get(self.next_index) {
            let index = self.next_index;
            let bytes = read_chapter_entry(&mut self.archive, entry)?;
            let html = decode_chapter(&bytes);
            let (title, paragraphs) = extract_chapter(&html, index, &mut self.total_chars)?;
            self.next_index += 1;
            if !paragraphs.is_empty() {
                return Ok((
                    Some(Chapter { title, paragraphs }),
                    self.next_index < spine.len(),
                ));
            }
        }
        Ok((None, false))
    }
}

fn cover_item(opf: &roxmltree::Document<'_>) -> Option<(String, String)> {
    let legacy_id = opf
        .descendants()
        .find(|node| node.tag_name().name() == "meta" && node.attribute("name") == Some("cover"))
        .and_then(|node| node.attribute("content"));
    let items = || {
        opf.descendants()
            .filter(|node| node.tag_name().name() == "item")
    };
    let item = items()
        .find(|node| {
            node.attribute("properties").is_some_and(|properties| {
                properties
                    .split_whitespace()
                    .any(|value| value == "cover-image")
            })
        })
        .or_else(|| {
            items().find(|node| legacy_id.is_some() && node.attribute("id") == legacy_id)
        })?;
    let mime = item.attribute("media-type")?;
    if !matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    ) {
        return None;
    }
    Some((
        item.attribute("href")?.split('#').next()?.to_string(),
        mime.to_string(),
    ))
}

/// Collects the linear, readable spine hrefs, capped at [`MAX_CHAPTERS`].
fn spine_hrefs(opf_doc: &roxmltree::Document<'_>) -> Vec<String> {
    let mut manifest: HashMap<&str, (&str, &str)> = HashMap::new();
    for item in opf_doc
        .descendants()
        .filter(|node| node.tag_name().name() == "item")
    {
        let (Some(id), Some(href)) = (item.attribute("id"), item.attribute("href")) else {
            continue;
        };
        manifest.insert(id, (href, item.attribute("media-type").unwrap_or_default()));
    }

    let mut hrefs = Vec::new();
    for itemref in opf_doc
        .descendants()
        .filter(|node| node.tag_name().name() == "itemref")
    {
        if itemref.attribute("linear") == Some("no") {
            continue;
        }
        let Some(idref) = itemref.attribute("idref") else {
            continue;
        };
        let Some((href, media_type)) = manifest.get(idref) else {
            continue;
        };
        if !is_readable_media_type(media_type) {
            continue;
        }
        hrefs.push(href.split('#').next().unwrap_or(href).to_string());
        if hrefs.len() >= MAX_CHAPTERS {
            break;
        }
    }
    hrefs
}

const BLOCK_TAGS: &[&str] = &[
    "p",
    "div",
    "section",
    "article",
    "main",
    "header",
    "footer",
    "aside",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hgroup",
    "ul",
    "ol",
    "li",
    "dl",
    "dt",
    "dd",
    "blockquote",
    "pre",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "td",
    "th",
    "caption",
    "figure",
    "figcaption",
    "address",
    "details",
    "summary",
    "fieldset",
    "legend",
    "hr",
    "br",
];

/// Containers whose content is never part of the readable chapter text.
///
/// `nav` is skipped in both paths; `head` and `svg` carry metadata; `rt` and
/// `rp` are ruby pronunciation hints that would duplicate the base text.
const SKIP_TAGS: &[&str] = &[
    "script", "style", "svg", "head", "nav", "noscript", "template", "rt", "rp",
];

/// Heading elements used for chapter titles, most preferred first.
const HEADING_TAGS: &[&str] = &["h1", "h2", "h3", "h4", "h5", "h6"];

/// Deepest element nesting handed to roxmltree, whose tokenizer recurses per
/// element. Measured on a 2 MiB stack (Tokio's blocking threads), roxmltree
/// 0.21.1 overflows at about 135 levels in debug builds and between 2,500 and
/// 5,000 in release. Real XHTML stays far below 64; deeper chapters use the
/// iterative markup scanner.
const MAX_XML_DEPTH: usize = 64;

fn read_chapter_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<Vec<u8>, AppError> {
    // Some archives store a different letter case than the package declares.
    let entry_name = if archive.by_name(name).is_ok() {
        name.to_string()
    } else {
        archive
            .file_names()
            .filter_map(Result::ok)
            .find(|candidate| candidate.eq_ignore_ascii_case(name))
            .map_or_else(|| name.to_string(), std::borrow::Cow::into_owned)
    };
    let mut entry = archive.by_name(&entry_name).map_err(|error| {
        AppError::Document(format!("EPUB is missing the spine entry {name}: {error}"))
    })?;
    let mut bytes = Vec::new();
    entry
        .by_ref()
        .take(MAX_EPUB_ENTRY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(AppError::from)?;
    if bytes.len() as u64 > MAX_EPUB_ENTRY_BYTES {
        return Err(AppError::Document(format!(
            "EPUB chapter {name} is larger than the supported limit"
        )));
    }
    Ok(bytes)
}

fn read_zip_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    name: &str,
) -> Result<Vec<u8>, AppError> {
    let mut entry = archive.by_name(name).map_err(|error| {
        AppError::Document(format!(
            "EPUB is missing the required entry {name}: {error}"
        ))
    })?;
    if entry.size() > MAX_EPUB_XML_BYTES {
        return Err(AppError::Document(format!(
            "EPUB entry {name} is larger than the supported limit"
        )));
    }
    let capacity = usize::try_from(entry.size()).unwrap_or(0);
    let mut bytes = Vec::with_capacity(capacity);
    entry.read_to_end(&mut bytes).map_err(AppError::from)?;
    Ok(bytes)
}

fn decode_xml(bytes: &[u8]) -> Result<String, AppError> {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return decode_utf16(rest, u16::from_le_bytes);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        return decode_utf16(rest, u16::from_be_bytes);
    }
    String::from_utf8(bytes.to_vec())
        .map_err(|error| AppError::Document(format!("EPUB XML is not UTF-8: {error}")))
}

fn decode_utf16(bytes: &[u8], decode: fn([u8; 2]) -> u16) -> Result<String, AppError> {
    if !bytes.len().is_multiple_of(2) {
        return Err(AppError::Document(
            "EPUB XML has an incomplete UTF-16 sequence".to_string(),
        ));
    }
    let units: Vec<u16> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| decode(*pair))
        .collect();
    String::from_utf16(&units)
        .map_err(|error| AppError::Document(format!("EPUB XML is not valid UTF-16: {error}")))
}

/// Decodes chapter bytes, honoring a BOM or a declared legacy encoding.
///
/// EPUB requires UTF-8/UTF-16, but older books often ship Windows-1252 or
/// ISO-8859-1 chapters. Those kept as replacement characters before.
fn decode_chapter(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(rest).into_owned();
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE])
        && let Ok(text) = decode_utf16(rest, u16::from_le_bytes)
    {
        return text;
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF])
        && let Ok(text) = decode_utf16(rest, u16::from_be_bytes)
    {
        return text;
    }
    match String::from_utf8(bytes.to_vec()) {
        Ok(text) => text,
        Err(_) => decode_legacy_text(bytes),
    }
}

fn decode_legacy_text(bytes: &[u8]) -> String {
    if declared_encoding(bytes).is_some_and(|encoding| {
        matches!(
            encoding.as_str(),
            "iso-8859-1" | "iso8859-1" | "latin1" | "latin-1" | "l1"
        )
    }) {
        return bytes.iter().map(|&byte| char::from(byte)).collect();
    }
    bytes.iter().map(|&byte| windows_1252_char(byte)).collect()
}

/// Finds the XML `encoding` or HTML `charset` declaration in a byte sample.
fn declared_encoding(bytes: &[u8]) -> Option<String> {
    let sample = &bytes[..bytes.len().min(1024)];
    let text = String::from_utf8_lossy(sample).to_ascii_lowercase();
    for key in ["encoding", "charset"] {
        let mut rest = text.as_str();
        while let Some(position) = rest.find(key) {
            let after = &rest[position + key.len()..];
            rest = after;
            let trimmed = after.trim_start();
            let Some(after_equals) = trimmed.strip_prefix('=') else {
                continue;
            };
            let value = after_equals.trim_start();
            let Some(quote) = value
                .chars()
                .next()
                .filter(|quote| *quote == '"' || *quote == '\'')
            else {
                continue;
            };
            let value = &value[quote.len_utf8()..];
            if let Some(end) = value.find(quote) {
                let encoding = value[..end].trim();
                if !encoding.is_empty() {
                    return Some(encoding.to_string());
                }
            }
        }
    }
    None
}

const CP1252_HIGH: [char; 32] = [
    '\u{20AC}', '\u{0081}', '\u{201A}', '\u{0192}', '\u{201E}', '\u{2026}', '\u{2020}', '\u{2021}',
    '\u{02C6}', '\u{2030}', '\u{0160}', '\u{2039}', '\u{0152}', '\u{008D}', '\u{017D}', '\u{008F}',
    '\u{0090}', '\u{2018}', '\u{2019}', '\u{201C}', '\u{201D}', '\u{2022}', '\u{2013}', '\u{2014}',
    '\u{02DC}', '\u{2122}', '\u{0161}', '\u{203A}', '\u{0153}', '\u{009D}', '\u{017E}', '\u{0178}',
];

fn windows_1252_char(byte: u8) -> char {
    if (0x80..=0x9F).contains(&byte) {
        CP1252_HIGH[usize::from(byte - 0x80)]
    } else {
        char::from(byte)
    }
}

fn first_text(document: &roxmltree::Document<'_>, name: &str) -> Option<String> {
    document
        .descendants()
        .find(|node| node.is_element() && node.tag_name().name() == name)
        .and_then(element_text)
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty())
}

fn element_text(node: Node<'_, '_>) -> Option<String> {
    let text: String = node
        .descendants()
        .filter(Node::is_text)
        .filter_map(|child| child.text())
        .collect();
    if text.is_empty() { None } else { Some(text) }
}

fn is_readable_media_type(media_type: &str) -> bool {
    let media_type = media_type.to_ascii_lowercase();
    media_type.is_empty()
        || media_type.contains("xhtml")
        || media_type.contains("html")
        || media_type.contains("xml")
}

fn resolve_zip_path(base: &str, href: &str) -> Result<String, AppError> {
    let decoded = percent_decode(href);
    let decoded = decoded.replace('\\', "/");
    if decoded.starts_with('/') {
        return Err(AppError::Document(format!(
            "EPUB references an absolute path: {href}"
        )));
    }

    let mut segments: Vec<&str> = Vec::new();
    for segment in base.split('/').chain(decoded.split('/')) {
        match segment {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(AppError::Document(format!(
                        "EPUB references a path outside the archive: {href}"
                    )));
                }
            }
            value => segments.push(value),
        }
    }

    if segments.is_empty() {
        return Err(AppError::Document(
            "EPUB spine references an empty path".to_string(),
        ));
    }
    Ok(segments.join("/"))
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = hex_value(bytes[index + 1]);
            let low = hex_value(bytes[index + 2]);
            if let (Some(high), Some(low)) = (high, low) {
                decoded.push(high * 16 + low);
                index += 3;
                continue;
            }
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

const fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn extract_chapter(
    html: &str,
    index: usize,
    total_chars: &mut usize,
) -> Result<(String, Vec<String>), AppError> {
    // roxmltree's tokenizer recurses once per open element with no depth limit
    // of its own, so hostile nesting would overflow the stack before parsing
    // fails. Entity declarations are excluded too: each expansion level can
    // stack another full nesting depth. Such chapters go to the iterative
    // markup scanner instead.
    //
    // Named HTML entities such as `&nbsp;` and `&mdash;` are not XML built-ins,
    // though XHTML chapters use them constantly. Expanding them first keeps
    // those chapters on the structured XML path instead of the fallback.
    if !html.contains("<!ENTITY") && !exceeds_xml_depth(html, MAX_XML_DEPTH) {
        let expanded = expand_html_entities(html);
        if let Ok(document) = roxmltree::Document::parse(&expanded) {
            return extract_from_xml(&document, index, total_chars);
        }
    }
    extract_from_markup(html, index, total_chars)
}

/// Reports whether `text` may nest elements deeper than `limit`.
///
/// This is a conservative upper bound of roxmltree's recursion depth for a
/// document without entity declarations: comments, CDATA, and processing
/// instructions are skipped like the parser skips them, declarations are
/// scanned through, and any unrecognized `<` counts as an open element.
fn exceeds_xml_depth(text: &str, limit: usize) -> bool {
    let mut depth = 0_usize;
    let mut position = 0;
    while let Some(offset) = text[position..].find('<') {
        position += offset;
        let rest = &text[position..];
        let skip_to = |terminator: &str| rest.find(terminator).map(|end| end + terminator.len());
        let advance = if rest.starts_with("<!--") {
            skip_to("-->")
        } else if rest.starts_with("<![CDATA[") {
            skip_to("]]>")
        } else if rest.starts_with("<?") {
            skip_to("?>")
        } else if rest.starts_with("</") {
            depth = depth.saturating_sub(1);
            Some(2)
        } else if rest.starts_with("<!") {
            Some(2)
        } else {
            let (end, self_closing) = start_tag_end(rest);
            if !self_closing {
                depth += 1;
                if depth > limit {
                    return true;
                }
            }
            end
        };
        let Some(advance) = advance else {
            return false;
        };
        position += advance;
    }
    false
}

/// Finds the end of a start tag at the beginning of `tag`, honoring quoted
/// attribute values. Returns the byte length up to and including `>` (or
/// `None` when the tag never closes) and whether the tag is self-closing.
fn start_tag_end(tag: &str) -> (Option<usize>, bool) {
    let mut quote = None;
    let mut previous = 0_u8;
    for (index, byte) in tag.bytes().enumerate().skip(1) {
        match quote {
            Some(open) if byte == open => quote = None,
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'>' => return (Some(index + 1), previous == b'/'),
            _ => {}
        }
        previous = byte;
    }
    (None, false)
}

fn extract_from_xml(
    document: &roxmltree::Document<'_>,
    index: usize,
    total_chars: &mut usize,
) -> Result<(String, Vec<String>), AppError> {
    let root = document
        .descendants()
        .find(|node| node.tag_name().name() == "body")
        .unwrap_or_else(|| document.root_element());
    let (title, skip) = chapter_title(document, root, index);
    let mut paragraphs = Vec::new();
    let mut current = String::new();
    collect_paragraphs(root, skip, &mut current, &mut paragraphs, total_chars)?;
    flush_paragraph(&mut current, &mut paragraphs);
    Ok((title, paragraphs))
}

/// One step of the paragraph walk: visit a node, or close a block element
/// after its children.
enum Step<'a, 'input> {
    Visit(Node<'a, 'input>),
    LeaveBlock,
}

/// Walks the tree in document order with an explicit stack, so nesting depth
/// never grows the call stack.
fn collect_paragraphs(
    root: Node<'_, '_>,
    skip: Option<roxmltree::NodeId>,
    current: &mut String,
    paragraphs: &mut Vec<String>,
    total_chars: &mut usize,
) -> Result<(), AppError> {
    let mut stack = vec![Step::Visit(root)];
    while let Some(step) = stack.pop() {
        let node = match step {
            Step::LeaveBlock => {
                flush_paragraph(current, paragraphs);
                continue;
            }
            Step::Visit(node) => node,
        };
        if Some(node.id()) == skip {
            continue;
        }
        if node.is_text() {
            if let Some(text) = node.text() {
                push_text(current, text, total_chars)?;
            }
            continue;
        }
        if !node.is_element() {
            continue;
        }
        let name = node.tag_name().name();
        if SKIP_TAGS.contains(&name) {
            continue;
        }
        if BLOCK_TAGS.contains(&name) {
            flush_paragraph(current, paragraphs);
            stack.push(Step::LeaveBlock);
        }
        stack.extend(node.children().rev().map(Step::Visit));
    }
    Ok(())
}

fn chapter_title(
    document: &roxmltree::Document<'_>,
    root: Node<'_, '_>,
    index: usize,
) -> (String, Option<roxmltree::NodeId>) {
    let heading = |levels: &[&str]| {
        root.descendants().find(|node| {
            node.is_element()
                && levels.contains(&node.tag_name().name())
                && !inside_skipped(*node)
                && !node_text(*node).is_empty()
        })
    };
    let heading = heading(&HEADING_TAGS[..3]).or_else(|| heading(HEADING_TAGS));
    let skip = heading.map(|node| node.id());
    let title = heading
        .map(node_text)
        .or_else(|| {
            document
                .descendants()
                .find(|node| node.is_element() && node.tag_name().name() == "title")
                .map(node_text)
        })
        .unwrap_or_default();
    let title = if title.is_empty() {
        format!("Chapter {}", index + 1)
    } else {
        title
    };
    (title, skip)
}

/// Whether an element sits inside a skipped container such as `nav` or `svg`.
fn inside_skipped(node: Node<'_, '_>) -> bool {
    node.ancestors()
        .skip(1)
        .any(|ancestor| ancestor.is_element() && SKIP_TAGS.contains(&ancestor.tag_name().name()))
}

fn node_text(node: Node<'_, '_>) -> String {
    let text: String = node
        .descendants()
        .filter(Node::is_text)
        .filter_map(|child| child.text())
        .collect();
    collapse_whitespace(&text)
}

fn push_text(current: &mut String, text: &str, total_chars: &mut usize) -> Result<(), AppError> {
    *total_chars = total_chars.saturating_add(text.chars().count());
    if *total_chars > MAX_TOTAL_TEXT_CHARS {
        return Err(AppError::Document(
            "the document contains more text than the reader supports".to_string(),
        ));
    }
    current.push_str(text);
    Ok(())
}

fn flush_paragraph(current: &mut String, paragraphs: &mut Vec<String>) {
    let text = collapse_whitespace(current);
    current.clear();
    if !text.is_empty() {
        paragraphs.push(text);
    }
}

/// One recognized piece of markup starting at `<`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TagKind {
    Open,
    SelfClosing,
    Close,
    Comment,
    CData,
    Processing,
    Declaration,
}

/// A tag parsed from markup, with the offset just past it.
struct Tag<'a> {
    kind: TagKind,
    /// ASCII-lowercased element name; empty for comments, CDATA and declarations.
    name: &'a str,
    /// Byte offset just past the tag (or terminator).
    end: usize,
}

/// Parses markup beginning at `start`; `None` means `<` is ordinary text.
fn parse_tag<'a>(html: &str, lower: &'a str, start: usize) -> Option<Tag<'a>> {
    let tail = html.get(start..)?;
    if !tail.starts_with('<') {
        return None;
    }
    if tail.starts_with("<!--") {
        let end = tail
            .find("-->")
            .map_or(html.len(), |offset| start + offset + 3);
        return Some(Tag {
            kind: TagKind::Comment,
            name: "",
            end,
        });
    }
    if tail.starts_with("<![CDATA[") {
        let end = tail
            .find("]]>")
            .map_or(html.len(), |offset| start + offset + 3);
        return Some(Tag {
            kind: TagKind::CData,
            name: "",
            end,
        });
    }
    if tail.starts_with("<?") {
        let end = tail
            .find("?>")
            .map_or(html.len(), |offset| start + offset + 2);
        return Some(Tag {
            kind: TagKind::Processing,
            name: "",
            end,
        });
    }
    if tail.starts_with("<!") {
        let end = declaration_end(html, start)?;
        return Some(Tag {
            kind: TagKind::Declaration,
            name: "",
            end,
        });
    }
    let closing = tail.starts_with("</");
    let name_start = if closing {
        let mut index = start + 2;
        while index < html.len() && html.as_bytes()[index].is_ascii_whitespace() {
            index += 1;
        }
        index
    } else {
        start + 1
    };
    let first = *html.as_bytes().get(name_start)?;
    if !(first.is_ascii_alphabetic() || first == b'_' || first == b':') {
        return None;
    }
    let mut name_end = name_start;
    while name_end < html.len() {
        let byte = html.as_bytes()[name_end];
        if byte.is_ascii_whitespace() || byte == b'>' || byte == b'/' {
            break;
        }
        name_end += 1;
    }
    if name_end == name_start {
        return None;
    }
    let (end, self_closing) = start_tag_end(&html[start..]);
    let end = start + end?;
    let name = &lower[name_start..name_end];
    let kind = if closing {
        TagKind::Close
    } else if self_closing {
        TagKind::SelfClosing
    } else {
        TagKind::Open
    };
    Some(Tag { kind, name, end })
}

/// Finds the end of a `<!...>` declaration, including an internal subset.
fn declaration_end(html: &str, start: usize) -> Option<usize> {
    let mut quote = None;
    let mut depth = 0_usize;
    let mut index = start + 2;
    let bytes = html.as_bytes();
    while index < bytes.len() {
        let byte = bytes[index];
        match quote {
            Some(open) if byte == open => quote = None,
            None if byte == b'"' || byte == b'\'' => quote = Some(byte),
            None if byte == b'[' => depth += 1,
            None if byte == b']' => depth = depth.saturating_sub(1),
            None if byte == b'>' && depth == 0 => return Some(index + 1),
            _ => {}
        }
        index += 1;
    }
    None
}

fn heading_level(name: &str) -> Option<u8> {
    match name {
        "h1" => Some(1),
        "h2" => Some(2),
        "h3" => Some(3),
        "h4" => Some(4),
        "h5" => Some(5),
        "h6" => Some(6),
        _ => None,
    }
}

fn is_block_tag(name: &str) -> bool {
    BLOCK_TAGS.contains(&name)
}

fn is_skip_tag(name: &str) -> bool {
    SKIP_TAGS.contains(&name)
}

/// Returns the offset just past the closing tag of the element starting after
/// `from`, skipping nested elements with the same name.
fn skip_element_end(html: &str, lower: &str, name: &str, from: usize) -> usize {
    let mut depth = 1_usize;
    let mut position = from;
    while position < html.len() {
        let Some(offset) = html[position..].find('<') else {
            return html.len();
        };
        let start = position + offset;
        let Some(tag) = parse_tag(html, lower, start) else {
            position = start + 1;
            continue;
        };
        let end = tag.end.max(start + 1);
        if tag.name == name {
            match tag.kind {
                TagKind::Open => depth += 1,
                TagKind::Close => {
                    depth -= 1;
                    if depth == 0 {
                        return end;
                    }
                }
                _ => {}
            }
        }
        position = end;
    }
    html.len()
}

/// Finds the matching closing tag for an element; returns `(start, end)`.
fn find_close_for(html: &str, lower: &str, name: &str, from: usize) -> Option<(usize, usize)> {
    let mut depth = 1_usize;
    let mut position = from;
    while position < html.len() {
        let offset = html[position..].find('<')?;
        let start = position + offset;
        let Some(tag) = parse_tag(html, lower, start) else {
            position = start + 1;
            continue;
        };
        let end = tag.end.max(start + 1);
        if tag.name == name {
            match tag.kind {
                TagKind::Open => depth += 1,
                TagKind::Close => {
                    depth -= 1;
                    if depth == 0 {
                        return Some((start, end));
                    }
                }
                _ => {}
            }
        }
        position = end;
    }
    None
}

/// Finds the first element named `name`, with its inner range and full range.
fn find_element(html: &str, lower: &str, name: &str) -> Option<(usize, usize, usize, usize)> {
    let mut position = 0;
    while position < html.len() {
        let offset = html[position..].find('<')?;
        let start = position + offset;
        let Some(tag) = parse_tag(html, lower, start) else {
            position = start + 1;
            continue;
        };
        if tag.name == name {
            match tag.kind {
                TagKind::SelfClosing => return Some((start, tag.end, tag.end, tag.end)),
                TagKind::Open => {
                    let (close_start, end) = find_close_for(html, lower, name, tag.end)
                        .unwrap_or((html.len(), html.len()));
                    return Some((start, tag.end, close_start, end));
                }
                _ => {}
            }
        }
        position = tag.end.max(start + 1);
    }
    None
}

/// Renders a markup fragment as collapsed plain text, dropping tags.
fn plain_markup_text(fragment: &str) -> String {
    let lower = fragment.to_ascii_lowercase();
    let mut text = String::new();
    let mut position = 0;
    while position < fragment.len() {
        let Some(offset) = fragment[position..].find('<') else {
            text.push_str(&decode_entities(&fragment[position..]));
            break;
        };
        let start = position + offset;
        if start > position {
            text.push_str(&decode_entities(&fragment[position..start]));
        }
        let Some(tag) = parse_tag(fragment, &lower, start) else {
            text.push('<');
            position = start + 1;
            continue;
        };
        if tag.kind == TagKind::Open && is_skip_tag(tag.name) {
            position = skip_element_end(fragment, &lower, tag.name, tag.end);
        } else {
            position = tag.end.max(start + 1);
        }
    }
    collapse_whitespace(&text)
}

/// Picks the chapter title and the heading range it was read from.
fn find_markup_title(html: &str, lower: &str) -> (String, Option<(usize, usize)>) {
    let mut low_priority: Option<(String, usize, usize)> = None;
    let mut position = 0;
    while position < html.len() {
        let Some(offset) = html[position..].find('<') else {
            break;
        };
        let start = position + offset;
        let Some(tag) = parse_tag(html, lower, start) else {
            position = start + 1;
            continue;
        };
        if tag.kind == TagKind::Open && is_skip_tag(tag.name) {
            position = skip_element_end(html, lower, tag.name, tag.end);
            continue;
        }
        if tag.kind == TagKind::Open
            && let Some(level) = heading_level(tag.name)
        {
            if let Some((close_start, end)) = find_close_for(html, lower, tag.name, tag.end) {
                let text = plain_markup_text(&html[tag.end..close_start]);
                if !text.is_empty() {
                    if level <= 3 {
                        return (text, Some((start, end)));
                    }
                    if low_priority.is_none() {
                        low_priority = Some((text, start, end));
                    }
                }
                position = end;
            } else {
                position = tag.end;
            }
            continue;
        }
        position = tag.end.max(start + 1);
    }
    if let Some((text, start, end)) = low_priority {
        return (text, Some((start, end)));
    }
    if let Some((start, open_end, close_start, end)) = find_element(html, lower, "title") {
        let text = plain_markup_text(&html[open_end..close_start]);
        if !text.is_empty() {
            return (text, Some((start, end)));
        }
    }
    (String::new(), None)
}

fn extract_from_markup(
    html: &str,
    index: usize,
    total_chars: &mut usize,
) -> Result<(String, Vec<String>), AppError> {
    // ASCII lowercasing keeps every byte offset, so `lower` indexes like `html`.
    // It is computed once; per-tag lowercasing made hostile input quadratic.
    let lower = html.to_ascii_lowercase();
    let (title, heading) = find_markup_title(html, &lower);
    let title = if title.is_empty() {
        format!("Chapter {}", index + 1)
    } else {
        title
    };
    let mut paragraphs = Vec::new();
    let mut current = String::new();
    let mut position = 0;

    while position < html.len() {
        let Some(offset) = html[position..].find('<') else {
            push_text(
                &mut current,
                &decode_entities(&html[position..]),
                total_chars,
            )?;
            break;
        };
        let start = position + offset;
        if start > position {
            push_text(
                &mut current,
                &decode_entities(&html[position..start]),
                total_chars,
            )?;
        }
        if let Some((heading_start, heading_end)) = heading
            && start == heading_start
        {
            position = heading_end;
            continue;
        }
        let Some(tag) = parse_tag(html, &lower, start) else {
            push_text(&mut current, "<", total_chars)?;
            position = start + 1;
            continue;
        };
        match tag.kind {
            TagKind::CData => {
                let content_start = (start + "<![CDATA[".len()).min(html.len());
                if let Some(close) = html[content_start..].find("]]>") {
                    push_text(
                        &mut current,
                        &html[content_start..content_start + close],
                        total_chars,
                    )?;
                    position = content_start + close + 3;
                } else {
                    push_text(&mut current, &html[content_start..], total_chars)?;
                    break;
                }
            }
            TagKind::Open | TagKind::SelfClosing if is_skip_tag(tag.name) => {
                position = if tag.kind == TagKind::Open {
                    skip_element_end(html, &lower, tag.name, tag.end)
                } else {
                    tag.end
                };
            }
            TagKind::Open | TagKind::SelfClosing | TagKind::Close if is_block_tag(tag.name) => {
                flush_paragraph(&mut current, &mut paragraphs);
                position = tag.end;
            }
            _ => {
                position = tag.end.max(start + 1);
            }
        }
    }

    flush_paragraph(&mut current, &mut paragraphs);
    Ok((title, paragraphs))
}

fn decode_entities(value: &str) -> String {
    let mut decoded = String::with_capacity(value.len());
    let mut rest = value;
    while let Some(index) = rest.find('&') {
        decoded.push_str(&rest[..index]);
        let tail = &rest[index..];
        let Some(end) = tail.find(';') else {
            decoded.push_str(tail);
            return decoded;
        };
        let entity = &tail[1..end];
        let replacement = decode_named_entity(entity).or_else(|| {
            entity
                .strip_prefix('#')
                .and_then(|number| {
                    number
                        .strip_prefix('x')
                        .or_else(|| number.strip_prefix('X'))
                        .map_or_else(
                            || number.parse().ok(),
                            |hex| u32::from_str_radix(hex, 16).ok(),
                        )
                })
                .and_then(char::from_u32)
        });
        if let Some(character) = replacement {
            decoded.push(character);
            rest = &tail[end + 1..];
        } else {
            decoded.push('&');
            rest = &tail[1..];
        }
    }
    decoded.push_str(rest);
    decoded
}

/// Decodes the common named HTML entities used in book text.
#[allow(clippy::too_many_lines)]
fn decode_named_entity(entity: &str) -> Option<char> {
    Some(match entity {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" | "ensp" | "emsp" | "thinsp" | "hairsp" | "puncsp" => ' ',
        "zwnj" => '\u{200C}',
        "zwj" => '\u{200D}',
        "ndash" => '\u{2013}',
        "mdash" => '\u{2014}',
        "horbar" => '\u{2015}',
        "hellip" => '\u{2026}',
        "lsquo" => '\u{2018}',
        "rsquo" => '\u{2019}',
        "sbquo" => '\u{201A}',
        "ldquo" => '\u{201C}',
        "rdquo" => '\u{201D}',
        "bdquo" => '\u{201E}',
        "dagger" => '\u{2020}',
        "Dagger" => '\u{2021}',
        "bull" | "bullet" => '\u{2022}',
        "middot" => '\u{00B7}',
        "copy" => '\u{00A9}',
        "reg" => '\u{00AE}',
        "trade" => '\u{2122}',
        "deg" => '\u{00B0}',
        "plusmn" => '\u{00B1}',
        "times" => '\u{00D7}',
        "divide" => '\u{00F7}',
        "frac12" => '\u{00BD}',
        "frac14" => '\u{00BC}',
        "frac34" => '\u{00BE}',
        "sup1" => '\u{00B9}',
        "sup2" => '\u{00B2}',
        "sup3" => '\u{00B3}',
        "micro" => '\u{00B5}',
        "para" => '\u{00B6}',
        "sect" => '\u{00A7}',
        "laquo" => '\u{00AB}',
        "raquo" => '\u{00BB}',
        "lsaquo" => '\u{2039}',
        "rsaquo" => '\u{203A}',
        "shy" => '\u{00AD}',
        "euro" => '\u{20AC}',
        "pound" => '\u{00A3}',
        "yen" => '\u{00A5}',
        "cent" => '\u{00A2}',
        "curren" => '\u{00A4}',
        "iexcl" => '\u{00A1}',
        "iquest" => '\u{00BF}',
        "szlig" => '\u{00DF}',
        "aelig" => '\u{00E6}',
        "AElig" => '\u{00C6}',
        "oelig" => '\u{0153}',
        "OElig" => '\u{0152}',
        "oslash" => '\u{00F8}',
        "Oslash" => '\u{00D8}',
        "aring" => '\u{00E5}',
        "Aring" => '\u{00C5}',
        "ccedil" => '\u{00E7}',
        "Ccedil" => '\u{00C7}',
        "ntilde" => '\u{00F1}',
        "Ntilde" => '\u{00D1}',
        "aacute" => '\u{00E1}',
        "Aacute" => '\u{00C1}',
        "agrave" => '\u{00E0}',
        "Agrave" => '\u{00C0}',
        "acirc" => '\u{00E2}',
        "Acirc" => '\u{00C2}',
        "atilde" => '\u{00E3}',
        "Atilde" => '\u{00C3}',
        "auml" => '\u{00E4}',
        "Auml" => '\u{00C4}',
        "eacute" => '\u{00E9}',
        "Eacute" => '\u{00C9}',
        "egrave" => '\u{00E8}',
        "Egrave" => '\u{00C8}',
        "ecirc" => '\u{00EA}',
        "Ecirc" => '\u{00CA}',
        "euml" => '\u{00EB}',
        "Euml" => '\u{00CB}',
        "iacute" => '\u{00ED}',
        "Iacute" => '\u{00CD}',
        "igrave" => '\u{00EC}',
        "Igrave" => '\u{00CC}',
        "icirc" => '\u{00EE}',
        "Icirc" => '\u{00CE}',
        "iuml" => '\u{00EF}',
        "Iuml" => '\u{00CF}',
        "oacute" => '\u{00F3}',
        "Oacute" => '\u{00D3}',
        "ograve" => '\u{00F2}',
        "Ograve" => '\u{00D2}',
        "ocirc" => '\u{00F4}',
        "Ocirc" => '\u{00D4}',
        "otilde" => '\u{00F5}',
        "Otilde" => '\u{00D5}',
        "ouml" => '\u{00F6}',
        "Ouml" => '\u{00D6}',
        "uacute" => '\u{00FA}',
        "Uacute" => '\u{00DA}',
        "ugrave" => '\u{00F9}',
        "Ugrave" => '\u{00D9}',
        "ucirc" => '\u{00FB}',
        "Ucirc" => '\u{00DB}',
        "uuml" => '\u{00FC}',
        "Uuml" => '\u{00DC}',
        "yacute" => '\u{00FD}',
        "Yacute" => '\u{00DD}',
        "yuml" => '\u{00FF}',
        _ => return None,
    })
}

/// Replaces named HTML entities outside comments and CDATA so roxmltree, which
/// only knows the five XML built-ins, can parse real XHTML chapters.
fn expand_html_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    let mut expanded = String::with_capacity(text.len());
    let mut position = 0;
    while position < text.len() {
        let Some(offset) = text[position..].find(['<', '&']) else {
            expanded.push_str(&text[position..]);
            break;
        };
        let start = position + offset;
        expanded.push_str(&text[position..start]);
        if text.as_bytes()[start] == b'<' {
            let tail = &text[start..];
            let terminator = if tail.starts_with("<!--") {
                Some("-->")
            } else if tail.starts_with("<![CDATA[") {
                Some("]]>")
            } else if tail.starts_with("<?") {
                Some("?>")
            } else {
                None
            };
            if let Some(terminator) = terminator
                && let Some(end) = tail.find(terminator)
            {
                let end = start + end + terminator.len();
                expanded.push_str(&text[start..end]);
                position = end;
                continue;
            }
            expanded.push('<');
            position = start + 1;
            continue;
        }
        let tail = &text[start + 1..];
        let mut replaced = false;
        if let Some(end) = tail.find(';').filter(|end| *end <= 32) {
            let entity = &tail[..end];
            if entity.bytes().all(|byte| byte.is_ascii_alphanumeric())
                && !matches!(entity, "amp" | "lt" | "gt" | "quot" | "apos")
                && let Some(character) = decode_named_entity(entity)
            {
                expanded.push(character);
                position = start + 1 + end + 1;
                replaced = true;
            }
        }
        if !replaced {
            expanded.push('&');
            position = start + 1;
        }
    }
    expanded
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use zip::write::SimpleFileOptions;

    use super::*;
    use crate::test_support;

    fn write_epub(path: &Path) {
        test_support::write_epub(
            path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <manifest>
    <item id="one" href="chapter%20one.xhtml" media-type="application/xhtml+xml"/>
    <item id="two" href="chapter-two.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover" href="cover.jpg" media-type="image/jpeg"/>
  </manifest>
  <spine>
    <itemref idref="one"/>
    <itemref idref="cover"/>
    <itemref idref="two"/>
  </spine>
</package>"#,
                ),
                (
                    "OEBPS/chapter one.xhtml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <head><title>Ignored title</title><style>p { color: red; }</style></head>
  <body>
    <h1>First Chapter</h1>
    <p>Mr. Smith paid 3.14 for tea &amp; cake.</p>
    <p>Second paragraph.<script>alert("never")</script></p>
  </body>
</html>"#,
                ),
                (
                    "OEBPS/chapter-two.xhtml",
                    br#"<html xmlns="http://www.w3.org/1999/xhtml"><body>
<h2>Second Chapter</h2><div>One</div><div>Two</div>
</body></html>"#,
                ),
            ],
        );
    }

    #[test]
    fn extracts_epub_spine_text_and_skips_non_text_and_script_content() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("book.epub");
        write_epub(&path);
        let content = open_package(&path)
            .and_then(|mut package| package.read_chapters())
            .expect("content");
        assert_eq!(content.len(), 2);
        assert_eq!(content[0].title, "First Chapter");
        assert_eq!(
            content[0].paragraphs,
            vec!["Mr. Smith paid 3.14 for tea & cake.", "Second paragraph."]
        );
        assert_eq!(content[1].title, "Second Chapter");
        assert_eq!(content[1].paragraphs, vec!["One", "Two"]);
    }

    #[test]
    fn decodes_numeric_entities_and_keeps_unknown_ones() {
        assert_eq!(
            decode_entities("&#65;&#x42;&#X43; &#xZZ; &#1114112; &bogus; &amp;"),
            "ABC &#xZZ; &#1114112; &bogus; &"
        );
    }

    #[test]
    fn refuses_epub_paths_that_escape_the_archive() {
        let error = resolve_zip_path("OEBPS", "../../outside.xhtml").expect_err("escape");
        assert!(matches!(error, AppError::Document(message) if message.contains("outside")));
    }

    #[test]
    fn xml_extraction_keeps_paragraph_boundaries_inline_text_and_skips() {
        let html = r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>T</title></head><body>
<h2>Heading</h2>
<div>Lead <span>inline <em>deep</em></span> tail<p>Inner block</p>after inner</div>
<p>One<br/>Two</p>
<nav><p>Hidden nav</p></nav>
<ul><li>First <b>item</b></li><li>Second</li></ul>
<svg><text>vector</text></svg>
loose text <i>here</i>
<section><article><blockquote>Quoted <script>x()</script>words</blockquote></article></section>
</body></html>"#;
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(html, 3, &mut total).expect("chapter");
        assert_eq!(title, "Heading");
        assert_eq!(
            paragraphs,
            vec![
                "Lead inline deep tail",
                "Inner block",
                "after inner",
                "One",
                "Two",
                "First item",
                "Second",
                "loose text here",
                "Quoted words",
            ]
        );
    }

    #[test]
    fn xml_extraction_without_heading_uses_title_or_index() {
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(
            "<html><head><title> Named </title></head><body><p>Body</p></body></html>",
            0,
            &mut total,
        )
        .expect("chapter");
        assert_eq!(
            (title.as_str(), paragraphs),
            ("Named", vec!["Body".to_string()])
        );
        let (title, _) =
            extract_chapter("<root><p>Only</p></root>", 4, &mut total).expect("chapter");
        assert_eq!(title, "Chapter 5");
    }

    #[test]
    fn markup_extraction_handles_html_that_is_not_xml() {
        let html = "<!DOCTYPE html><HTML><Head><TITLE>Fallback &amp; Co</TITLE>\
<STYLE>p { x: 1 }</STYLE></Head><BODY><H1>Big <b>Title</b></H1>\
<P>First &lt;para&gt;<BR>Second<!-- hidden --> part\
<SCRIPT type=x>if (a < b) {}</SCRIPT><p>Third <i>it</i>\
<script>never</SCRIPT >Fourth</BODY></HTML>";
        assert!(roxmltree::Document::parse(html).is_err());
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(html, 0, &mut total).expect("chapter");
        // Titles lose inner tags, and head, style, nav, and the chosen heading
        // no longer leak into the paragraphs.
        assert_eq!(title, "Big Title");
        assert_eq!(
            paragraphs,
            vec!["First <para>", "Second part", "Third itFourth"]
        );
    }

    #[test]
    fn markup_title_falls_back_to_title_then_index() {
        let mut total = 0;
        let (title, paragraphs) =
            extract_chapter("<title>Only &amp; title</TITLE><p>x", 0, &mut total).expect("chapter");
        assert_eq!(title, "Only & title");
        assert_eq!(paragraphs, vec!["x"]);
        let (title, _) = extract_chapter("<h1></h1><p>Body", 0, &mut total).expect("chapter");
        assert_eq!(title, "Chapter 1");
        let (title, _) = extract_chapter("<p>no heading<br>", 1, &mut total).expect("chapter");
        assert_eq!(title, "Chapter 2");
    }

    #[test]
    fn xml_extraction_accepts_named_html_entities_and_keeps_heading_skip() {
        let html = r#"<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ignored</title></head><body>
<h2>Ch&nbsp;1 &mdash; Start</h2>
<p>It&rsquo;s &ldquo;fine&rdquo;&hellip;</p>
<p>Next&nbsp;line.</p>
</body></html>"#;
        assert!(roxmltree::Document::parse(html).is_err());
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(html, 0, &mut total).expect("chapter");
        assert_eq!(title, "Ch 1 \u{2014} Start");
        assert_eq!(
            paragraphs,
            vec!["It\u{2019}s \u{201C}fine\u{201D}\u{2026}", "Next line."]
        );
    }

    #[test]
    fn headings_skip_containers_and_fall_back_from_h1_h3_to_h4_h6() {
        let html = r"<html><body><nav><h1>Contents</h1></nav><h4>Real Title</h4><p>Body text.</p></body></html>";
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(html, 0, &mut total).expect("chapter");
        assert_eq!(title, "Real Title");
        assert_eq!(paragraphs, vec!["Body text."]);

        let html = r"<html><body><h4>Section</h4><h2>Chapter</h2><p>Body.</p></body></html>";
        let (title, paragraphs) = extract_chapter(html, 0, &mut total).expect("chapter");
        assert_eq!(title, "Chapter");
        assert_eq!(paragraphs, vec!["Section", "Body."]);
    }

    #[test]
    fn markup_scan_handles_skip_tags_bare_less_than_and_inline_text() {
        let html = "<html><body><nav><p>Menu</p></nav><svg><text>Vector</text></svg>\
<p>un<i>believ</i>able and x < y</p><dl><dt>Term</dt><dd>Definition</dd></dl>\
<table><tr><td>Cell</td></tr></table><p>Ruby <ruby>\u{6f22}<rt>kan</rt></ruby>\u{5b57}</p></body></html>";
        assert!(roxmltree::Document::parse(html).is_err());
        let mut total = 0;
        let (title, paragraphs) = extract_chapter(html, 0, &mut total).expect("chapter");
        assert_eq!(title, "Chapter 1");
        assert_eq!(
            paragraphs,
            vec![
                "unbelievable and x < y",
                "Term",
                "Definition",
                "Cell",
                "Ruby \u{6f22}\u{5b57}",
            ]
        );
    }

    #[test]
    fn decode_chapter_handles_boms_and_legacy_encodings() {
        let utf16: Vec<u8> = [0xFF_u8, 0xFE]
            .into_iter()
            .chain("<p>Hi</p>".encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        assert_eq!(decode_chapter(&utf16), "<p>Hi</p>");
        assert_eq!(
            decode_chapter(b"<p>It\x92s \x93fine\x94.</p>"),
            "<p>It\u{2019}s \u{201C}fine\u{201D}.</p>"
        );
        assert_eq!(
            decode_chapter(b"<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><p>caf\xe9</p>"),
            "<?xml version=\"1.0\" encoding=\"ISO-8859-1\"?><p>caf\u{00e9}</p>"
        );
        assert_eq!(decode_chapter(b"\xEF\xBB\xBF<p>x</p>"), "<p>x</p>");
    }

    #[test]
    fn named_entities_decode_and_expansion_preserves_markup_verbatim() {
        assert_eq!(
            decode_entities("&mdash;&ndash;&hellip;&lsquo;&rsquo;&ldquo;&rdquo;&eacute;&bogus;"),
            "\u{2014}\u{2013}\u{2026}\u{2018}\u{2019}\u{201C}\u{201D}\u{00e9}&bogus;"
        );
        let html = "<!-- &mdash; --><![CDATA[&mdash;]]><p title=\"&mdash;\">&amp;&nbsp;x</p>";
        assert_eq!(
            expand_html_entities(html),
            "<!-- &mdash; --><![CDATA[&mdash;]]><p title=\"\u{2014}\">&amp; x</p>"
        );
    }

    #[test]
    fn chapter_reader_accepts_declared_entities_and_case_mismatched_entries() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("book.epub");
        test_support::write_epub(
            &path,
            &[
                (
                    "OEBPS/content.opf",
                    br#"<package><metadata><title>Letters</title></metadata>
<manifest><item id="c" href="Chapter.XHTML" media-type="Application/XHTML+XML"/></manifest>
<spine><itemref idref="c"/></spine></package>"#,
                ),
                (
                    "OEBPS/chapter.xhtml",
                    br"<html><body><h1>Caf&eacute; &amp; Co</h1><p>One&mdash;two.</p></body></html>",
                ),
            ],
        );
        let chapters = open_package(&path)
            .and_then(|mut package| package.read_chapters())
            .expect("chapters");
        assert_eq!(chapters.len(), 1);
        assert_eq!(chapters[0].title, "Caf\u{00e9} & Co");
        assert_eq!(chapters[0].paragraphs, vec!["One\u{2014}two."]);
    }

    fn nested(depth: usize, inner: &str) -> String {
        format!(
            "<html><body>{}{inner}{}</body></html>",
            "<div>".repeat(depth),
            "</div>".repeat(depth)
        )
    }

    /// Runs `work` on a thread with the 2 MiB stack Tokio gives blocking tasks,
    /// which is where `read_book` and `import_book` parse chapters.
    fn on_blocking_sized_stack<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
        std::thread::Builder::new()
            .stack_size(2 * 1024 * 1024)
            .spawn(work)
            .expect("spawn")
            .join()
            .expect("the parser must not overflow the stack")
    }

    #[test]
    fn deeply_nested_markup_does_not_overflow_the_stack() {
        let (title, paragraphs) = on_blocking_sized_stack(|| {
            let html = nested(50_000, "<h1>Deep</h1><p>Bottom text</p>");
            let mut total = 0;
            extract_chapter(&html, 0, &mut total).expect("chapter")
        });
        assert_eq!(title, "Deep");
        assert_eq!(paragraphs, vec!["Bottom text"]);
    }

    #[test]
    fn nesting_up_to_the_limit_still_uses_the_xml_parser() {
        let html = nested(MAX_XML_DEPTH - 3, "<h1>Deep</h1><p>Bottom</p>");
        assert!(!exceeds_xml_depth(&html, MAX_XML_DEPTH));
        assert!(exceeds_xml_depth(&nested(MAX_XML_DEPTH, ""), MAX_XML_DEPTH));
        let mut total = 0;
        // The chosen heading is skipped as a paragraph in both paths.
        let (title, paragraphs) = extract_chapter(&html, 0, &mut total).expect("chapter");
        assert_eq!(
            (title.as_str(), paragraphs),
            ("Deep", vec!["Bottom".to_string()])
        );
    }

    #[test]
    fn the_depth_scan_ignores_comments_cdata_and_self_closing_tags() {
        let html = format!(
            "<?xml version=\"1.0\"?><r>{}<!-- {} --><![CDATA[{}]]><a title=\"x/>\"></a></r>",
            "<br/>".repeat(1000),
            "<a>".repeat(1000),
            "<a>".repeat(1000)
        );
        assert!(!exceeds_xml_depth(&html, 3));
        assert!(exceeds_xml_depth("<a><b><c><d>", 3));
        assert!(exceeds_xml_depth(
            "<!DOCTYPE r [<!ENTITY e \"<a><b><c><d></d></c></b></a>\">]><r/>",
            3
        ));
    }

    #[test]
    fn the_xml_parser_survives_the_deepest_accepted_chapter() {
        on_blocking_sized_stack(|| {
            // A little past the limit covers the body/html wrapper levels.
            let html = nested(MAX_XML_DEPTH + 8, "<p>x</p>");
            assert!(roxmltree::Document::parse(&html).is_ok());
        });
    }

    #[test]
    fn chapters_declaring_entities_skip_the_xml_parser() {
        let html = r#"<!DOCTYPE html [<!ENTITY e "<p>Expanded</p>">]><html><body><h1>T</h1>&e;</body></html>"#;
        let mut total = 0;
        let (title, paragraphs) =
            on_blocking_sized_stack(move || extract_chapter(html, 0, &mut total).expect("chapter"));
        assert_eq!(title, "T");
        assert_eq!(paragraphs, vec!["&e;"]);
    }

    #[test]
    fn many_script_and_style_tags_are_skipped_in_linear_time() {
        let html = format!(
            "<html><body><p>Start{}End</p></body>",
            "<script>a()</script><STYLE>b{}</STYLE>".repeat(20_000)
        );
        assert!(roxmltree::Document::parse(&html).is_err());
        let started = std::time::Instant::now();
        let mut total = 0;
        let (_, paragraphs) = extract_chapter(&html, 0, &mut total).expect("chapter");
        let elapsed = started.elapsed();
        // Removed inline containers do not add spacing the source never had.
        assert_eq!(paragraphs, vec!["StartEnd"]);
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "took {elapsed:?}"
        );
    }

    /// Writes a one-entry deflated zip whose headers claim the entry inflates to
    /// `declared_size` bytes while it really inflates to `actual_size` bytes.
    fn write_zip_with_lying_size(path: &Path, name: &str, actual_size: usize, declared_size: u32) {
        let mut bytes = std::io::Cursor::new(Vec::new());
        let mut archive = zip::ZipWriter::new(&mut bytes);
        let options =
            SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        archive.start_file(name, options).expect("start entry");
        archive
            .write_all(&vec![b' '; actual_size])
            .expect("write entry");
        archive.finish().expect("finish zip");
        let mut bytes = bytes.into_inner();

        // Uncompressed size: offset 22 in the local header, 24 in the central directory.
        let mut patched = 0;
        for (signature, offset) in [(b"PK\x03\x04", 22), (b"PK\x01\x02", 24)] {
            let start = bytes
                .windows(4)
                .position(|window| window == signature)
                .expect("zip header");
            bytes[start + offset..start + offset + 4].copy_from_slice(&declared_size.to_le_bytes());
            patched += 1;
        }
        assert_eq!(patched, 2);
        std::fs::write(path, bytes).expect("write zip");
    }

    /// `read_zip_entry` checks only the declared size; this pins that the `zip`
    /// crate stops reading once an entry inflates past that declaration, so a
    /// lying header cannot bypass `MAX_EPUB_XML_BYTES`.
    #[test]
    fn rejects_an_entry_that_inflates_past_its_declared_size() {
        let directory = tempfile::tempdir().expect("temp dir");
        let path = directory.path().join("bomb.epub");
        let actual = usize::try_from(MAX_EPUB_XML_BYTES).expect("limit fits usize") + 1024;
        write_zip_with_lying_size(&path, "META-INF/container.xml", actual, 64);

        let mut archive = ZipArchive::new(File::open(&path).expect("open")).expect("zip");
        let error = read_zip_entry(&mut archive, "META-INF/container.xml")
            .expect_err("an entry inflating past its declared size must be rejected");
        assert!(
            matches!(&error, AppError::Io(message) if message.contains("larger than its declared uncompressed size")),
            "unexpected error: {error:?}"
        );
    }

    mod properties {
        use proptest::prelude::*;

        use super::super::{decode_entities, decode_xml, percent_decode, resolve_zip_path};

        /// Path segments that exercise `.`/`..`/empty handling; no `%` or `\`,
        /// which decode and would make a second pass see different input.
        fn segment() -> impl Strategy<Value = String> {
            prop_oneof![
                Just(String::new()),
                Just(".".to_string()),
                Just("..".to_string()),
                "[a-zA-Z0-9 ._-]{1,8}",
            ]
        }

        fn relative_path() -> impl Strategy<Value = String> {
            prop::collection::vec(segment(), 0..8).prop_map(|segments| segments.join("/"))
        }

        proptest! {
            #![proptest_config(ProptestConfig::with_cases(256))]

            #[test]
            fn resolved_paths_never_escape_the_archive_root(
                base in relative_path(),
                href in relative_path(),
            ) {
                if let Ok(resolved) = resolve_zip_path(&base, &href) {
                    prop_assert!(!resolved.is_empty());
                    prop_assert!(!resolved.starts_with('/'));
                    for part in resolved.split('/') {
                        prop_assert!(!matches!(part, "" | "." | ".."), "{resolved}");
                    }
                }
            }

            #[test]
            fn resolving_a_resolved_path_is_idempotent(
                base in relative_path(),
                href in relative_path(),
            ) {
                if let Ok(resolved) = resolve_zip_path(&base, &href) {
                    prop_assert_eq!(resolve_zip_path("", &resolved).ok(), Some(resolved));
                }
            }

            #[test]
            fn percent_decoding_round_trips_encoded_ascii(text in "[ -~]{0,32}") {
                use std::fmt::Write as _;
                let encoded = text.bytes().fold(String::new(), |mut out, byte| {
                    let _ = write!(out, "%{byte:02X}");
                    out
                });
                prop_assert_eq!(percent_decode(&encoded), text.clone());
            }

            #[test]
            fn percent_decoding_leaves_text_without_escapes_unchanged(text in "[^%]{0,32}") {
                prop_assert_eq!(percent_decode(&text), text);
            }

            #[test]
            fn percent_decoding_never_panics(text in any::<String>()) {
                let _ = percent_decode(&text);
            }

            #[test]
            fn entity_decoding_never_panics(text in any::<String>()) {
                let _ = decode_entities(&text);
            }

            #[test]
            fn entity_decoding_leaves_text_without_ampersands_unchanged(text in "[^&]{0,64}") {
                prop_assert_eq!(decode_entities(&text), text);
            }

            #[test]
            fn xml_decoding_never_panics(bytes in prop::collection::vec(any::<u8>(), 0..64)) {
                let _ = decode_xml(&bytes);
            }

            #[test]
            fn xml_decoding_round_trips_utf8(text in any::<String>()) {
                prop_assert_eq!(decode_xml(text.as_bytes()).ok(), Some(text));
            }
        }
    }
}
