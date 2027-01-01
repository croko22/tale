"""Builds a one-page PDF whose text needs the packaged Adobe-Japan1 CMaps.

The page uses a non-embedded Type0 font with `/Encoding /UniJIS-UCS2-H`, so
PDF.js must fetch `cmaps/UniJIS-UCS2-H.bcmap` to map the two UCS-2 character
codes to CIDs. Because the font has no `/ToUnicode` stream, PDF.js then fetches
`cmaps/Adobe-Japan1-UCS2.bcmap` to recover Unicode text for the extracted runs.
Without those auxiliary files the extracted text cannot be "日本".

Nothing else is external: the PDF has no embedded fonts, images, ICC profiles,
or WebAssembly. It is generated locally so the browser proof never touches the
network.
"""

import sys


def _stream(payload: bytes) -> bytes:
    return b"<< /Length %d >>\nstream\n" % len(payload) + payload + b"\nendstream"


def fixture() -> bytes:
    # The content stream encodes the UCS-2 code points for 日 (U+65E5) and
    # 本 (U+672C), which UniJIS-UCS2-H maps to Adobe-Japan1 CIDs.
    content = b"BT /F1 28 Tf 72 700 Td <65E5672C> Tj ET"
    objects = {
        1: b"<< /Type /Catalog /Pages 2 0 R >>",
        2: b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        3: (
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>"
        ),
        4: _stream(content),
        5: (
            b"<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPro-Regular "
            b"/Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>"
        ),
        6: (
            b"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /KozMinPro-Regular "
            b"/CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> "
            b"/FontDescriptor 7 0 R /DW 1000 /CIDToGIDMap /Identity >>"
        ),
        7: (
            b"<< /Type /FontDescriptor /FontName /KozMinPro-Regular /Flags 4 "
            b"/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 "
            b"/Descent -120 /CapHeight 700 /StemV 80 >>"
        ),
    }

    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets: dict[int, int] = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number
        out += objects[number]
        out += b"\nendobj\n"

    size = max(objects) + 1
    xref_offset = len(out)
    out += b"xref\n0 %d\n" % size
    out += b"0000000000 65535 f \n"
    for number in range(1, size):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        size,
        xref_offset,
    )
    return bytes(out)


if __name__ == "__main__":
    sys.stdout.buffer.write(fixture())
