# Rust hashing and document benchmarks

## File hashing

`hash_file` preserves the BLAKE3 lowercase hexadecimal identity returned by
`hash_bytes`. Files below **16 MiB**, nonregular inputs, and inputs without
usable metadata use the existing streaming path. At **16 MiB or larger**, regular
files are copied into an app-owned `NamedTempFile` inside a private temporary
directory, then hashed with BLAKE3's `mmap` + `rayon` features. Both temporary
owners remain alive throughout hashing. The copy is finished before mapping;
the snapshot is never modified afterward and no second writer receives it.

**Never map an external document directly.** The user or another program can
truncate it during hashing, causing a mapped access to raise SIGBUS. Metadata
rechecks do not close that race. The private snapshot isolates mapped access
from external changes. It is not an atomic filesystem snapshot: concurrent
source writes during copying can still produce a mixed view, just as streaming
could previously. The source is opened read-only and its contents are not changed.

Snapshot creation, copy, or mapping failures rewind the original open file and
fall back to streaming; source open/read failures still return `AppError::Io`.
BLAKE3 also streams when it cannot map its snapshot. Temporary owners clean up
on return. A private temp directory and file are required to prevent pathname
replacement; do not expose either to another writer.

The safety cost is **one extra full-file write and read**, temporary space up to
the source size, and Rayon initialization/scheduling. Parallel hashing is not a
promise of lower end-to-end latency on every disk or CPU. The 16 MiB threshold
avoids snapshot overhead for small books; it is a conservative policy, not a
measured universal crossover. Use the file benchmark to assess the tradeoff on
the target machine, including temp storage placement.

## Benchmarks

From the repository root:

```sh
cargo bench --offline --manifest-path src-tauri/Cargo.toml --bench hash
cargo bench --offline --manifest-path src-tauri/Cargo.toml --bench documents
```

Append `-- --test` for compilation and one-iteration smoke checks, **not timing
evidence**. Criterion writes reports under Cargo's target directory. Temporary
fixtures and the fixture SQLite database use the OS temporary directory, not
the worktree or application database; their owners clean them up on exit.

All fixtures are deterministic and created before timed iterations:

- `blake3/5MiB`: the existing in-memory zero-filled 5 MiB `hash_bytes` case.
- `hash_file/<bytes>`: patterned 4 KiB, 5 MiB, 16 MiB and 64 MiB files. Each call
  includes open/metadata, and large cases include snapshot I/O and cleanup.
- `document_read_with_library_lookup/read_epub/<bytes>`: an uncompressed EPUB
  with eight chapters and 128 paragraphs per chapter (76,448 bytes in the
  observed smoke run).
- `document_read_with_library_lookup/read_pdf/<bytes>`: a PDF with eight pages
  and 32 text lines per page (19,666 bytes in the observed smoke run).

Document benchmark IDs record the actual generated file sizes in bytes.
Database creation/migration and `library::import_into_library` run once before
timing; each timed call uses the existing public
`library::read_from_library(&Database, id)`. Consequently these are **parsing plus
library-use-case** measurements: DB locking/lookup, availability checks, file I/O,
extraction, chapter collection and result destruction are included. They are
not isolated parser microbenchmarks or IPC/frontend measurements. Repeated reads
are usually warm-cache measurements, not cold-disk tests. Inputs and complete
results pass through `black_box`; failures are not silently timed as successes.
