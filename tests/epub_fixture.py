"""One synthetic, structured EPUB shared by Chromium and system WebKit tests."""

import io
import sys
import zipfile


def fixture(blank=False):
    """Blank adds a section without text or images before, between and after the prose."""
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("mimetype", "application/epub+zip")
        archive.writestr("META-INF/container.xml", '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>')
        sections = range(1, 4)
        spine = ['b0', 's1', 'b1', 's2', 's3', 'b2'] if blank else [f's{i}' for i in sections]
        blanks = [item for item in spine if item[0] == 'b']
        archive.writestr("content.opf", '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Fixture</dc:title><dc:language>en</dc:language></metadata><manifest>' + ''.join(f'<item id="s{i}" href="section{i}.xhtml" media-type="application/xhtml+xml"/>' for i in sections) + ''.join(f'<item id="{b}" href="{b}.xhtml" media-type="application/xhtml+xml"/>' for b in blanks) + '<item id="cover" href="cover.svg" media-type="image/svg+xml"/></manifest><spine>' + ''.join(f'<itemref idref="{item}"/>' for item in spine) + '</spine></package>')
        archive.writestr("cover.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="#748c72"/></svg>')
        for b in blanks:
            archive.writestr(f"{b}.xhtml", '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Blank</title></head><body><p> </p></body></html>')
        for section in sections:
            prose = ' '.join(f'Section {section} sentence {i}. Mr. Smith reads 3.14 carefully without splitting the paragraph.' for i in range(80))
            archive.writestr(f"section{section}.xhtml", f'<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Section {section}</title><style>@import url("https://remote.invalid/style");p{{background-image:url("https://remote.invalid/track")}}</style></head><body><h1>Section {section}</h1><img src="cover.svg" alt="Embedded illustration"/><p>{prose}<em>Emphasis remains.</em></p><p>Final paragraph of section {section}.</p><script>parent.bookScriptRan=true;fetch("https://remote.invalid/script")</script><img src="https://remote.invalid/image"/></body></html>')
    return output.getvalue()


if __name__ == "__main__":
    sys.stdout.buffer.write(fixture(blank="--blank" in sys.argv[1:]))
