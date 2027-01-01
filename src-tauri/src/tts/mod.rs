//! Text-to-speech provider contract: the [`TtsEngine`] trait, the buffered PCM
//! type every engine returns, and the capability-based [`ProviderRegistry`].
//!
//! Every provider (local neural such as Piper or Kokoro, platform voices that
//! render PCM into a buffer, cloud HTTP) synthesizes one sentence into a
//! [`PcmBuffer`] that the audio queue plays. A provider that cannot meet that
//! contract on this platform stays registered but unavailable, with the
//! capability reason, and is never faked.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::error::AppError;

#[cfg(test)]
pub(crate) mod fake;

pub(crate) mod enhance;

#[cfg(feature = "neural-tts")]
mod edge_silence;
#[cfg(feature = "neural-tts")]
pub mod kokoro;
#[cfg(all(test, feature = "neural-tts"))]
mod latency_measurements;
#[cfg(feature = "neural-tts")]
pub mod local;
#[cfg(feature = "neural-tts")]
pub mod piper;
#[cfg(feature = "neural-tts")]
mod time_scale;

/// Most inference threads of a local engine. Four threads synthesize a Piper
/// sentence about a quarter faster than two; more gave little and would starve
/// the UI.
#[cfg(feature = "neural-tts")]
fn inference_threads() -> i32 {
    std::thread::available_parallelism()
        .map_or(2, |cores| i32::try_from(cores.get().min(4)).unwrap_or(2))
}

/// Synthesized audio for one sentence, fully buffered.
#[derive(Debug, Clone, PartialEq)]
pub struct PcmBuffer {
    /// Frames per second.
    pub sample_rate: u32,
    /// Interleaved channel count.
    pub channels: u16,
    /// Interleaved samples in `-1.0..=1.0`, shared so the cache and the sink
    /// never copy a sentence.
    pub samples: Arc<[f32]>,
}

impl PcmBuffer {
    /// Playback length of the buffer; zero for an empty or malformed buffer.
    #[must_use]
    pub fn duration(&self) -> Duration {
        let rate = u64::from(self.sample_rate) * u64::from(self.channels);
        if rate == 0 {
            return Duration::ZERO;
        }
        let samples = self.samples.len() as u64;
        Duration::from_secs(samples / rate)
            + Duration::from_nanos((samples % rate) * 1_000_000_000 / rate)
    }

    /// Memory held by the samples, in bytes.
    #[must_use]
    pub fn byte_len(&self) -> usize {
        self.samples.len() * size_of::<f32>()
    }
}

/// Whether an engine supports one capability, with the reason when it does not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Support {
    /// The capability works on this platform.
    Supported,
    /// The capability is missing; the reason is shown to the user.
    Unsupported(String),
}

impl Support {
    /// True for [`Support::Supported`].
    #[must_use]
    pub fn is_supported(&self) -> bool {
        matches!(self, Self::Supported)
    }
}

/// One selectable voice of an engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Voice {
    /// Stable id passed back in [`SynthesisRequest::voice`].
    pub id: String,
    /// Name shown to the user.
    pub name: String,
    /// BCP 47 language tag, such as `en-US`.
    pub language: String,
}

/// What an engine can do, each item with an explicit unsupported reason.
#[derive(Debug, Clone, PartialEq)]
pub struct EngineCapabilities {
    /// Synthesizing a sentence into a [`PcmBuffer`]; required for availability.
    pub synthesize_to_buffer: Support,
    /// Inclusive speaking-rate multipliers the engine accepts (1.0 = normal).
    pub rate_range: (f32, f32),
    /// Voices the engine offers.
    pub voices: Vec<Voice>,
    /// Pausing and resuming; the queue pauses its sink, so buffered engines
    /// always support it.
    pub pause_resume: Support,
    /// Per-chunk callbacks while a sentence is still being synthesized.
    pub streaming_callbacks: Support,
    /// Aborting a synthesis in progress through a [`CancelToken`].
    pub cancellation: Support,
}

impl EngineCapabilities {
    /// Checks a voice id and rate against these capabilities.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an unknown voice or a rate outside
    /// [`EngineCapabilities::rate_range`].
    pub fn validate(&self, voice: &str, rate: f32) -> Result<(), AppError> {
        if !self.voices.iter().any(|candidate| candidate.id == voice) {
            return Err(AppError::Validation(format!("unknown voice “{voice}”")));
        }
        let (min, max) = self.rate_range;
        if !(min..=max).contains(&rate) {
            return Err(AppError::Validation(format!(
                "speaking rate {rate} is outside {min}..={max}"
            )));
        }
        Ok(())
    }
}

/// Shared flag that asks an in-progress synthesis to stop.
#[derive(Debug, Clone, Default)]
pub struct CancelToken(Arc<AtomicBool>);

impl CancelToken {
    /// A token that is not cancelled.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Requests cancellation; every clone observes it.
    pub fn cancel(&self) {
        self.0.store(true, Ordering::Release);
    }

    /// True once [`CancelToken::cancel`] was called on any clone.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}

/// One sentence to synthesize.
#[derive(Debug, Clone, PartialEq)]
pub struct SynthesisRequest {
    /// Sentence text.
    pub text: String,
    /// Voice id from [`EngineCapabilities::voices`].
    pub voice: String,
    /// Speaking-rate multiplier inside [`EngineCapabilities::rate_range`].
    pub rate: f32,
}

/// A text-to-speech provider that renders one sentence into buffered PCM.
///
/// `synthesize` runs on the queue's synthesis thread, never on an audio
/// callback, so it may block and allocate.
pub trait TtsEngine: Send + Sync {
    /// Stable provider id, such as `piper`.
    fn id(&self) -> &str;

    /// Name shown to the user.
    fn display_name(&self) -> &str;

    /// What this engine can do on this platform.
    fn capabilities(&self) -> EngineCapabilities;

    /// Synthesizes one sentence.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an invalid voice or rate and
    /// [`AppError::Tts`] when synthesis fails or `cancel` was triggered.
    fn synthesize(
        &self,
        request: &SynthesisRequest,
        cancel: &CancelToken,
    ) -> Result<PcmBuffer, AppError>;
}

/// One registered provider as listed to the user.
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderInfo {
    /// [`TtsEngine::id`].
    pub id: String,
    /// [`TtsEngine::display_name`].
    pub display_name: String,
    /// Supported when the provider can be selected; otherwise the reason.
    pub availability: Support,
    /// Full capability report.
    pub capabilities: EngineCapabilities,
}

/// Registered TTS providers; only available ones can be selected.
#[derive(Default)]
pub struct ProviderRegistry {
    engines: Vec<Arc<dyn TtsEngine>>,
}

impl ProviderRegistry {
    /// An empty registry.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a provider, replacing any earlier one with the same id.
    pub fn register(&mut self, engine: Arc<dyn TtsEngine>) {
        self.engines.retain(|existing| existing.id() != engine.id());
        self.engines.push(engine);
    }

    /// True when this build registered no provider at all.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.engines.is_empty()
    }

    /// Every provider with its availability, in registration order.
    #[must_use]
    pub fn list(&self) -> Vec<ProviderInfo> {
        self.engines
            .iter()
            .map(|engine| {
                let capabilities = engine.capabilities();
                ProviderInfo {
                    id: engine.id().to_string(),
                    display_name: engine.display_name().to_string(),
                    availability: availability(&capabilities),
                    capabilities,
                }
            })
            .collect()
    }

    /// Selects an available provider by id.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::NotFound`] for an unknown id and [`AppError::Tts`]
    /// with the capability reason for an unavailable provider.
    pub fn select(&self, id: &str) -> Result<Arc<dyn TtsEngine>, AppError> {
        let engine = self
            .engines
            .iter()
            .find(|engine| engine.id() == id)
            .ok_or_else(|| AppError::NotFound(format!("tts provider {id}")))?;
        match availability(&engine.capabilities()) {
            Support::Supported => Ok(Arc::clone(engine)),
            Support::Unsupported(reason) => Err(AppError::Tts(format!(
                "{} is unavailable: {reason}",
                engine.display_name()
            ))),
        }
    }

    /// Resolves the available engine that owns `voice` and accepts `rate`.
    ///
    /// This is the single provider-owner rule for live narration: only available
    /// engines count and the first available engine listing `voice` owns it. The
    /// rate is validated against that owner before anything is switched. A voice
    /// listed only by unavailable engines surfaces their capability reason
    /// instead of being reported as an unknown voice.
    ///
    /// # Errors
    ///
    /// Returns [`AppError::Validation`] for an unknown voice or a rate the owning
    /// engine does not accept, and [`AppError::Tts`] when every engine that
    /// offers the voice is unavailable.
    pub fn resolve_voice(&self, voice: &str, rate: f32) -> Result<Arc<dyn TtsEngine>, AppError> {
        let mut unavailable: Option<String> = None;
        for engine in &self.engines {
            let capabilities = engine.capabilities();
            if !capabilities
                .voices
                .iter()
                .any(|candidate| candidate.id == voice)
            {
                continue;
            }
            match availability(&capabilities) {
                Support::Supported => {
                    capabilities.validate(voice, rate)?;
                    return Ok(Arc::clone(engine));
                }
                Support::Unsupported(reason) => {
                    if unavailable.is_none() {
                        unavailable = Some(format!(
                            "{} is unavailable: {reason}",
                            engine.display_name()
                        ));
                    }
                }
            }
        }
        match unavailable {
            Some(reason) => Err(AppError::Tts(reason)),
            None => Err(AppError::Validation(format!("unknown voice “{voice}”"))),
        }
    }
}

/// A provider is available when it renders into a buffer and offers a voice.
fn availability(capabilities: &EngineCapabilities) -> Support {
    match &capabilities.synthesize_to_buffer {
        Support::Unsupported(reason) => Support::Unsupported(reason.clone()),
        Support::Supported if capabilities.voices.is_empty() => {
            Support::Unsupported("no voices are installed".to_string())
        }
        Support::Supported => Support::Supported,
    }
}

#[cfg(test)]
mod tests {
    use super::fake::ToneEngine;
    use super::*;

    #[test]
    fn buffer_duration_and_size_follow_the_sample_count() {
        let buffer = PcmBuffer {
            sample_rate: 1000,
            channels: 2,
            samples: vec![0.0; 3000].into(),
        };
        assert_eq!(buffer.duration(), Duration::from_millis(1500));
        assert_eq!(buffer.byte_len(), 12_000);
        let empty = PcmBuffer {
            sample_rate: 0,
            channels: 0,
            samples: Vec::new().into(),
        };
        assert_eq!(empty.duration(), Duration::ZERO);
    }

    #[test]
    fn lists_providers_with_availability_reasons() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::new()));
        registry.register(Arc::new(ToneEngine::unavailable(
            "system",
            "Linux has no native voice that renders into a buffer",
        )));

        let listed = registry.list();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, "tone");
        assert_eq!(listed[0].availability, Support::Supported);
        assert_eq!(
            listed[1].availability,
            Support::Unsupported("Linux has no native voice that renders into a buffer".into())
        );
    }

    #[test]
    fn refuses_to_select_an_unavailable_or_unknown_provider() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::new()));
        registry.register(Arc::new(ToneEngine::unavailable(
            "system",
            "no PCM output on this platform",
        )));

        assert_eq!(registry.select("tone").expect("available").id(), "tone");
        let error = registry.select("system").err().expect("unavailable");
        assert!(
            matches!(&error, AppError::Tts(message) if message.contains("no PCM output on this platform")),
            "unexpected error: {error:?}"
        );
        assert!(matches!(
            registry.select("piper").err(),
            Some(AppError::NotFound(_))
        ));
    }

    #[test]
    fn validates_voice_and_rate_against_capabilities() {
        let capabilities = ToneEngine::new().capabilities();
        assert!(capabilities.validate("tone-a", 1.0).is_ok());
        assert!(matches!(
            capabilities.validate("missing", 1.0),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            capabilities.validate("tone-a", 9.0),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn synthesis_is_deterministic_and_honors_cancellation() {
        let engine = ToneEngine::new();
        let request = SynthesisRequest {
            text: "Hello there.".into(),
            voice: "tone-a".into(),
            rate: 1.0,
        };
        let first = engine
            .synthesize(&request, &CancelToken::new())
            .expect("pcm");
        let second = engine
            .synthesize(&request, &CancelToken::new())
            .expect("pcm");
        assert_eq!(first, second);
        assert!(first.duration() > Duration::ZERO);

        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(matches!(
            engine.synthesize(&request, &cancel),
            Err(AppError::Tts(_))
        ));
    }

    /// A second available engine that owns one distinct voice.
    struct VoiceEngine {
        id: &'static str,
        voice: &'static str,
    }

    impl TtsEngine for VoiceEngine {
        fn id(&self) -> &str {
            self.id
        }

        fn display_name(&self) -> &str {
            self.id
        }

        fn capabilities(&self) -> EngineCapabilities {
            EngineCapabilities {
                synthesize_to_buffer: Support::Supported,
                rate_range: (0.5, 3.0),
                voices: vec![Voice {
                    id: self.voice.into(),
                    name: self.voice.into(),
                    language: "en-US".into(),
                }],
                pause_resume: Support::Supported,
                streaming_callbacks: Support::Unsupported("synthesis is buffered".into()),
                cancellation: Support::Supported,
            }
        }

        fn synthesize(&self, _: &SynthesisRequest, _: &CancelToken) -> Result<PcmBuffer, AppError> {
            Ok(PcmBuffer {
                sample_rate: 1000,
                channels: 1,
                samples: vec![0.0; 10].into(),
            })
        }
    }

    #[test]
    fn resolves_a_voice_to_the_available_engine_that_owns_it() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::new()));
        registry.register(Arc::new(VoiceEngine {
            id: "beta",
            voice: "beta-voice",
        }));

        assert_eq!(
            registry
                .resolve_voice("tone-a", 1.0)
                .expect("tone owner")
                .id(),
            "tone"
        );
        assert_eq!(
            registry
                .resolve_voice("beta-voice", 1.0)
                .expect("beta owner")
                .id(),
            "beta"
        );
    }

    #[test]
    fn rejects_an_unknown_voice_or_a_rate_the_owner_does_not_accept() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::new()));

        assert!(matches!(
            registry.resolve_voice("missing", 1.0),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            registry.resolve_voice("tone-a", 9.0),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn an_unavailable_engine_never_owns_a_voice_but_reports_its_reason() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::unavailable(
            "cloud",
            "no network on this build",
        )));

        let error = registry
            .resolve_voice("tone-a", 1.0)
            .err()
            .expect("unavailable owner");
        assert!(
            matches!(&error, AppError::Tts(message) if message.contains("no network on this build")),
            "unexpected error: {error:?}"
        );
    }

    #[test]
    fn an_available_engine_wins_over_an_unavailable_one_claiming_the_same_voice() {
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(ToneEngine::unavailable("cloud", "disabled")));
        registry.register(Arc::new(ToneEngine::new()));

        assert_eq!(
            registry
                .resolve_voice("tone-a", 1.0)
                .expect("available owner wins")
                .id(),
            "tone"
        );
    }
}
