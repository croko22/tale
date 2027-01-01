<p align="center">
  <img src="public/tale.svg" alt="" width="112" height="112">
</p>

<h1 align="center">Tale</h1>

<p align="center">Read your EPUBs and PDFs, or have them read to you, entirely on your computer.</p>

![Tale's library on first launch, with sample books and the player bar](docs/images/library.png)

Tale is a desktop reader with natural-sounding narration. Add a book, press **Play**, and the sentence being spoken stays highlighted while the pages turn. Once a voice is installed, narration works offline.

> **Status: alpha, heading for a public beta.** It is ready for everyday reading on Windows 11 and up-to-date Linux systems, with the [known limits](#known-limits) below.

## Get Tale

Download the latest version from [Releases](https://github.com/croko22/tale/releases).

| System | File | Needs |
| --- | --- | --- |
| Windows | `Tale_…_x64-setup.exe` | 64-bit Windows. The installer is not code-signed, so Windows may warn about an unknown publisher. |
| Linux | `Tale_…_amd64.AppImage` | An [older build](https://github.com/croko22/tale/releases/tag/linux-alpha.14) than Windows. Needs x86_64 and glibc 2.44 or newer, such as an up-to-date Arch-based system. Ubuntu 24.04 and Debian 12 are too old. |

Then:

1. Choose **Add books**, or drop EPUB and PDF files or whole folders on the window.
2. Open a book and press **Install voice** in the bottom bar.
3. Click a sentence and press **Play**.

The [user guide](docs/alpha.md) covers checksums, reader controls, voices, and where your data lives.

## What it does

- **Reads EPUBs and PDFs.** EPUBs reflow to your window and text size; PDFs keep their original layout.
- **Reads aloud.** Start from any sentence, at 0.75x to 2.5x speed, with volume up to 200% and a voice boost for noisy places.
- **Offers several voices.** Piper has English and Spanish voices, from 27 to 116 MB each. Kokoro adds eleven English voices in one 320 MB download.
- **Highlights and notes.** Right-click any text in an EPUB or PDF to color it or write a note.
- **Remembers your place.** Every imported book reopens where you stopped.
- **Keeps a library.** Search, favorites, reading status, covers, and a trash that leaves your files untouched.
- **Fits your eyes.** Dark, light, and sepia themes, which PDF pages can follow, plus full screen.

## Known limits

- There is no macOS version, and Tale does not update itself.
- Scanned PDFs without a text layer can be viewed but not read aloud; Tale has no OCR.
- PDFs with columns, tables, or footnotes can be read out of order.
- Password-protected PDFs and fixed-layout EPUBs do not open.

## Develop

```bash
just setup   # dependencies and Git hooks
just dev     # desktop app with narration
```

See [Developing Tale](docs/development.md) for requirements, commands, tests, and releases.

## License

Tale's source is [MIT licensed](LICENSE). Builds with narration also include components under other licenses, including GPL-3.0-or-later espeak-ng; see [third-party notices](THIRD_PARTY_NOTICES.md).
