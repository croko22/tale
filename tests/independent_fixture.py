"""Generate the independent verifier's supported and hostile EPUB fixtures."""

import io
import sys
import zipfile


def fixture(kind):
    prose = " ".join(
        f"Paragraph sentence {i}. Mr. Smith reads 3.14 without artificial breaks."
        for i in range(90)
    )
    style = ""
    body = f'<h1>Original heading</h1><img src="cover.svg" alt="Source image"/><p>{prose}<em>Emphasized text.</em></p>'
    if kind == "appearance":
        style = "p.publisher {font-size:42px!important;color:rgb(255,0,0)!important} em {font-size:37px;color:rgb(0,255,0)!important}"
        body = f'<h1>Original heading</h1><p class="publisher">{prose}<em>Emphasized text.</em></p>'
    if kind in ("svg-cover", "svg-spine"):
        body = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="120" height="80"><image width="120" height="80" xlink:href="cover.svg"/></svg>'
    if kind == "security":
        style = '@import url("https://escape.invalid/import");p{background-image:url("https://escape.invalid/bg")}@font-face{font-family:evil;src:url("https://escape.invalid/font")}p{font-family:evil}'
        body += '<script>parent.bookScriptRan=true;parent.__TAURI_INTERNALS__.invoke("forbidden");fetch("https://escape.invalid/fetch")</script><img src="https://escape.invalid/img" onerror="parent.bookScriptRan=true"/><iframe src="https://escape.invalid/frame"/><form action="https://escape.invalid/form"><button>Submit</button></form><a href="javascript:parent.bookScriptRan=true">Bad link</a>'
    metadata = '<meta property="rendition:layout">pre-paginated</meta>' if kind == "fixed" else ""
    properties = ' properties="rendition:layout-pre-paginated"' if kind == "section-fixed" else ""
    first_name = "one.svg" if kind == "svg-spine" else "one.xhtml"
    first_type = "image/svg+xml" if kind == "svg-spine" else "application/xhtml+xml"
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr("META-INF/container.xml", '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
        archive.writestr("content.opf", f'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">independent</dc:identifier><dc:title>Independent</dc:title><dc:language>en</dc:language>{metadata}</metadata><manifest><item id="s" href="{first_name}" media-type="{first_type}"/><item id="cover" href="cover.svg" media-type="image/svg+xml"/><item id="s2" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="s"{properties}/><itemref idref="s2"/></spine></package>')
        archive.writestr(first_name, body if kind == "svg-spine" else f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Independent</title><style>{style}</style></head><body>{body}</body></html>')
        archive.writestr("two.xhtml", f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter Two</title></head><body><h1>Chapter Two</h1><p>{prose}</p></body></html>')
        archive.writestr("cover.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="green"/></svg>')
    return output.getvalue()


if __name__ == "__main__":
    sys.stdout.buffer.write(fixture(sys.argv[1]))
