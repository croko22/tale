//! Verified, cancellable installation of pinned voices and voice bundles.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use specta::Type;

use crate::{error::AppError, tts::CancelToken};

/// The default voice, kept for the first-run and compatibility paths.
pub const DEFAULT_VOICE_ID: &str = "en_US-ljspeech-medium";

mod archive;
pub mod kokoro;
pub mod piper;
mod transport;

/// Resource bounds for one download, extraction, and verification.
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    /// Expanded content and decompressed stream bytes.
    pub expanded: u64,
    /// Files and directories.
    pub entries: usize,
    /// Bytes of the per-file manifest.
    pub manifest: u64,
    /// Wall-clock time for one whole operation.
    pub timeout: Duration,
}

impl Limits {
    /// Bounds for a single-speaker Piper voice.
    pub const PIPER: Self = Self {
        expanded: 128 * 1024 * 1024,
        entries: 1024,
        manifest: 128 * 1024,
        timeout: Duration::from_secs(300),
    };
    /// Bounds for the larger multi-speaker Kokoro bundle.
    pub const KOKORO: Self = Self {
        expanded: 512 * 1024 * 1024,
        entries: 4096,
        manifest: 512 * 1024,
        timeout: Duration::from_mins(20),
    };
}

const GENERATION_PREFIX: &str = "voice-";

/// One pinned catalog voice. Every removable byte is fixed here.
#[derive(Debug, Clone)]
pub struct VoiceSpec {
    /// Stable catalog identifier, never a path or URL.
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// BCP 47 language tag.
    pub language: String,
    /// Exact archive size in bytes.
    pub size: u32,
    /// SHA-256 of the compressed archive.
    pub archive_hash: String,
    /// SHA-256 of the sorted file manifest.
    pub manifest_hash: String,
    /// Single directory contained by the archive.
    pub archive_root: String,
    /// Pinned HTTPS archive URL.
    pub url: String,
    /// Model and accompanying data terms.
    pub license: String,
    /// Model author's explicit permission statement.
    pub license_url: String,
    /// Notice written into the installed generation.
    pub notice: Vec<u8>,
    /// Resource bounds for this archive.
    pub limits: Limits,
}

/// One installable catalog entry: what to download, the engine that speaks it,
/// and the voices it adds.
#[derive(Debug)]
pub(crate) struct CatalogEntry {
    /// Id of the speech engine that speaks it.
    pub(crate) provider: &'static str,
    pub(crate) archive: VoiceSpec,
    /// Voices of a multi-speaker bundle; empty when the entry is one voice.
    pub(crate) speakers: Vec<SpeakerStatus>,
    /// Why its pins may not be installed, if they are not sound.
    pub(crate) refusal: Option<&'static str>,
}

/// Every entry this build offers, one module per engine.
fn catalog() -> Vec<CatalogEntry> {
    piper::entries()
        .chain(kokoro::pinned().as_ref().map(kokoro::entry))
        .collect()
}

/// A catalog entry suitable for the voice installation UI.
#[derive(Debug, Serialize, Type)]
pub struct VoiceStatus {
    /// Id of the speech engine this entry installs a voice for.
    pub provider: String,
    /// Stable catalog identifier, never a path or URL.
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// BCP 47 language tag.
    pub language: String,
    /// Exact archive size in bytes.
    pub download_size: u32,
    /// True only after offline integrity validation.
    pub installed: bool,
    /// Model and accompanying data terms.
    pub license: String,
    /// Model author's explicit permission statement.
    pub license_url: String,
    /// Voices inside a multi-speaker bundle; empty when the entry is itself
    /// one voice, selected by `id`.
    pub speakers: Vec<SpeakerStatus>,
}

/// One selectable voice of a multi-speaker bundle.
#[derive(Debug, Clone, Serialize, Type)]
pub struct SpeakerStatus {
    /// Voice id accepted by narration.
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// BCP 47 language tag.
    pub language: String,
}

/// Progress emitted synchronously on the install worker.
#[derive(Debug, Clone, Serialize, Type)]
pub struct InstallProgress {
    /// Catalog voice identifier.
    pub voice_id: String,
    /// downloading, verifying, installing, ready, or cancelled.
    pub phase: String,
    /// Download bytes received so far.
    pub received: u32,
    /// Exact expected download length.
    pub total: u32,
}

type Download =
    dyn Fn(&VoiceSpec, &CancelToken, Instant) -> Result<Box<dyn Read>, AppError> + Send + Sync;

/// One install job at a time. Call from a blocking worker, never an async executor.
pub struct VoiceInstaller {
    root: PathBuf,
    current: Mutex<Option<CancelToken>>,
    entries: Vec<CatalogEntry>,
    download: Box<Download>,
}

impl VoiceInstaller {
    /// Uses only the built-in catalog and HTTPS origins.
    #[must_use]
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            current: Mutex::new(None),
            entries: catalog(),
            download: Box::new(transport::download),
        }
    }

    fn spec(&self, id: &str) -> Result<&VoiceSpec, AppError> {
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.archive.id == id)
            .ok_or_else(|| {
                AppError::Validation("Unknown voice; choose a voice from the catalog.".into())
            })?;
        match entry.refusal {
            Some(reason) => Err(AppError::Validation(reason.into())),
            None => Ok(&entry.archive),
        }
    }

    /// Lists every pinned voice without contacting the network.
    #[must_use]
    pub fn catalog(&self) -> Vec<VoiceStatus> {
        self.entries
            .iter()
            .map(|entry| self.status(entry))
            .collect()
    }

    fn status(&self, entry: &CatalogEntry) -> VoiceStatus {
        let spec = &entry.archive;
        VoiceStatus {
            provider: entry.provider.to_string(),
            id: spec.id.clone(),
            name: spec.name.clone(),
            language: spec.language.clone(),
            download_size: spec.size,
            installed: self.verify(spec).is_ok(),
            license: spec.license.clone(),
            license_url: spec.license_url.clone(),
            speakers: entry.speakers.clone(),
        }
    }

    /// Downloads, verifies, and atomically selects a voice generation.
    ///
    /// # Errors
    /// Returns an actionable error for invalid ids, concurrent jobs, cancellation,
    /// network, integrity, archive, or filesystem failures.
    #[allow(clippy::too_many_lines)]
    pub fn install(
        &self,
        id: &str,
        progress: impl Fn(InstallProgress) + Send + Sync,
    ) -> Result<(), AppError> {
        let spec = self.spec(id)?;
        let token = CancelToken::new();
        {
            let mut current = self
                .current
                .lock()
                .map_err(|_| failure("Voice installer lock failed."))?;
            if current.is_some() {
                return Err(failure("A voice installation is already running."));
            }
            *current = Some(token.clone());
        }
        let _job = Job(&self.current);
        let deadline = Instant::now() + spec.limits.timeout;
        let mut received = 0;
        let emit = |phase: &str, received| {
            progress(InstallProgress {
                voice_id: id.into(),
                phase: phase.into(),
                received,
                total: spec.size,
            });
        };
        let result = (|| {
            check(&token, deadline)?;
            fs::create_dir_all(&self.root)?;
            directory(&self.root)?;
            let base = self.root.join(&spec.id);
            fs::create_dir_all(&base)?;
            directory(&base)?;
            let lock_path = base.join("install.lock");
            match fs::symlink_metadata(&lock_path) {
                Ok(_) => regular(&lock_path)?,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let lock = File::options()
                .create(true)
                .truncate(false)
                .write(true)
                .open(lock_path)?;
            lock.try_lock()
                .map_err(|_| failure("A voice installation is already running."))?;
            let scratch = tempfile::Builder::new().prefix(".job-").tempdir_in(&base)?;
            let archive_path = scratch.path().join("download.tar.bz2");
            let mut output = File::create(&archive_path)?;
            emit("downloading", received);
            check(&token, deadline)?;
            let mut input = (self.download)(spec, &token, deadline)?;
            let mut hasher = Sha256::new();
            let mut buffer = vec![0; 64 * 1024];
            loop {
                check(&token, deadline)?;
                let count = input.read(&mut buffer).map_err(|error| {
                    // reqwest's body errors can retain signed redirect URLs.
                    // Expose the I/O category, never that transient query string.
                    failure(&format!(
                        "Voice download interrupted; check the connection and Retry ({}).",
                        error.kind()
                    ))
                })?;
                check(&token, deadline)?;
                if count == 0 {
                    break;
                }
                received = received
                    .checked_add(
                        u32::try_from(count)
                            .map_err(|_| failure("Voice download is too large."))?,
                    )
                    .filter(|size| *size <= spec.size)
                    .ok_or_else(|| failure("Voice download exceeds its pinned size."))?;
                output.write_all(&buffer[..count])?;
                hasher.update(&buffer[..count]);
                emit("downloading", received);
            }
            output.sync_all()?;
            emit("verifying", received);
            check(&token, deadline)?;
            if received != spec.size || format!("{:x}", hasher.finalize()) != spec.archive_hash {
                return Err(failure("Voice checksum mismatch; retry Install voice."));
            }
            let generation = tempfile::Builder::new()
                .prefix(GENERATION_PREFIX)
                .tempdir_in(&base)?;
            emit("installing", received);
            check(&token, deadline)?;
            archive::extract(&archive_path, generation.path(), spec, &token, deadline)?;
            fs::write(generation.path().join("NOTICE.txt"), &spec.notice)?;
            archive::verify(generation.path(), spec, &token, deadline)?;
            let name = generation
                .path()
                .file_name()
                .and_then(|name| name.to_str())
                .ok_or_else(|| failure("Invalid voice generation path."))?;
            let mut marker = tempfile::NamedTempFile::new_in(&base)?;
            marker.write_all(name.as_bytes())?;
            marker.as_file().sync_all()?;
            // Cancellation and publication have one ordering point. No callbacks
            // under this lock: callers may cancel from their progress callback.
            let current = self
                .current
                .lock()
                .map_err(|_| failure("Voice installer lock failed."))?;
            check(&token, deadline)?;
            marker
                .persist(base.join("current"))
                .map_err(|error| AppError::from(error.error))?;
            let _installed = generation.keep();
            drop(current);
            emit("ready", received);
            Ok(())
        })();
        if result.is_err() && token.is_cancelled() {
            emit("cancelled", received);
            return Err(failure(
                "Voice installation cancelled; retry Install voice when ready.",
            ));
        }
        result
    }

    fn verify(&self, spec: &VoiceSpec) -> Result<PathBuf, AppError> {
        let (_, selected) = current_marker(&self.root, &spec.id)?;
        verify_generation(&selected, spec)?;
        Ok(selected)
    }

    /// Cancels the current job, or does nothing when idle.
    pub fn cancel(&self) {
        if let Ok(current) = self.current.lock()
            && let Some(token) = current.as_ref()
        {
            token.cancel();
        }
    }
}

/// Checks the pinned manifest, notice, and every file byte of one generation.
///
/// Returns the size of each content file by its generation-relative path.
///
/// # Errors
/// Returns an error for a missing, linked, oversized, or changed generation.
pub(crate) fn verify_generation(
    generation: &Path,
    spec: &VoiceSpec,
) -> Result<BTreeMap<String, u64>, AppError> {
    directory(generation)?;
    let deadline = Instant::now() + spec.limits.timeout;
    archive::verify(generation, spec, &CancelToken::new(), deadline)
}

/// Reads the selected generation marker without hashing installed files.
///
/// # Errors
/// Returns an error when the marker is missing, unreadable, or malformed.
pub fn current_marker(root: &Path, id: &str) -> Result<(String, PathBuf), AppError> {
    directory(root)?;
    let base = root.join(id);
    directory(&base)?;
    let marker = base.join("current");
    regular(&marker)?;
    let name = read_small(&marker, 128)?;
    let name = std::str::from_utf8(&name)
        .map_err(|_| failure("Invalid voice install marker."))?
        .to_owned();
    if !name.starts_with(GENERATION_PREFIX)
        || name.len() <= GENERATION_PREFIX.len()
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err(failure("Invalid voice install marker."));
    }
    let selected = base.join(&name);
    Ok((name, selected))
}

/// Revalidates every pinned file of one installed voice before native parsing.
///
/// # Errors
/// Returns Install voice guidance for a missing or damaged installation.
pub fn verify_installed(root: &Path, id: &str) -> Result<PathBuf, AppError> {
    let installer = VoiceInstaller::new(root.to_path_buf());
    let spec = installer.spec(id)?;
    installer.verify(spec).map_err(|error| {
        failure(&format!(
            "Install voice: “{}” is missing or damaged ({error}).",
            spec.name
        ))
    })
}

struct Job<'a>(&'a Mutex<Option<CancelToken>>);

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if let Ok(mut current) = self.0.lock() {
            *current = None;
        }
    }
}

fn failure(message: &str) -> AppError {
    AppError::Tts(message.into())
}

fn check(token: &CancelToken, deadline: Instant) -> Result<(), AppError> {
    if token.is_cancelled() {
        return Err(failure("Voice installation cancelled."));
    }
    if Instant::now() >= deadline {
        return Err(failure(
            "Voice installation timed out; retry Install voice.",
        ));
    }
    Ok(())
}

fn directory(path: &Path) -> Result<(), AppError> {
    if !fs::symlink_metadata(path)?.is_dir() {
        return Err(failure("Voice path must be a real directory, not a link."));
    }
    Ok(())
}

fn regular(path: &Path) -> Result<(), AppError> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err(failure("Voice file must be a regular file, not a link."));
    }
    Ok(())
}

fn read_small(path: &Path, limit: u64) -> Result<Vec<u8>, AppError> {
    regular(path)?;
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(failure("Voice metadata exceeds its limit."));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests;
