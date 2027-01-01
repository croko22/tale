//! Producer-consumer speech queue: synthesizes sentence N+1 while N plays,
//! with exactly one active playback generation.
//!
//! Two threads, connected by `std::sync::mpsc` channels:
//!
//! - the **controller** owns all queue state and the [`AudioSink`]; it handles
//!   commands from [`AudioQueue`], playback notifications from the sink, and
//!   results from the synthesis thread, one message at a time;
//! - the **synthesis** thread runs [`TtsEngine::synthesize`] and the optional
//!   speech enhancement for one sentence at a time, so neither ever runs on the controller or an audio callback.
//!
//! Every seek, voice or rate change, and stop bumps the generation: in-flight
//! synthesis is cancelled, the sink is cleared, and any late result or sink
//! notification tagged with an older generation is dropped. Progress
//! ([`PlaybackEvent::SentenceStarted`]) is reported only when the sink says a
//! sentence actually started playing, never when it is synthesized or queued.
//!
//! Synthesized audio is kept in an [`AudioCache`], so a seek to a sentence that
//! was prefetched or heard queues it at once. A running synthesis survives a
//! seek when it is still the next one the queue needs.
//!
//! [`AudioState`] holds the queue of the running narration; app exit joins it
//! before progress and log flushing.

mod cache;
mod state;

pub use cache::AudioCache;
pub use state::AudioState;

#[cfg(any(test, feature = "neural-tts"))]
mod amplify;
#[cfg(feature = "neural-tts")]
mod rodio_sink;

#[cfg(feature = "neural-tts")]
pub use rodio_sink::{OutputDevice, RodioSink};

/// Opens the default output device for the queue's sink.
///
/// # Errors
///
/// Returns [`AppError::Tts`] when no audio device is available.
#[cfg(feature = "neural-tts")]
pub fn output_device() -> Result<OutputDevice, AppError> {
    OutputDevice::open()
}

/// Builds the queue sink from an opened device.
#[cfg(feature = "neural-tts")]
#[must_use]
pub fn sink(device: OutputDevice, notifier: SinkNotifier) -> RodioSink {
    RodioSink::new(device, notifier)
}

use std::collections::VecDeque;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use cache::AudioKey;
use serde::{Deserialize, Serialize};
use specta::Type;

use crate::document::SentenceLocator;
use crate::error::AppError;
use crate::tts::enhance::{self, enhance};
use crate::tts::{CancelToken, PcmBuffer, TtsEngine};

/// One sentence to speak, with the locator that progress reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Utterance {
    /// Where the sentence lives in the document.
    pub locator: SentenceLocator,
    /// Sentence text sent to the engine.
    pub text: String,
}

/// Voice and speaking rate used for synthesis.
#[derive(Debug, Clone, PartialEq)]
pub struct VoiceSettings {
    /// Voice id from the engine's capabilities.
    pub voice: String,
    /// Speaking-rate multiplier inside the engine's rate range.
    pub rate: f32,
}

/// How strongly synthesized speech is processed; each step includes the one before.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum Enhancement {
    /// The engine's audio as it is.
    Off,
    /// Even loudness that still sounds natural.
    #[default]
    On,
    /// Louder, more even, and clearer, for noisy places and dull voices.
    Boost,
}

impl Enhancement {
    fn profile(self) -> Option<&'static enhance::Profile> {
        match self {
            Self::Off => None,
            Self::On => Some(&enhance::ENHANCE),
            Self::Boost => Some(&enhance::BOOST),
        }
    }
}

/// Every setting that decides how a sentence sounds.
///
/// Cached audio is identified by the whole value, and synthesis reads its
/// settings only from there, so a setting added here can never play stale
/// audio. The volume is not part of it: it changes the output, not the audio.
#[derive(Debug, Clone, PartialEq)]
pub struct Sound {
    /// Who speaks, and how fast.
    pub voice: VoiceSettings,
    /// What is done to the engine's audio.
    pub enhancement: Enhancement,
}

/// Loudest playback volume, 200%. Over 1.0 the sink holds peaks back.
pub const MAX_VOLUME: f32 = 2.0;

/// Validates a playback volume, a finite fraction from `0.0` to [`MAX_VOLUME`].
///
/// # Errors
///
/// Returns [`AppError::Validation`] for negative, larger, NaN, or infinite
/// values.
pub fn validate_volume(volume: f32) -> Result<(), AppError> {
    if !(0.0..=MAX_VOLUME).contains(&volume) {
        return Err(AppError::Validation(format!(
            "volume must be a number between 0 and {MAX_VOLUME}"
        )));
    }
    Ok(())
}

/// Bounds on audio held in the sink, counting the sentence that is playing.
///
/// A new synthesis starts only while every bound is below its limit, so the
/// buffered total exceeds a duration or byte limit by at most one sentence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueLimits {
    /// Most sentences buffered at once; 3 keeps N+1 and N+2 ready while N plays.
    pub max_sentences: usize,
    /// Buffered playback time at which prefetching pauses.
    pub max_duration: Duration,
    /// Buffered sample memory at which prefetching pauses.
    pub max_bytes: usize,
}

impl Default for QueueLimits {
    fn default() -> Self {
        Self {
            max_sentences: 3,
            max_duration: Duration::from_secs(60),
            max_bytes: 32 * 1024 * 1024,
        }
    }
}

/// Identifies one buffer handed to the sink.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlaybackKey {
    /// Playback generation the buffer belongs to.
    pub generation: u64,
    /// Index into the loaded utterances.
    pub index: usize,
}

/// Audio output the queue drives, such as a rodio sink.
///
/// Called only from the controller thread. Implementations must not block:
/// they hand buffers to the device and report progress through the
/// [`SinkNotifier`] they were built with. A real-time callback should only
/// flip preallocated flags and leave the notification send to another thread.
pub trait AudioSink: Send + 'static {
    /// Queues `buffer` after everything already appended, to play without a
    /// gap. Reports [`SinkNotifier::started`] when its first frame plays and
    /// [`SinkNotifier::finished`] when its last frame has played.
    fn append(&mut self, key: PlaybackKey, buffer: PcmBuffer);
    /// Holds playback at the current frame; a paused sink starts nothing.
    fn pause(&mut self);
    /// Continues from the frame where playback was paused.
    fn resume(&mut self);
    /// Drops all queued and playing audio without reporting it; the paused
    /// state is kept.
    fn clear(&mut self);
    /// Sets the playback volume, a finite fraction up to [`MAX_VOLUME`], for audio
    /// already playing and queued. Does not pause, clear, or restart playback.
    fn set_volume(&mut self, volume: f32);
    /// Releases the output after [`SinkNotifier::failed`]; the queue appends
    /// nothing afterwards.
    fn close(&mut self) {}
}

impl AudioSink for Box<dyn AudioSink> {
    fn append(&mut self, key: PlaybackKey, buffer: PcmBuffer) {
        (**self).append(key, buffer);
    }

    fn pause(&mut self) {
        (**self).pause();
    }

    fn resume(&mut self) {
        (**self).resume();
    }

    fn clear(&mut self) {
        (**self).clear();
    }

    fn set_volume(&mut self, volume: f32) {
        (**self).set_volume(volume);
    }

    fn close(&mut self) {
        (**self).close();
    }
}

/// Handle an [`AudioSink`] uses to report playback to the queue.
#[derive(Clone)]
pub struct SinkNotifier(Sender<Message>);

impl SinkNotifier {
    /// The first frame of `key` is playing.
    pub fn started(&self, key: PlaybackKey) {
        let _ = self.0.send(Message::Started(key));
    }

    /// The last frame of `key` has played.
    pub fn finished(&self, key: PlaybackKey) {
        let _ = self.0.send(Message::Finished(key));
    }

    /// Reports that the output is gone for good. The queue stops at the current
    /// sentence, closes the sink, and answers later playback with the same error.
    pub fn failed(&self, message: String) {
        let _ = self.0.send(Message::OutputFailed(message));
    }
}

/// Progress reported by the queue.
#[derive(Debug)]
pub enum PlaybackEvent {
    /// Audio has drained while synthesis of the next chunk is still pending.
    Buffering {
        /// Active generation.
        generation: u64,
    },
    /// A sentence started playing; the reader highlights it and saves progress.
    SentenceStarted {
        /// Generation that produced the audio.
        generation: u64,
        /// Index into the loaded utterances.
        index: usize,
        /// Stable locator of the sentence.
        locator: SentenceLocator,
    },
    /// Synthesis or the audio output failed; playback of this generation stopped.
    Error {
        /// Generation that failed.
        generation: u64,
        /// Sentence that could not be synthesized or heard to its end.
        index: usize,
        /// The engine or output error.
        error: AppError,
    },
    /// The last sentence finished playing.
    Ended {
        /// Generation that reached the end.
        generation: u64,
    },
}

/// Messages handled by the controller thread.
enum Message {
    Load(Vec<Utterance>, usize),
    Seek(usize),
    SetVoice(Arc<dyn TtsEngine>, VoiceSettings),
    SetVolume(f32),
    SetEnhancement(Enhancement),
    Pause,
    Resume,
    Stop,
    VoiceInstalled(String),
    ReadGeneration(Sender<u64>),
    OutputFailed(String),
    Started(PlaybackKey),
    Finished(PlaybackKey),
    Synthesized(PlaybackKey, Result<PcmBuffer, AppError>),
    #[cfg(test)]
    Ping(Sender<()>),
    Shutdown,
}

/// One sentence for the synthesis thread, routed to the engine of its generation.
struct Job {
    engine: Arc<dyn TtsEngine>,
    key: PlaybackKey,
    audio: AudioKey,
    cancel: CancelToken,
}

/// Handle to a running speech queue; dropping it stops both threads.
///
/// `Send + Sync`, so it can live in Tauri managed state.
pub struct AudioQueue {
    messages: Sender<Message>,
    loaded: Arc<AtomicUsize>,
    controller: Option<JoinHandle<()>>,
}

impl AudioQueue {
    /// Starts the controller and synthesis threads for one engine and sink.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an invalid voice, rate, or limit,
    /// and [`AppError::Io`] when a thread cannot be spawned.
    pub fn spawn<S: AudioSink>(
        engine: Arc<dyn TtsEngine>,
        sound: Sound,
        limits: QueueLimits,
        make_sink: impl FnOnce(SinkNotifier) -> S,
    ) -> Result<(Self, Receiver<PlaybackEvent>), AppError> {
        Self::spawn_with_cache(engine, sound, limits, Arc::default(), make_sink)
    }

    /// Like [`AudioQueue::spawn`], reusing audio in a `cache` that outlives
    /// this queue.
    ///
    /// # Errors
    ///
    /// The same as [`AudioQueue::spawn`].
    pub fn spawn_with_cache<S: AudioSink>(
        engine: Arc<dyn TtsEngine>,
        sound: Sound,
        limits: QueueLimits,
        cache: Arc<AudioCache>,
        make_sink: impl FnOnce(SinkNotifier) -> S,
    ) -> Result<(Self, Receiver<PlaybackEvent>), AppError> {
        let capabilities = engine.capabilities();
        capabilities.validate(&sound.voice.voice, sound.voice.rate)?;
        if limits.max_sentences == 0 {
            return Err(AppError::Validation(
                "the queue must buffer at least one sentence".to_string(),
            ));
        }
        let (messages, inbox) = mpsc::channel();
        let (events, event_receiver) = mpsc::channel();
        let (jobs, job_receiver) = mpsc::channel();
        let sink = make_sink(SinkNotifier(messages.clone()));
        let results = messages.clone();
        let worker = thread::Builder::new()
            .name("tts-synthesis".to_string())
            .spawn(move || synthesis_loop(&job_receiver, &results))?;
        let controller = Controller {
            sink,
            engine,
            jobs,
            events,
            limits,
            sound,
            utterances: Vec::new(),
            generation: 0,
            active: false,
            paused: false,
            current: 0,
            next_request: 0,
            in_flight: None,
            cache,
            buffered: VecDeque::new(),
            output_lost: None,
        };
        let controller = thread::Builder::new()
            .name("audio-queue".to_string())
            .spawn(move || {
                controller.run(&inbox);
                let _ = worker.join();
            })?;
        Ok((
            Self {
                messages,
                loaded: Arc::new(AtomicUsize::new(0)),
                controller: Some(controller),
            },
            event_receiver,
        ))
    }

    /// Replaces the loaded sentences and starts speaking at `start`.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an empty list or an out-of-range
    /// start, and [`AppError::Internal`] when the queue has stopped.
    pub fn load(&self, utterances: Vec<Utterance>, start: usize) -> Result<(), AppError> {
        if start >= utterances.len() {
            return Err(AppError::Validation(format!(
                "sentence {start} is outside the {} loaded sentences",
                utterances.len()
            )));
        }
        self.loaded.store(utterances.len(), Ordering::Release);
        self.send(Message::Load(utterances, start))
    }

    /// Restarts playback at sentence `index` in a new generation.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an index outside the loaded
    /// sentences and [`AppError::Internal`] when the queue has stopped.
    pub fn seek(&self, index: usize) -> Result<(), AppError> {
        let loaded = self.loaded.load(Ordering::Acquire);
        if index >= loaded {
            return Err(AppError::Validation(format!(
                "sentence {index} is outside the {loaded} loaded sentences"
            )));
        }
        self.send(Message::Seek(index))
    }

    /// Switches to `voice` on `engine`, restarting the current sentence with it.
    ///
    /// `engine` must be the registered available provider that owns the voice;
    /// the caller resolves it before calling. Routing the voice to its owning
    /// engine keeps one sink and one queue: only the synthesis path and the
    /// generation change, never the output device. The voice and rate are
    /// validated against `engine` before any message is sent, so a rejected
    /// switch leaves the current playback untouched.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for a voice or rate `engine` does not
    /// support and [`AppError::Internal`] when the queue has stopped.
    pub fn set_voice(
        &self,
        engine: Arc<dyn TtsEngine>,
        voice: VoiceSettings,
    ) -> Result<(), AppError> {
        engine.capabilities().validate(&voice.voice, voice.rate)?;
        self.send(Message::SetVoice(engine, voice))
    }

    /// Changes output volume without interrupting playback.
    ///
    /// The current generation, buffered audio, and playing sentence are kept,
    /// and the volume stays in effect across seeks and voice changes.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for a volume outside `0.0` to
    /// [`MAX_VOLUME`] or a non-finite value, and [`AppError::Internal`] when the queue has stopped.
    pub fn set_volume(&self, volume: f32) -> Result<(), AppError> {
        validate_volume(volume)?;
        self.send(Message::SetVolume(volume))
    }

    /// Changes the speech enhancement, restarting the current sentence.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the queue has stopped.
    pub fn set_enhancement(&self, enhancement: Enhancement) -> Result<(), AppError> {
        self.send(Message::SetEnhancement(enhancement))
    }

    /// Pauses at the current frame; prefetching continues within the limits.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the queue has stopped.
    pub fn pause(&self) -> Result<(), AppError> {
        self.send(Message::Pause)
    }

    /// Continues from where playback paused.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the queue has stopped.
    pub fn resume(&self) -> Result<(), AppError> {
        self.send(Message::Resume)
    }

    /// Stops playback and cancels synthesis; `load` or `seek` starts again.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the queue has stopped.
    pub fn stop(&self) -> Result<(), AppError> {
        self.send(Message::Stop)
    }

    /// Reports that the voice or bundle `id` was installed again. Playback
    /// that uses it restarts the current sentence with fresh audio; call
    /// [`AudioCache::invalidate`] first.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Internal`] when the queue has stopped.
    pub fn voice_installed(&self, id: &str) -> Result<(), AppError> {
        self.send(Message::VoiceInstalled(id.to_string()))
    }

    /// Observes the generation after previously submitted control messages.
    ///
    /// Call outside realtime callbacks. The narration owner uses this barrier
    /// to reject already-emitted events from before a seek or rate change.
    ///
    /// # Errors
    /// Returns an internal error if the controller has stopped.
    pub fn control_generation(&self) -> Result<u64, AppError> {
        let (reply, answer) = mpsc::channel();
        self.send(Message::ReadGeneration(reply))?;
        answer
            .recv()
            .map_err(|_| AppError::Internal("the audio queue has stopped".into()))
    }

    fn send(&self, message: Message) -> Result<(), AppError> {
        self.messages
            .send(message)
            .map_err(|_| AppError::Internal("the audio queue has stopped".to_string()))
    }

    /// Waits until the controller handled every message sent before this call.
    #[cfg(test)]
    fn flush(&self) {
        let (done, wait) = mpsc::channel();
        self.send(Message::Ping(done)).unwrap();
        wait.recv().unwrap();
    }
}

impl Drop for AudioQueue {
    fn drop(&mut self) {
        let _ = self.messages.send(Message::Shutdown);
        if let Some(controller) = self.controller.take() {
            let _ = controller.join();
        }
    }
}

/// Synthesizes jobs in order until the controller drops the job channel.
///
/// Each job carries the engine selected for its generation, so a voice switch
/// routes only the current work to a new provider while the same sink plays.
fn synthesis_loop(jobs: &Receiver<Job>, results: &Sender<Message>) {
    for job in jobs {
        let result = if job.cancel.is_cancelled() {
            Err(AppError::Tts("synthesis cancelled".to_string()))
        } else {
            let mut result = job.engine.synthesize(&job.audio.request(), &job.cancel);
            if let Ok(buffer) = &mut result
                && let Some(profile) = job.audio.sound.enhancement.profile()
                && buffer.channels == 1
            {
                let samples = Arc::make_mut(&mut buffer.samples);
                enhance(samples, buffer.sample_rate, profile);
            }
            result
        };
        if results.send(Message::Synthesized(job.key, result)).is_err() {
            break;
        }
    }
}

/// A buffer handed to the sink that has not finished playing.
struct Buffered {
    index: usize,
    duration: Duration,
    bytes: usize,
}

/// The one synthesis the controller is waiting for.
struct InFlight {
    /// Identifies its result; a seek may keep it under a newer generation.
    key: PlaybackKey,
    audio: AudioKey,
    /// Cache epoch when it began.
    epoch: u64,
    cancel: CancelToken,
}

/// State owned by the controller thread.
struct Controller<S> {
    sink: S,
    /// Engine selected for the current generation; replaced on a voice switch.
    engine: Arc<dyn TtsEngine>,
    jobs: Sender<Job>,
    events: Sender<PlaybackEvent>,
    limits: QueueLimits,
    sound: Sound,
    utterances: Vec<Utterance>,
    generation: u64,
    /// True while the current generation still has sentences to play.
    active: bool,
    paused: bool,
    /// Sentence playing, or about to play after a restart.
    current: usize,
    next_request: usize,
    in_flight: Option<InFlight>,
    cache: Arc<AudioCache>,
    buffered: VecDeque<Buffered>,
    /// Why the output is gone; nothing can play on this queue any more.
    output_lost: Option<String>,
}

impl<S: AudioSink> Controller<S> {
    fn run(mut self, inbox: &Receiver<Message>) {
        for message in inbox {
            match message {
                Message::Load(utterances, start) => {
                    self.utterances = utterances;
                    self.restart(start);
                }
                Message::Seek(index) => self.restart(index),
                Message::SetVoice(engine, voice) => {
                    self.engine = engine;
                    self.sound.voice = voice;
                    if self.active {
                        self.restart(self.current);
                    }
                }
                Message::SetVolume(volume) => self.sink.set_volume(volume),
                Message::SetEnhancement(enhancement) => {
                    self.sound.enhancement = enhancement;
                    if self.active {
                        self.restart(self.current);
                    }
                }
                Message::Pause => {
                    self.paused = true;
                    self.sink.pause();
                }
                Message::Resume => {
                    self.paused = false;
                    self.sink.resume();
                    if self.active && self.buffered.is_empty() {
                        self.emit(PlaybackEvent::Buffering {
                            generation: self.generation,
                        });
                    }
                }
                Message::Stop => self.halt(),
                Message::VoiceInstalled(id) => {
                    if self.active && (self.engine.id() == id || self.sound.voice.voice == id) {
                        // Halting first keeps the restart from adopting a
                        // synthesis that read the replaced files.
                        self.halt();
                        self.restart(self.current);
                    }
                }
                Message::ReadGeneration(reply) => {
                    let _ = reply.send(self.generation);
                }
                Message::OutputFailed(reason) => self.output_failed(reason),
                Message::Started(key) => self.started(key),
                Message::Finished(key) => self.finished(key),
                Message::Synthesized(key, result) => self.synthesized(key, result),
                #[cfg(test)]
                Message::Ping(done) => {
                    let _ = done.send(());
                }
                Message::Shutdown => break,
            }
        }
        self.halt();
    }

    /// Starts a new generation at `index`, invalidating everything older.
    fn restart(&mut self, index: usize) {
        self.new_generation();
        self.active = index < self.utterances.len();
        self.current = index;
        self.next_request = index;
        if self.output_lost.is_some() {
            self.report_lost_output();
        } else {
            self.fill();
        }
    }

    fn output_failed(&mut self, reason: String) {
        self.output_lost = Some(reason);
        self.report_lost_output();
        self.sink.close();
    }

    /// Stops wanted playback with the output error; an idle queue stays quiet.
    fn report_lost_output(&mut self) {
        let Some(reason) = self.output_lost.clone().filter(|_| self.active) else {
            return;
        };
        let generation = self.generation;
        self.halt();
        self.emit(PlaybackEvent::Error {
            generation,
            index: self.current,
            error: AppError::Tts(reason),
        });
    }

    /// Ends playback: cancels synthesis and clears the sink.
    fn halt(&mut self) {
        self.cancel_in_flight();
        self.new_generation();
        self.active = false;
    }

    fn new_generation(&mut self) {
        self.generation += 1;
        self.sink.clear();
        self.buffered.clear();
    }

    fn cancel_in_flight(&mut self) {
        if let Some(job) = self.in_flight.take() {
            job.cancel.cancel();
        }
    }

    fn is_current(&self, key: PlaybackKey) -> bool {
        self.active && key.generation == self.generation
    }

    fn started(&mut self, key: PlaybackKey) {
        if let (true, Some(utterance)) = (self.is_current(key), self.utterances.get(key.index)) {
            self.current = key.index;
            self.emit(PlaybackEvent::SentenceStarted {
                generation: key.generation,
                index: key.index,
                locator: utterance.locator,
            });
        }
    }

    fn finished(&mut self, key: PlaybackKey) {
        if !self.is_current(key) {
            return;
        }
        if self.buffered.front().is_some_and(|b| b.index == key.index) {
            self.buffered.pop_front();
        }
        if self.buffered.is_empty()
            && self.in_flight.is_none()
            && self.next_request >= self.utterances.len()
        {
            self.active = false;
            self.emit(PlaybackEvent::Ended {
                generation: key.generation,
            });
        } else {
            if self.buffered.is_empty() && !self.paused {
                self.emit(PlaybackEvent::Buffering {
                    generation: key.generation,
                });
            }
            self.fill();
        }
    }

    fn synthesized(&mut self, key: PlaybackKey, result: Result<PcmBuffer, AppError>) {
        // Cancelled jobs are no longer in flight, so their results end here.
        let Some(job) = self.in_flight.take_if(|job| job.key == key) else {
            return;
        };
        match result {
            Ok(buffer) => {
                self.cache.insert(job.audio, buffer.clone(), job.epoch);
                // A synthesis kept across a seek may find the queue full of
                // cached sentences; the cache holds it until there is room.
                if self.has_room() {
                    self.append(buffer);
                }
                self.fill();
            }
            Err(error) => {
                let generation = self.generation;
                let index = self.next_request;
                self.halt();
                self.emit(PlaybackEvent::Error {
                    generation,
                    index,
                    error,
                });
            }
        }
    }

    /// Queues cached sentences, then requests the next one that is missing,
    /// while the buffered audio is under every limit.
    fn fill(&mut self) {
        while self.active {
            let Some(wanted) = self.wanted() else {
                self.cancel_in_flight();
                return;
            };
            if self.has_room()
                && let Some(buffer) = self.cache.get(&wanted)
            {
                self.append(buffer);
                continue;
            }
            // A running synthesis is worth keeping only for the sentence the
            // queue needs next, after any cached ones before it.
            if self.in_flight.as_ref().is_some_and(|j| j.audio != wanted) {
                self.cancel_in_flight();
            }
            if self.in_flight.is_none() && self.has_room() {
                self.request(wanted);
            }
            return;
        }
    }

    /// What the next sentence to queue must sound like.
    fn wanted(&self) -> Option<AudioKey> {
        let utterance = self.utterances.get(self.next_request)?;
        Some(AudioKey {
            engine: self.engine.id().to_string(),
            sound: self.sound.clone(),
            text: utterance.text.clone(),
        })
    }

    fn has_room(&self) -> bool {
        let duration: Duration = self.buffered.iter().map(|b| b.duration).sum();
        let bytes: usize = self.buffered.iter().map(|b| b.bytes).sum();
        self.buffered.is_empty()
            || (self.buffered.len() < self.limits.max_sentences
                && duration < self.limits.max_duration
                && bytes < self.limits.max_bytes)
    }

    /// Hands the next sentence's audio to the sink.
    fn append(&mut self, buffer: PcmBuffer) {
        let key = PlaybackKey {
            generation: self.generation,
            index: self.next_request,
        };
        self.buffered.push_back(Buffered {
            index: key.index,
            duration: buffer.duration(),
            bytes: buffer.byte_len(),
        });
        self.sink.append(key, buffer);
        self.next_request += 1;
    }

    fn request(&mut self, audio: AudioKey) {
        let cancel = CancelToken::new();
        let key = PlaybackKey {
            generation: self.generation,
            index: self.next_request,
        };
        let epoch = self.cache.epoch();
        let job = Job {
            engine: Arc::clone(&self.engine),
            key,
            audio: audio.clone(),
            cancel: cancel.clone(),
        };
        if self.jobs.send(job).is_err() {
            self.halt();
            self.emit(PlaybackEvent::Error {
                generation: key.generation,
                index: key.index,
                error: AppError::Internal("the synthesis thread stopped".to_string()),
            });
            return;
        }
        self.in_flight = Some(InFlight {
            key,
            audio,
            epoch,
            cancel,
        });
    }

    fn emit(&self, event: PlaybackEvent) {
        let _ = self.events.send(event);
    }
}

#[cfg(test)]
mod tests;

#[cfg(all(test, feature = "neural-tts"))]
mod transition_measurements;
