//! Bounded extraction and offline validation; never calls the native runtime.
#![allow(clippy::wildcard_imports)]

use std::collections::BTreeSet;
use std::path::Component;

use super::*;

fn safe(path: &Path) -> Result<(), AppError> {
    let text = path
        .to_str()
        .ok_or_else(|| failure("Non-UTF-8 voice archive path."))?;
    if text.len() > 240
        || text.contains(['\\', '\n', '\r', '\0'])
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err(failure("Unsafe voice archive path."));
    }
    Ok(())
}

/// The `/`-separated name the manifest uses for an installed file, on every OS.
/// Windows lists directories with `\`, which `safe` refuses in archive paths.
fn installed_name(relative: &Path) -> Result<String, AppError> {
    let parts: Option<Vec<_>> = relative
        .components()
        .map(|part| part.as_os_str().to_str())
        .collect();
    let name = parts
        .ok_or_else(|| failure("Non-UTF-8 voice archive path."))?
        .join("/");
    safe(Path::new(&name))?;
    Ok(name)
}

pub(super) fn extract(
    source: &Path,
    destination: &Path,
    spec: &VoiceSpec,
    token: &CancelToken,
    deadline: Instant,
) -> Result<(), AppError> {
    let decoder = bzip2::read::BzDecoder::new(File::open(source)?);
    // Bound the complete decompressed TAR stream, including padding/headers.
    let mut archive = tar::Archive::new(decoder.take(spec.limits.expanded + 1));
    let mut seen = BTreeSet::new();
    let mut files = BTreeMap::new();
    let mut total = 0u64;
    // The pinned archive has only ordinary files/directories. Raw iteration
    // prevents GNU/PAX metadata from being consumed invisibly (and allocated)
    // before our type, entry-count, and byte-budget checks see it.
    for (count, entry) in archive.entries()?.raw(true).enumerate() {
        check(token, deadline)?;
        if count >= spec.limits.entries {
            return Err(failure("Too many voice archive entries."));
        }
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        safe(&path)?;
        if !seen.insert(path.clone()) {
            return Err(failure("Duplicate voice archive entry."));
        }
        let relative = path
            .strip_prefix(spec.archive_root.as_str())
            .map_err(|_| failure("Unexpected voice archive root."))?;
        let kind = entry.header().entry_type();
        if !kind.is_file() && !kind.is_dir() {
            return Err(failure(
                "Voice archive links and special entries are forbidden.",
            ));
        }
        let size = entry.size();
        total = total
            .checked_add(size)
            .filter(|size| *size <= spec.limits.expanded)
            .ok_or_else(|| failure("Expanded voice exceeds its size limit."))?;
        if relative.as_os_str().is_empty() {
            if !kind.is_dir() {
                return Err(failure("Invalid voice archive root."));
            }
            continue;
        }
        if relative == Path::new(".manifest") || relative == Path::new("NOTICE.txt") {
            return Err(failure("Reserved voice archive entry."));
        }
        let output = destination.join(relative);
        if kind.is_dir() {
            if size != 0 {
                return Err(failure("Invalid directory in voice archive."));
            }
            fs::create_dir_all(output)?;
        } else {
            if let Some(parent) = output.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut file = File::options().write(true).create_new(true).open(output)?;
            let hash = copy_hash(&mut entry, Some(&mut file), size, token, deadline)?;
            file.sync_all()?;
            files.insert(relative.to_string_lossy().into_owned(), hash);
        }
    }
    // TAR readers stop at their end marker. Drain the decoder as well, so
    // trailing padding cannot bypass the decompression budget.
    let mut remaining = archive.into_inner();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        check(token, deadline)?;
        let count = remaining.read(&mut buffer)?;
        if remaining.limit() == 0 {
            return Err(failure("Voice decompressed stream exceeds its size limit."));
        }
        if count == 0 {
            break;
        }
    }
    let manifest = manifest(&files);
    if hash_bytes(manifest.as_bytes()) != spec.manifest_hash {
        return Err(failure("Voice file manifest checksum mismatch."));
    }
    fs::write(destination.join(".manifest"), manifest)?;
    Ok(())
}

fn manifest(files: &BTreeMap<String, String>) -> String {
    files.iter().fold(String::new(), |mut text, (path, hash)| {
        text.push_str(hash);
        text.push_str("  ");
        text.push_str(path);
        text.push('\n');
        text
    })
}

fn hash_bytes(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn copy_hash(
    input: &mut impl Read,
    mut output: Option<&mut File>,
    size: u64,
    token: &CancelToken,
    deadline: Instant,
) -> Result<String, AppError> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    let mut received = 0u64;
    loop {
        check(token, deadline)?;
        let count = input.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        received += count as u64;
        if received > size {
            return Err(failure("Voice file exceeds its size limit."));
        }
        hash.update(&buffer[..count]);
        if let Some(file) = output.as_mut() {
            file.write_all(&buffer[..count])?;
        }
    }
    if received != size {
        return Err(failure("Truncated voice file."));
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(super) fn verify(
    root: &Path,
    spec: &VoiceSpec,
    token: &CancelToken,
    deadline: Instant,
) -> Result<BTreeMap<String, u64>, AppError> {
    let expected = read_small(&root.join(".manifest"), spec.limits.manifest)?;
    if hash_bytes(&expected) != spec.manifest_hash {
        return Err(failure("Voice manifest is damaged; retry Install voice."));
    }
    if read_small(&root.join("NOTICE.txt"), spec.notice.len() as u64)? != spec.notice {
        return Err(failure("Voice notices are damaged; retry Install voice."));
    }
    let mut pending = vec![root.to_path_buf()];
    let mut files = BTreeMap::new();
    let mut sizes = BTreeMap::new();
    let mut entries = 0;
    let mut total = 0u64;
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            check(token, deadline)?;
            entries += 1;
            if entries > spec.limits.entries {
                return Err(failure("Too many installed voice files."));
            }
            let path = entry?.path();
            let relative = path
                .strip_prefix(root)
                .map_err(|_| failure("Unsafe installed voice path."))?;
            let name = installed_name(relative)?;
            let metadata = fs::symlink_metadata(&path)?;
            if metadata.is_dir() {
                pending.push(path);
                continue;
            }
            regular(&path)?;
            if relative == Path::new(".manifest") || relative == Path::new("NOTICE.txt") {
                continue;
            }
            total = total
                .checked_add(metadata.len())
                .filter(|size| *size <= spec.limits.expanded)
                .ok_or_else(|| failure("Installed voice exceeds its size limit."))?;
            let hash = copy_hash(
                &mut File::open(&path)?,
                None,
                metadata.len(),
                token,
                deadline,
            )?;
            sizes.insert(name.clone(), metadata.len());
            files.insert(name, hash);
        }
    }
    if manifest(&files).as_bytes() != expected {
        return Err(failure("Voice files are damaged; retry Install voice."));
    }
    Ok(sizes)
}
