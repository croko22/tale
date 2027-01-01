# Tale user guide

Tale 0.1.0-alpha.17 is a Windows installer. Linux has an older build, 0.1.0-alpha.14, without
everything described here. No Rust, Node, Bun or terminal setup is needed.

- [Install on Windows](#install-on-windows) or [Linux](#install-on-linux)
- [Add books](#add-books)
- [Turn on narration](#turn-on-narration)
- [Highlights and notes](#highlights-and-notes)
- [Reader controls](#reader-controls)
- [If something goes wrong](#if-something-goes-wrong)
- [Where your data lives](#where-your-data-lives)
- [What this alpha does not do yet](#what-this-alpha-does-not-do-yet)

## Install on Linux

1. Download `Tale_0.1.0-alpha.14_amd64.AppImage` from the
   [Linux release](https://github.com/croko22/tale/releases/tag/linux-alpha.14).
2. `chmod +x` the file, then double-click it (or run `./Tale_0.1.0-alpha.14_amd64.AppImage`).
3. [Add books](#add-books), then open one from the library.

Only one Tale runs at a time; starting it again brings the open window forward.

The AppImage needs an x86_64 Linux desktop with glibc 2.44 or newer, such as an
up-to-date Arch-based system. Ubuntu 24.04, Debian 12 and older releases have an
older glibc and cannot run it. `ldd --version` shows yours.

## Install on Windows

1. Download `Tale_0.1.0-alpha.17_x64-setup.exe` and run it. It needs 64-bit Windows.
2. The installer is not code-signed, so Windows may warn about an unknown publisher.
   Compare its checksum with `SHA256SUMS` before you continue:
   `Get-FileHash .\Tale_0.1.0-alpha.17_x64-setup.exe`.
3. If the Microsoft WebView2 runtime is missing, the installer downloads it.
4. Open Tale and [add books](#add-books).

Tale has been tested by hand on Windows 11.

## Add books

Press **Add books** and choose one or more EPUB and PDF files, or choose a folder
to add every book inside it and its subfolders. You can also drop files and
folders anywhere on the window.

Books are added in the background: close the dialog and keep reading while a
notice shows the progress. Adding a book you already have keeps its place.
A folder with more than 1,000 books is refused; add its subfolders one at a time.

A long EPUB shows its first page right away and loads the rest behind it. Page
numbers, the chapter list and narration become available once it has loaded.

## Turn on narration

1. Press **Install voice** in the bottom bar.
2. Wait for the download, verification and install to finish. It stays offline
   afterwards.
3. Click a sentence and press **Play**. In an EPUB you can also select text and
   choose **Read from here**.
4. Use the icon controls in the bottom dock for play/pause and previous/next passage.
   Open the speed control for speed, volume, **Enhance voice** and **Voice boost**, or
   **Voices** to select an installed voice. The voice in use is listed first, then the ones you star.
5. If you turned to another page while paused, **Play** asks whether to play from this
   page or continue where you stopped.
6. **×** closes the audio player and stops playback. The headphones button in the
   lower-right corner opens the player again, where it was.

**Enhance voice** is on by default. It removes rumble and brings every voice to the same
loudness without clipping.

**Voice boost** goes further, for noisy places and dull voices: it makes speech louder, evens out
quiet and loud syllables, and brings out consonants. It is off by default, needs **Enhance voice**,
and can make a voice's background hiss slightly easier to hear.

**Need it louder?** Open **Settings** at the bottom of the sidebar and raise **Maximum volume**
to 150% or 200%. The volume control then goes that far, and loud peaks are held back so the
voice does not distort. High volume can damage your hearing, especially with headphones.

### Voices

| Voice | Language | Download |
| --- | --- | --- |
| LJSpeech | English (US) | 67 MB |
| Cori | English (UK) | 116 MB |
| Carlfm | Spanish (Spain) | 27 MB |
| Claude | Spanish (Mexico) | 67 MB |
| Kokoro, eleven voices | English (US and UK) | 320 MB for all of them |

Kokoro needs a faster computer than the others, above all at high speeds.

## Highlights and notes

Right-click a sentence, or select some text and right-click it:

- Pick one of five colors to highlight it.
- **Add note** opens a small box next to the text. Clicking back into the book saves
  the note, and so does **Ctrl + Enter**; only **Cancel** discards it. Text with a note
  has a dotted underline.
- **Read from here** starts narration at that sentence.
- **Copy** copies the text.

Right-click a highlight to change its color, edit its note, or remove it. Removing a
highlight also removes its note.

Highlights work in EPUBs and in PDFs that contain text. One highlight stays within one
chapter of an EPUB, or one page of a PDF. They are kept in Tale's library on this
computer; your book files are never changed.

## Reader controls

- In an EPUB, click the right half of the page to advance or the left half to go back.
  The arrow keys and Page Up/Page Down work too. Drag to select text.
- In a PDF, use **Previous page** and **Next page**. Click a sentence to highlight it and
  save your place.
- Press **F11**, or the button at the top right, for full screen. While you read, only
  the book and the player stay on screen. **Esc** leaves.
- Open **Appearance** (**Aa**, top right) for the dark, light, or sepia theme and the
  interface size. An EPUB adds its text size there. Tale remembers all of it.
- PDF pages follow the theme too. In the dark theme, photos and pages that are already
  dark or strongly colored keep their own colors, while scanned pages and charts on
  white turn dark. **Keep the PDF's own page colors** turns the recoloring off.
- The interface grows with your monitor. **Ctrl +** and **Ctrl −** change it and
  **Ctrl 0** goes back to automatic.
- Collapse the sidebar to an icon rail for more reading space; navigation remains available.
- The current speaking passage stays highlighted while the window or sidebar resizes.

## If something goes wrong

- **Play is unavailable.** Install a voice first. The sample books cannot be read aloud;
  add one of your own.
- **Speech sounds distorted.** Check that your system's volume mixer does not have Tale
  above 100%.
- **The sound output disappears.** Your system normally moves the sound to another one and
  reading goes on. If the output stops working altogether, Tale says so and stays on the
  sentence; press **Retry** once sound is back.
- **A PDF opens but is never read aloud.** It is probably a scan, which has no text.
- **A book's file moved.** Choose **Locate file** on its card in the library.
- **Anything else.** Tale writes daily logs to `%LOCALAPPDATA%\com.kevin.tale\logs` on
  Windows and `~/.local/share/com.kevin.tale/logs` on Linux. Include the latest one when
  you report a problem.

## Where your data lives

Your library database and installed voices live under
`~/.local/share/com.kevin.tale` on Linux and `%APPDATA%\com.kevin.tale` on
Windows. The app never resets a library it cannot read;
it shows the reason instead.

The first start of a version with highlights upgrades the library. Older versions of
Tale can no longer open it afterwards.

## What this alpha does not do yet

- A list of all your highlights and notes, or exporting them.
- macOS, or updating itself. Download new versions from the releases page.
- Speech for scanned PDFs, which contain no text. A PDF sentence that continues
  on the next page is spoken as two parts.
- Password-protected PDFs; they are refused with a message. Save a copy without
  the password first.
- A guaranteed reading order in complex PDFs. Text is read in the order the file
  stores it, so columns, tables, footnotes, and page headers can be read out of
  place or in the middle of a sentence.
- Uninterrupted Kokoro at high speeds on slow computers; playback can pause while
  the next sentence synthesizes. Otherwise sentences follow each other within
  150 ms, also across chapters and pages.
- Distribution by itself. If you pass the app to someone else, include the
  corresponding-source bundle from `just alpha-source`; the neural runtime
  contains GPL-3.0-or-later espeak-ng. See `THIRD_PARTY_NOTICES.md`.
