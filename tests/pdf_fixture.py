"""Synthetic, multi-page PDFs shared by Chromium and system WebKit checks.

The default fixture keeps page 1 and page 2 selectable, page 3 intentionally
image-free and text-free so the renderer's scanned/no-text notice can be
exercised, and uses a standard Type1 font with ASCII text only, so it needs no
CMaps, embedded fonts, images, ICC profiles, or WebAssembly modules.

``python3 tests/pdf_fixture.py --rotated`` emits a separate three-page document
whose page dictionaries declare ``/Rotate 90``, ``/Rotate 180`` and
``/Rotate 270`` with ``/UserUnit 2``; it exists only to prove the selectable
text layer follows a rotated page viewport. ``--wide`` emits a single
3000 x 300 point page whose fitted layout scale is below 0.5 at a normal reader
width, so the page must actually fit instead of being clamped. ``--photos``
emits one white page with six images: a photo, a scanned sheet of paper, a
photo inside a transparency group, a photo cropped by a clip path, a photo in a
round frame, and a photo whose own transparency makes it round. ``--masks``
emits one white page with four black squares, each behind a different kind of
soft mask.
"""

import sys


def _object(body: bytes) -> bytes:
    return body


def rotated_fixture() -> bytes:
    """A three-page PDF whose pages rotate 90, 180 and 270 degrees.

    Every page also carries ``/UserUnit 2`` so the fixture exercises a page
    dictionary that changes both the page rotation and the default user-space
    scale. Text stays in unrotated default user space: PDF.js exposes the
    rotation only through the page viewport, so the selectable text layer must
    be rotated by the same page rotation to stay on top of the painted canvas.
    """
    catalog_no = 1
    pages_no = 2
    page1_no = 3
    content1_no = 4
    page2_no = 5
    content2_no = 6
    page3_no = 7
    content3_no = 8
    font_no = 9

    def stream(text: str) -> bytes:
        payload = text.encode("latin-1")
        return b"<< /Length %d >>\nstream\n" % len(payload) + payload + b"\nendstream"

    def content(text: str) -> bytes:
        return stream("0 g BT /F1 16 Tf 30 240 Td (%s) Tj ET" % text)

    def page(rotate: int, contents_no: int) -> bytes:
        return (
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 200 300] /UserUnit 2 "
            b"/Rotate %d /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_no, rotate, font_no, contents_no)
        )

    objects = {
        catalog_no: b"<< /Type /Catalog /Pages %d 0 R >>" % pages_no,
        pages_no: (
            b"<< /Type /Pages /Kids [%d 0 R %d 0 R %d 0 R] /Count 3 >>"
            % (page1_no, page2_no, page3_no)
        ),
        page1_no: page(90, content1_no),
        content1_no: content("Rotated 90 glyphs."),
        page2_no: page(180, content2_no),
        content2_no: content("Rotated 180 glyphs."),
        page3_no: page(270, content3_no),
        content3_no: content("Rotated 270 glyphs."),
        font_no: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    }

    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number + objects[number] + b"\nendobj\n"

    xref_offset = len(out)
    count = max(objects) + 1
    out += b"xref\n0 %d\n" % count
    out += b"0000000000 65535 f \n"
    for number in range(1, count):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\n" % (count, catalog_no)
    out += b"startxref\n%d\n%%%%EOF\n" % xref_offset
    return bytes(out)


def wide_fixture() -> bytes:
    """A single wide page whose fit scale is below the old 0.5 minimum.

    The page is 3000 x 300 points with one selectable line near the middle. At a
    420-900 CSS-pixel reader the fitted layout scale is roughly 0.12-0.28, so a
    renderer that clamps the fit to 0.5 paints a canvas wider than the stage:
    the canvas is then CSS-shrunk while the selectable text layer keeps the
    clamped scale, and a click on the printed glyph lands off the real span.
    """
    catalog_no = 1
    pages_no = 2
    page_no = 3
    content_no = 4
    font_no = 5

    def stream(text: str) -> bytes:
        payload = text.encode("latin-1")
        return b"<< /Length %d >>\nstream\n" % len(payload) + payload + b"\nendstream"

    content = stream("0 g BT /F1 60 Tf 1480 150 Td (Wide page glyphs.) Tj ET")
    objects = {
        catalog_no: b"<< /Type /Catalog /Pages %d 0 R >>" % pages_no,
        pages_no: b"<< /Type /Pages /Kids [%d 0 R] /Count 1 >>" % page_no,
        page_no: (
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 3000 300] "
            b"/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_no, font_no, content_no)
        ),
        content_no: content,
        font_no: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    }

    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number + objects[number] + b"\nendobj\n"

    xref_offset = len(out)
    count = max(objects) + 1
    out += b"xref\n0 %d\n" % count
    out += b"0000000000 65535 f \n"
    for number in range(1, count):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\n" % (count, catalog_no)
    out += b"startxref\n%d\n%%%%EOF\n" % xref_offset
    return bytes(out)


def photo_fixture() -> bytes:
    """One white 600 x 800 page with images whose place and kind are known.

    The photo has red, blue, dark green and pale yellow quarters, clockwise from
    the top left. The scan is white paper with a black line every eighth row.
    """
    size = 40
    red, blue, green, yellow = b"\xc8\x28\x28", b"\x28\x3c\xb4", b"\x14\x5a\x32", b"\xf5\xe6\x96"
    half = size // 2
    photo = (red * half + blue * half) * half + (yellow * half + green * half) * half
    scan = b"".join((b"\x00" if row % 8 == 0 else b"\xff") * size * 3 for row in range(size))

    middle = (size - 1) / 2
    disc = bytes(
        255 if (x - middle) ** 2 + (y - middle) ** 2 < half**2 else 0
        for y in range(size)
        for x in range(size)
    )

    def image(pixels: bytes, space: bytes = b"/DeviceRGB", extra: bytes = b"") -> bytes:
        return (
            b"<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace %s "
            b"/BitsPerComponent 8 %s /Length %d >>\nstream\n"
            % (size, size, space, extra, len(pixels))
            + pixels
            + b"\nendstream"
        )

    group = b"q 200 0 0 200 0 0 cm /Photo Do Q"
    content = (
        b"BT /F1 24 Tf 60 740 Td (Text on white paper.) Tj ET "
        b"q 200 0 0 200 60 500 cm /Photo Do Q "
        b"q 200 0 0 200 340 500 cm /Scan Do Q "
        b"q 1 0 0 1 60 260 cm /Group Do Q "
        # Only the red quarter shows; the rest of the photo is outside the crop.
        b"q 340 360 100 100 re W n 200 0 0 200 340 260 cm /Photo Do Q "
        # A circle of radius 90 around (150, 130), then the same circle as a soft mask.
        b"q 240 130 m 240 179.7 199.7 220 150 220 c 100.3 220 60 179.7 60 130 c "
        b"60 80.3 100.3 40 150 40 c 199.7 40 240 80.3 240 130 c h W n "
        b"180 0 0 180 60 40 cm /Photo Do Q "
        b"q 180 0 0 180 340 40 cm /Round Do Q"
    )
    resources = b"/Resources << /XObject << /Photo 6 0 R /Scan 7 0 R /Group 8 0 R /Round 9 0 R >> /Font << /F1 5 0 R >> >>"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R " + resources + b" >>",
        b"<< /Length %d >>\nstream\n" % len(content) + content + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        image(photo),
        image(scan),
        b"<< /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Group << /S /Transparency /I true >> "
        b"/Resources << /XObject << /Photo 6 0 R >> >> /Length %d >>\nstream\n" % len(group)
        + group
        + b"\nendstream",
        image(photo, extra=b"/SMask 10 0 R"),
        image(disc, space=b"/DeviceGray"),
    ]
    return _numbered(objects)


def mask_fixture() -> bytes:
    """A white 600 x 800 page with four 200 point black squares behind soft masks."""

    def stream(entries: bytes, payload: bytes) -> bytes:
        return b"<< %s /Length %d >>\nstream\n" % (entries, len(payload)) + payload + b"\nendstream"

    def group(left: int, bottom: int, outer: bytes, inner: bytes) -> bytes:
        """A mask painted ``outer``, with ``inner`` on its middle 100 points."""
        return stream(
            b"/Type /XObject /Subtype /Form /BBox [%d %d %d %d] "
            b"/Group << /S /Transparency /CS /DeviceGray /I true >>"
            % (left, bottom, left + 200, bottom + 200),
            (b"%s g %d %d 200 200 re f " % (outer, left, bottom) if outer else b"")
            + b"%s g %d %d 100 100 re f" % (inner, left + 50, bottom + 50),
        )

    def state(subtype: bytes, group_no: int, extra: bytes = b"") -> bytes:
        return b"<< /SMask << /S /%s /G %d 0 R %s >> >>" % (subtype, group_no, extra)

    invert = b"/TR << /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >>"
    content = b"0 g " + b"".join(
        b"q /M%d gs %d %d 200 200 re f Q " % (number, left, bottom)
        for number, (left, bottom) in enumerate([(60, 560), (340, 560), (60, 260), (340, 260)])
    )
    return _numbered(
        [
            b"<< /Type /Catalog /Pages 2 0 R >>",
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R "
            b"/Resources << /ExtGState << /M0 5 0 R /M1 6 0 R /M2 7 0 R /M3 8 0 R >> >> >>",
            stream(b"", content),
            state(b"Luminosity", 9),
            state(b"Luminosity", 10, invert),
            state(b"Alpha", 11, invert),
            state(b"Luminosity", 12, b"/BC [1]"),
            group(60, 560, b"", b"0.5"),
            group(340, 560, b"1", b"0.25"),
            group(60, 260, b"", b"1"),
            group(340, 260, b"", b"0"),
        ]
    )


def _numbered(objects: list[bytes]) -> bytes:
    """Writes a PDF whose objects are numbered from 1, starting with its catalog."""
    out = bytearray(b"%PDF-1.7\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += b"%d 0 obj\n" % number + body + b"\nendobj\n"
    xref = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    out += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, xref)
    return bytes(out)


def fixture() -> bytes:
    # Object numbers are fixed so page/content/font cross references stay stable.
    catalog_no = 1
    pages_no = 2
    page1_no = 3
    content1_no = 4
    page2_no = 5
    content2_no = 6
    page3_no = 7
    content3_no = 8
    font_no = 9

    def stream(text: str) -> bytes:
        payload = text.encode("latin-1")
        return b"<< /Length %d >>\nstream\n" % len(payload) + payload + b"\nendstream"

    # Each page has a distinct full-bleed background so first-page cover
    # checks can prove which physical page was painted. No page carries an
    # embedded /Thumb image, so page one must be rendered.
    content1 = stream(
        "0.85 0.15 0.15 rg 0 0 612 792 re f 0 g "
        "BT /F1 24 Tf 72 700 Td (First page selectable text.) Tj "
        "0 -40 Td (Alpha bravo charlie delta.) Tj ET"
    )
    content2 = stream(
        "0.15 0.70 0.20 rg 0 0 612 792 re f 0 g "
        "BT /F1 24 Tf 72 700 Td (Second page selectable text) Tj "
        "0 -40 Td (Second page selectable text) Tj ET"
    )
    content3 = stream("0.15 0.20 0.90 rg 0 0 612 792 re f")

    objects = {
        catalog_no: b"<< /Type /Catalog /Pages %d 0 R >>" % pages_no,
        pages_no: (
            b"<< /Type /Pages /Kids [%d 0 R %d 0 R %d 0 R] /Count 3 >>"
            % (page1_no, page2_no, page3_no)
        ),
        page1_no: (
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_no, font_no, content1_no)
        ),
        content1_no: content1,
        page2_no: (
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_no, font_no, content2_no)
        ),
        content2_no: content2,
        page3_no: (
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_no, font_no, content3_no)
        ),
        content3_no: content3,
        font_no: b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    }

    out = bytearray(b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number in sorted(objects):
        offsets[number] = len(out)
        out += b"%d 0 obj\n" % number + objects[number] + b"\nendobj\n"

    xref_offset = len(out)
    count = max(objects) + 1
    out += b"xref\n0 %d\n" % count
    out += b"0000000000 65535 f \n"
    for number in range(1, count):
        out += b"%010d 00000 n \n" % offsets[number]
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\n" % (count, catalog_no)
    out += b"startxref\n%d\n%%%%EOF\n" % xref_offset
    return bytes(out)


if __name__ == "__main__":
    if "--rotated" in sys.argv[1:]:
        sys.stdout.buffer.write(rotated_fixture())
    elif "--wide" in sys.argv[1:]:
        sys.stdout.buffer.write(wide_fixture())
    elif "--photos" in sys.argv[1:]:
        sys.stdout.buffer.write(photo_fixture())
    elif "--masks" in sys.argv[1:]:
        sys.stdout.buffer.write(mask_fixture())
    else:
        sys.stdout.buffer.write(fixture())
