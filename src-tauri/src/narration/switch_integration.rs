//! Durable regression coverage for the T4b/S4 live engine switch.
//!
//! One test drives the real [`Narration::run`] wiring with two injected
//! deterministic engines, proving the voice owner is resolved before any queue
//! mutation and that valid switches, rejections and paused switches keep the
//! session, paused state and single sink intact. A second test proves the
//! queue cancels a held old generation without creating a second sink. Both
//! share one in-memory engine/sink fixture: no device, network, model, or
//! production change is involved.

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::*;
use crate::audio::{
    AudioQueue, AudioSink, PlaybackKey, QueueLimits, SinkNotifier, Utterance, VoiceSettings,
};
use crate::document::SentenceLocator;
use crate::tts::{
    CancelToken, EngineCapabilities, PcmBuffer, ProviderRegistry, SynthesisRequest, TtsEngine,
    Voice,
};

const WAIT: Duration = Duration::from_secs(5);
const EPS: f32 = 1e-6;

/// One synthesis observed by an [`Engine`].
#[derive(Clone, Debug, PartialEq)]
struct Call {
    text: String,
    voice: String,
    rate: f32,
}

/// A deterministic engine that records synthesis, can hold a sentence until it
/// is cancelled, can report it began, and can advertise itself as unavailable.
struct Engine {
    id: String,
    voice: String,
    reason: Option<String>,
    held: Mutex<HashSet<String>>,
    calls: Arc<Mutex<Vec<Call>>>,
    started: Mutex<Option<Sender<String>>>,
    cancelled: AtomicUsize,
}

impl Engine {
    fn new(id: &str, voice: &str) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_string(),
            voice: voice.to_string(),
            reason: None,
            held: Mutex::new(HashSet::new()),
            calls: Arc::new(Mutex::new(Vec::new())),
            started: Mutex::new(None),
            cancelled: AtomicUsize::new(0),
        })
    }

    fn unavailable(id: &str, voice: &str, reason: &str) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_string(),
            voice: voice.to_string(),
            reason: Some(reason.to_string()),
            held: Mutex::new(HashSet::new()),
            calls: Arc::new(Mutex::new(Vec::new())),
            started: Mutex::new(None),
            cancelled: AtomicUsize::new(0),
        })
    }

    fn hold(&self, text: &str) {
        self.held.lock().unwrap().insert(text.to_string());
    }

    fn report_starts(&self, sender: Sender<String>) {
        *self.started.lock().unwrap() = Some(sender);
    }

    fn calls(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }

    fn cancelled_count(&self) -> usize {
        self.cancelled.load(Ordering::SeqCst)
    }
}

impl TtsEngine for Engine {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.id
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            synthesize_to_buffer: self
                .reason
                .clone()
                .map_or(Support::Supported, Support::Unsupported),
            rate_range: (0.5, 3.0),
            voices: vec![Voice {
                id: self.voice.clone(),
                name: self.voice.clone(),
                language: "en-US".to_string(),
            }],
            pause_resume: Support::Supported,
            streaming_callbacks: Support::Unsupported("synthesis is buffered".to_string()),
            cancellation: Support::Supported,
        }
    }

    fn synthesize(
        &self,
        request: &SynthesisRequest,
        cancel: &CancelToken,
    ) -> Result<PcmBuffer, AppError> {
        self.capabilities().validate(&request.voice, request.rate)?;
        self.calls.lock().unwrap().push(Call {
            text: request.text.clone(),
            voice: request.voice.clone(),
            rate: request.rate,
        });
        if let Some(sender) = self.started.lock().unwrap().as_ref() {
            let _ = sender.send(request.text.clone());
        }
        while self.held.lock().unwrap().contains(&request.text) && !cancel.is_cancelled() {
            std::thread::sleep(Duration::from_millis(1));
        }
        if cancel.is_cancelled() {
            self.cancelled.fetch_add(1, Ordering::SeqCst);
            return Err(AppError::Tts("cancelled".to_string()));
        }
        let len = request.text.chars().count().max(1) * 10;
        Ok(PcmBuffer {
            sample_rate: 1000,
            channels: 1,
            samples: vec![0.0; len].into(),
        })
    }
}

fn named_voice(voice: &str, rate: f32) -> VoiceSettings {
    VoiceSettings {
        voice: voice.to_string(),
        rate,
    }
}

fn plain(voice: &str) -> Sound {
    Sound {
        voice: named_voice(voice, 1.0),
        enhancement: Enhancement::Off,
    }
}

/// Explicit unsizing coercion for the `Arc<dyn TtsEngine>` switch target.
fn dyn_engine(engine: &Arc<Engine>) -> Arc<dyn TtsEngine> {
    Arc::<Engine>::clone(engine)
}

fn utterances(count: u32) -> Vec<Utterance> {
    (0..count)
        .map(|sentence| Utterance {
            locator: SentenceLocator {
                section: 0,
                paragraph: 0,
                sentence,
            },
            text: format!("s{sentence}"),
        })
        .collect()
}

fn start_request() -> StartRequest {
    StartRequest {
        book_id: 1,
        book_hash: "hash".into(),
        session_id: "integration".into(),
        index: 0,
        provider: "alpha".into(),
        voice: "alpha-voice".into(),
        rate: 1.0,
        chunks: (0..3)
            .map(|i| ChunkInput {
                section: format!("s{i}"),
                start: 0,
                end: 2,
                text: format!("s{i}"),
                locator: format!("loc-{i}"),
            })
            .collect(),
    }
}

struct SinkState {
    queue: VecDeque<PlaybackKey>,
    playing: Option<PlaybackKey>,
    paused: bool,
    notifier: Option<SinkNotifier>,
    volume: f32,
    volume_changes: u32,
}

impl Default for SinkState {
    fn default() -> Self {
        Self {
            queue: VecDeque::new(),
            playing: None,
            paused: false,
            notifier: None,
            volume: 1.0,
            volume_changes: 0,
        }
    }
}

impl SinkState {
    fn start_next(&mut self) {
        if self.playing.is_none() && !self.paused {
            self.playing = self.queue.pop_front();
            if let Some(key) = self.playing {
                self.notifier.as_ref().unwrap().started(key);
            }
        }
    }
}

/// Disposable scripted sink: counts its own construction and tracks pause.
struct RecordingSink {
    state: Arc<Mutex<SinkState>>,
    appended: Sender<PlaybackKey>,
}

impl AudioSink for RecordingSink {
    fn append(&mut self, key: PlaybackKey, _buffer: PcmBuffer) {
        let mut state = self.state.lock().unwrap();
        state.queue.push_back(key);
        state.start_next();
        self.appended.send(key).unwrap();
    }

    fn pause(&mut self) {
        self.state.lock().unwrap().paused = true;
    }

    fn resume(&mut self) {
        let mut state = self.state.lock().unwrap();
        state.paused = false;
        state.start_next();
    }

    fn clear(&mut self) {
        let mut state = self.state.lock().unwrap();
        state.queue.clear();
        state.playing = None;
    }

    fn set_volume(&mut self, volume: f32) {
        let mut state = self.state.lock().unwrap();
        state.volume = volume;
        state.volume_changes += 1;
    }
}

/// Shared sink construction so both tests prove only one sink is ever made.
struct SinkParts {
    state: Arc<Mutex<SinkState>>,
    sender: Sender<PlaybackKey>,
    appended: Receiver<PlaybackKey>,
    creations: Arc<AtomicUsize>,
}

fn sink_parts() -> SinkParts {
    let state = Arc::new(Mutex::new(SinkState::default()));
    let (sender, appended) = mpsc::channel();
    SinkParts {
        state,
        sender,
        appended,
        creations: Arc::new(AtomicUsize::new(0)),
    }
}

struct Integration {
    narration: Narration,
    events: Receiver<NarrationEvent>,
    appended: Receiver<PlaybackKey>,
    state: Arc<Mutex<SinkState>>,
    creations: Arc<AtomicUsize>,
    alpha: Arc<Engine>,
    beta: Arc<Engine>,
    #[allow(dead_code)]
    _temp: tempfile::TempDir,
}

/// A session of [`start_request`] speaking its first chunk on alpha.
fn integration() -> Integration {
    let it = dormant();
    it.control(Control::Start(start_request())).unwrap();
    it.state.lock().unwrap().volume_changes = 0;
    it
}

/// Injected engines and output with no session yet.
fn dormant() -> Integration {
    let alpha = Engine::new("alpha", "alpha-voice");
    let beta = Engine::new("beta", "beta-voice");
    let gamma = Engine::unavailable("gamma", "gamma-voice", "model offline");

    let mut registry = ProviderRegistry::new();
    registry.register(alpha.clone());
    registry.register(beta.clone());
    registry.register(gamma);

    let temp = tempfile::tempdir().unwrap();
    let database = Arc::new(Database::open(&temp.path().join("library.db")).unwrap());
    let writer =
        Arc::new(ProgressWriter::new(Arc::clone(&database), Duration::from_secs(3600)).unwrap());
    database
        .with(|connection| {
            db::upsert_book(
                connection,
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

    let SinkParts {
        state,
        sender,
        appended,
        creations,
    } = sink_parts();
    let sink_state = Arc::clone(&state);
    let sink_creations = Arc::clone(&creations);
    let open_output: OpenOutput = Box::new(move || {
        let (state, appended) = (Arc::clone(&sink_state), sender.clone());
        let creations = Arc::clone(&sink_creations);
        Ok(Box::new(move |notifier| {
            creations.fetch_add(1, Ordering::SeqCst);
            // Each session has a new output, but keeps the one record.
            *state.lock().unwrap() = SinkState {
                notifier: Some(notifier),
                ..SinkState::default()
            };
            Box::new(RecordingSink { state, appended })
        }))
    });
    let (emitted, events) = mpsc::channel();
    let narration = Narration::with_adapters(
        registry,
        open_output,
        QueueLimits {
            max_sentences: 1,
            ..QueueLimits::default()
        },
        database,
        writer,
        move |event| {
            let _ = emitted.send(event);
        },
    );

    Integration {
        narration,
        events,
        appended,
        state,
        creations,
        alpha,
        beta,
        _temp: temp,
    }
}

impl Integration {
    fn control(&self, control: Control) -> Result<(), AppError> {
        self.narration.run(self.narration.accept(control)?)
    }

    fn voice(&self, voice: &str, rate: f32) -> Result<(), AppError> {
        self.control(Control::Voice(named_voice(voice, rate)))
    }

    fn next_event(&self) -> NarrationEvent {
        self.events.recv_timeout(WAIT).expect("event")
    }

    fn generation(&self) -> u64 {
        self.narration
            .audio
            .with_queue(AudioQueue::control_generation)
            .unwrap()
    }

    fn session_generation(&self) -> u64 {
        self.narration
            .session
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .generation
    }

    fn next_append(&self) -> PlaybackKey {
        self.appended.recv_timeout(WAIT).expect("append")
    }
}

struct QueueRig {
    queue: AudioQueue,
    appended: Receiver<PlaybackKey>,
    creations: Arc<AtomicUsize>,
}

fn queue_rig(engine: Arc<Engine>) -> QueueRig {
    let SinkParts {
        state,
        sender,
        appended,
        creations,
    } = sink_parts();
    let sink_state = Arc::clone(&state);
    let sink_creations = Arc::clone(&creations);
    let (queue, _events) = AudioQueue::spawn(
        engine,
        plain("alpha-voice"),
        QueueLimits::default(),
        move |notifier| {
            sink_creations.fetch_add(1, Ordering::SeqCst);
            sink_state.lock().unwrap().notifier = Some(notifier);
            RecordingSink {
                state: sink_state,
                appended: sender,
            }
        },
    )
    .expect("spawn");
    QueueRig {
        queue,
        appended,
        creations,
    }
}

impl QueueRig {
    fn next_append(&self) -> PlaybackKey {
        self.appended.recv_timeout(WAIT).expect("append")
    }
}

#[test]
fn control_resolves_the_owner_and_keeps_pause_and_rejection_state() {
    let it = integration();
    let first_generation = it.generation();
    assert_eq!(
        it.next_append().generation,
        first_generation,
        "alpha did not speak the first chunk"
    );

    // A valid cross-engine switch resolves beta (the owner) and restarts the
    // current sentence on it before any narration state is mutated.
    it.voice("beta-voice", 1.5)
        .expect("valid cross-engine switch");
    let switched_generation = it.generation();
    assert!(
        switched_generation > first_generation,
        "a valid switch did not start a new generation"
    );
    assert_eq!(
        it.session_generation(),
        switched_generation,
        "the narration session kept the old generation"
    );
    assert_eq!(it.next_append().generation, switched_generation);
    let beta_calls = it.beta.calls();
    assert!(
        beta_calls.iter().any(|call| call.text == "s0"
            && call.voice == "beta-voice"
            && (call.rate - 1.5).abs() < EPS),
        "beta did not synthesize the current chunk at 1.5: {beta_calls:?}"
    );
    assert_eq!(it.alpha.calls().len(), 1, "alpha spoke after the switch");

    // Unknown voice, out-of-range rate, and an unavailable owner are rejected
    // without touching the active generation or the active engine.
    for (voice, rate) in [("missing", 1.0), ("beta-voice", 9.0)] {
        let result = it.voice(voice, rate);
        assert!(
            matches!(&result, Err(AppError::Validation(_))),
            "{voice} @ {rate}: {result:?}"
        );
    }
    let unavailable = it.voice("gamma-voice", 1.0);
    assert!(
        matches!(&unavailable, Err(AppError::Tts(message)) if message.contains("model offline")),
        "unexpected unavailable-owner error: {unavailable:?}"
    );
    assert_eq!(
        it.generation(),
        switched_generation,
        "a rejected switch bumped the generation"
    );
    assert_eq!(
        it.session_generation(),
        switched_generation,
        "a rejected switch changed the session generation"
    );
    assert_eq!(
        it.alpha.calls().len(),
        1,
        "a rejected switch used the old engine"
    );

    // A switch while paused keeps the sink paused and starts nothing.
    it.control(Control::Pause).expect("pause");
    assert!(
        it.state.lock().unwrap().paused,
        "pause did not reach the sink"
    );
    it.voice("beta-voice", 2.0)
        .expect("paused cross-engine switch");
    let paused_generation = it.generation();
    assert!(paused_generation > switched_generation);
    assert_eq!(it.next_append().generation, paused_generation);
    assert!(
        it.state.lock().unwrap().paused,
        "a paused switch resumed playback"
    );
    assert!(
        it.state.lock().unwrap().playing.is_none(),
        "a paused switch started playback"
    );
    assert!(
        it.beta
            .calls()
            .iter()
            .any(|call| (call.rate - 2.0).abs() < EPS),
        "the paused switch did not synthesize on beta"
    );
    assert_eq!(
        it.creations.load(Ordering::SeqCst),
        1,
        "an engine switch created a second sink"
    );
}

impl Integration {
    /// Waits for the event a session `kind`s at `index`, skipping buffering.
    fn expect(&self, kind: &str, session: &str, index: u32) {
        loop {
            let event = self.next_event();
            if event.kind != "buffering" {
                let seen = (event.kind.as_str(), event.session_id.as_str(), event.index);
                assert_eq!(seen, (kind, session, index), "{:?}", event.message);
                return;
            }
        }
    }

    /// Lets the sink finish the playing buffer.
    fn finish_playing(&self) {
        let mut state = self.state.lock().unwrap();
        let key = state.playing.take().expect("a playing buffer");
        state.notifier.as_ref().unwrap().finished(key);
        state.start_next();
    }

    fn saved(&self) -> Option<String> {
        self.narration.writer.flush().unwrap();
        self.narration
            .database
            .with(|connection| db::get_book(connection, 1))
            .unwrap()
            .progress
            .and_then(|progress| progress.locator)
    }
}

fn session_request(session: &str, index: u32) -> StartRequest {
    StartRequest {
        session_id: session.into(),
        index,
        ..start_request()
    }
}

#[test]
fn a_started_session_reports_and_saves_only_what_was_heard() {
    let mut it = dormant();
    it.narration.limits = QueueLimits::default();
    it.narration.set_volume(0.4).unwrap();
    it.control(Control::Start(session_request("one", 1)))
        .unwrap();
    assert!((it.state.lock().unwrap().volume - 0.4).abs() < EPS);
    it.expect("started", "one", 1);
    assert_eq!(it.saved().as_deref(), Some("loc-1"));
    it.next_append();
    it.next_append();
    // The next chunk is already queued, but has not been heard.
    assert_eq!(it.saved().as_deref(), Some("loc-1"));
    it.finish_playing();
    it.expect("started", "one", 2);
    assert_eq!(it.saved().as_deref(), Some("loc-2"));
    it.finish_playing();
    it.expect("ended", "one", 2);
}

#[test]
fn the_newest_accepted_start_wins_whatever_order_they_run_in() {
    let it = dormant();
    let start = |session: &str| {
        it.narration
            .accept(Control::Start(session_request(session, 0)))
            .unwrap()
    };
    let (old, new) = (start("old"), start("new"));
    it.narration.run(new).unwrap();
    it.expect("started", "new", 0);
    let generation = it.generation();
    assert!(matches!(
        it.narration.run(old),
        Err(AppError::Validation(reason)) if reason.contains("superseded")
    ));
    assert_eq!(
        it.generation(),
        generation,
        "the old start touched the queue"
    );
    assert_eq!(it.creations.load(Ordering::SeqCst), 1);
}

#[test]
fn a_new_session_replaces_the_queue_and_its_events() {
    let it = integration();
    it.expect("started", "integration", 0);
    it.control(Control::Start(session_request("second", 2)))
        .unwrap();
    it.expect("started", "second", 2);
    assert_eq!(it.creations.load(Ordering::SeqCst), 2);
    it.finish_playing();
    it.expect("ended", "second", 2);
}

#[test]
fn a_pause_accepted_while_a_start_is_pending_holds_the_new_session() {
    let it = dormant();
    let start = it
        .narration
        .accept(Control::Start(start_request()))
        .unwrap();
    let pause = it.narration.accept(Control::Pause).unwrap();
    it.narration.run(start).unwrap();
    it.next_append();
    it.narration.run(pause).unwrap();
    {
        let state = it.state.lock().unwrap();
        assert!(state.paused && state.playing.is_none(), "playback began");
    }
    // A seek while paused moves the saved place without any sound.
    it.control(Control::Seek(2)).unwrap();
    assert_eq!(it.saved().as_deref(), Some("loc-2"));
}

#[test]
fn a_resume_starts_a_held_session_and_clears_a_pending_pause() {
    let it = dormant();
    let accept = |control| it.narration.accept(control).unwrap();
    let start = accept(Control::Start(session_request("held", 1)));
    let pause = accept(Control::Pause);
    it.narration.run(start).unwrap();
    it.narration.run(pause).unwrap();
    it.next_append();
    assert!(it.state.lock().unwrap().playing.is_none());
    it.control(Control::Resume).unwrap();
    it.expect("started", "held", 1);

    // Resuming before the start runs leaves nothing to hold.
    let start = accept(Control::Start(session_request("free", 2)));
    let _pause = accept(Control::Pause);
    let _resume = accept(Control::Resume);
    it.narration.run(start).unwrap();
    it.expect("started", "free", 2);
}

#[test]
fn an_invalid_start_is_refused_before_it_can_supersede_anything() {
    let it = dormant();
    let pending = it
        .narration
        .accept(Control::Start(start_request()))
        .unwrap();
    assert!(matches!(
        it.narration
            .accept(Control::Start(session_request("bad", 99))),
        Err(AppError::Validation(_))
    ));
    it.narration.run(pending).unwrap();
}

#[test]
fn controls_need_a_session_and_shutdown_refuses_new_ones() {
    let it = dormant();
    for control in [
        Control::Pause,
        Control::Resume,
        Control::Seek(0),
        Control::Voice(named_voice("beta-voice", 1.0)),
        Control::Stop,
    ] {
        let result = it.control(control.clone());
        assert!(
            matches!(&result, Err(AppError::Validation(reason)) if reason.contains("not started")),
            "{control:?}: {result:?}"
        );
    }
    it.control(Control::Start(start_request())).unwrap();
    it.expect("started", "integration", 0);
    it.narration.shutdown();
    assert!(it.narration.forwarder.lock().unwrap().is_none());
    assert!(it.control(Control::Start(start_request())).is_err());
}

#[test]
fn an_output_that_does_not_open_fails_the_start() {
    let mut it = dormant();
    it.narration.open_output = Box::new(|| Err(AppError::Tts("no audio device".into())));
    assert!(matches!(
        it.control(Control::Start(start_request())),
        Err(AppError::Tts(reason)) if reason == "no audio device"
    ));
    assert!(!it.narration.audio.has_queue());
}

#[test]
fn setting_volume_applies_to_the_live_queue_and_persists() {
    let it = integration();
    let generation = it.generation();
    it.narration.set_volume(0.3).unwrap();
    assert_eq!(
        it.generation(),
        generation,
        "a volume change restarted playback"
    );
    {
        let state = it.state.lock().unwrap();
        assert!((state.volume - 0.3).abs() < EPS);
        assert_eq!(state.volume_changes, 1);
    }
    assert_eq!(it.narration.voice_settings().unwrap().volume, Some(0.3));

    let invalid = it.narration.set_volume(1.5);
    assert!(matches!(invalid, Err(AppError::Validation(_))));
    assert_eq!(it.generation(), generation);
    assert_eq!(it.state.lock().unwrap().volume_changes, 1);
    assert_eq!(it.narration.voice_settings().unwrap().volume, Some(0.3));

    // No live queue is not an error: the value is still stored for the next start.
    let idle = dormant();
    idle.narration.set_volume(0.5).unwrap();
    assert!((idle.narration.volume().unwrap() - 0.5).abs() < EPS);
}

#[test]
fn lowering_the_volume_limit_turns_down_what_is_playing() {
    let it = integration();
    let generation = it.generation();
    it.narration.set_volume_limit(2.0).unwrap();
    it.narration.set_volume(2.0).unwrap();
    it.narration.set_volume_limit(1.5).unwrap();
    assert_eq!(it.generation(), generation, "a limit restarted playback");
    let state = it.state.lock().unwrap();
    assert!((state.volume - 1.5).abs() < EPS);
    // Raising the limit, and a limit over the volume, leave playback alone.
    assert_eq!(state.volume_changes, 2);
}

#[test]
fn setting_enhancement_restarts_the_current_sentence_and_persists() {
    let it = integration();
    let before = it.next_append().generation;
    assert_eq!(
        it.narration.voice_settings().unwrap().enhancement,
        Enhancement::On
    );

    it.narration.set_enhancement(Enhancement::Off).unwrap();
    let generation = it.generation();
    assert!(generation > before);
    assert_eq!(it.session_generation(), generation);
    assert_eq!(it.next_append().generation, generation);
    assert_eq!(it.narration.enhancement().unwrap(), Enhancement::Off);

    // Without a queue the choice is still stored for the next start.
    let idle = dormant();
    idle.narration.set_enhancement(Enhancement::Off).unwrap();
    idle.narration.set_enhancement(Enhancement::On).unwrap();
    assert_eq!(
        idle.narration.voice_settings().unwrap().enhancement,
        Enhancement::On
    );
}

#[test]
fn installing_the_playing_voice_again_synthesizes_it_again() {
    let it = integration();
    let before = it.next_append().generation;
    it.narration.voice_installed("unrelated-voice").unwrap();
    assert_eq!(it.generation(), before);
    it.control(Control::Seek(0)).unwrap();
    it.next_append();
    // The install emptied the cache, so the seek synthesized once more.
    assert_eq!(it.alpha.calls().len(), 2);

    it.narration.voice_installed("alpha-voice").unwrap();
    let generation = it.generation();
    assert!(generation > before);
    assert_eq!(it.session_generation(), generation);
    assert_eq!(it.next_append().generation, generation);
    assert_eq!(it.alpha.calls().len(), 3);
}

#[test]
fn queue_cancels_a_held_old_generation_and_keeps_one_sink() {
    let alpha = Engine::new("alpha", "alpha-voice");
    let beta = Engine::new("beta", "beta-voice");
    alpha.hold("s0");
    let (starts, start_receiver) = mpsc::channel();
    alpha.report_starts(starts);

    let rig = queue_rig(Arc::clone(&alpha));
    rig.queue.load(utterances(3), 0).unwrap();
    assert_eq!(
        start_receiver.recv_timeout(WAIT).expect("alpha began s0"),
        "s0",
        "the held old engine never started the sentence"
    );
    let old_generation = rig.queue.control_generation().unwrap();

    rig.queue
        .set_voice(dyn_engine(&beta), named_voice("beta-voice", 1.0))
        .unwrap();
    let new_generation = rig.queue.control_generation().unwrap();
    assert!(
        new_generation > old_generation,
        "the switch did not start a new generation"
    );

    assert_eq!(rig.next_append().generation, new_generation);
    assert!(
        alpha.cancelled_count() >= 1,
        "the held old engine was not cancelled"
    );
    assert!(
        beta.calls()
            .iter()
            .any(|call| call.text == "s0" && call.voice == "beta-voice"),
        "the new engine did not take over the held sentence"
    );
    assert!(
        alpha.calls().iter().all(|call| call.text == "s0"),
        "the old engine synthesized past the cancelled sentence"
    );
    assert_eq!(
        rig.creations.load(Ordering::SeqCst),
        1,
        "an engine switch created a second sink"
    );
}

/// Kokoro through its registered provider: inert verified files, no native code.
#[cfg(feature = "neural-tts")]
mod kokoro {
    use super::*;
    use crate::tts::kokoro::KokoroProvider;
    use crate::tts::kokoro::fixture::{install, scripted, speaker};

    impl Integration {
        fn switch(&self, voice: &str, rate: f32) -> Result<(), AppError> {
            self.voice(voice, rate)
        }

        /// The first buffer of the current generation, skipping older ones.
        fn current_append(&self) -> PlaybackKey {
            let generation = self.generation();
            loop {
                let key = self.next_append();
                if key.generation == generation {
                    return key;
                }
            }
        }
    }

    #[test]
    fn switching_to_and_from_kokoro_keeps_pause_sentence_and_rate_rules() {
        let mut it = integration();
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 5)]);
        let (open, rendered) = scripted();
        it.narration
            .registry
            .register(Arc::new(KokoroProvider::with_opener(
                models.path(),
                Some(bundle),
                open,
            )));
        let listed = it.narration.providers();
        let kokoro = listed.iter().find(|p| p.id == "kokoro").unwrap();
        assert!(kokoro.available, "{:?}", kokoro.reason);
        assert_eq!(kokoro.voices[0].id, "kokoro:fixture");

        it.control(Control::Seek(1)).unwrap();
        it.current_append();
        it.control(Control::Pause).unwrap();
        it.switch("kokoro:fixture", 1.5).unwrap();
        it.current_append();
        {
            let calls = rendered.lock().unwrap();
            assert_eq!(calls[0].text, "s1", "the current sentence restarts");
            assert_eq!(calls[0].sid, 5);
            assert!((calls[0].speed - 1.5).abs() < EPS);
        }
        let paused = |it: &Integration| {
            let state = it.state.lock().unwrap();
            state.paused && state.playing.is_none()
        };
        assert!(paused(&it), "a paused switch started playback");

        // The other engine accepts 2.75; Kokoro does not, and nothing changes.
        let generation = it.generation();
        assert!(matches!(
            it.switch("kokoro:fixture", 2.75),
            Err(AppError::Validation(_))
        ));
        assert_eq!(it.generation(), generation);

        let before = it.beta.calls().len();
        it.switch("beta-voice", 2.75).unwrap();
        it.current_append();
        assert_eq!(it.beta.calls()[before].text, "s1");
        assert!(paused(&it), "switching back started playback");
        assert_eq!(it.creations.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_corrupt_kokoro_bundle_is_recoverable_and_the_other_provider_keeps_working() {
        let mut it = integration();
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 0)]);
        std::fs::write(models.path().join("kokoro/voice-one/model.onnx"), b"bad").unwrap();
        let (open, rendered) = scripted();
        it.narration
            .registry
            .register(Arc::new(KokoroProvider::with_opener(
                models.path(),
                Some(bundle),
                open,
            )));
        let listed = it.narration.providers();
        let kokoro = listed.iter().find(|p| p.id == "kokoro").unwrap();
        assert!(!kokoro.available && kokoro.voices.is_empty());
        assert!(kokoro.reason.as_deref().unwrap().contains("damaged"));

        it.current_append();
        let generation = it.generation();
        let refused = it.switch("kokoro:fixture", 1.0);
        assert!(
            matches!(&refused, Err(AppError::Tts(reason)) if reason.contains("damaged")),
            "{refused:?}"
        );
        assert_eq!(it.generation(), generation);
        assert!(rendered.lock().unwrap().is_empty());

        it.switch("beta-voice", 1.0).unwrap();
        it.current_append();
        assert_eq!(it.beta.calls()[0].text, "s0");
    }
    /// Real models, native inference, and the default audio device.
    ///
    /// `TALE_KOKORO_MODELS` is a models root with both `kokoro` and the default
    /// Piper voice installed.
    #[test]
    #[ignore = "needs installed Piper and Kokoro models and an audio device; run with --ignored"]
    fn switches_between_real_engines_on_a_real_audio_device() {
        use crate::audio::PlaybackEvent;

        fn started(events: &Receiver<PlaybackEvent>, generation: u64) -> usize {
            loop {
                match events.recv_timeout(Duration::from_secs(30)).unwrap() {
                    PlaybackEvent::SentenceStarted {
                        generation: g,
                        index,
                        ..
                    } if g == generation => return index,
                    PlaybackEvent::Error { error, .. } => panic!("{error}"),
                    _ => {}
                }
            }
        }

        let models = std::path::PathBuf::from(std::env::var("TALE_KOKORO_MODELS").unwrap());
        let mut it = integration();
        it.narration.registry = Narration::new(
            &models,
            Arc::clone(&it.narration.database),
            Arc::clone(&it.narration.writer),
            |_| {},
        )
        .registry;
        for provider in it.narration.providers() {
            assert!(provider.available, "{}: {:?}", provider.id, provider.reason);
        }
        let piper = crate::voices::DEFAULT_VOICE_ID;
        let device = crate::audio::output_device().unwrap();
        let (queue, events) = AudioQueue::spawn(
            it.narration.registry.select("piper").unwrap(),
            plain(piper),
            QueueLimits::default(),
            |notifier| crate::audio::sink(device, notifier),
        )
        .unwrap();
        let sentences = [
            "Piper reads the first sentence of this story.",
            "Kokoro takes over from here, without a restart.",
            "This is the last sentence.",
        ];
        let mut chunks = utterances(3);
        for (chunk, text) in chunks.iter_mut().zip(sentences) {
            chunk.text = text.into();
        }
        queue.load(chunks, 0).unwrap();
        drop(it.narration.audio.replace(queue).unwrap());
        assert_eq!(started(&events, it.generation()), 0);

        // While playing, the current sentence restarts with the new engine.
        it.switch("kokoro:af_bella", 1.0).unwrap();
        assert_eq!(started(&events, it.generation()), 0);
        assert_eq!(started(&events, it.generation()), 1);

        // While paused, switching stays silent until the reader resumes.
        it.control(Control::Pause).unwrap();
        it.switch(piper, 1.5).unwrap();
        let generation = it.generation();
        let quiet = std::time::Instant::now() + Duration::from_secs(2);
        while let Ok(event) =
            events.recv_timeout(quiet.saturating_duration_since(std::time::Instant::now()))
        {
            assert!(
                !matches!(event, PlaybackEvent::SentenceStarted { generation: g, .. } if g == generation),
                "a paused switch started playback"
            );
        }
        it.switch("kokoro:bm_george", 1.5).unwrap();
        it.control(Control::Resume).unwrap();
        let generation = it.generation();
        assert_eq!(started(&events, generation), 1);
        assert_eq!(started(&events, generation), 2);
        loop {
            match events.recv_timeout(Duration::from_secs(30)).unwrap() {
                PlaybackEvent::Ended { generation: g } if g == generation => break,
                PlaybackEvent::Error { error, .. } => panic!("{error}"),
                _ => {}
            }
        }
    }
}
