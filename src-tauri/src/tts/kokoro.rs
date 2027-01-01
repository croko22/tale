//! Kokoro voices for the local engine: one ONNX model plus a speaker table.
//!
//! The adapter locates one shared generation and selects a native speaker id
//! per request. It never accepts a filesystem path over IPC.
//!
//! The trusted installer publishes an app-owned, immutable generation. The
//! pinned manifest and exact file bytes are verified once per install marker
//! and again immediately before every native open, so unverified bytes are not
//! handed to the native parser under that contract. A separate local process
//! mutating the generation after verification, or while the SDK opens its files
//! by path, is outside this contract. Between those checks, availability is
//! structural presence only and makes no integrity claim.
//!
//! Native playback of the pinned bundle is covered by an ignored test in
//! `narration`, because it needs the installed models and an audio device.

use std::fs;
use std::path::Path;

use sherpa_onnx::{OfflineTtsConfig, OfflineTtsKokoroModelConfig, OfflineTtsModelConfig};

use super::local::{Installs, LocalEngine, LocalModel, Located, path_string};
use super::{Support, Voice, inference_threads};
use crate::error::AppError;
use crate::voices::kokoro::{KOKORO_ID, KokoroBundle, KokoroSpeaker, UNPINNED};
use crate::voices::verify_generation;

#[cfg(test)]
pub(crate) mod fixture;

/// The Kokoro provider: always listed, available only while a verified bundle
/// is installed.
pub type KokoroProvider = LocalEngine<KokoroModel>;

impl KokoroProvider {
    /// Describes the bundle pinned by this build under the models `root`.
    #[must_use]
    pub fn new(root: &Path, bundle: Option<KokoroBundle>) -> Self {
        Self::with_model(root, KokoroModel(bundle))
    }

    #[cfg(test)]
    pub(crate) fn with_opener(
        root: &Path,
        bundle: Option<KokoroBundle>,
        open: super::local::Opener,
    ) -> Self {
        Self::with_runtime(root, KokoroModel(bundle), open)
    }
}

/// The bundle pinned by this build, if any.
pub struct KokoroModel(Option<KokoroBundle>);

impl KokoroModel {
    fn bundle(&self) -> Result<&KokoroBundle, AppError> {
        self.0
            .as_ref()
            .ok_or_else(|| AppError::Tts(UNPINNED.into()))
    }

    /// The installed generation with every file present.
    fn installed(&self, installs: &Installs) -> Result<std::path::PathBuf, AppError> {
        let bundle = self.bundle()?;
        if !installs.is_present(KOKORO_ID) {
            return Err(failure(
                "The Kokoro model is not installed. Install it to use its voices.",
            ));
        }
        let directory = installs
            .verified(KOKORO_ID, |directory| verify_bundle(directory, bundle))
            .map_err(|error| {
                AppError::Tts(format!(
                    "The Kokoro model is damaged; reinstall it. ({})",
                    message(error)
                ))
            })?;
        if !files_present(&directory, bundle) {
            return Err(failure(
                "The Kokoro model files are missing; reinstall the verified model.",
            ));
        }
        Ok(directory)
    }
}

impl LocalModel for KokoroModel {
    const ID: &'static str = KOKORO_ID;
    const NAME: &'static str = "Kokoro";
    const DISPLAY_NAME: &'static str = "Kokoro (local)";
    /// Over eight sentences of each of the 11 speakers, speed 1.5 shortens
    /// speech by 1.50 on average and by 1.44 to 1.58 per speaker. Faster
    /// settings fall behind: 1.9 gives about 1.7.
    const FAST_SPEED: f32 = 1.5;

    /// Pinned voices stay named while unavailable, so choosing one explains
    /// what is wrong instead of calling it unknown.
    fn voices(&self, installs: &Installs) -> (Support, Vec<Voice>) {
        let support = match self.installed(installs) {
            Ok(_) => Support::Supported,
            Err(error) => Support::Unsupported(message(error)),
        };
        let speakers = self.0.iter().flat_map(|bundle| &bundle.speakers);
        (support, speakers.map(voice).collect())
    }

    fn locate(&self, installs: &Installs, voice: &str) -> Result<Located, AppError> {
        let directory = self.installed(installs)?;
        let speaker = self
            .bundle()?
            .speakers
            .iter()
            .find(|speaker| speaker.voice_id() == voice)
            .ok_or_else(|| AppError::Validation(format!("unknown voice “{voice}”")))?;
        Ok(Located {
            directory,
            speaker: Some(speaker.sid),
        })
    }

    fn config(&self, located: &Located, _: &str) -> Result<OfflineTtsConfig, AppError> {
        let bundle = self.bundle()?;
        verify_bundle(&located.directory, bundle)?;
        tts_config(&located.directory, bundle)
    }
}

/// Verifies the pinned manifest and every file under `root`.
///
/// Manifest, notice and file bytes are checked by the same code that installs
/// them.
///
/// # Errors
///
/// Returns [`AppError::Validation`] for an invalid spec and [`AppError::Tts`]
/// for a missing, linked, oversized, or tampered bundle.
fn verify_bundle(root: &Path, spec: &KokoroBundle) -> Result<(), AppError> {
    spec.validate()?;
    let files = verify_generation(root, &spec.archive)?;
    for (path, label) in [
        (&spec.model, "model"),
        (&spec.voices, "speaker table"),
        (&spec.tokens, "token table"),
    ] {
        if files.get(path).is_none_or(|size| *size == 0) {
            return Err(failure(&format!(
                "The Kokoro {label} is missing or empty; reinstall the verified model."
            )));
        }
    }
    let data_dir = Path::new(&spec.data_dir);
    if !files.iter().any(|(path, size)| {
        *size > 0
            && Path::new(path)
                .strip_prefix(data_dir)
                .is_ok_and(|relative| !relative.as_os_str().is_empty())
    }) {
        return Err(failure(
            "The Kokoro phoneme data is empty; reinstall the verified model.",
        ));
    }
    Ok(())
}

/// Cheap presence check that reads no contents and claims no integrity.
fn files_present(root: &Path, bundle: &KokoroBundle) -> bool {
    let data_dir = root.join(&bundle.data_dir);
    [&bundle.model, &bundle.voices, &bundle.tokens]
        .iter()
        .all(|file| {
            fs::symlink_metadata(root.join(file)).is_ok_and(|meta| meta.is_file() && meta.len() > 0)
        })
        && fs::symlink_metadata(&data_dir).is_ok_and(|meta| meta.is_dir())
        && fs::read_dir(&data_dir).is_ok_and(|mut entries| entries.next().is_some())
}

/// Kokoro's threads spin while they wait. Against three, a fourth renders a
/// sentence about 15% sooner for about 15% more processor time, for as long as
/// it reads aloud.
const MAX_THREADS: i32 = 3;

fn tts_config(root: &Path, bundle: &KokoroBundle) -> Result<OfflineTtsConfig, AppError> {
    let path = |relative: &str| path_string(&root.join(relative)).map(Some);
    Ok(OfflineTtsConfig {
        model: OfflineTtsModelConfig {
            kokoro: OfflineTtsKokoroModelConfig {
                model: path(&bundle.model)?,
                voices: path(&bundle.voices)?,
                tokens: path(&bundle.tokens)?,
                data_dir: path(&bundle.data_dir)?,
                ..Default::default()
            },
            num_threads: inference_threads().min(MAX_THREADS),
            ..Default::default()
        },
        ..Default::default()
    })
}

fn voice(speaker: &KokoroSpeaker) -> Voice {
    Voice {
        id: speaker.voice_id(),
        name: speaker.name.clone(),
        language: speaker.language.clone(),
    }
}

/// The error text without the category prefix added by `Display`.
fn message(error: AppError) -> String {
    match error {
        AppError::Tts(reason) | AppError::Validation(reason) => reason,
        other => other.to_string(),
    }
}

fn failure(message: &str) -> AppError {
    AppError::Tts(message.to_string())
}

#[cfg(all(test, unix))]
mod integrity_tests;

#[cfg(test)]
mod tests {
    use super::fixture::{FILES, install, scripted, speaker, spec, write_bundle};
    use super::*;
    use crate::tts::{CancelToken, SynthesisRequest, TtsEngine};
    use crate::voices::kokoro::MAX_SPEAKER_ID;

    fn request(voice: &str) -> SynthesisRequest {
        SynthesisRequest {
            text: "Hello.".into(),
            voice: voice.into(),
            rate: 1.25,
        }
    }

    fn reason(provider: &KokoroProvider) -> String {
        match provider.capabilities().synthesize_to_buffer {
            Support::Unsupported(reason) => reason,
            Support::Supported => panic!("Kokoro must be unavailable"),
        }
    }

    #[test]
    fn a_verified_bundle_offers_prefixed_voices_and_renders_the_native_speaker() {
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 3)]);
        let (open, rendered) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        let capabilities = provider.capabilities();
        assert!(capabilities.synthesize_to_buffer.is_supported());
        assert_eq!(capabilities.voices[0].id, "kokoro:fixture");
        let pcm = provider
            .synthesize(&request("kokoro:fixture"), &CancelToken::new())
            .unwrap();
        assert_eq!((pcm.sample_rate, pcm.samples.len()), (24_000, 192));
        let calls = rendered.lock().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].sid, 3);
        assert!((calls[0].speed - 1.0).abs() < f32::EPSILON);
    }

    #[test]
    fn missing_and_corrupt_bundles_explain_themselves_and_recover_without_a_restart() {
        let models = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let bundle = install(elsewhere.path(), "voice-one", vec![speaker("fixture", 0)]);
        let (open, _) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        assert!(reason(&provider).contains("not installed"));
        let error = provider
            .synthesize(&request("kokoro:fixture"), &CancelToken::new())
            .unwrap_err();
        assert!(error.to_string().contains("not installed"), "{error}");

        install(models.path(), "voice-bad", vec![speaker("fixture", 0)]);
        let base = models.path().join(KOKORO_ID);
        fs::write(base.join("voice-bad/model.onnx"), b"corrupt").unwrap();
        assert!(reason(&provider).contains("damaged"));

        // A repair publishes a new generation, exactly as the installer does.
        write_bundle(&base.join("voice-good"), FILES);
        fs::write(base.join("current"), "voice-good").unwrap();
        assert!(provider.capabilities().synthesize_to_buffer.is_supported());

        // A verified generation never vouches for a different one.
        fs::write(base.join("current"), "voice-bad").unwrap();
        assert!(reason(&provider).contains("damaged"));
    }

    #[test]
    fn damage_after_verification_is_reported_once_the_runtime_refuses_to_open() {
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 0)]);
        let (open, rendered) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        assert!(provider.capabilities().synthesize_to_buffer.is_supported());
        let table = models.path().join("kokoro/voice-one/voices.bin");
        fs::write(&table, b"corrupt").unwrap();
        assert!(matches!(
            provider.synthesize(&request("kokoro:fixture"), &CancelToken::new()),
            Err(AppError::Tts(_))
        ));
        assert!(rendered.lock().unwrap().is_empty());
        assert!(reason(&provider).contains("damaged"));
    }
    #[test]
    fn the_runtime_gets_only_the_kokoro_model_paths() {
        let root = tempfile::tempdir().unwrap();
        let manifest = write_bundle(root.path(), FILES);
        let bundle = spec(&manifest, vec![speaker("af_heart", 0)]);
        let config = tts_config(root.path(), &bundle).unwrap().model;
        let path = |name: &str| root.path().join(name).to_str().map(str::to_owned);
        assert_eq!(config.kokoro.model, path("model.onnx"));
        assert_eq!(config.kokoro.voices, path("voices.bin"));
        assert_eq!(config.kokoro.tokens, path("tokens.txt"));
        assert_eq!(config.kokoro.data_dir, path("phonemes"));
        assert!(config.vits.model.is_none());
        assert!(config.kokoro.lang.is_none());
        assert!((1..=3).contains(&config.num_threads));
    }

    #[test]
    fn fast_speech_is_rendered_fast_and_slower_speech_at_the_natural_speed() {
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 0)]);
        let (open, rendered) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        // The scripted runtime always returns 240 samples, so the length shows
        // what is left to compress after the native speed.
        for (rate, speed, length) in [
            (0.75, 1.0, 320),
            (1.0, 1.0, 240),
            (1.45, 1.0, 166),
            (1.5, 1.5, 240),
            (1.9, 1.5, 189),
            (2.5, 1.5, 144),
        ] {
            let request = SynthesisRequest {
                rate,
                ..request("kokoro:fixture")
            };
            let pcm = provider.synthesize(&request, &CancelToken::new()).unwrap();
            assert_eq!(pcm.samples.len(), length, "length at {rate}");
            let native = rendered.lock().unwrap().last().unwrap().speed;
            assert!((native - speed).abs() < f32::EPSILON, "speed at {rate}");
        }
    }

    #[test]
    fn only_the_pinned_speakers_can_be_rendered() {
        let models = tempfile::tempdir().unwrap();
        let speakers = vec![speaker("af_heart", 0), speaker("am_adam", 1)];
        let bundle = install(models.path(), "voice-one", speakers);
        let (open, rendered) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        let capabilities = provider.capabilities();
        assert_eq!(capabilities.rate_range, (0.75, 2.5));
        assert_eq!(
            capabilities
                .voices
                .iter()
                .map(|voice| voice.id.as_str())
                .collect::<Vec<_>>(),
            ["kokoro:af_heart", "kokoro:am_adam"]
        );
        for voice in ["kokoro:missing", "af_heart"] {
            assert!(matches!(
                provider.synthesize(&request(voice), &CancelToken::new()),
                Err(AppError::Validation(_))
            ));
        }
        assert!(rendered.lock().unwrap().is_empty());
    }

    #[test]
    fn a_verified_bundle_that_loses_a_file_reports_an_unavailable_capability() {
        let models = tempfile::tempdir().unwrap();
        let bundle = install(models.path(), "voice-one", vec![speaker("fixture", 0)]);
        let (open, _) = scripted();
        let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
        assert!(provider.capabilities().synthesize_to_buffer.is_supported());
        fs::remove_file(models.path().join("kokoro/voice-one/model.onnx")).unwrap();
        assert!(reason(&provider).contains("missing"));
        let error = provider
            .synthesize(&request("kokoro:fixture"), &CancelToken::new())
            .unwrap_err();
        assert!(
            matches!(error, AppError::Tts(ref reason) if reason.contains("missing")),
            "unexpected error: {error:?}"
        );
    }

    #[test]
    fn aggregate_budget_counts_streamed_bytes_across_files() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        // 5 + 6 + 6 + 7 = 24 content bytes; 23 must fail across the set even
        // though every individual file is far below the budget.
        let bounded = |expanded| {
            let mut pin = pin.clone();
            pin.archive.limits.expanded = expanded;
            verify_bundle(root.path(), &pin)
        };
        assert!(bounded(24).is_ok(), "the exact aggregate budget must pass");
        assert!(matches!(bounded(23), Err(AppError::Tts(_))));
    }

    #[test]
    fn verification_rejects_zero_byte_phoneme_data() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b""),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(_))
        ));
    }

    #[test]
    fn verification_rejects_a_regular_file_as_the_phoneme_directory() {
        let root = tempfile::tempdir().unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes", b"not a directory"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(ref reason)) if reason.contains("phoneme data")
        ));
    }

    #[test]
    fn verification_rejects_an_extra_tree_file() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        fs::write(root.path().join("unlisted.txt"), b"unlisted").unwrap();
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn verification_rejects_a_linked_root() {
        let real = tempfile::Builder::new()
            .prefix("tale-kokoro-real-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            real.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        let parent = tempfile::Builder::new()
            .prefix("tale-kokoro-link-")
            .tempdir()
            .unwrap();
        let linked = parent.path().join("bundle");
        std::os::unix::fs::symlink(real.path(), &linked).unwrap();
        assert!(matches!(
            verify_bundle(&linked, &pin),
            Err(AppError::Tts(_))
        ));
    }

    #[test]
    fn verification_rejects_a_wrong_manifest_pin() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let mut broken = spec(&manifest, vec![speaker("af_heart", 0)]);
        broken.archive.manifest_hash = "0".repeat(64);
        assert!(matches!(
            verify_bundle(root.path(), &broken),
            Err(AppError::Tts(_))
        ));
    }

    #[test]
    fn verification_rejects_tampered_and_missing_files() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        fs::write(root.path().join("model.onnx"), b"tampered").unwrap();
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(_))
        ));

        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        fs::remove_file(root.path().join("tokens.txt")).unwrap();
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn verification_rejects_linked_files() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let pin = spec(&manifest, vec![speaker("af_heart", 0)]);
        fs::remove_file(root.path().join("voices.bin")).unwrap();
        std::os::unix::fs::symlink(
            root.path().join("model.onnx"),
            root.path().join("voices.bin"),
        )
        .unwrap();
        assert!(matches!(
            verify_bundle(root.path(), &pin),
            Err(AppError::Tts(_))
        ));
    }

    #[test]
    fn verification_rejects_invalid_speaker_maps_and_paths() {
        let root = tempfile::Builder::new()
            .prefix("tale-kokoro-")
            .tempdir()
            .unwrap();
        let manifest = write_bundle(
            root.path(),
            &[
                ("model.onnx", b"model"),
                ("voices.bin", b"voices"),
                ("tokens.txt", b"tokens"),
                ("phonemes/en_dict", b"phoneme"),
            ],
        );
        let invalid_maps = [
            Vec::new(),
            vec![speaker("af_heart", 0), speaker("af_heart", 1)],
            vec![speaker("af_heart", 0), speaker("am_adam", 0)],
            vec![speaker("af_heart", -1)],
            vec![speaker("af_heart", MAX_SPEAKER_ID + 1)],
        ];
        for speakers in invalid_maps {
            let pin = spec(&manifest, speakers);
            assert!(
                matches!(
                    verify_bundle(root.path(), &pin),
                    Err(AppError::Validation(_))
                ),
                "unexpected result for {pin:?}"
            );
        }
        let mut unsafe_path = spec(&manifest, vec![speaker("af_heart", 0)]);
        unsafe_path.model = "../model.onnx".to_string();
        assert!(matches!(
            verify_bundle(root.path(), &unsafe_path),
            Err(AppError::Validation(_))
        ));
    }
}
