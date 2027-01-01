//! The one synthesis path of every local neural engine backed by sherpa-onnx.
//!
//! [`LocalEngine`] owns what must hold for any such engine: request checks,
//! cancellation, one lazily opened runtime that follows reinstalls, output
//! checks, exact tempo, and edge trimming. A [`LocalModel`] only says which
//! voices exist, where their verified files are, and how to open them.
//!
//! The runtime statically links eSpeak-ng for phonemization, so this module is
//! compiled only behind the `neural-tts` feature. Distribution must satisfy
//! the runtime and data licensing obligations in `docs/voice-provenance.md`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use sherpa_onnx::{GenerationConfig, OfflineTts, OfflineTtsConfig};

use super::edge_silence::trim_edge_silence;
use super::time_scale::time_scale;
use super::{
    CancelToken, EngineCapabilities, PcmBuffer, Support, SynthesisRequest, TtsEngine, Voice,
};
use crate::error::AppError;
use crate::voices::current_marker;

/// Inclusive speaking-rate multipliers.
const RATE_RANGE: (f32, f32) = (0.75, 2.5);
/// Plausible output-rate bounds for a speech model.
const SAMPLE_RATE: std::ops::RangeInclusive<u32> = 8_000..=192_000;

/// The native operations synthesis needs, so everything around them can be
/// exercised without loading a model.
pub(crate) trait Runtime: Send {
    /// Number of speakers in the loaded model.
    fn speakers(&self) -> i32;

    /// Renders one sentence as a sample rate and mono samples.
    fn render(
        &self,
        text: &str,
        config: &GenerationConfig,
        cancel: &CancelToken,
    ) -> Option<(i32, Vec<f32>)>;
}

impl Runtime for OfflineTts {
    fn speakers(&self) -> i32 {
        self.num_speakers()
    }

    fn render(
        &self,
        text: &str,
        config: &GenerationConfig,
        cancel: &CancelToken,
    ) -> Option<(i32, Vec<f32>)> {
        let token = cancel.clone();
        self.generate_with_config(
            text,
            config,
            Some(move |_: &[f32], _: f32| !token.is_cancelled()),
        )
        .map(|audio| (audio.sample_rate(), audio.samples().to_vec()))
    }
}

/// Opens a runtime over the files a [`LocalModel`] just vouched for.
pub(crate) type Opener = Arc<dyn Fn(&OfflineTtsConfig) -> Option<Box<dyn Runtime>> + Send + Sync>;

fn native_opener() -> Opener {
    Arc::new(|config| {
        OfflineTts::create(config).map(|runtime| Box::new(runtime) as Box<dyn Runtime>)
    })
}

/// Marker and directory of the last verified generation, by voice id.
type Verified = HashMap<String, (String, PathBuf)>;

/// Installed generations under one models root, each verified once per marker.
pub struct Installs {
    root: PathBuf,
    verified: Mutex<Verified>,
}

impl Installs {
    fn new(root: &Path) -> Self {
        Self {
            root: root.to_path_buf(),
            verified: Mutex::new(HashMap::new()),
        }
    }

    fn cache(&self) -> Result<MutexGuard<'_, Verified>, AppError> {
        self.verified
            .lock()
            .map_err(|_| AppError::Tts("The voice cache lock failed; Retry.".into()))
    }

    /// True when `id` has an install marker, whether or not its files are good.
    #[must_use]
    pub fn is_present(&self, id: &str) -> bool {
        !std::fs::symlink_metadata(self.root.join(id).join("current"))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    }

    /// The selected generation of `id`. `check` runs only when the marker
    /// changed since the last success, because it hashes every file.
    ///
    /// # Errors
    /// Returns marker errors and whatever `check` returns.
    pub fn verified(
        &self,
        id: &str,
        check: impl FnOnce(&Path) -> Result<(), AppError>,
    ) -> Result<PathBuf, AppError> {
        let (marker, directory) = current_marker(&self.root, id)?;
        if self
            .cache()?
            .get(id)
            .is_some_and(|(cached, _)| cached == &marker)
        {
            return Ok(directory);
        }
        check(&directory)?;
        self.cache()?
            .insert(id.to_string(), (marker, directory.clone()));
        Ok(directory)
    }

    /// Makes the next lookup of `directory` check its files again.
    fn forget(&self, directory: &Path) {
        if let Ok(mut cache) = self.cache() {
            cache.retain(|_, (_, verified)| verified != directory);
        }
    }
}

/// Where the files of one voice are, and its speaker in a shared model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Located {
    /// Verified generation directory; a different one needs a new runtime.
    pub directory: PathBuf,
    /// Native speaker id, or `None` for a single-speaker model.
    pub speaker: Option<i32>,
}

/// What differs between local engines.
pub trait LocalModel: Send + Sync {
    /// [`TtsEngine::id`].
    const ID: &'static str;
    /// Short engine name used in messages, such as `Piper`.
    const NAME: &'static str;
    /// [`TtsEngine::display_name`].
    const DISPLAY_NAME: &'static str;
    /// A faster native speed that the model keeps on average. Requests at or
    /// above it render at this speed, so less audio is synthesized only to be
    /// compressed; `1.0` always renders at the natural speed.
    const FAST_SPEED: f32 = 1.0;

    /// Whether any voice can speak now, and the voices to name.
    fn voices(&self, installs: &Installs) -> (Support, Vec<Voice>);

    /// Resolves the verified files behind `voice`.
    ///
    /// # Errors
    /// Returns [`AppError::Validation`] for an unknown voice and
    /// [`AppError::Tts`] with user guidance for a missing or damaged install.
    fn locate(&self, installs: &Installs, voice: &str) -> Result<Located, AppError>;

    /// Runtime options for `voice` at `located`, called right before each native
    /// open.
    ///
    /// # Errors
    /// Returns [`AppError::Tts`] when the files must not reach native code.
    fn config(&self, located: &Located, voice: &str) -> Result<OfflineTtsConfig, AppError>;
}

/// The open runtime and the generation directory it was read from.
type Loaded = Option<(PathBuf, Box<dyn Runtime>)>;

/// A local engine: one [`LocalModel`] behind the shared synthesis path.
///
/// The runtime opens on the first synthesis, so listing providers stays cheap,
/// and a missing or corrupt install is reported as a capability. Installing,
/// repairing, or losing a voice takes effect without a restart.
pub struct LocalEngine<M> {
    model: M,
    installs: Installs,
    open: Opener,
    pub(super) loaded: Mutex<Loaded>,
}

impl<M: LocalModel> LocalEngine<M> {
    /// A dormant engine over the voices installed under `root`.
    pub(super) fn with_model(root: &Path, model: M) -> Self {
        Self::with_runtime(root, model, native_opener())
    }

    /// Like [`LocalEngine::with_model`], with another way to open runtimes.
    pub(super) fn with_runtime(root: &Path, model: M, open: Opener) -> Self {
        Self {
            model,
            installs: Installs::new(root),
            open,
            loaded: Mutex::new(None),
        }
    }

    /// Puts the runtime of `directory` in `loaded`, replacing another one.
    ///
    /// A failure leaves no runtime and forgets the verification, so a repaired
    /// install can retry here and availability reports the present state.
    fn open<'a>(
        &self,
        loaded: &'a mut Loaded,
        located: &Located,
        voice: &str,
    ) -> Result<&'a dyn Runtime, AppError> {
        if loaded
            .as_ref()
            .is_none_or(|(directory, _)| *directory != located.directory)
        {
            // Dropped first: two models at once could exhaust memory.
            *loaded = None;
            let runtime = self
                .model
                .config(located, voice)
                .and_then(|config| {
                    (self.open)(&config).ok_or_else(|| {
                        failure::<M>("engine could not start; Retry or install the voice again.")
                    })
                })
                .inspect_err(|_| self.installs.forget(&located.directory))?;
            *loaded = Some((located.directory.clone(), runtime));
        }
        loaded
            .as_ref()
            .map(|(_, runtime)| runtime.as_ref())
            .ok_or_else(|| failure::<M>("engine could not start; Retry."))
    }
}

/// A sentence about the engine `M`, such as `The Piper engine could not start`.
fn failure<M: LocalModel>(detail: &str) -> AppError {
    AppError::Tts(format!("The {} {detail}", M::NAME))
}

fn cancelled() -> AppError {
    AppError::Tts("synthesis cancelled".to_string())
}

/// The path as the SDK takes it.
pub(super) fn path_string(path: &Path) -> Result<String, AppError> {
    path.to_str()
        .filter(|text| !text.contains('\0'))
        .map(str::to_owned)
        .ok_or_else(|| {
            AppError::Tts(
                "The voice path is not valid UTF-8; choose another model directory.".into(),
            )
        })
}

impl<M: LocalModel> TtsEngine for LocalEngine<M> {
    fn id(&self) -> &str {
        M::ID
    }

    fn display_name(&self) -> &str {
        M::DISPLAY_NAME
    }

    fn capabilities(&self) -> EngineCapabilities {
        let (synthesize_to_buffer, voices) = self.model.voices(&self.installs);
        EngineCapabilities {
            synthesize_to_buffer,
            rate_range: RATE_RANGE,
            voices,
            pause_resume: Support::Supported,
            streaming_callbacks: Support::Unsupported(format!(
                "{} reports progress when a sentence finishes",
                M::NAME
            )),
            cancellation: Support::Supported,
        }
    }

    fn synthesize(
        &self,
        request: &SynthesisRequest,
        cancel: &CancelToken,
    ) -> Result<PcmBuffer, AppError> {
        if request.text.contains('\0') {
            return Err(AppError::Validation(
                "Speech text cannot contain NUL characters.".into(),
            ));
        }
        let (min, max) = RATE_RANGE;
        if !(min..=max).contains(&request.rate) {
            return Err(AppError::Validation(format!(
                "speaking rate {} is outside {min}..={max}",
                request.rate
            )));
        }
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let mut loaded = self
            .loaded
            .lock()
            .map_err(|_| failure::<M>("engine lock failed; Retry."))?;
        // Resolved under the lock: a repair that finished while an earlier
        // sentence was rendering must win over the files it replaced.
        let located = self.model.locate(&self.installs, &request.voice)?;
        let runtime = self.open(&mut loaded, &located, &request.voice)?;
        if located
            .speaker
            .is_some_and(|speaker| !(0..runtime.speakers()).contains(&speaker))
        {
            return Err(failure::<M>(
                "model does not contain the selected speaker; install it again.",
            ));
        }
        // Models only approximate most other speeds; see `time_scale`.
        let speed = if request.rate >= M::FAST_SPEED {
            M::FAST_SPEED
        } else {
            1.0
        };
        let config = GenerationConfig {
            speed,
            sid: located.speaker.unwrap_or_default(),
            ..Default::default()
        };
        let rendered = runtime.render(&request.text, &config, cancel);
        if cancel.is_cancelled() {
            return Err(cancelled());
        }
        let (sample_rate, samples) =
            rendered.ok_or_else(|| failure::<M>("engine could not synthesize the sentence."))?;
        let sample_rate = u32::try_from(sample_rate)
            .ok()
            .filter(|rate| SAMPLE_RATE.contains(rate))
            .ok_or_else(|| failure::<M>("engine returned an invalid sample rate; Retry."))?;
        if samples.is_empty() || samples.iter().any(|sample| !sample.is_finite()) {
            return Err(failure::<M>(
                "engine returned empty or invalid audio; Retry.",
            ));
        }
        let samples =
            time_scale(samples, sample_rate, request.rate / speed, cancel).ok_or_else(cancelled)?;
        Ok(PcmBuffer {
            sample_rate,
            channels: 1,
            samples: trim_edge_silence(samples, sample_rate).into(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    /// One voice per directory under the root, with no integrity rules.
    struct FakeModel;

    impl LocalModel for FakeModel {
        const ID: &'static str = "fake";
        const NAME: &'static str = "Fake";
        const DISPLAY_NAME: &'static str = "Fake (local)";

        fn voices(&self, _: &Installs) -> (Support, Vec<Voice>) {
            (Support::Supported, Vec::new())
        }

        fn locate(&self, installs: &Installs, voice: &str) -> Result<Located, AppError> {
            let (id, speaker) = voice.split_once('#').unwrap_or((voice, ""));
            Ok(Located {
                directory: installs.verified(id, |directory| {
                    if directory.join("bad").exists() {
                        return Err(AppError::Tts("bad files".into()));
                    }
                    Ok(())
                })?,
                speaker: speaker.parse().ok(),
            })
        }

        fn config(&self, _: &Located, _: &str) -> Result<OfflineTtsConfig, AppError> {
            Ok(OfflineTtsConfig::default())
        }
    }

    type Output = Option<(i32, Vec<f32>)>;

    struct FakeRuntime {
        output: Output,
        cancels: bool,
        sids: Arc<Mutex<Vec<i32>>>,
    }

    impl Runtime for FakeRuntime {
        fn speakers(&self) -> i32 {
            2
        }

        fn render(&self, _: &str, config: &GenerationConfig, cancel: &CancelToken) -> Output {
            assert!((config.speed - 1.0).abs() < f32::EPSILON);
            self.sids.lock().unwrap().push(config.sid);
            if self.cancels {
                cancel.cancel();
            }
            self.output.clone()
        }
    }

    struct Rig {
        engine: LocalEngine<FakeModel>,
        root: tempfile::TempDir,
        opens: Arc<AtomicUsize>,
        refuse: Arc<AtomicBool>,
        sids: Arc<Mutex<Vec<i32>>>,
    }

    fn rig(output: Output, cancels: bool) -> Rig {
        let root = tempfile::tempdir().unwrap();
        let opens = Arc::new(AtomicUsize::new(0));
        let refuse = Arc::new(AtomicBool::new(false));
        let sids = Arc::new(Mutex::new(Vec::new()));
        let (count, refused, seen) = (Arc::clone(&opens), Arc::clone(&refuse), Arc::clone(&sids));
        let open: Opener = Arc::new(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            (!refused.load(Ordering::SeqCst)).then(|| {
                Box::new(FakeRuntime {
                    output: output.clone(),
                    cancels,
                    sids: Arc::clone(&seen),
                }) as Box<dyn Runtime>
            })
        });
        let rig = Rig {
            engine: LocalEngine::with_runtime(root.path(), FakeModel, open),
            root,
            opens,
            refuse,
            sids,
        };
        rig.publish("a", "voice-1");
        rig
    }

    impl Rig {
        fn publish(&self, id: &str, generation: &str) -> PathBuf {
            let base = self.root.path().join(id);
            std::fs::create_dir_all(base.join(generation)).unwrap();
            std::fs::write(base.join("current"), generation).unwrap();
            base.join(generation)
        }

        fn say(&self, text: &str, voice: &str, rate: f32) -> Result<PcmBuffer, AppError> {
            let request = SynthesisRequest {
                text: text.into(),
                voice: voice.into(),
                rate,
            };
            self.engine.synthesize(&request, &CancelToken::new())
        }

        fn opens(&self) -> usize {
            self.opens.load(Ordering::SeqCst)
        }
    }

    fn tone(len: usize) -> (i32, Vec<f32>) {
        (24_000, vec![0.5; len])
    }

    #[test]
    fn a_sentence_is_scaled_to_the_requested_rate() {
        let rig = rig(Some(tone(24_000)), false);
        assert_eq!(rig.say("Hi.", "a", 1.0).unwrap().samples.len(), 24_000);
        let fast = rig.say("Hi.", "a", 2.0).unwrap();
        assert_eq!(
            (fast.sample_rate, fast.channels, fast.samples.len()),
            (24_000, 1, 12_000)
        );
        assert_eq!(rig.opens(), 1, "one runtime serves every sentence");
    }

    #[test]
    fn invalid_requests_never_open_a_runtime() {
        let rig = rig(Some(tone(240)), false);
        for (text, rate) in [
            ("Hi\0.", 1.0),
            ("Hi.", 0.1),
            ("Hi.", 9.0),
            ("Hi.", f32::NAN),
            ("Hi.", f32::INFINITY),
        ] {
            let result = rig.say(text, "a", rate);
            assert!(
                matches!(result, Err(AppError::Validation(_))),
                "{text:?} at {rate}: {result:?}"
            );
        }
        let cancel = CancelToken::new();
        cancel.cancel();
        let request = SynthesisRequest {
            text: "Hi.".into(),
            voice: "a".into(),
            rate: 1.0,
        };
        let error = rig.engine.synthesize(&request, &cancel).unwrap_err();
        assert!(error.to_string().contains("cancelled"), "{error}");
        assert_eq!(rig.opens(), 0);
    }

    #[test]
    fn unusable_native_output_is_an_error_that_names_the_engine() {
        for (output, expected) in [
            (None, "could not synthesize"),
            (Some((0, vec![0.5])), "invalid sample rate"),
            (Some((-1, vec![0.5])), "invalid sample rate"),
            (Some((192_001, vec![0.5])), "invalid sample rate"),
            (Some((24_000, Vec::new())), "empty or invalid audio"),
            (
                Some((24_000, vec![0.5, f32::NAN])),
                "empty or invalid audio",
            ),
        ] {
            let error = rig(output, false).say("Hi.", "a", 1.0).unwrap_err();
            assert!(
                matches!(&error, AppError::Tts(reason)
                    if reason.contains("Fake") && reason.contains(expected)),
                "{expected}: {error}"
            );
        }
    }

    #[test]
    fn cancelling_while_rendering_discards_the_audio() {
        for output in [Some(tone(240)), None] {
            let error = rig(output, true).say("Hi.", "a", 1.0).unwrap_err();
            assert!(error.to_string().contains("cancelled"), "{error}");
        }
    }

    #[test]
    fn only_a_speaker_of_the_model_is_rendered() {
        let rig = rig(Some(tone(240)), false);
        rig.say("Hi.", "a", 1.0).unwrap();
        rig.say("Hi.", "a#1", 1.0).unwrap();
        for voice in ["a#2", "a#-1"] {
            let error = rig.say("Hi.", voice, 1.0).unwrap_err();
            assert!(error.to_string().contains("speaker"), "{voice}: {error}");
        }
        assert_eq!(*rig.sids.lock().unwrap(), [0, 1]);
    }

    #[test]
    fn another_voice_or_a_repaired_install_replaces_the_runtime() {
        let rig = rig(Some(tone(240)), false);
        rig.publish("b", "voice-1");
        for voice in ["a", "a", "b", "b"] {
            rig.say("Hi.", voice, 1.0).unwrap();
        }
        assert_eq!(rig.opens(), 2);
        rig.publish("b", "voice-2");
        rig.say("Hi.", "b", 1.0).unwrap();
        assert_eq!(rig.opens(), 3);
    }

    #[test]
    fn a_runtime_that_does_not_open_is_retried_after_checking_the_files_again() {
        let rig = rig(Some(tone(240)), false);
        let generation = rig.publish("a", "voice-1");
        rig.refuse.store(true, Ordering::SeqCst);
        let error = rig.say("Hi.", "a", 1.0).unwrap_err();
        assert!(error.to_string().contains("could not start"), "{error}");

        // The marker is unchanged, yet the files are not trusted any more.
        rig.refuse.store(false, Ordering::SeqCst);
        std::fs::write(generation.join("bad"), "").unwrap();
        let error = rig.say("Hi.", "a", 1.0).unwrap_err();
        assert!(error.to_string().contains("bad files"), "{error}");
        assert_eq!(rig.opens(), 1);

        std::fs::remove_file(generation.join("bad")).unwrap();
        rig.say("Hi.", "a", 1.0).unwrap();
    }
}
