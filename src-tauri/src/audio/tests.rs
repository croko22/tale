//! Queue tests with the deterministic tone engine and a scripted sink whose
//! playback advances only when a test calls [`SinkControl::finish`].

use std::sync::Mutex;
use std::sync::mpsc::TryRecvError;

use super::*;
use crate::tts::fake::ToneEngine;
use crate::tts::{EngineCapabilities, Support, SynthesisRequest, Voice};

const WAIT: Duration = Duration::from_secs(5);

#[test]
fn control_generation_observes_seek_and_rate_invalidation_without_pausing_or_reloading() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    let initial = h.queue.control_generation().unwrap();
    h.queue.pause().unwrap();
    assert_eq!(h.queue.control_generation().unwrap(), initial);
    h.queue.seek(1).unwrap();
    let sought = h.queue.control_generation().unwrap();
    assert!(sought > initial);
    h.set_voice(1.5).unwrap();
    assert!(h.queue.control_generation().unwrap() > sought);
}

struct SinkState {
    queue: VecDeque<PlaybackKey>,
    playing: Option<PlaybackKey>,
    paused: bool,
    closed: bool,
    notifier: Option<SinkNotifier>,
    volume: f32,
    volume_changes: u32,
    /// Samples of the newest append.
    heard: Option<Arc<[f32]>>,
}

impl Default for SinkState {
    fn default() -> Self {
        Self {
            queue: VecDeque::new(),
            playing: None,
            paused: false,
            closed: false,
            notifier: None,
            volume: 1.0,
            volume_changes: 0,
            heard: None,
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

/// Scripted sink: starts queued buffers in order, finishes them on demand.
struct FakeSink {
    state: Arc<Mutex<SinkState>>,
    appended: Sender<PlaybackKey>,
}

impl AudioSink for FakeSink {
    fn append(&mut self, key: PlaybackKey, buffer: PcmBuffer) {
        let mut state = self.state.lock().unwrap();
        state.heard = Some(buffer.samples);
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

    fn close(&mut self) {
        self.state.lock().unwrap().closed = true;
    }
}

/// Test-side view of the sink.
struct SinkControl {
    state: Arc<Mutex<SinkState>>,
    appended: Receiver<PlaybackKey>,
}

impl SinkControl {
    /// The playing buffer reaches its last frame; the next one starts.
    fn finish(&self) {
        let mut state = self.state.lock().unwrap();
        let key = state.playing.take().expect("a buffer is playing");
        state.notifier.as_ref().unwrap().finished(key);
        state.start_next();
    }

    fn next_append(&self) -> PlaybackKey {
        self.appended.recv_timeout(WAIT).expect("append")
    }

    fn heard(&self) -> Arc<[f32]> {
        self.state.lock().unwrap().heard.clone().expect("audio")
    }

    fn notifier(&self) -> SinkNotifier {
        self.state.lock().unwrap().notifier.clone().unwrap()
    }
}

struct Harness {
    cache: Arc<AudioCache>,
    engine: Arc<ToneEngine>,
    queue: AudioQueue,
    events: Receiver<PlaybackEvent>,
    sink: SinkControl,
}

fn harness(limits: QueueLimits) -> Harness {
    harness_with(limits, Arc::new(AudioCache::default()))
}

fn harness_with(limits: QueueLimits, cache: Arc<AudioCache>) -> Harness {
    let engine = Arc::new(ToneEngine::new());
    let state = Arc::new(Mutex::new(SinkState::default()));
    let (appended, appended_receiver) = mpsc::channel();
    let sink_state = Arc::clone(&state);
    let (queue, events) = AudioQueue::spawn_with_cache(
        engine.clone(),
        plain(voice(1.0)),
        limits,
        Arc::clone(&cache),
        |notifier| {
            sink_state.lock().unwrap().notifier = Some(notifier);
            FakeSink {
                state: sink_state,
                appended,
            }
        },
    )
    .expect("spawn");
    Harness {
        cache,
        engine,
        queue,
        events,
        sink: SinkControl {
            state,
            appended: appended_receiver,
        },
    }
}

fn voice(rate: f32) -> VoiceSettings {
    VoiceSettings {
        voice: "tone-a".to_string(),
        rate,
    }
}

/// `voice` with the engine's audio unchanged.
fn plain(voice: VoiceSettings) -> Sound {
    Sound {
        voice,
        enhancement: Enhancement::Off,
    }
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

fn key(generation: u64, index: usize) -> PlaybackKey {
    PlaybackKey { generation, index }
}

impl Harness {
    fn set_voice(&self, rate: f32) -> Result<(), AppError> {
        let engine: Arc<dyn TtsEngine> = self.engine.clone();
        self.queue.set_voice(engine, voice(rate))
    }

    fn next_event(&self) -> PlaybackEvent {
        self.events.recv_timeout(WAIT).expect("event")
    }

    fn expect_started(&self) -> (u64, usize) {
        match self.next_event() {
            PlaybackEvent::Buffering { .. } => self.expect_started(),
            PlaybackEvent::SentenceStarted {
                generation,
                index,
                locator,
            } => {
                assert_eq!(locator.sentence as usize, index);
                (generation, index)
            }
            other => panic!("expected a sentence start, got {other:?}"),
        }
    }

    fn assert_no_event(&self) {
        self.queue.flush();
        self.queue.flush();
        assert!(matches!(self.events.try_recv(), Err(TryRecvError::Empty)));
    }
}

#[test]
fn the_queue_handle_can_be_managed_state() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<AudioQueue>();
}

#[test]
fn managed_audio_shutdown_joins_the_queue_and_is_terminal() {
    fn assert_managed<T: Send + Sync + 'static>() {}
    assert_managed::<AudioState>();
    let state = AudioState::default();
    let h = harness(QueueLimits::default());
    state.install(h.queue).unwrap();
    state.shutdown();
    state.shutdown();
    assert!(matches!(
        h.events.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));

    let late = harness(QueueLimits::default());
    assert!(matches!(
        state.install(late.queue),
        Err(AppError::Internal(_))
    ));
    assert!(matches!(
        late.events.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
}

#[test]
fn managed_audio_rejects_an_extra_queue_without_stopping_the_current_one() {
    let state = AudioState::default();
    let first = harness(QueueLimits::default());
    let second = harness(QueueLimits::default());
    state.install(first.queue).unwrap();
    assert!(matches!(
        state.install(second.queue),
        Err(AppError::Internal(_))
    ));
    assert!(matches!(
        first.events.try_recv(),
        Err(mpsc::TryRecvError::Empty)
    ));
    assert!(matches!(
        second.events.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
    state.shutdown();
    assert!(matches!(
        first.events.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    ));
}

#[test]
fn prefetches_the_next_sentences_while_the_current_one_plays() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(5), 0).unwrap();

    let (generation, index) = h.expect_started();
    assert_eq!(index, 0);
    let appended: Vec<_> = (0..3).map(|_| h.sink.next_append()).collect();
    assert_eq!(
        appended,
        [key(generation, 0), key(generation, 1), key(generation, 2)]
    );
    h.assert_no_event();
    assert!(h.sink.appended.try_recv().is_err(), "count bound exceeded");

    h.sink.finish();
    assert_eq!(h.expect_started(), (generation, 1));
    assert_eq!(h.sink.next_append(), key(generation, 3));
}

#[test]
fn duration_and_byte_limits_bound_prefetching() {
    // Each "sN" sentence is 20 samples: 20 ms and 80 bytes.
    let by_duration = QueueLimits {
        max_sentences: 10,
        max_duration: Duration::from_millis(30),
        ..QueueLimits::default()
    };
    let by_bytes = QueueLimits {
        max_sentences: 10,
        max_bytes: 120,
        ..QueueLimits::default()
    };
    for limits in [by_duration, by_bytes] {
        let h = harness(limits);
        h.queue.load(utterances(5), 0).unwrap();
        h.expect_started();
        assert_eq!(h.sink.next_append().index, 0);
        assert_eq!(h.sink.next_append().index, 1);
        h.queue.flush();
        assert!(h.sink.appended.try_recv().is_err(), "{limits:?} exceeded");
    }
}

#[test]
fn progress_fires_on_playback_start_not_on_synthesis() {
    let h = harness(QueueLimits::default());
    h.queue.pause().unwrap();
    h.queue.load(utterances(3), 0).unwrap();
    for _ in 0..3 {
        h.sink.next_append();
    }
    h.assert_no_event();

    h.queue.resume().unwrap();
    assert_eq!(h.expect_started().1, 0);
}

#[test]
fn pause_holds_progress_and_resume_continues_the_same_sentence() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(3), 1).unwrap();
    assert_eq!(h.expect_started().1, 1);

    h.queue.pause().unwrap();
    h.assert_no_event();
    h.queue.resume().unwrap();
    h.assert_no_event();
    assert_eq!(
        h.sink.state.lock().unwrap().playing.map(|k| k.index),
        Some(1)
    );

    h.sink.finish();
    assert_eq!(h.expect_started().1, 2);
}

#[test]
fn seeking_cancels_synthesis_and_drops_stale_results() {
    let h = harness(QueueLimits::default());
    let (started_texts, starts) = mpsc::channel();
    h.engine.report_starts(started_texts);
    h.engine.hold("s1");
    h.queue.load(utterances(4), 0).unwrap();
    let (old, _) = h.expect_started();
    assert_eq!(starts.recv_timeout(WAIT).unwrap(), "s0");
    assert_eq!(starts.recv_timeout(WAIT).unwrap(), "s1");

    h.queue.seek(3).unwrap();
    let (new, index) = h.expect_started();
    assert!(new > old);
    assert_eq!(index, 3);

    // Late results and notifications from the old generation change nothing.
    let stale_buffer = PcmBuffer {
        sample_rate: 1000,
        channels: 1,
        samples: vec![0.0; 10].into(),
    };
    h.queue
        .send(Message::Synthesized(key(old, 1), Ok(stale_buffer)))
        .unwrap();
    h.sink.notifier().started(key(old, 2));
    h.sink.notifier().finished(key(old, 0));
    h.assert_no_event();
    let appended: Vec<_> = h.sink.appended.try_iter().collect();
    assert_eq!(appended, [key(old, 0), key(new, 3)]);

    h.sink.finish();
    assert!(matches!(h.next_event(), PlaybackEvent::Ended { generation } if generation == new));
}

#[test]
fn changing_the_voice_restarts_the_current_sentence_in_a_new_generation() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    h.expect_started();
    h.sink.finish();
    let (old, index) = h.expect_started();
    assert_eq!(index, 1);

    h.set_voice(2.0).unwrap();
    let (new, index) = h.expect_started();
    assert!(new > old);
    assert_eq!(index, 1);

    assert!(matches!(h.set_voice(10.0), Err(AppError::Validation(_))));
}

#[test]
fn reaching_the_end_of_the_book_stops_cleanly() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(2), 0).unwrap();
    assert_eq!(h.expect_started().1, 0);
    h.sink.finish();
    let (generation, index) = h.expect_started();
    assert_eq!(index, 1);
    h.sink.finish();
    assert!(matches!(h.next_event(), PlaybackEvent::Ended { generation: g } if g == generation));
    h.assert_no_event();
}

#[test]
fn stopping_cancels_a_running_synthesis() {
    let h = harness(QueueLimits::default());
    let (started_texts, starts) = mpsc::channel();
    h.engine.report_starts(started_texts);
    h.engine.hold("s0");
    h.queue.load(utterances(2), 0).unwrap();
    assert_eq!(starts.recv_timeout(WAIT).unwrap(), "s0");

    h.queue.stop().unwrap();
    // Dropping joins both threads; it returns only if the held synthesis was
    // cancelled, because the hold is never released.
    let Harness { queue, events, .. } = h;
    let (dropped, wait) = mpsc::channel();
    thread::spawn(move || {
        drop(queue);
        dropped.send(()).unwrap();
    });
    wait.recv_timeout(WAIT)
        .expect("synthesis was not cancelled");
    assert!(
        events.try_iter().next().is_none(),
        "a cancelled result was reported"
    );
}

#[test]
fn a_lost_output_stops_at_the_current_sentence_and_refuses_to_play_into_it() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(4), 0).unwrap();
    h.expect_started();
    h.sink.finish();
    let (playing, _) = h.expect_started();

    h.sink.notifier().failed("unplugged".into());
    match h.next_event() {
        PlaybackEvent::Error {
            generation,
            index: 1,
            error: AppError::Tts(reason),
        } => {
            assert_eq!(generation, playing);
            assert_eq!(reason, "unplugged");
        }
        other => panic!("expected an output error, got {other:?}"),
    }
    // The queue reports the error first and closes the output right after.
    h.queue.flush();
    assert!(h.sink.state.lock().unwrap().closed);

    // A control already on its way must fail too, not wait on a dead device.
    h.queue.seek(2).unwrap();
    assert!(matches!(
        h.next_event(),
        PlaybackEvent::Error { index: 2, .. }
    ));
    h.assert_no_event();
}

#[test]
fn an_output_lost_while_idle_is_reported_only_when_playback_is_wanted() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(1), 0).unwrap();
    h.expect_started();
    h.sink.finish();
    assert!(matches!(h.next_event(), PlaybackEvent::Ended { .. }));

    h.sink.notifier().failed("unplugged".into());
    h.assert_no_event();
    h.queue.seek(0).unwrap();
    assert!(matches!(
        h.next_event(),
        PlaybackEvent::Error { index: 0, .. }
    ));
}

#[test]
fn rejects_invalid_loads_and_seeks() {
    let h = harness(QueueLimits::default());
    assert!(matches!(
        h.queue.load(Vec::new(), 0),
        Err(AppError::Validation(_))
    ));
    assert!(matches!(
        h.queue.load(utterances(2), 2),
        Err(AppError::Validation(_))
    ));
    assert!(matches!(h.queue.seek(0), Err(AppError::Validation(_))));
}

#[test]
fn refuses_an_invalid_voice_or_empty_limits_at_spawn() {
    let spawn = |voice: VoiceSettings, limits: QueueLimits| {
        AudioQueue::spawn(Arc::new(ToneEngine::new()), plain(voice), limits, |_| {
            NullSink
        })
        .err()
    };
    let unknown = VoiceSettings {
        voice: "missing".into(),
        rate: 1.0,
    };
    assert!(matches!(
        spawn(unknown, QueueLimits::default()),
        Some(AppError::Validation(_))
    ));
    let empty = QueueLimits {
        max_sentences: 0,
        ..QueueLimits::default()
    };
    assert!(matches!(
        spawn(voice(1.0), empty),
        Some(AppError::Validation(_))
    ));
}

struct NullSink;

impl AudioSink for NullSink {
    fn append(&mut self, _key: PlaybackKey, _buffer: PcmBuffer) {}
    fn pause(&mut self) {}
    fn resume(&mut self) {}
    fn clear(&mut self) {}
    fn set_volume(&mut self, _volume: f32) {}
}

/// One synthesis request observed by a [`ProbeEngine`].
#[derive(Clone, Debug, PartialEq)]
struct SynthCall {
    text: String,
    voice: String,
    rate: f32,
}

/// A second controllable engine that records every synthesis it performs.
struct ProbeEngine {
    id: String,
    voice: String,
    calls: Arc<Mutex<Vec<SynthCall>>>,
}

impl ProbeEngine {
    fn new(id: &str, voice: &str, calls: Arc<Mutex<Vec<SynthCall>>>) -> Self {
        Self {
            id: id.to_string(),
            voice: voice.to_string(),
            calls,
        }
    }
}

impl TtsEngine for ProbeEngine {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.id
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            synthesize_to_buffer: Support::Supported,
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
        self.calls.lock().unwrap().push(SynthCall {
            text: request.text.clone(),
            voice: request.voice.clone(),
            rate: request.rate,
        });
        if cancel.is_cancelled() {
            return Err(AppError::Tts("synthesis cancelled".to_string()));
        }
        Ok(PcmBuffer {
            sample_rate: 1000,
            channels: 1,
            samples: vec![0.0; 10].into(),
        })
    }
}

/// Two independent engines sharing one disposable sink, so a voice switch can
/// prove which engine the queue uses after a generation boundary.
struct EngineHarness {
    beta: Arc<dyn TtsEngine>,
    alpha_calls: Arc<Mutex<Vec<SynthCall>>>,
    beta_calls: Arc<Mutex<Vec<SynthCall>>>,
    queue: AudioQueue,
    events: Receiver<PlaybackEvent>,
    sink: SinkControl,
}

fn named_voice(voice: &str, rate: f32) -> VoiceSettings {
    VoiceSettings {
        voice: voice.to_string(),
        rate,
    }
}

fn engine_harness(limits: QueueLimits) -> EngineHarness {
    let alpha_calls = Arc::new(Mutex::new(Vec::new()));
    let beta_calls = Arc::new(Mutex::new(Vec::new()));
    let alpha: Arc<dyn TtsEngine> = Arc::new(ProbeEngine::new(
        "alpha",
        "alpha-voice",
        Arc::clone(&alpha_calls),
    ));
    let beta: Arc<dyn TtsEngine> = Arc::new(ProbeEngine::new(
        "beta",
        "beta-voice",
        Arc::clone(&beta_calls),
    ));
    let state = Arc::new(Mutex::new(SinkState::default()));
    let (appended, appended_receiver) = mpsc::channel();
    let sink_state = Arc::clone(&state);
    let (queue, events) = AudioQueue::spawn(
        alpha,
        plain(named_voice("alpha-voice", 1.0)),
        limits,
        |notifier| {
            sink_state.lock().unwrap().notifier = Some(notifier);
            FakeSink {
                state: sink_state,
                appended,
            }
        },
    )
    .expect("spawn");
    EngineHarness {
        beta,
        alpha_calls,
        beta_calls,
        queue,
        events,
        sink: SinkControl {
            state,
            appended: appended_receiver,
        },
    }
}

impl EngineHarness {
    fn next_event(&self) -> PlaybackEvent {
        self.events.recv_timeout(WAIT).expect("event")
    }

    fn expect_started(&self) -> (u64, usize) {
        match self.next_event() {
            PlaybackEvent::Buffering { .. } => self.expect_started(),
            PlaybackEvent::SentenceStarted {
                generation,
                index,
                locator,
            } => {
                assert_eq!(locator.sentence as usize, index);
                (generation, index)
            }
            other => panic!("expected a sentence start, got {other:?}"),
        }
    }

    fn assert_no_event(&self) {
        self.queue.flush();
        self.queue.flush();
        assert!(matches!(self.events.try_recv(), Err(TryRecvError::Empty)));
    }

    fn switch_to_beta(&self, rate: f32) -> Result<(), AppError> {
        self.queue
            .set_voice(Arc::clone(&self.beta), named_voice("beta-voice", rate))
    }
}

#[test]
fn switching_to_a_voice_owned_by_another_available_engine_moves_playback_to_that_engine() {
    let h = engine_harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    let (old, index) = h.expect_started();
    assert_eq!(index, 0);
    for _ in 0..3 {
        h.sink.next_append();
    }
    let alpha_before = h.alpha_calls.lock().unwrap().len();

    h.switch_to_beta(1.25)
        .expect("a voice owned by another available engine is accepted");

    let generation = h.queue.control_generation().unwrap();
    assert!(generation > old, "the switch starts a new generation");
    let (started, index) = h.expect_started();
    assert_eq!(started, generation);
    assert_eq!(index, 0, "the same sentence restarts on the new engine");
    for _ in 0..3 {
        assert_eq!(h.sink.next_append().generation, generation);
    }

    let beta = h.beta_calls.lock().unwrap().clone();
    assert!(
        beta.iter().any(|call| call.text == "s0"
            && call.voice == "beta-voice"
            && (call.rate - 1.25).abs() < f32::EPSILON),
        "the beta engine synthesized the current sentence at the new voice and rate: {beta:?}"
    );
    assert_eq!(
        h.alpha_calls.lock().unwrap().len(),
        alpha_before,
        "the previous engine is no longer asked to synthesize"
    );

    // A late buffer and stale playback notifications from the old generation
    // never reach the sink or the progress events.
    let stale = PcmBuffer {
        sample_rate: 1000,
        channels: 1,
        samples: vec![0.0; 10].into(),
    };
    h.queue
        .send(Message::Synthesized(key(old, 1), Ok(stale)))
        .unwrap();
    h.sink.notifier().started(key(old, 2));
    h.sink.notifier().finished(key(old, 0));
    h.assert_no_event();
    assert!(
        h.sink.appended.try_iter().next().is_none(),
        "a stale buffer was appended"
    );
}

#[test]
fn switching_engine_while_paused_keeps_pause_and_resumes_the_same_sentence_on_the_new_engine() {
    let h = engine_harness(QueueLimits::default());
    h.queue.load(utterances(3), 1).unwrap();
    let (old, index) = h.expect_started();
    assert_eq!(index, 1);
    for _ in 0..2 {
        h.sink.next_append();
    }
    h.queue.pause().unwrap();
    h.queue.flush();

    h.switch_to_beta(1.5)
        .expect("cross-engine switch while paused");
    let generation = h.queue.control_generation().unwrap();
    assert!(generation > old);
    for _ in 0..2 {
        assert_eq!(h.sink.next_append().generation, generation);
    }
    // The sink stays paused: the new engine's audio is buffered, not started.
    h.assert_no_event();
    assert!(
        h.sink.state.lock().unwrap().playing.is_none(),
        "a paused switch started playback"
    );

    h.queue.resume().unwrap();
    let (started, index) = h.expect_started();
    assert_eq!(started, generation);
    assert_eq!(index, 1, "the same selected sentence resumes");
    let beta = h.beta_calls.lock().unwrap().clone();
    assert!(
        beta.iter()
            .any(|call| call.text == "s1" && call.voice == "beta-voice"),
        "the new engine synthesized the paused sentence: {beta:?}"
    );
}

#[test]
fn volume_changes_do_not_restart_the_generation_or_sentence() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    let (generation, index) = h.expect_started();
    assert_eq!(index, 0);
    let appended: Vec<_> = (0..3).map(|_| h.sink.next_append()).collect();
    assert_eq!(
        appended,
        [key(generation, 0), key(generation, 1), key(generation, 2)]
    );

    h.queue.set_volume(0.4).unwrap();
    h.queue.set_volume(0.0).unwrap();
    h.queue.set_volume(1.0).unwrap();
    h.queue.flush();

    assert_eq!(h.queue.control_generation().unwrap(), generation);
    {
        let state = h.sink.state.lock().unwrap();
        assert_eq!(state.playing, Some(key(generation, 0)));
        assert_eq!(state.volume, 1.0);
        assert_eq!(state.volume_changes, 3);
    }
    h.assert_no_event();
    assert!(
        h.sink.appended.try_recv().is_err(),
        "a volume change restarted playback"
    );
    h.sink.finish();
    assert_eq!(h.expect_started(), (generation, 1));
}

#[test]
fn volume_is_kept_after_a_seek() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    h.expect_started();
    for _ in 0..3 {
        h.sink.next_append();
    }
    h.queue.set_volume(0.25).unwrap();
    let before = h.queue.control_generation().unwrap();

    h.queue.seek(2).unwrap();
    let (generation, index) = h.expect_started();
    assert!(generation > before);
    assert_eq!(index, 2);
    h.queue.flush();

    let state = h.sink.state.lock().unwrap();
    assert_eq!(state.volume, 0.25);
    assert_eq!(state.volume_changes, 1, "a seek reset the volume");
}

#[test]
fn invalid_volumes_are_rejected_without_changing_playback() {
    let h = harness(QueueLimits::default());
    h.queue.load(utterances(2), 0).unwrap();
    let (generation, _) = h.expect_started();
    let before = h.queue.control_generation().unwrap();
    for invalid in [-0.01_f32, 2.01, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let result = h.queue.set_volume(invalid);
        assert!(
            matches!(&result, Err(AppError::Validation(_))),
            "{invalid}: {result:?}"
        );
    }
    assert_eq!(h.queue.control_generation().unwrap(), before);
    assert_eq!(h.queue.control_generation().unwrap(), generation);
    let state = h.sink.state.lock().unwrap();
    assert_eq!(state.volume_changes, 0);
    assert_eq!(state.playing.map(|key| key.index), Some(0));
    drop(state);
    h.assert_no_event();
}

#[test]
fn a_rejected_engine_switch_leaves_playback_untouched_and_reports_the_real_error() {
    let h = engine_harness(QueueLimits::default());
    h.queue.load(utterances(3), 0).unwrap();
    h.expect_started();
    for _ in 0..3 {
        h.sink.next_append();
    }
    let before = h.queue.control_generation().unwrap();

    let unknown = h
        .queue
        .set_voice(Arc::clone(&h.beta), named_voice("missing", 1.0));
    assert!(
        matches!(unknown, Err(AppError::Validation(_))),
        "{unknown:?}"
    );
    let rate = h
        .queue
        .set_voice(Arc::clone(&h.beta), named_voice("beta-voice", 9.0));
    assert!(matches!(rate, Err(AppError::Validation(_))), "{rate:?}");

    assert_eq!(
        h.queue.control_generation().unwrap(),
        before,
        "a rejected switch invalidated the current generation"
    );
    h.assert_no_event();
    h.sink.finish();
    let (generation, index) = h.expect_started();
    assert_eq!(
        generation, before,
        "playback continues on the original generation"
    );
    assert_eq!(index, 1);
}

/// Reports every synthesis the harness engine begins from now on.
fn synthesis_log(h: &Harness) -> Receiver<String> {
    let (sender, starts) = mpsc::channel();
    h.engine.report_starts(sender);
    starts
}

fn next_texts(starts: &Receiver<String>, count: usize) -> Vec<String> {
    (0..count)
        .map(|_| starts.recv_timeout(WAIT).expect("synthesis"))
        .collect()
}

fn appends(h: &Harness, count: usize) -> Vec<PlaybackKey> {
    (0..count).map(|_| h.sink.next_append()).collect()
}

/// Loads five sentences at the first one and waits for the prefetch.
fn playing_first_of_five(h: &Harness) -> (u64, Receiver<String>) {
    let starts = synthesis_log(h);
    h.queue.load(utterances(5), 0).unwrap();
    let (generation, _) = h.expect_started();
    appends(h, 3);
    assert_eq!(next_texts(&starts, 3), ["s0", "s1", "s2"]);
    (generation, starts)
}

#[test]
fn next_to_a_prefetched_sentence_starts_without_synthesis() {
    let h = harness(QueueLimits::default());
    let (_, starts) = playing_first_of_five(&h);

    h.queue.seek(1).unwrap();
    let (new, index) = h.expect_started();
    assert_eq!(index, 1);
    assert_eq!(appends(&h, 3), [key(new, 1), key(new, 2), key(new, 3)]);
    // Only the newly reachable sentence was synthesized.
    assert_eq!(next_texts(&starts, 1), ["s3"]);
    assert!(starts.try_recv().is_err());
}

#[test]
fn previous_to_a_heard_sentence_starts_without_synthesis() {
    let h = harness(QueueLimits::default());
    let (_, starts) = playing_first_of_five(&h);
    h.sink.finish();
    h.expect_started();
    h.sink.next_append();
    assert_eq!(next_texts(&starts, 1), ["s3"]);

    h.queue.seek(0).unwrap();
    let (new, index) = h.expect_started();
    assert_eq!(index, 0);
    assert_eq!(appends(&h, 3), [key(new, 0), key(new, 1), key(new, 2)]);
    h.queue.flush();
    assert!(starts.try_recv().is_err());
}

#[test]
fn another_rate_misses_and_the_first_rate_is_still_cached() {
    let h = harness(QueueLimits::default());
    let (_, starts) = playing_first_of_five(&h);

    h.set_voice(1.5).unwrap();
    h.expect_started();
    appends(&h, 3);
    assert_eq!(next_texts(&starts, 3), ["s0", "s1", "s2"]);

    h.set_voice(1.0).unwrap();
    h.expect_started();
    appends(&h, 3);
    h.queue.flush();
    assert!(starts.try_recv().is_err());
}

#[test]
fn an_evicted_sentence_is_synthesized_again() {
    // Each sentence costs 80 sample bytes and 2 text bytes: room for two.
    let h = harness_with(QueueLimits::default(), Arc::new(AudioCache::new(170)));
    let (_, starts) = playing_first_of_five(&h);

    h.queue.seek(0).unwrap();
    h.expect_started();
    appends(&h, 3);
    assert_eq!(next_texts(&starts, 1), ["s0"]);
}

#[test]
fn audio_larger_than_the_cache_still_plays() {
    let h = harness_with(QueueLimits::default(), Arc::new(AudioCache::new(8)));
    let (_, starts) = playing_first_of_five(&h);
    h.queue.seek(1).unwrap();
    assert_eq!(h.expect_started().1, 1);
    assert_eq!(next_texts(&starts, 3), ["s1", "s2", "s3"]);
}

#[test]
fn a_seek_to_the_sentence_being_synthesized_adopts_it() {
    let h = harness(QueueLimits::default());
    let starts = synthesis_log(&h);
    h.engine.hold("s1");
    h.queue.load(utterances(3), 0).unwrap();
    h.expect_started();
    h.sink.next_append();
    assert_eq!(next_texts(&starts, 2), ["s0", "s1"]);

    h.queue.seek(1).unwrap();
    let generation = h.queue.control_generation().unwrap();
    h.engine.release("s1");
    assert_eq!(h.expect_started(), (generation, 1));
    assert_eq!(appends(&h, 2), [key(generation, 1), key(generation, 2)]);
    // The running synthesis was kept, so s1 was never started again.
    assert_eq!(next_texts(&starts, 1), ["s2"]);
    assert!(starts.try_recv().is_err());
}

#[test]
fn a_seek_storm_around_a_running_synthesis_runs_it_once() {
    let h = harness(QueueLimits::default());
    let starts = synthesis_log(&h);
    h.engine.hold("s3");
    h.queue.load(utterances(6), 0).unwrap();
    h.expect_started();
    appends(&h, 3);
    h.sink.finish();
    h.expect_started();
    assert_eq!(next_texts(&starts, 4), ["s0", "s1", "s2", "s3"]);

    for index in [3, 1, 3, 3, 2, 0, 3] {
        h.queue.seek(index).unwrap();
    }
    let generation = h.queue.control_generation().unwrap();
    h.queue.flush();
    assert!(starts.try_recv().is_err(), "s3 was started again");
    h.engine.release("s3");
    loop {
        match h.next_event() {
            PlaybackEvent::SentenceStarted {
                generation: g,
                index,
                ..
            } if g == generation => {
                assert_eq!(index, 3);
                break;
            }
            PlaybackEvent::Error { error, .. } => panic!("{error}"),
            _ => {}
        }
    }
    assert_eq!(next_texts(&starts, 2), ["s4", "s5"]);
}

#[test]
fn a_cancelled_synthesis_is_never_cached() {
    let h = harness(QueueLimits::default());
    let starts = synthesis_log(&h);
    h.engine.hold("s1");
    h.queue.load(utterances(5), 0).unwrap();
    h.expect_started();
    assert_eq!(next_texts(&starts, 2), ["s0", "s1"]);
    h.queue.seek(4).unwrap();
    h.expect_started();
    assert_eq!(next_texts(&starts, 1), ["s4"]);

    h.engine.release("s1");
    h.queue.seek(1).unwrap();
    assert_eq!(h.expect_started().1, 1);
    assert_eq!(next_texts(&starts, 1), ["s1"]);
}

#[test]
fn seeking_while_paused_stays_paused_and_uses_the_cache() {
    let h = harness(QueueLimits::default());
    let (_, starts) = playing_first_of_five(&h);
    h.queue.pause().unwrap();
    h.queue.seek(1).unwrap();
    let generation = h.queue.control_generation().unwrap();
    appends(&h, 2);
    h.assert_no_event();

    h.queue.resume().unwrap();
    assert_eq!(h.expect_started(), (generation, 1));
    assert_eq!(next_texts(&starts, 1), ["s3"]);
}

#[test]
fn reinstalling_the_playing_voice_drops_cached_and_running_audio() {
    let h = harness(QueueLimits::default());
    let starts = synthesis_log(&h);
    h.engine.hold("s1");
    h.queue.load(utterances(3), 0).unwrap();
    let (old, _) = h.expect_started();
    h.sink.next_append();
    assert_eq!(next_texts(&starts, 2), ["s0", "s1"]);

    h.cache.invalidate();
    h.queue.voice_installed("tone-a").unwrap();
    let (new, index) = h.expect_started();
    assert!(new > old);
    assert_eq!(index, 0);
    h.engine.release("s1");
    appends(&h, 3);
    assert_eq!(next_texts(&starts, 3), ["s0", "s1", "s2"]);
}

#[test]
fn installing_another_voice_keeps_playing_but_caches_nothing_from_before() {
    let h = harness(QueueLimits::default());
    let starts = synthesis_log(&h);
    h.engine.hold("s1");
    h.queue.load(utterances(3), 0).unwrap();
    let (generation, _) = h.expect_started();
    h.sink.next_append();
    assert_eq!(next_texts(&starts, 2), ["s0", "s1"]);

    h.cache.invalidate();
    h.queue.voice_installed("another-voice").unwrap();
    assert_eq!(h.queue.control_generation().unwrap(), generation);
    h.engine.release("s1");
    appends(&h, 2);
    assert_eq!(next_texts(&starts, 1), ["s2"]);

    // s1 was running during the install, so it was played but not kept.
    h.queue.seek(1).unwrap();
    h.expect_started();
    assert_eq!(next_texts(&starts, 1), ["s1"]);
}

/// A one-sentence queue at a rate the enhancement works on.
fn enhanced_rig() -> (Harness, Receiver<String>) {
    let h = harness(QueueLimits::default());
    h.engine.set_sample_rate(22_050);
    let starts = synthesis_log(&h);
    (h, starts)
}

#[test]
fn enhancement_is_off_until_asked_for_and_then_changes_the_audio() {
    let (h, starts) = enhanced_rig();
    h.queue.load(utterances(1), 0).unwrap();
    let (raw_generation, _) = h.expect_started();
    h.sink.next_append();
    let raw = h.sink.heard();
    assert_eq!(raw[0], -1.0, "the engine's audio was changed");

    h.queue.set_enhancement(Enhancement::On).unwrap();
    let (generation, index) = h.expect_started();
    assert!(generation > raw_generation);
    assert_eq!(index, 0);
    h.sink.next_append();
    let processed = |profile| {
        let mut samples = raw.to_vec();
        enhance(&mut samples, 22_050, profile);
        samples
    };
    let expected = processed(&enhance::ENHANCE);
    assert_ne!(expected[..], raw[..]);
    assert_eq!(h.sink.heard()[..], expected[..]);
    assert_eq!(next_texts(&starts, 2), ["s0", "s0"]);

    h.queue.set_enhancement(Enhancement::Boost).unwrap();
    h.expect_started();
    h.sink.next_append();
    let boosted = processed(&enhance::BOOST);
    assert_ne!(boosted, expected);
    assert_eq!(h.sink.heard()[..], boosted[..]);
    assert_eq!(next_texts(&starts, 1), ["s0"]);

    // Every version stays cached apart, so comparing them is instant.
    h.queue.set_enhancement(Enhancement::Off).unwrap();
    h.expect_started();
    h.sink.next_append();
    assert_eq!(h.sink.heard()[..], raw[..]);
    h.queue.set_enhancement(Enhancement::On).unwrap();
    h.expect_started();
    h.sink.next_append();
    assert_eq!(h.sink.heard()[..], expected[..]);
    h.queue.set_enhancement(Enhancement::Boost).unwrap();
    h.expect_started();
    h.sink.next_append();
    assert_eq!(h.sink.heard()[..], boosted[..]);
    assert!(starts.try_recv().is_err(), "cached audio was synthesized");
}

#[test]
fn a_new_queue_enhances_its_first_sentence_when_asked_to() {
    let engine = Arc::new(ToneEngine::new());
    engine.set_sample_rate(22_050);
    let sound = Sound {
        enhancement: Enhancement::On,
        ..plain(voice(1.0))
    };
    let (appended, received) = mpsc::channel();
    let state = Arc::new(Mutex::new(SinkState::default()));
    let (queue, _events) = AudioQueue::spawn(engine, sound, QueueLimits::default(), |notifier| {
        state.lock().unwrap().notifier = Some(notifier);
        FakeSink {
            state: Arc::clone(&state),
            appended,
        }
    })
    .unwrap();
    queue.load(utterances(1), 0).unwrap();
    received.recv_timeout(WAIT).unwrap();
    assert_ne!(
        state.lock().unwrap().heard.as_ref().unwrap()[0],
        -1.0,
        "the first sentence was not enhanced"
    );
}

#[test]
fn changing_the_enhancement_drops_a_running_synthesis_of_the_other_version() {
    let (h, starts) = enhanced_rig();
    h.engine.hold("s0");
    h.queue.load(utterances(1), 0).unwrap();
    assert_eq!(next_texts(&starts, 1), ["s0"]);
    h.queue.set_enhancement(Enhancement::On).unwrap();
    h.queue.flush();
    h.engine.release("s0");
    let generation = h.queue.control_generation().unwrap();
    assert_eq!(h.expect_started(), (generation, 0));
    assert_eq!(h.sink.next_append(), key(generation, 0));
    assert_ne!(h.sink.heard()[0], -1.0, "the unenhanced audio was played");
}

#[test]
fn changing_the_enhancement_keeps_pause_and_starts_nothing_when_idle() {
    let (h, starts) = enhanced_rig();
    h.queue.set_enhancement(Enhancement::On).unwrap();
    h.assert_no_event();
    h.queue.pause().unwrap();
    h.queue.load(utterances(1), 0).unwrap();
    h.sink.next_append();
    h.queue.set_enhancement(Enhancement::Off).unwrap();
    h.sink.next_append();
    h.assert_no_event();
    h.queue.resume().unwrap();
    assert_eq!(h.expect_started().1, 0);

    h.sink.finish();
    assert!(matches!(h.next_event(), PlaybackEvent::Ended { .. }));
    h.queue.set_enhancement(Enhancement::On).unwrap();
    h.assert_no_event();
    assert_eq!(next_texts(&starts, 2), ["s0", "s0"]);
}

#[test]
fn a_shared_cache_serves_a_second_queue() {
    let cache = Arc::new(AudioCache::default());
    let first = harness_with(QueueLimits::default(), Arc::clone(&cache));
    let _ = playing_first_of_five(&first);
    drop(first);

    let second = harness_with(QueueLimits::default(), cache);
    let starts = synthesis_log(&second);
    second.queue.load(utterances(3), 0).unwrap();
    assert_eq!(second.expect_started().1, 0);
    appends(&second, 3);
    second.queue.flush();
    assert!(starts.try_recv().is_err());
}

#[test]
fn a_long_run_of_cached_sentences_is_appended_without_recursion() {
    let limits = QueueLimits {
        max_sentences: usize::MAX,
        max_duration: Duration::MAX,
        max_bytes: usize::MAX,
    };
    let h = harness(limits);
    let mut same = utterances(20_000);
    for utterance in &mut same {
        utterance.text = "s0".into();
    }
    h.queue.load(same, 0).unwrap();
    appends(&h, 20_000);
}

#[test]
fn random_controls_keep_one_ordered_generation_and_always_reach_the_end() {
    for seed in 1..60_u64 {
        let mut state = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15);
        let mut random = |bound: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % bound
        };
        let h = harness(QueueLimits::default());
        h.queue.load(utterances(6), 0).unwrap();
        for _ in 0..40 {
            let choice = random(10);
            let index = usize::try_from(random(6)).unwrap();
            let even = index.is_multiple_of(2);
            match choice {
                0 => h.queue.seek(index).unwrap(),
                1 => h.set_voice(if even { 1.0 } else { 2.0 }).unwrap(),
                2 => h
                    .queue
                    .set_enhancement(if even {
                        Enhancement::On
                    } else {
                        Enhancement::Off
                    })
                    .unwrap(),
                3 => h.queue.pause().unwrap(),
                4 => h.queue.resume().unwrap(),
                5 => h.engine.hold(&format!("s{index}")),
                6 => h.engine.release(&format!("s{index}")),
                7 => {
                    h.cache.invalidate();
                    h.queue.voice_installed("tone-a").unwrap();
                }
                _ => {
                    h.queue.flush();
                    let playing = h.sink.state.lock().unwrap().playing.is_some();
                    if playing {
                        h.sink.finish();
                    }
                }
            }
            let generation = h.queue.control_generation().unwrap();
            let sink = h.sink.state.lock().unwrap();
            let held: Vec<_> = sink.playing.iter().chain(&sink.queue).copied().collect();
            assert!(held.len() <= 3, "seed {seed}: {held:?}");
            assert!(
                held.iter().all(|key| key.generation == generation),
                "seed {seed}: {held:?} is not all from {generation}"
            );
            assert!(
                held.windows(2)
                    .all(|pair| pair[1].index == pair[0].index + 1),
                "seed {seed}: {held:?} is out of order"
            );
        }

        for index in 0..6 {
            h.engine.release(&format!("s{index}"));
        }
        h.queue.resume().unwrap();
        // A known last position, so exactly one end must follow.
        h.queue.seek(4).unwrap();
        let generation = h.queue.control_generation().unwrap();
        let mut started = Vec::new();
        loop {
            match h.next_event() {
                PlaybackEvent::SentenceStarted {
                    generation: from,
                    index,
                    ..
                } if from == generation => {
                    started.push(index);
                    h.sink.finish();
                }
                PlaybackEvent::Ended { generation: from } if from == generation => break,
                PlaybackEvent::Error { error, .. } => panic!("seed {seed}: {error}"),
                _ => {}
            }
        }
        assert_eq!(started, [4, 5], "seed {seed}");
        h.assert_no_event();
    }
}
