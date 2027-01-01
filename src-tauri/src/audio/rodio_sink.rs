//! Native audio output: a rodio player that reports real playback progress.
//!
//! Every appended buffer is wrapped in a source that tells the queue when its
//! first and last samples are pulled, so highlighting and progress follow
//! audible playback rather than synthesis or enqueueing.

use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use rodio::cpal::{self, ErrorKind, traits::DeviceTrait, traits::HostTrait};
use rodio::{
    ChannelCount, DeviceSinkBuilder, Player, SampleRate, Source, mixer::Mixer,
    stream::MixerDeviceSink,
};

use super::amplify::{Amplifier, Boost};
use super::{AudioSink, PcmBuffer, PlaybackKey, SinkNotifier};
use crate::error::AppError;

/// An opened output device, watched for failure from the moment it opens.
pub struct OutputDevice {
    stream: MixerDeviceSink,
    watch: OutputWatch,
}

impl OutputDevice {
    /// Opens the default output device, or the first other one that works.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Tts`] when no output device is available, which the
    /// reader reports as a recoverable device error.
    pub fn open() -> Result<Self, AppError> {
        let watch = OutputWatch::default();
        let stream = open_stream(&watch).map_err(|error| {
            AppError::Tts(format!("No audio output device is available: {error}"))
        })?;
        Ok(Self { stream, watch })
    }
}

/// `DeviceSinkBuilder::open_default_sink` with `watch` in place of its error
/// callback, which only prints to stderr.
fn open_stream(watch: &OutputWatch) -> Result<MixerDeviceSink, rodio::DeviceSinkError> {
    let callback = || {
        let watch = watch.clone();
        move |error: cpal::Error| watch.observe(&error, Instant::now())
    };
    DeviceSinkBuilder::from_default_device()
        .and_then(|builder| builder.with_error_callback(callback()).open_stream())
        .or_else(|original| {
            let Ok(devices) = cpal::default_host().output_devices() else {
                return Err(original);
            };
            devices
                .filter(|device| {
                    device
                        .description()
                        .is_ok_and(|about| about.driver().is_some_and(|driver| driver != "null"))
                })
                .find_map(|device| {
                    DeviceSinkBuilder::from_device(device)
                        .and_then(|builder| {
                            builder
                                .with_error_callback(callback())
                                .open_sink_or_fallback()
                        })
                        .ok()
                })
                .ok_or(original)
        })
}

/// Failures within [`FAILURE_WINDOW`] that mean the output is gone.
///
/// A dead audio server fails every poll with an unclassified error, hundreds of
/// thousands of times a second, while a working one can report a stray failure.
const FAILURE_LIMIT: u32 = 10;
const FAILURE_WINDOW: Duration = Duration::from_secs(1);

/// Decides when stream errors mean the output is gone, and tells the queue once.
#[derive(Clone, Default)]
struct OutputWatch(Arc<Mutex<WatchState>>);

#[derive(Default)]
struct WatchState {
    notifier: Option<SinkNotifier>,
    /// Start of the current failure window and the failures counted in it.
    window: Option<(Instant, u32)>,
    lost: Option<String>,
}

impl OutputWatch {
    /// Handles one stream error; called from the audio backend's thread.
    fn observe(&self, error: &cpal::Error, now: Instant) {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if state.lost.is_some() {
            return;
        }
        let gone = match error.kind() {
            // Playback goes on: a glitch, a new route, or a refused priority.
            ErrorKind::Xrun | ErrorKind::DeviceChanged | ErrorKind::RealtimeDenied => {
                tracing::debug!(%error, "audio output notice");
                return;
            }
            ErrorKind::DeviceNotAvailable
            | ErrorKind::HostUnavailable
            | ErrorKind::StreamInvalidated => true,
            _ => {
                let (since, count) = state
                    .window
                    .filter(|(since, _)| now.duration_since(*since) < FAILURE_WINDOW)
                    .unwrap_or((now, 0));
                state.window = Some((since, count + 1));
                count + 1 >= FAILURE_LIMIT
            }
        };
        if !gone {
            tracing::warn!(%error, "audio output error");
            return;
        }
        tracing::error!(%error, "audio output lost");
        let reason =
            "The audio output stopped working. Check your speakers or headphones, then retry."
                .to_string();
        if let Some(notifier) = &state.notifier {
            notifier.failed(reason.clone());
        }
        state.lost = Some(reason);
    }

    /// Reports to `notifier` from now on, including a loss that came first.
    fn connect(&self, notifier: SinkNotifier) {
        let mut state = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(reason) = &state.lost {
            notifier.failed(reason.clone());
        }
        state.notifier = Some(notifier);
    }
}

/// A rodio player plus the device stream that must stay alive with it.
pub struct RodioSink {
    player: Player,
    mixer: Mixer,
    /// `None` once the output is lost. A dead stream must be dropped: its
    /// backend thread retries without pause and occupies a whole CPU core.
    stream: Option<MixerDeviceSink>,
    notifier: SinkNotifier,
    /// Volume up to 100%, which the player applies.
    volume: f32,
    /// Volume over 100%, which the queued sentences apply themselves.
    boost: Boost,
}

impl RodioSink {
    /// Combines an opened device with the queue notifier.
    #[must_use]
    pub fn new(device: OutputDevice, notifier: SinkNotifier) -> Self {
        device.watch.connect(notifier.clone());
        let player = Player::connect_new(device.stream.mixer());
        player.set_volume(1.0);
        Self {
            player,
            mixer: device.stream.mixer().clone(),
            stream: Some(device.stream),
            notifier,
            volume: 1.0,
            boost: Boost::new(),
        }
    }
}

impl AudioSink for RodioSink {
    fn append(&mut self, key: PlaybackKey, buffer: PcmBuffer) {
        let channels = ChannelCount::new(buffer.channels).unwrap_or(ChannelCount::MIN);
        let rate = SampleRate::new(buffer.sample_rate).unwrap_or(SampleRate::MIN);
        let source = Notifying {
            inner: Shared {
                amplifier: Amplifier::new(
                    self.boost.clone(),
                    &buffer.samples,
                    usize::from(channels.get()),
                    rate.get(),
                ),
                gain: 1.0,
                samples: buffer.samples,
                position: 0,
                channels,
                rate,
            },
            notifier: self.notifier.clone(),
            key,
            started: false,
            finished: false,
        };
        self.player.append(source);
    }

    fn pause(&mut self) {
        self.player.pause();
    }

    fn resume(&mut self) {
        self.player.play();
    }

    fn clear(&mut self) {
        // `Player::clear` waits until the device has consumed the old audio, so
        // it would hang the queue on a dead one. A dropped player ends its
        // audio by itself.
        let player = Player::connect_new(&self.mixer);
        player.set_volume(self.volume);
        if self.player.is_paused() {
            player.pause();
        }
        self.player = player;
    }

    fn set_volume(&mut self, volume: f32) {
        self.volume = volume.min(1.0);
        self.boost.set(volume);
        self.player.set_volume(self.volume);
    }

    fn close(&mut self) {
        self.stream = None;
    }
}

/// Plays samples shared with the audio cache; rodio's `SamplesBuffer` would
/// copy them.
struct Shared {
    samples: Arc<[f32]>,
    amplifier: Amplifier,
    /// Gain of the frame that is playing.
    gain: f32,
    position: usize,
    channels: ChannelCount,
    rate: SampleRate,
}

impl Iterator for Shared {
    type Item = rodio::Sample;

    fn next(&mut self) -> Option<Self::Item> {
        let sample = self.samples.get(self.position).copied()?;
        let channels = usize::from(self.channels.get());
        if self.position.is_multiple_of(channels) {
            self.gain = self.amplifier.advance(self.position / channels);
        }
        self.position += 1;
        Some(sample * self.gain)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = self.samples.len() - self.position;
        (left, Some(left))
    }
}

impl Source for Shared {
    fn current_span_len(&self) -> Option<usize> {
        Some(if self.position < self.samples.len() {
            self.samples.len()
        } else {
            0
        })
    }

    fn channels(&self) -> ChannelCount {
        self.channels
    }

    fn sample_rate(&self) -> SampleRate {
        self.rate
    }

    fn total_duration(&self) -> Option<Duration> {
        let frames = self.samples.len() as u64 / u64::from(self.channels.get());
        let rate = u64::from(self.rate.get());
        Some(
            Duration::from_secs(frames / rate)
                + Duration::from_nanos((frames % rate) * 1_000_000_000 / rate),
        )
    }
}

/// Delegates the source contract of the buffered samples.
struct Notifying {
    inner: Shared,
    notifier: SinkNotifier,
    key: PlaybackKey,
    started: bool,
    finished: bool,
}

impl Iterator for Notifying {
    type Item = rodio::Sample;

    fn next(&mut self) -> Option<Self::Item> {
        let sample = self.inner.next();
        if sample.is_some() && !self.started {
            self.started = true;
            self.notifier.started(self.key);
        }
        if sample.is_none() && !self.finished {
            self.finished = true;
            self.notifier.finished(self.key);
        }
        sample
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl Source for Notifying {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<std::time::Duration> {
        self.inner.total_duration()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{
        AudioQueue, Enhancement, Message, PlaybackEvent, QueueLimits, Sound, Utterance,
        VoiceSettings,
    };
    use crate::document::SentenceLocator;
    use crate::tts::{
        CancelToken, EngineCapabilities, Support, SynthesisRequest, TtsEngine, Voice,
    };
    use rodio::mixer::MixerSource;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc;

    /// A sink on a mixer that only plays when the test pulls from the source.
    fn detached_sink() -> (RodioSink, MixerSource, mpsc::Receiver<Message>) {
        let (mixer, output) = rodio::mixer::mixer(ChannelCount::MIN, SampleRate::MIN);
        let (messages, inbox) = mpsc::channel();
        let sink = RodioSink {
            player: Player::connect_new(&mixer),
            mixer,
            stream: None,
            notifier: SinkNotifier(messages),
            volume: 1.0,
            boost: Boost::new(),
        };
        (sink, output, inbox)
    }

    fn append_tone(sink: &mut RodioSink, index: usize) {
        let tone = PcmBuffer {
            sample_rate: 1,
            channels: 1,
            samples: vec![0.5; 200_000].into(),
        };
        let generation = 1;
        sink.append(PlaybackKey { generation, index }, tone);
    }

    /// Clears a playing or paused sink while a thread stands in for the audio
    /// device, then reports whether audio appended afterwards is heard.
    fn heard_after_clear(paused: bool) -> bool {
        let (mut sink, mut output, inbox) = detached_sink();
        append_tone(&mut sink, 0);
        if paused {
            sink.pause();
        }
        let done = Arc::new(AtomicBool::new(false));
        let stop = Arc::clone(&done);
        let device = std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                output.next();
            }
            // Leave the cleared source behind, then listen to the new one.
            (0..50_000).any(|_| output.next().is_some_and(|sample| sample.abs() > 0.1))
        });
        sink.clear();
        assert_eq!(
            sink.player.is_paused(),
            paused,
            "clear changed the paused state"
        );
        append_tone(&mut sink, 1);
        done.store(true, Ordering::Relaxed);
        let heard = device.join().unwrap();
        let started = |wanted| move |message: Message| matches!(message, Message::Started(key) if key.index == wanted);
        assert_eq!(inbox.try_iter().any(started(1)), !paused);
        heard
    }

    /// Nothing pulls from the output here, as after a device disappears.
    #[test]
    fn clearing_never_waits_for_the_device() {
        let (mut sink, _output, _inbox) = detached_sink();
        append_tone(&mut sink, 0);
        let (done, cleared) = mpsc::channel();
        std::thread::spawn(move || {
            sink.clear();
            done.send(()).unwrap();
        });
        cleared
            .recv_timeout(Duration::from_secs(5))
            .expect("clear waited for a dead device");
    }

    #[test]
    fn cleared_audio_is_dropped_instead_of_mixing_with_what_follows() {
        let (mut sink, mut output, _inbox) = detached_sink();
        append_tone(&mut sink, 0);
        append_tone(&mut sink, 1);
        assert!((0..100).any(|_| output.next().is_some_and(|sample| sample > 0.1)));
        sink.clear();
        append_tone(&mut sink, 2);
        let loudest = (0..1_000)
            .filter_map(|_| output.next())
            .skip(100)
            .fold(0.0_f32, f32::max);
        assert!((loudest - 0.5).abs() < 0.01, "mixed level {loudest}");
    }

    #[test]
    fn clearing_keeps_the_volume_on_the_new_player() {
        let (mut sink, _output, _inbox) = detached_sink();
        sink.set_volume(0.4);
        assert!((sink.player.volume() - 0.4).abs() < f32::EPSILON);
        sink.clear();
        assert!(
            (sink.player.volume() - 0.4).abs() < f32::EPSILON,
            "clear reset the player to full volume"
        );
    }

    /// Loudest sample heard after `volume` is set while a tone plays.
    fn loudest_at(volume: f32) -> f32 {
        let (mut sink, mut output, _inbox) = detached_sink();
        append_tone(&mut sink, 0);
        sink.set_volume(volume);
        append_tone(&mut sink, 1);
        (0..1_000)
            .filter_map(|_| output.next())
            .skip(100)
            .fold(0.0_f32, f32::max)
    }

    #[test]
    fn volume_over_full_amplifies_up_to_the_ceiling() {
        // The tone is at 0.5, so 200% would reach 1.0 without the limiter.
        for (volume, expected) in [(0.5, 0.25), (1.0, 0.5), (1.5, 0.75), (2.0, 0.891)] {
            let heard = loudest_at(volume);
            assert!((heard - expected).abs() < 0.001, "{volume}: {heard}");
        }
    }

    #[test]
    fn clearing_keeps_a_volume_over_full() {
        let (mut sink, mut output, _inbox) = detached_sink();
        sink.set_volume(1.5);
        sink.clear();
        append_tone(&mut sink, 0);
        let heard = (0..1_000).filter_map(|_| output.next()).fold(0.0, f32::max);
        assert!((heard - 0.75).abs() < 0.001, "{heard}");
    }

    #[test]
    fn clearing_while_playing_keeps_playing_what_follows() {
        assert!(heard_after_clear(false));
    }

    #[test]
    fn clearing_while_paused_stays_silent() {
        assert!(!heard_after_clear(true));
    }

    /// Reports each error in turn, `gap` apart, and returns whether the output
    /// was declared lost, and after how many errors.
    fn lost_after(errors: &[ErrorKind], gap: Duration) -> Option<usize> {
        let watch = OutputWatch::default();
        let start = Instant::now();
        (0..).zip(errors).find_map(|(nth, kind)| {
            watch.observe(&cpal::Error::new(*kind), start + gap * nth);
            let lost = watch.0.lock().unwrap().lost.is_some();
            lost.then_some(nth as usize + 1)
        })
    }

    #[test]
    fn an_unplugged_device_is_lost_at_once() {
        let kinds = [
            ErrorKind::DeviceNotAvailable,
            ErrorKind::HostUnavailable,
            ErrorKind::StreamInvalidated,
        ];
        for kind in kinds {
            assert_eq!(lost_after(&[kind], Duration::ZERO), Some(1), "{kind:?}");
        }
    }

    #[test]
    fn endless_unclassified_failures_mean_the_output_is_lost() {
        let failures = [ErrorKind::BackendError; 20];
        assert_eq!(lost_after(&failures, Duration::from_micros(2)), Some(10));
    }

    #[test]
    fn stray_failures_glitches_and_rerouting_keep_playing() {
        let stray = [ErrorKind::BackendError; 100];
        assert_eq!(lost_after(&stray, Duration::from_millis(200)), None);
        for kind in [
            ErrorKind::Xrun,
            ErrorKind::DeviceChanged,
            ErrorKind::RealtimeDenied,
        ] {
            assert_eq!(lost_after(&[kind; 100], Duration::ZERO), None, "{kind:?}");
        }
    }

    /// Speaks two seconds of silence for every sentence.
    struct Silence;

    impl TtsEngine for Silence {
        fn id(&self) -> &'static str {
            "silence"
        }

        fn display_name(&self) -> &'static str {
            "Silence"
        }

        fn capabilities(&self) -> EngineCapabilities {
            EngineCapabilities {
                voices: vec![Voice {
                    id: "silence".into(),
                    name: "silence".into(),
                    language: "en".into(),
                }],
                synthesize_to_buffer: Support::Supported,
                rate_range: (0.5, 2.5),
                pause_resume: Support::Supported,
                streaming_callbacks: Support::Supported,
                cancellation: Support::Supported,
            }
        }

        fn synthesize(
            &self,
            _request: &SynthesisRequest,
            _cancel: &CancelToken,
        ) -> Result<PcmBuffer, AppError> {
            Ok(PcmBuffer {
                samples: vec![0.0; 48_000].into(),
                sample_rate: 24_000,
                channels: 1,
            })
        }
    }

    /// `TALE_LOSE_OUTPUT` is a shell command that takes the output away. Run
    /// this only against a private audio server, never the desktop's own.
    #[test]
    #[ignore = "needs a disposable audio server; run with --ignored"]
    fn losing_the_output_mid_sentence_stops_with_an_error_there() {
        let lose = std::env::var("TALE_LOSE_OUTPUT").unwrap();
        let device = OutputDevice::open().unwrap();
        let (queue, events) = AudioQueue::spawn(
            Arc::new(Silence),
            Sound {
                voice: VoiceSettings {
                    voice: "silence".into(),
                    rate: 1.0,
                },
                enhancement: Enhancement::Off,
            },
            QueueLimits::default(),
            |notifier| RodioSink::new(device, notifier),
        )
        .unwrap();
        let sentences = (0..20)
            .map(|sentence| Utterance {
                locator: SentenceLocator {
                    section: 0,
                    paragraph: 0,
                    sentence,
                },
                text: "Silence.".into(),
            })
            .collect();
        queue.load(sentences, 0).unwrap();
        let mut playing = None;
        let deadline = std::time::Instant::now() + Duration::from_secs(12);
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let event = events
                .recv_timeout(left)
                .expect("playback stalled silently");
            eprintln!("{event:?}");
            match event {
                PlaybackEvent::SentenceStarted { index, .. } => {
                    playing = Some(index);
                    if index == 1 {
                        let status = std::process::Command::new("sh")
                            .args(["-c", &lose])
                            .status()
                            .unwrap();
                        assert!(status.success());
                    }
                }
                PlaybackEvent::Error { index, .. } => {
                    assert_eq!(Some(index), playing);
                    return;
                }
                _ => {}
            }
        }
    }
}
