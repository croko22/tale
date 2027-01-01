//! Piper (VITS) voices for the local engine: one model per catalog voice.

use std::path::Path;

use sherpa_onnx::{OfflineTtsConfig, OfflineTtsModelConfig, OfflineTtsVitsModelConfig};

use super::local::{Installs, LocalEngine, LocalModel, Located, path_string};
use super::{Support, Voice, inference_threads};
use crate::error::AppError;
use crate::voices::piper::{PIPER_ID, PiperVoice, VOICES};
use crate::voices::{VoiceSpec, verify_generation};

/// Installed Piper voices rendered through sherpa-onnx.
pub type PiperEngine = LocalEngine<PiperModel>;

impl PiperEngine {
    /// Describes the installed catalog voices rooted at `root`.
    #[must_use]
    pub fn new(root: &Path) -> Self {
        Self::with_model(root, PiperModel)
    }
}

/// The Piper voices of the catalog.
pub struct PiperModel;

/// Arbitrary ONNX bytes never reach sherpa: malformed models can abort in
/// native code rather than returning a recoverable error.
fn installed(installs: &Installs, voice: &PiperVoice) -> Result<Located, AppError> {
    let directory = installs
        .verified(voice.id, |directory| {
            verify_generation(directory, &VoiceSpec::from(voice)).map(drop)
        })
        .map_err(|error| {
            AppError::Tts(format!(
                "Install voice: “{}” is missing or damaged ({error}).",
                voice.name
            ))
        })?;
    Ok(Located {
        directory,
        speaker: None,
    })
}

impl LocalModel for PiperModel {
    const ID: &'static str = PIPER_ID;
    const NAME: &'static str = "Piper";
    const DISPLAY_NAME: &'static str = "Piper (local)";

    /// Installed voices, or the first failure when there is none.
    fn voices(&self, installs: &Installs) -> (Support, Vec<Voice>) {
        let mut voices = Vec::new();
        let mut reason = None;
        for voice in VOICES {
            match installed(installs, voice) {
                Ok(_) => voices.push(Voice {
                    id: voice.id.to_string(),
                    name: voice.name.to_string(),
                    language: voice.language.to_string(),
                }),
                Err(error) => {
                    // Not having installed a catalog voice is normal.
                    if installs.is_present(voice.id) {
                        tracing::warn!(voice = voice.id, %error, "voice verification failed");
                    }
                    reason.get_or_insert_with(|| format!("{}: {error}", voice.name));
                }
            }
        }
        let support = match reason {
            Some(reason) if voices.is_empty() => Support::Unsupported(reason),
            _ => Support::Supported,
        };
        (support, voices)
    }

    fn locate(&self, installs: &Installs, voice: &str) -> Result<Located, AppError> {
        let voice = VOICES
            .iter()
            .find(|candidate| candidate.id == voice)
            .ok_or_else(|| AppError::Validation(format!("unknown voice “{voice}”")))?;
        installed(installs, voice)
    }

    fn config(&self, located: &Located, voice: &str) -> Result<OfflineTtsConfig, AppError> {
        tts_config(&located.directory, voice)
    }
}

/// Runtime configuration for one verified generation directory.
fn tts_config(directory: &Path, voice: &str) -> Result<OfflineTtsConfig, AppError> {
    let model = directory.join(format!("{voice}.onnx"));
    Ok(OfflineTtsConfig {
        model: OfflineTtsModelConfig {
            vits: OfflineTtsVitsModelConfig {
                model: Some(path_string(&model)?),
                tokens: Some(path_string(&directory.join("tokens.txt"))?),
                data_dir: Some(path_string(&directory.join("espeak-ng-data"))?),
                ..Default::default()
            },
            num_threads: inference_threads(),
            ..Default::default()
        },
        ..Default::default()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tts::{CancelToken, SynthesisRequest, TtsEngine};
    use crate::voices::{DEFAULT_VOICE_ID, current_marker};

    #[test]
    fn the_runtime_uses_the_shared_thread_count() {
        let models = Path::new("/models");
        let config = tts_config(models, "voice").unwrap();
        let cores = std::thread::available_parallelism().map_or(2, std::num::NonZero::get);
        assert_eq!(usize::try_from(config.model.num_threads), Ok(cores.min(4)));
        assert_eq!(
            config.model.vits.model.as_deref(),
            models.join("voice.onnx").to_str()
        );
        assert_eq!(
            config.model.vits.tokens.as_deref(),
            models.join("tokens.txt").to_str()
        );
    }

    #[test]
    fn missing_install_gives_actionable_install_voice_guidance() {
        let root = tempfile::Builder::new()
            .prefix("tale-piper-")
            .tempdir()
            .unwrap();
        let engine = PiperEngine::new(root.path());
        let capabilities = engine.capabilities();
        assert!(
            matches!(capabilities.synthesize_to_buffer, Support::Unsupported(ref reason) if reason.contains("Install voice"))
        );
        let error = engine
            .synthesize(
                &SynthesisRequest {
                    text: "Hello.".into(),
                    voice: crate::voices::DEFAULT_VOICE_ID.into(),
                    rate: 1.0,
                },
                &CancelToken::new(),
            )
            .unwrap_err();
        assert!(matches!(error, AppError::Tts(ref reason) if reason.contains("Install voice")));
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn arbitrary_onnx_presence_never_enables_or_loads_a_voice() {
        let root = tempfile::Builder::new()
            .prefix("tale-piper-")
            .tempdir()
            .unwrap();
        let directory = root.path().join(DEFAULT_VOICE_ID);
        std::fs::create_dir_all(directory.join("espeak-ng-data")).unwrap();
        std::fs::write(directory.join("arbitrary.onnx"), b"not a model").unwrap();
        std::fs::write(directory.join("tokens.txt"), b"not tokens").unwrap();
        let engine = PiperEngine::new(root.path());
        for _ in 0..2 {
            let capabilities = engine.capabilities();
            assert_eq!(capabilities.rate_range, (0.75, 2.5));
            assert!(capabilities.pause_resume.is_supported());
            assert!(capabilities.cancellation.is_supported());
            assert!(!capabilities.synthesize_to_buffer.is_supported());
            let error = engine
                .synthesize(
                    &SynthesisRequest {
                        text: "Hello.".into(),
                        voice: DEFAULT_VOICE_ID.into(),
                        rate: 1.0,
                    },
                    &CancelToken::new(),
                )
                .unwrap_err();
            assert!(matches!(error, AppError::Tts(ref reason) if reason.contains("Install voice")));
        }
        assert_eq!(
            std::fs::read(directory.join("arbitrary.onnx")).unwrap(),
            b"not a model"
        );
        assert_eq!(
            std::fs::read(directory.join("tokens.txt")).unwrap(),
            b"not tokens"
        );
    }

    #[test]
    fn damaged_install_reports_the_repair_detail() {
        let root = tempfile::Builder::new()
            .prefix("tale-piper-")
            .tempdir()
            .unwrap();
        let base = root.path().join(DEFAULT_VOICE_ID);
        std::fs::create_dir_all(base.join("voice-dead")).unwrap();
        std::fs::write(base.join("current"), b"voice-dead").unwrap();
        let capabilities = PiperEngine::new(root.path()).capabilities();
        assert!(matches!(
            capabilities.synthesize_to_buffer,
            Support::Unsupported(ref reason)
                if reason.contains("LJSpeech") && reason.contains("damaged")
        ));
    }

    #[test]
    fn reports_a_missing_voice_as_an_unavailable_capability() {
        let engine = PiperEngine::new(Path::new("/nonexistent/models"));
        let capabilities = engine.capabilities();
        assert!(!capabilities.synthesize_to_buffer.is_supported());
        assert_eq!(capabilities.voices.len(), 0);
        assert!(matches!(
            engine.synthesize(
                &SynthesisRequest {
                    text: "Hello.".into(),
                    voice: DEFAULT_VOICE_ID.into(),
                    rate: 1.0,
                },
                &CancelToken::new(),
            ),
            Err(AppError::Tts(_))
        ));
    }

    #[test]
    #[ignore = "needs an installed Piper voice; set TALE_PIPER_MODELS and run --ignored"]
    fn synthesizes_real_speech_from_the_installed_voice() {
        let root = std::env::var("TALE_PIPER_MODELS").expect("models root");
        let engine = PiperEngine::new(Path::new(&root));
        assert!(
            engine.capabilities().synthesize_to_buffer.is_supported(),
            "the voice at {root} is not installed completely"
        );
        let buffer = engine
            .synthesize(
                &SynthesisRequest {
                    text: "Hello from Tale.".into(),
                    voice: DEFAULT_VOICE_ID.into(),
                    rate: 1.0,
                },
                &CancelToken::new(),
            )
            .expect("pcm");
        assert!(buffer.sample_rate > 0);
        assert!(buffer.duration() > std::time::Duration::from_millis(500));
        assert!(buffer.samples.iter().any(|sample| sample.abs() > 0.01));
    }

    /// Copies a voice generation; the installed models are read-only input.
    fn copy_tree(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            let target = to.join(entry.file_name());
            if entry.file_type().unwrap().is_dir() {
                copy_tree(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    #[test]
    #[ignore = "needs an installed Piper voice; set TALE_PIPER_MODELS and run --ignored"]
    fn a_reinstalled_voice_replaces_the_loaded_runtime() {
        let models = std::env::var("TALE_PIPER_MODELS").expect("models root");
        let (_, installed) = current_marker(Path::new(&models), DEFAULT_VOICE_ID).unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let base = scratch.path().join(DEFAULT_VOICE_ID);
        let engine = PiperEngine::new(scratch.path());
        let request = SynthesisRequest {
            text: "Hello from Tale.".into(),
            voice: DEFAULT_VOICE_ID.into(),
            rate: 1.0,
        };
        for generation in ["voice-first", "voice-second"] {
            copy_tree(&installed, &base.join(generation));
            std::fs::write(base.join("current"), generation).unwrap();
            engine.synthesize(&request, &CancelToken::new()).unwrap();
            let loaded = engine.loaded.lock().unwrap();
            assert!(loaded.as_ref().unwrap().0.ends_with(generation));
        }
    }
}
