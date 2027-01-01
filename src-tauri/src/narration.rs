//! Application-owned narration and reached-chunk persistence.
//!
//! Every playback session freezes its book and source locators. Queue generation
//! barriers discard late events after seeks; reader unmounting cannot detach the
//! progress writer or leave playing audio without application controls.
//!
//! [`Narration`] owns the audio queue. Callers hand it a [`Control`] with
//! [`Narration::accept`], which records at once which start is the newest and
//! whether to pause, and then [`Narration::run`] it where blocking is allowed.
//! The audio output and the event receiver are its two seams.

use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;

use serde::{Deserialize, Serialize};
use specta::Type;

use crate::audio::{
    AudioCache, AudioQueue, AudioSink, AudioState, Enhancement, MAX_VOLUME, PlaybackEvent,
    QueueLimits, SinkNotifier, Sound, Utterance, VoiceSettings, validate_volume,
};
use crate::document::SentenceLocator;
use crate::error::AppError;
use crate::infra::db::{self, Book, BookFormat, Database};
use crate::library;
use crate::progress::ProgressWriter;
use crate::tts::{ProviderRegistry, Support};

/// Native event followed by the global player.
pub const NARRATION_EVENT: &str = "narration";
const MAX_BOOK_TEXT_BYTES: usize = 16 * 1024 * 1024;
const MAX_CHUNKS: usize = 100_000;
const VOICE_SETTING_KEY: &str = "voice.id";
const RATE_SETTING_KEY: &str = "voice.rate";
const VOLUME_SETTING_KEY: &str = "voice.volume";
const DEFAULT_VOLUME: f32 = 1.0;
const VOLUME_LIMIT_SETTING_KEY: &str = "voice.volume_limit";
/// How far the volume can be allowed to go; the first one is the default.
const VOLUME_LIMITS: [f32; 3] = [1.0, 1.5, MAX_VOLUME];
const ENHANCE_SETTING_KEY: &str = "voice.enhance";
const BOOST_SETTING_KEY: &str = "voice.boost";

const FAVORITE_VOICES_SETTING_KEY: &str = "voice.favorites";
const MAX_FAVORITE_VOICES: usize = 256;

/// An installed voice.
#[derive(Debug, Clone, Serialize, Type)]
pub struct VoiceInfo {
    /// Stable voice id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// BCP 47 language.
    pub language: String,
}

/// Provider availability, voices and supported speaking rates.
#[derive(Debug, Clone, Serialize, Type)]
pub struct ProviderInfo {
    /// Stable provider id.
    pub id: String,
    /// Display name.
    pub name: String,
    /// Whether the provider is currently selectable.
    pub available: bool,
    /// Actionable unavailability explanation.
    pub reason: Option<String>,
    /// Installed voices.
    pub voices: Vec<VoiceInfo>,
    /// Minimum speech-rate multiplier.
    pub rate_min: f32,
    /// Maximum speech-rate multiplier.
    pub rate_max: f32,
}

/// Persisted voice preference; voice and rate are absent before the first
/// choice, while the volume defaults to full volume.
#[derive(Debug, Clone, Serialize, Type)]
pub struct StoredVoiceSettings {
    /// Selected catalog voice id.
    pub voice: Option<String>,
    /// Speaking-rate multiplier.
    pub rate: Option<f32>,
    /// Playback volume between 0.0 and the limit.
    pub volume: Option<f32>,
    /// Loudest volume the user allows: 1.0, 1.5, or 2.0.
    pub volume_limit: Option<f32>,
    /// How synthesized speech is processed; on unless changed.
    pub enhancement: Enhancement,
}

/// Parses a stored volume, falling back to full volume when missing or invalid.
fn parse_volume(value: Option<&str>) -> f32 {
    value
        .and_then(|value| value.parse::<f32>().ok())
        .filter(|volume| (0.0..=MAX_VOLUME).contains(volume))
        .unwrap_or(DEFAULT_VOLUME)
}

/// Parses a stored volume limit, falling back to the lowest when missing or invalid.
fn parse_volume_limit(value: Option<&str>) -> f32 {
    value
        .and_then(|value| value.parse().ok())
        .filter(|limit| VOLUME_LIMITS.contains(limit))
        .unwrap_or(VOLUME_LIMITS[0])
}

/// Reads the volume limit, and the volume it bounds.
fn stored_volume(connection: &rusqlite::Connection) -> Result<(f32, f32), AppError> {
    let limit = db::setting(connection, VOLUME_LIMIT_SETTING_KEY)?;
    let limit = parse_volume_limit(limit.as_deref());
    let volume = db::setting(connection, VOLUME_SETTING_KEY)?;
    Ok((limit, parse_volume(volume.as_deref()).min(limit)))
}

/// Reads the enhancement: on unless it was explicitly turned off, and boosted
/// only when that was explicitly turned on.
fn stored_enhancement(connection: &rusqlite::Connection) -> Result<Enhancement, AppError> {
    let is = |key, wanted| -> Result<bool, AppError> {
        Ok(db::setting(connection, key)?.as_deref() == Some(wanted))
    };
    Ok(if is(ENHANCE_SETTING_KEY, "false")? {
        Enhancement::Off
    } else if is(BOOST_SETTING_KEY, "true")? {
        Enhancement::Boost
    } else {
        Enhancement::On
    })
}

/// Source-addressed speech, including the existing opaque EPUB checkpoint.
#[derive(Debug, Clone, Deserialize, Type)]
pub struct ChunkInput {
    /// Section id.
    pub section: String,
    /// Start in the section's UTF-16 source coordinates.
    pub start: u32,
    /// Exclusive end in those same coordinates.
    pub end: u32,
    /// Speech text, never executable markup.
    pub text: String,
    /// The reader's serialized version-2 source anchor. Keeping it opaque also
    /// preserves JavaScript quotes cut at a UTF-16 surrogate boundary.
    pub locator: String,
}

/// An explicit request to start or replace the narrated book.
#[derive(Debug, Clone, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    /// Existing library record.
    pub book_id: i32,
    /// Content identity of that record.
    pub book_hash: String,
    /// Opaque client session identity, echoed on every event.
    pub session_id: String,
    /// Ordered source chunks, including successive chapters.
    pub chunks: Vec<ChunkInput>,
    /// Starting chunk.
    pub index: u32,
    /// Provider id.
    pub provider: String,
    /// Voice id.
    pub voice: String,
    /// Pitch-preserving synthesis rate.
    pub rate: f32,
}

/// A session-bound event. Prefetch is never projected as reached progress.
#[derive(Debug, Clone, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NarrationEvent {
    /// started, buffering, ended, or error.
    pub kind: String,
    /// Client identity.
    pub session_id: String,
    /// Narrated library record.
    pub book_id: i32,
    /// Selected or reached chunk.
    pub index: u32,
    /// Error information when relevant.
    pub message: Option<String>,
}

/// Locator version the reader of each format writes and restores.
///
/// # Errors
/// Rejects a request whose identity does not match the saved record.
fn locator_version(book: &Book, requested_hash: &str) -> Result<i64, AppError> {
    if book.content_hash != requested_hash {
        return Err(AppError::Validation(
            "the narrated book identity does not match the library".into(),
        ));
    }
    Ok(match book.format {
        BookFormat::Epub => 2,
        BookFormat::Pdf => 3,
    })
}

struct Session {
    request: StartRequest,
    locator_version: i64,
    epoch: u64,
    generation: u64,
    reached: usize,
}

impl Session {
    fn payload(&self, kind: &str, message: Option<String>) -> NarrationEvent {
        NarrationEvent {
            kind: kind.into(),
            session_id: self.request.session_id.clone(),
            book_id: self.request.book_id,
            index: u32::try_from(self.reached).unwrap_or(u32::MAX),
            message,
        }
    }

    fn persist(&self, database: &Database, writer: &ProgressWriter) -> Result<(), AppError> {
        let chunk = self
            .request
            .chunks
            .get(self.reached)
            .ok_or_else(|| AppError::Validation("the narration chunk is unavailable".into()))?;
        library::queue_progress(
            database,
            writer,
            i64::from(self.request.book_id),
            chunk.locator.clone(),
            self.locator_version,
            i64::try_from(self.reached)
                .map_err(|_| AppError::Validation("the chunk index is too large".into()))?,
        )?;
        Ok(())
    }

    fn record(
        &mut self,
        event: PlaybackEvent,
        database: &Database,
        writer: &ProgressWriter,
    ) -> Result<Option<NarrationEvent>, AppError> {
        let generation = match &event {
            PlaybackEvent::SentenceStarted { generation, .. }
            | PlaybackEvent::Error { generation, .. }
            | PlaybackEvent::Ended { generation }
            | PlaybackEvent::Buffering { generation } => *generation,
        };
        if generation != self.generation {
            return Ok(None);
        }
        let payload = match event {
            PlaybackEvent::SentenceStarted { index, .. } => {
                self.reached = index;
                self.persist(database, writer)?;
                self.payload("started", None)
            }
            PlaybackEvent::Buffering { .. } => self.payload("buffering", None),
            PlaybackEvent::Ended { .. } => {
                writer.flush()?;
                self.payload("ended", None)
            }
            PlaybackEvent::Error { error, .. } => {
                // A failed prefetch must not skip the tail of the last audible chunk.
                writer.flush()?;
                self.payload("error", Some(error.to_string()))
            }
        };
        Ok(Some(payload))
    }
}

/// One playback control.
#[derive(Debug, Clone)]
pub enum Control {
    /// Starts or replaces the narrated book.
    Start(StartRequest),
    /// Holds playback at the current frame.
    Pause,
    /// Continues from the held frame.
    Resume,
    /// Restarts playback at one chunk.
    Seek(u32),
    /// Switches voice or rate, restarting the current chunk with it.
    Voice(VoiceSettings),
    /// Stops playback and cancels synthesis.
    Stop,
}

/// A [`Control`] whose intent is recorded; hand it to [`Narration::run`].
#[must_use = "an accepted control does nothing until it runs"]
#[derive(Debug)]
pub struct Accepted {
    control: Control,
    /// The newest start when this was accepted; a start is its own.
    epoch: u64,
}

/// Turns the queue's notifier into the sink of an already opened output.
pub type SinkBuilder = Box<dyn FnOnce(SinkNotifier) -> Box<dyn AudioSink>>;

/// Opens the audio output of one session, failing before a queue exists.
pub type OpenOutput = Box<dyn Fn() -> Result<SinkBuilder, AppError> + Send + Sync>;

/// Receives every event of the current session.
type Emit = Arc<dyn Fn(NarrationEvent) + Send + Sync>;

#[cfg(feature = "neural-tts")]
fn default_output() -> Result<SinkBuilder, AppError> {
    let device = crate::audio::output_device()?;
    Ok(Box::new(|notifier| {
        Box::new(crate::audio::sink(device, notifier))
    }))
}

#[cfg(not(feature = "neural-tts"))]
fn default_output() -> Result<SinkBuilder, AppError> {
    Err(no_engine())
}

/// Explains disabled runtime builds rather than pretending speech works.
fn no_engine() -> AppError {
    AppError::Tts("This build has no speech engine. Install the narration-enabled alpha.".into())
}

/// Validates the actual IPC input before replacing any audio or stored state.
///
/// # Errors
/// Returns validation errors for empty, malformed or resource-unbounded input.
fn validate_request(request: &StartRequest) -> Result<(), AppError> {
    if request.session_id.is_empty()
        || request.session_id.len() > 128
        || request.book_id <= 0
        || request.chunks.is_empty()
        || request.chunks.len() > MAX_CHUNKS
        || usize::try_from(request.index).map_or(true, |i| i >= request.chunks.len())
    {
        return Err(AppError::Validation(
            "there is no valid sentence to read at this position".into(),
        ));
    }
    let mut bytes = 0usize;
    for chunk in &request.chunks {
        bytes = bytes.saturating_add(chunk.text.len());
        if chunk.section.is_empty()
            || chunk.section.len() > 2048
            || chunk.text.trim().is_empty()
            || chunk.text.contains('\0')
            || chunk.text.len() > 64 * 1024
            || chunk.start >= chunk.end
            || usize::try_from(chunk.end - chunk.start).ok()
                != Some(chunk.text.encode_utf16().count())
            || chunk.locator.is_empty()
            || chunk.locator.len() > 4096
            || bytes > MAX_BOOK_TEXT_BYTES
        {
            return Err(AppError::Validation(
                "the book contains an invalid or oversized narration chunk".into(),
            ));
        }
    }
    Ok(())
}

fn parse_favorite_voices(stored: Option<&str>) -> Vec<String> {
    stored
        .and_then(|value| serde_json::from_str::<Vec<String>>(value).ok())
        .unwrap_or_default()
}

fn chunk_index(index: u32) -> Result<usize, AppError> {
    usize::try_from(index).map_err(|_| AppError::Validation("the chunk index is too large".into()))
}

fn started(session: &mut Option<Session>) -> Result<&mut Session, AppError> {
    session
        .as_mut()
        .ok_or_else(|| AppError::Validation("narration has not started".into()))
}

/// Owns narration, its queue included, independently of the visible reader.
pub struct Narration {
    registry: ProviderRegistry,
    /// The live queue, if any; also refuses new ones after shutdown.
    audio: Arc<AudioState>,
    limits: QueueLimits,
    open_output: OpenOutput,
    emit: Emit,
    /// Synthesized audio reused across queues.
    cache: Arc<AudioCache>,
    database: Arc<Database>,
    writer: Arc<ProgressWriter>,
    session: Arc<Mutex<Option<Session>>>,
    admitted: Arc<AtomicU64>,
    paused: AtomicBool,
    operation: Mutex<()>,
    forwarder: Mutex<Option<JoinHandle<()>>>,
}

impl Narration {
    /// Builds a dormant catalogue; no inference or device opens at startup.
    /// `emit` receives session events on a background thread.
    #[must_use]
    pub fn new(
        root: &Path,
        database: Arc<Database>,
        writer: Arc<ProgressWriter>,
        emit: impl Fn(NarrationEvent) + Send + Sync + 'static,
    ) -> Self {
        #[allow(unused_mut)]
        let mut registry = ProviderRegistry::new();
        #[cfg(feature = "neural-tts")]
        {
            registry.register(Arc::new(crate::tts::piper::PiperEngine::new(root)));
            registry.register(Arc::new(crate::tts::kokoro::KokoroProvider::new(
                root,
                crate::voices::kokoro::pinned(),
            )));
        }
        let _ = root;
        Self::with_adapters(
            registry,
            Box::new(default_output),
            QueueLimits::default(),
            database,
            writer,
            emit,
        )
    }

    /// Like [`Narration::new`], with its engines, output, and look-ahead given.
    fn with_adapters(
        registry: ProviderRegistry,
        open_output: OpenOutput,
        limits: QueueLimits,
        database: Arc<Database>,
        writer: Arc<ProgressWriter>,
        emit: impl Fn(NarrationEvent) + Send + Sync + 'static,
    ) -> Self {
        Self {
            registry,
            audio: Arc::default(),
            limits,
            open_output,
            emit: Arc::new(emit),
            cache: Arc::default(),
            database,
            writer,
            session: Arc::new(Mutex::new(None)),
            admitted: Arc::new(AtomicU64::new(0)),
            paused: AtomicBool::new(false),
            operation: Mutex::new(()),
            forwarder: Mutex::new(None),
        }
    }

    /// Records the intent of `control` before slower work can delay it; never
    /// blocks. Other controls take effect in the order they run.
    ///
    /// A newer start supersedes older ones from here on, and a start that is
    /// still opening its output follows a pause or resume accepted meanwhile.
    ///
    /// # Errors
    /// Returns validation errors for an invalid start, which changes nothing.
    pub fn accept(&self, control: Control) -> Result<Accepted, AppError> {
        let epoch = match &control {
            Control::Start(request) => {
                validate_request(request)?;
                self.paused.store(false, Ordering::Release);
                // Read in the same step, so two starts never share an epoch.
                self.admitted.fetch_add(1, Ordering::AcqRel) + 1
            }
            Control::Pause | Control::Resume => {
                let paused = matches!(control, Control::Pause);
                self.paused.store(paused, Ordering::Release);
                self.admitted.load(Ordering::Acquire)
            }
            Control::Seek(_) | Control::Voice(_) | Control::Stop => {
                self.admitted.load(Ordering::Acquire)
            }
        };
        Ok(Accepted { control, epoch })
    }

    /// Applies an accepted control, blocking while devices and models open.
    ///
    /// # Errors
    /// Returns validation, provider, device, database, or lifecycle errors, and
    /// a validation error for a start that a newer one superseded.
    pub fn run(&self, accepted: Accepted) -> Result<(), AppError> {
        let _operation = self.operation()?;
        match accepted.control {
            Control::Start(request) => self.start(request, accepted.epoch),
            Control::Pause => {
                self.adjust_session(AudioQueue::pause)?;
                self.writer.flush()
            }
            Control::Resume => self.adjust_session(AudioQueue::resume),
            Control::Seek(index) => self.seek(index),
            Control::Voice(voice) => self.adjust_session(|queue| {
                // Resolve the available engine that owns the voice before any
                // mutation, so an unknown voice, unavailable engine, or
                // unsupported rate leaves the current playback intact.
                let engine = self.registry.resolve_voice(&voice.voice, voice.rate)?;
                queue.set_voice(engine, voice)
            }),
            Control::Stop => {
                self.adjust_session(AudioQueue::stop)?;
                self.writer.flush()
            }
        }
    }

    /// Stops playback for good and waits until its last progress is recorded.
    pub fn shutdown(&self) {
        self.audio.shutdown();
        self.join_events();
    }

    /// Reports provider availability, never fabricated system voices.
    #[must_use]
    pub fn providers(&self) -> Vec<ProviderInfo> {
        self.registry
            .list()
            .into_iter()
            .map(|p| {
                let reason = match p.availability {
                    Support::Supported => None,
                    Support::Unsupported(r) => Some(r),
                };
                // A disabled provider has nothing to select, even when it can
                // name the voices it would offer.
                let voices = if reason.is_none() {
                    p.capabilities.voices
                } else {
                    Vec::new()
                };
                ProviderInfo {
                    id: p.id,
                    name: p.display_name,
                    available: reason.is_none(),
                    reason,
                    rate_min: p.capabilities.rate_range.0,
                    rate_max: p.capabilities.rate_range.1,
                    voices: voices
                        .into_iter()
                        .map(|v| VoiceInfo {
                            id: v.id,
                            name: v.name,
                            language: v.language,
                        })
                        .collect(),
                }
            })
            .collect()
    }

    /// Reads the persisted voice preference.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn voice_settings(&self) -> Result<StoredVoiceSettings, AppError> {
        self.database.with(|connection| {
            let voice = crate::infra::db::setting(connection, VOICE_SETTING_KEY)?;
            let rate = crate::infra::db::setting(connection, RATE_SETTING_KEY)?
                .and_then(|value| value.parse::<f32>().ok())
                .filter(|rate| rate.is_finite());
            let (volume_limit, volume) = stored_volume(connection)?;
            Ok(StoredVoiceSettings {
                voice,
                rate,
                volume: Some(volume),
                volume_limit: Some(volume_limit),
                enhancement: stored_enhancement(connection)?,
            })
        })
    }

    /// Reads the persisted playback volume, defaulting to full volume when
    /// missing or invalid, and never over the volume limit.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn volume(&self) -> Result<f32, AppError> {
        self.database
            .with(|connection| Ok(stored_volume(connection)?.1))
    }

    /// Persists the selected catalog voice and speaking rate.
    ///
    /// # Errors
    /// Returns validation errors for an empty or oversized id, or database errors.
    pub fn save_voice_settings(&self, voice: &str, rate: f32) -> Result<(), AppError> {
        if voice.is_empty() || voice.len() > 128 || !rate.is_finite() {
            return Err(AppError::Validation("invalid voice settings".into()));
        }
        self.database.with(|connection| {
            crate::infra::db::set_setting(connection, VOICE_SETTING_KEY, voice)?;
            crate::infra::db::set_setting(connection, RATE_SETTING_KEY, &rate.to_string())
        })
    }

    /// Persists the playback volume, rejecting values over the volume limit.
    ///
    /// # Errors
    /// Returns validation errors for an out-of-range or non-finite volume, and
    /// database errors when the write fails.
    pub fn save_volume(&self, volume: f32) -> Result<(), AppError> {
        self.check_volume(volume)?;
        self.database.with(|connection| {
            crate::infra::db::set_setting(connection, VOLUME_SETTING_KEY, &volume.to_string())
        })
    }

    /// Rejects a volume that is not a number from zero to the volume limit.
    fn check_volume(&self, volume: f32) -> Result<(), AppError> {
        validate_volume(volume)?;
        let (limit, _) = self.database.with(|connection| stored_volume(connection))?;
        if volume > limit {
            return Err(AppError::Validation(format!(
                "the volume limit is {}%",
                limit * 100.0
            )));
        }
        Ok(())
    }

    /// Persists how far the volume goes, and lowers a louder volume to it, live
    /// and stored.
    ///
    /// # Errors
    /// Returns validation errors for a limit that is not offered, database
    /// errors, and queue control errors.
    pub fn set_volume_limit(&self, limit: f32) -> Result<(), AppError> {
        if !VOLUME_LIMITS.contains(&limit) {
            return Err(AppError::Validation(format!(
                "the volume limit must be one of {VOLUME_LIMITS:?}"
            )));
        }
        // As for the volume, a start in progress reads the stored value.
        let _operation = self.operation()?;
        let lowered = self.database.with(|connection| {
            // Both or neither: a volume over its limit must not stay stored.
            let transaction = connection.transaction()?;
            let (_, volume) = stored_volume(&transaction)?;
            db::set_setting(&transaction, VOLUME_LIMIT_SETTING_KEY, &limit.to_string())?;
            let lowered = volume > limit;
            if lowered {
                db::set_setting(&transaction, VOLUME_SETTING_KEY, &limit.to_string())?;
            }
            transaction.commit()?;
            Ok(lowered)
        })?;
        if lowered && self.audio.has_queue() {
            self.audio.with_queue(|queue| queue.set_volume(limit))?;
        }
        Ok(())
    }

    /// Applies `volume` to the live queue when one exists and persists it.
    ///
    /// Having no active queue is not an error: the value is still stored for
    /// the next narration session.
    ///
    /// # Errors
    /// Returns validation errors for an out-of-range or non-finite volume,
    /// queue control errors, and database errors when the write fails.
    pub fn set_volume(&self, volume: f32) -> Result<(), AppError> {
        // A start in progress reads the stored volume for its new queue, so the
        // change must land wholly before or after it.
        let _operation = self.operation()?;
        self.check_volume(volume)?;
        if self.audio.has_queue() {
            self.audio.with_queue(|queue| queue.set_volume(volume))?;
        }
        self.save_volume(volume)
    }

    /// Reads how speech is enhanced, on when missing or invalid.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn enhancement(&self) -> Result<Enhancement, AppError> {
        self.database
            .with(|connection| stored_enhancement(connection))
    }

    /// Persists how speech is enhanced and restarts the current sentence of
    /// a live queue with it. Without a queue the next session uses it.
    ///
    /// # Errors
    /// Returns database errors and queue control errors.
    pub fn set_enhancement(&self, enhancement: Enhancement) -> Result<(), AppError> {
        // As for the volume, a start in progress reads the stored value.
        let _operation = self.operation()?;
        self.database.with(|connection| {
            // Two settings, so a build without the boost still reads the first.
            let transaction = connection.transaction()?;
            let (enhance, boost) = (
                enhancement != Enhancement::Off,
                enhancement == Enhancement::Boost,
            );
            db::set_setting(&transaction, ENHANCE_SETTING_KEY, &enhance.to_string())?;
            db::set_setting(&transaction, BOOST_SETTING_KEY, &boost.to_string())?;
            Ok(transaction.commit()?)
        })?;
        self.adjust_queue(|queue| queue.set_enhancement(enhancement))
    }

    fn session(&self) -> Result<MutexGuard<'_, Option<Session>>, AppError> {
        self.session
            .lock()
            .map_err(|_| AppError::Internal("narration session lock poisoned".into()))
    }

    /// Changes the queue of `session` and rejects its events from before the
    /// change. Call with the operation lock held.
    fn change(
        &self,
        session: &mut Session,
        change: impl FnOnce(&AudioQueue) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        session.generation = self.audio.with_queue(|queue| {
            change(queue)?;
            queue.control_generation()
        })?;
        Ok(())
    }

    /// Changes a live queue; without one there is nothing to do.
    fn adjust_queue(
        &self,
        change: impl FnOnce(&AudioQueue) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        match self.session()?.as_mut() {
            Some(session) if self.audio.has_queue() => self.change(session, change),
            _ => Ok(()),
        }
    }

    /// Changes the queue of a started session.
    fn adjust_session(
        &self,
        change: impl FnOnce(&AudioQueue) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let mut state = self.session()?;
        self.change(started(&mut state)?, change)
    }

    fn seek(&self, index: u32) -> Result<(), AppError> {
        let index = chunk_index(index)?;
        let mut state = self.session()?;
        let session = started(&mut state)?;
        self.change(session, |queue| queue.seek(index))?;
        // Nothing will play to report the new place while paused.
        if self.paused.load(Ordering::Acquire) {
            session.reached = index;
            session.persist(&self.database, &self.writer)?;
        }
        Ok(())
    }

    /// Reads the voice ids marked as favorites.
    ///
    /// A missing or unreadable stored value reads as an empty list.
    ///
    /// # Errors
    /// Returns database errors.
    pub fn favorite_voices(&self) -> Result<Vec<String>, AppError> {
        self.database.with(|connection| {
            let stored = db::setting(connection, FAVORITE_VOICES_SETTING_KEY)?;
            Ok(parse_favorite_voices(stored.as_deref()))
        })
    }

    /// Adds or removes one voice id and returns the persisted favorites.
    ///
    /// The read and write share one connection lock so rapid toggles cannot
    /// overwrite each other.
    ///
    /// # Errors
    /// Returns validation errors for an empty or oversized id, or when adding
    /// would exceed 256 favorites, and database errors when the write fails.
    pub fn set_favorite_voice(&self, id: &str, favorite: bool) -> Result<Vec<String>, AppError> {
        if id.is_empty() || id.len() > 128 {
            return Err(AppError::Validation(
                "voice id must be between 1 and 128 bytes".into(),
            ));
        }
        self.database.with(|connection| {
            let stored = db::setting(connection, FAVORITE_VOICES_SETTING_KEY)?;
            let mut favorites = parse_favorite_voices(stored.as_deref());
            if favorite {
                if !favorites.iter().any(|existing| existing == id) {
                    if favorites.len() >= MAX_FAVORITE_VOICES {
                        return Err(AppError::Validation(
                            "no more than 256 favorite voices are allowed".into(),
                        ));
                    }
                    favorites.push(id.to_owned());
                }
            } else {
                favorites.retain(|existing| existing != id);
            }
            let encoded = serde_json::to_string(&favorites).map_err(|error| {
                AppError::Internal(format!("favorite voices could not be encoded: {error}"))
            })?;
            db::set_setting(connection, FAVORITE_VOICES_SETTING_KEY, &encoded)?;
            Ok(favorites)
        })
    }

    fn operation(&self) -> Result<MutexGuard<'_, ()>, AppError> {
        self.operation
            .lock()
            .map_err(|_| AppError::Internal("narration control lock poisoned".into()))
    }

    /// How a new session sounds: the requested voice with the stored settings.
    /// Call with the operation lock held until the queue is installed.
    fn sound(&self, request: &StartRequest) -> Result<Sound, AppError> {
        Ok(Sound {
            voice: VoiceSettings {
                voice: request.voice.clone(),
                rate: request.rate,
            },
            enhancement: self.enhancement()?,
        })
    }

    /// Starts one frozen book session on a fresh queue.
    fn start(&self, request: StartRequest, epoch: u64) -> Result<(), AppError> {
        let current = || {
            if epoch == self.admitted.load(Ordering::Acquire) {
                Ok(())
            } else {
                Err(AppError::Validation("narration request superseded".into()))
            }
        };
        current()?;
        if self.registry.is_empty() {
            return Err(no_engine());
        }
        if self.audio.has_queue() {
            self.audio.with_queue(AudioQueue::stop)?;
        }
        self.writer.flush()?;
        let book = self
            .database
            .with(|c| db::get_book(c, i64::from(request.book_id)))?;
        let locator_version = locator_version(&book, &request.book_hash)?;
        let engine = self.registry.select(&request.provider)?;
        engine
            .capabilities()
            .validate(&request.voice, request.rate)?;
        let sound = self.sound(&request)?;
        let utterances = request
            .chunks
            .iter()
            .enumerate()
            .map(|(i, c)| Utterance {
                locator: SentenceLocator {
                    section: u32::try_from(i).unwrap_or(u32::MAX),
                    paragraph: 0,
                    sentence: 0,
                },
                text: c.text.clone(),
            })
            .collect();
        let sink = (self.open_output)()?;
        let (queue, events) = AudioQueue::spawn_with_cache(
            engine,
            sound,
            self.limits,
            Arc::clone(&self.cache),
            sink,
        )?;
        queue.set_volume(self.volume()?)?;
        drop(self.audio.replace(queue)?);
        self.join_events();
        current()?;
        let start = chunk_index(request.index)?;
        let mut state = self.session()?;
        let session = state.insert(Session {
            request,
            locator_version,
            epoch,
            generation: 0,
            reached: start,
        });
        // Pausing after the load could let a cached sentence be heard first.
        let paused = self.paused.load(Ordering::Acquire);
        self.change(session, |queue| {
            if paused {
                queue.pause()?;
            }
            queue.load(utterances, start)?;
            if paused { Ok(()) } else { queue.resume() }
        })?;
        drop(state);
        self.forward(events)
    }

    /// Forgets audio made with earlier voice files after `id` is installed.
    ///
    /// # Errors
    /// Returns lifecycle failures from the running queue.
    pub fn voice_installed(&self, id: &str) -> Result<(), AppError> {
        self.cache.invalidate();
        let _operation = self.operation()?;
        self.adjust_queue(|queue| queue.voice_installed(id))
    }

    /// Records and emits the events of one queue until that queue is dropped.
    fn forward(&self, events: Receiver<PlaybackEvent>) -> Result<(), AppError> {
        let state = Arc::clone(&self.session);
        let admitted = Arc::clone(&self.admitted);
        let database = Arc::clone(&self.database);
        let writer = Arc::clone(&self.writer);
        let emit = Arc::clone(&self.emit);
        // Weak, or this thread would keep alive the queue it waits on.
        let audio = Arc::downgrade(&self.audio);
        let task = std::thread::Builder::new()
            .name("narration-events".into())
            .spawn(move || {
                for event in events {
                    let Ok(mut state) = state.lock() else {
                        break;
                    };
                    let Some(session) = state.as_mut() else {
                        continue;
                    };
                    if session.epoch != admitted.load(Ordering::Acquire) {
                        continue;
                    }
                    let payload = match session.record(event, &database, &writer) {
                        Ok(Some(payload)) => payload,
                        Ok(None) => continue,
                        Err(error) => {
                            if let Some(audio) = audio.upgrade() {
                                let _ = audio.with_queue(AudioQueue::stop);
                            }
                            session.payload("error", Some(error.to_string()))
                        }
                    };
                    emit(payload);
                }
            })?;
        *self
            .forwarder
            .lock()
            .map_err(|_| AppError::Internal("narration event lock poisoned".into()))? = Some(task);
        Ok(())
    }

    /// Joins the event drain after its queue is closed, before final progress flush.
    fn join_events(&self) {
        let task = self
            .forwarder
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(task) = task {
            let _ = task.join();
        }
    }
}

#[cfg(test)]
mod switch_integration;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::db::{self, BookFormat};
    use std::time::Duration;

    fn request() -> StartRequest {
        StartRequest {
            book_id: 1,
            book_hash: "hash".into(),
            session_id: "first".into(),
            index: 0,
            provider: "piper".into(),
            voice: "english".into(),
            rate: 1.0,
            chunks: vec![
                ChunkInput {
                    section: "one".into(),
                    start: 0,
                    end: 4,
                    text: "One.".into(),
                    locator: "first-source-anchor".into(),
                },
                ChunkInput {
                    section: "two".into(),
                    start: 0,
                    end: 4,
                    text: "Two.".into(),
                    locator: "second-source-anchor".into(),
                },
            ],
        }
    }

    /// A dormant catalogue over an empty models directory.
    #[cfg(feature = "neural-tts")]
    fn dormant(root: &Path) -> Narration {
        let database = Arc::new(Database::open(&root.join("library.db")).unwrap());
        let writer = Arc::new(
            ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap(),
        );
        Narration::new(&root.join("models"), database, writer, |_| {})
    }

    fn narration_at(root: &Path) -> (Arc<Database>, Narration) {
        let database = Arc::new(Database::open(&root.join("library.db")).unwrap());
        let writer = Arc::new(
            ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap(),
        );
        let narration = Narration::new(&root.join("models"), Arc::clone(&database), writer, |_| {});
        (database, narration)
    }

    #[test]
    fn favorite_voices_round_trip_across_reopen() {
        let scratch = tempfile::tempdir().unwrap();
        {
            let (_database, narration) = narration_at(scratch.path());
            assert_eq!(narration.favorite_voices().unwrap(), Vec::<String>::new());
            assert_eq!(
                narration.set_favorite_voice("kokoro:one", true).unwrap(),
                ["kokoro:one"]
            );
            assert_eq!(
                narration.favorite_voices().unwrap(),
                ["kokoro:one".to_string()]
            );
        }
        let (_database, reopened) = narration_at(scratch.path());
        assert_eq!(
            reopened.favorite_voices().unwrap(),
            ["kokoro:one".to_string()]
        );
    }

    #[test]
    fn favorite_voices_ignore_duplicates_and_removing_an_absent_id() {
        let scratch = tempfile::tempdir().unwrap();
        let (_database, narration) = narration_at(scratch.path());
        assert_eq!(narration.set_favorite_voice("one", true).unwrap(), ["one"]);
        assert_eq!(
            narration.set_favorite_voice("two", true).unwrap(),
            ["one", "two"]
        );
        assert_eq!(
            narration.set_favorite_voice("one", true).unwrap(),
            ["one", "two"]
        );
        assert_eq!(
            narration.set_favorite_voice("absent", false).unwrap(),
            ["one", "two"]
        );
        assert_eq!(narration.set_favorite_voice("one", false).unwrap(), ["two"]);
    }

    #[test]
    fn favorite_voice_rejects_invalid_ids_and_more_than_256_favorites() {
        let scratch = tempfile::tempdir().unwrap();
        let (_database, narration) = narration_at(scratch.path());
        assert!(matches!(
            narration.set_favorite_voice("", true),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            narration.set_favorite_voice("", false),
            Err(AppError::Validation(_))
        ));
        let overlong = "a".repeat(129);
        assert!(matches!(
            narration.set_favorite_voice(&overlong, true),
            Err(AppError::Validation(_))
        ));
        let longest = "a".repeat(128);
        assert!(narration.set_favorite_voice(&longest, true).is_ok());
        for index in 0..255 {
            narration
                .set_favorite_voice(&format!("voice-{index}"), true)
                .unwrap();
        }
        assert_eq!(narration.favorite_voices().unwrap().len(), 256);
        assert!(matches!(
            narration.set_favorite_voice("overflow", true),
            Err(AppError::Validation(_))
        ));
        assert_eq!(narration.favorite_voices().unwrap().len(), 256);
        assert_eq!(
            narration.set_favorite_voice(&longest, true).unwrap().len(),
            256
        );
    }

    #[test]
    fn damaged_favorites_json_reads_as_empty_and_the_next_write_recovers() {
        let scratch = tempfile::tempdir().unwrap();
        let (database, narration) = narration_at(scratch.path());
        database
            .with(|connection| db::set_setting(connection, "voice.favorites", "{not json"))
            .unwrap();
        assert_eq!(narration.favorite_voices().unwrap(), Vec::<String>::new());
        assert_eq!(narration.set_favorite_voice("one", true).unwrap(), ["one"]);
    }

    #[cfg(feature = "neural-tts")]
    #[test]
    fn lists_piper_and_a_disabled_kokoro_with_its_specific_reason() {
        let scratch = tempfile::tempdir().unwrap();
        let providers = dormant(scratch.path()).providers();
        assert_eq!(
            providers.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
            ["piper", "kokoro"]
        );
        let kokoro = &providers[1];
        assert!(!kokoro.available);
        assert!(kokoro.voices.is_empty(), "no voice may be offered");
        let reason = kokoro.reason.as_deref().expect("a capability reason");
        assert!(
            reason.contains("Kokoro") && reason.contains("not installed"),
            "{reason}"
        );
        // Piper keeps its own guidance.
        assert!(
            providers[0]
                .reason
                .as_deref()
                .unwrap()
                .contains("Install voice")
        );
    }

    #[test]
    fn start_input_rejects_nul_and_mismatched_source_offsets_without_native_inference() {
        let mut input = request();
        assert!(validate_request(&input).is_ok());
        input.chunks[0].text = "\0ne.".into();
        assert!(validate_request(&input).is_err());
        input.chunks[0].text = "😀.".into();
        input.chunks[0].end = 3;
        assert!(validate_request(&input).is_ok());
        input.chunks[0].end = 2;
        assert!(validate_request(&input).is_err());
    }

    #[test]
    fn reached_progress_ignores_old_generations_and_never_saves_failed_prefetch() {
        let scratch = tempfile::tempdir().unwrap();
        let database = Arc::new(Database::open(&scratch.path().join("library.db")).unwrap());
        database
            .with(|c| {
                db::upsert_book(
                    c,
                    &db::NewBook {
                        content_hash: "hash".into(),
                        format: BookFormat::Epub,
                        path: "fixture.epub".into(),
                        title: "Fixture".into(),
                        author: None,
                    },
                )
            })
            .unwrap();
        let writer = ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap();
        let mut session = Session {
            request: request(),
            locator_version: 2,
            epoch: 1,
            generation: 5,
            reached: 0,
        };
        let started = |generation, index| PlaybackEvent::SentenceStarted {
            generation,
            index,
            locator: crate::document::SentenceLocator {
                section: 0,
                paragraph: 0,
                sentence: 0,
            },
        };
        assert!(
            session
                .record(started(4, 1), &database, &writer)
                .unwrap()
                .is_none()
        );
        assert!(
            database
                .with(|c| db::get_book(c, 1))
                .unwrap()
                .progress
                .is_none()
        );
        let payload = session
            .record(started(5, 0), &database, &writer)
            .unwrap()
            .unwrap();
        assert_eq!(payload.book_id, 1);
        assert_eq!(payload.session_id, "first");
        assert!(
            session
                .record(started(4, 1), &database, &writer)
                .unwrap()
                .is_none()
        );
        let payload = session
            .record(
                PlaybackEvent::Error {
                    generation: 5,
                    index: 1,
                    error: AppError::Tts("prefetch failed".into()),
                },
                &database,
                &writer,
            )
            .unwrap()
            .unwrap();
        assert_eq!(payload.index, 0);
        assert_eq!(payload.kind, "error");
        let progress = database
            .with(|c| db::get_book(c, 1))
            .unwrap()
            .progress
            .unwrap();
        assert_eq!(progress.locator.as_deref(), Some("first-source-anchor"));
        assert_eq!(progress.sentence_index, Some(0));
    }

    #[test]
    fn volume_survives_reopening_a_temporary_database() {
        let scratch = tempfile::tempdir().unwrap();
        let path = scratch.path().join("library.db");
        let open = || {
            let database = Arc::new(Database::open(&path).unwrap());
            let writer = Arc::new(
                ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap(),
            );
            Narration::new(&scratch.path().join("models"), database, writer, |_| {})
        };
        {
            let narration = open();
            narration.save_volume(0.35).unwrap();
            assert!((narration.volume().unwrap() - 0.35).abs() < 1e-6);
            assert_eq!(narration.voice_settings().unwrap().volume, Some(0.35));
        }
        let reopened = open();
        assert!((reopened.volume().unwrap() - 0.35).abs() < 1e-6);
        assert_eq!(reopened.voice_settings().unwrap().volume, Some(0.35));
    }

    #[test]
    fn a_new_session_sounds_like_its_request_and_the_stored_settings() {
        let scratch = tempfile::tempdir().unwrap();
        let (_database, narration) = narration_at(scratch.path());
        let request = StartRequest {
            rate: 1.5,
            ..request()
        };
        for enhancement in [Enhancement::Boost, Enhancement::On, Enhancement::Off] {
            narration.set_enhancement(enhancement).unwrap();
            let voice = VoiceSettings {
                voice: "english".into(),
                rate: 1.5,
            };
            assert_eq!(
                narration.sound(&request).unwrap(),
                Sound { voice, enhancement }
            );
        }
    }

    #[test]
    fn enhancement_defaults_to_on_and_survives_reopening() {
        let scratch = tempfile::tempdir().unwrap();
        for chosen in [Enhancement::Boost, Enhancement::On, Enhancement::Off] {
            {
                let (_database, narration) = narration_at(scratch.path());
                if chosen == Enhancement::Boost {
                    assert_eq!(narration.enhancement().unwrap(), Enhancement::On);
                }
                narration.set_enhancement(chosen).unwrap();
            }
            let (_database, reopened) = narration_at(scratch.path());
            assert_eq!(reopened.enhancement().unwrap(), chosen);
            assert_eq!(reopened.voice_settings().unwrap().enhancement, chosen);
        }
    }

    #[test]
    fn stored_enhancement_settings_from_other_builds_are_understood() {
        let scratch = tempfile::tempdir().unwrap();
        let (database, narration) = narration_at(scratch.path());
        for (enhance, boost, expected) in [
            ("maybe", "maybe", Enhancement::On),
            ("true", "true", Enhancement::Boost),
            // An earlier build turned the enhancement off and left the boost.
            ("false", "true", Enhancement::Off),
        ] {
            database
                .with(|connection| {
                    db::set_setting(connection, "voice.enhance", enhance)?;
                    db::set_setting(connection, "voice.boost", boost)
                })
                .unwrap();
            assert_eq!(narration.enhancement().unwrap(), expected);
        }
    }

    #[test]
    fn an_old_or_invalid_volume_setting_falls_back_to_full_volume() {
        let scratch = tempfile::tempdir().unwrap();
        let database = Arc::new(Database::open(&scratch.path().join("library.db")).unwrap());
        let writer = Arc::new(
            ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap(),
        );
        let narration = Narration::new(&scratch.path().join("models"), database, writer, |_| {});
        assert_eq!(narration.volume().unwrap(), 1.0);
        assert_eq!(narration.voice_settings().unwrap().volume, Some(1.0));
        for bad in ["-0.5", "1.5", "NaN", "infinity", "loud"] {
            narration
                .database
                .with(|connection| db::set_setting(connection, "voice.volume", bad))
                .unwrap();
            assert_eq!(narration.volume().unwrap(), 1.0, "{bad}");
            assert_eq!(
                narration.voice_settings().unwrap().volume,
                Some(1.0),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_volume_limit_starts_at_full_volume_and_survives_reopening() {
        let scratch = tempfile::tempdir().unwrap();
        {
            let (database, narration) = narration_at(scratch.path());
            for bad in ["", "0.5", "1.2", "3", "NaN", "loud"] {
                database
                    .with(|connection| db::set_setting(connection, "voice.volume_limit", bad))
                    .unwrap();
                let stored = narration.voice_settings().unwrap();
                assert_eq!(stored.volume_limit, Some(1.0), "{bad}");
            }
            assert!(narration.save_volume(1.5).is_err());
            narration.set_volume_limit(2.0).unwrap();
            // A higher limit alone changes nothing that is heard.
            assert_eq!(narration.volume().unwrap(), 1.0);
            narration.save_volume(1.75).unwrap();
        }
        let (_database, reopened) = narration_at(scratch.path());
        let stored = reopened.voice_settings().unwrap();
        assert_eq!(
            (stored.volume, stored.volume_limit),
            (Some(1.75), Some(2.0))
        );
    }

    #[test]
    fn lowering_the_limit_lowers_a_louder_volume_for_good() {
        let scratch = tempfile::tempdir().unwrap();
        let (_database, narration) = narration_at(scratch.path());
        narration.set_volume_limit(2.0).unwrap();
        narration.save_volume(1.8).unwrap();
        narration.set_volume_limit(1.5).unwrap();
        assert_eq!(narration.volume().unwrap(), 1.5);
        narration.set_volume_limit(2.0).unwrap();
        assert_eq!(narration.volume().unwrap(), 1.5);
        narration.save_volume(0.4).unwrap();
        narration.set_volume_limit(1.0).unwrap();
        assert_eq!(narration.volume().unwrap(), 0.4);
    }

    #[test]
    fn a_limit_that_is_not_offered_or_cannot_be_saved_changes_nothing() {
        let scratch = tempfile::tempdir().unwrap();
        let (database, narration) = narration_at(scratch.path());
        narration.set_volume_limit(2.0).unwrap();
        narration.save_volume(1.8).unwrap();
        for bad in [0.0, 0.5, 1.2, 2.5, f32::NAN, f32::INFINITY] {
            let result = narration.set_volume_limit(bad);
            assert!(matches!(result, Err(AppError::Validation(_))), "{bad}");
        }
        // Refuse only the second write, the volume: the limit must go back too.
        database
            .with(|connection| {
                connection.execute_batch(
                    "CREATE TRIGGER refuse BEFORE UPDATE ON settings
                     WHEN new.key = 'voice.volume'
                     BEGIN SELECT RAISE(ABORT, 'refused'); END;",
                )?;
                Ok(())
            })
            .unwrap();
        assert!(narration.set_volume_limit(1.0).is_err());
        let stored = narration.voice_settings().unwrap();
        assert_eq!((stored.volume, stored.volume_limit), (Some(1.8), Some(2.0)));
    }

    #[test]
    fn saving_an_invalid_volume_is_rejected_without_changing_the_stored_value() {
        let scratch = tempfile::tempdir().unwrap();
        let database = Arc::new(Database::open(&scratch.path().join("library.db")).unwrap());
        let writer = Arc::new(
            ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap(),
        );
        let narration = Narration::new(&scratch.path().join("models"), database, writer, |_| {});
        narration.save_volume(0.6).unwrap();
        for bad in [-0.1_f32, 1.1, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let result = narration.save_volume(bad);
            assert!(
                matches!(&result, Err(AppError::Validation(_))),
                "{bad}: {result:?}"
            );
        }
        assert!((narration.volume().unwrap() - 0.6).abs() < 1e-6);
    }

    #[test]
    fn listening_saves_each_format_with_the_locator_version_its_reader_restores() {
        for (format, version) in [(BookFormat::Epub, 2), (BookFormat::Pdf, 3)] {
            let scratch = tempfile::tempdir().unwrap();
            let database = Arc::new(Database::open(&scratch.path().join("library.db")).unwrap());
            let book = database
                .with(|c| {
                    db::upsert_book(
                        c,
                        &db::NewBook {
                            content_hash: "hash".into(),
                            format,
                            path: "fixture".into(),
                            title: "Fixture".into(),
                            author: None,
                        },
                    )?;
                    db::get_book(c, 1)
                })
                .unwrap();
            assert!(locator_version(&book, "another file").is_err());
            let writer =
                ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap();
            let session = Session {
                request: request(),
                locator_version: locator_version(&book, "hash").unwrap(),
                epoch: 1,
                generation: 5,
                reached: 1,
            };
            session.persist(&database, &writer).unwrap();
            writer.flush().unwrap();
            let progress = database.with(|c| db::get_book(c, 1)).unwrap().progress;
            let progress = progress.unwrap();
            assert_eq!(progress.locator_version, version);
            assert_eq!(progress.locator.as_deref(), Some("second-source-anchor"));
        }
    }
}
