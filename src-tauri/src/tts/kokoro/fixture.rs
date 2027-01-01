//! Inert Kokoro bundles and a scripted runtime; no native code ever sees them.

use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use sherpa_onnx::GenerationConfig;

use crate::tts::CancelToken;
use crate::tts::local::{Opener, Runtime};
use crate::voices::kokoro::{KOKORO_ID, KokoroBundle, KokoroSpeaker};
use crate::voices::{Limits, VoiceSpec};

const NOTICE: &[u8] = b"fixture notice";

/// The complete file set of a valid inert bundle.
pub(crate) const FILES: &[(&str, &[u8])] = &[
    (
        "model.onnx",
        b"fixture model bytes; never parsed by native code",
    ),
    ("voices.bin", b"fixture speaker table"),
    ("tokens.txt", b"fixture token table"),
    ("phonemes/en_dict", b"fixture phoneme data"),
];

pub(crate) fn speaker(id: &str, sid: i32) -> KokoroSpeaker {
    KokoroSpeaker {
        id: id.to_string(),
        name: id.to_string(),
        language: "en-US".to_string(),
        sid,
    }
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Writes a generation as the installer would and returns its manifest.
pub(crate) fn write_bundle(root: &Path, files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut lines = Vec::new();
    for (relative, bytes) in files {
        let path = root.join(relative);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
        lines.push((relative, format!("{}  {relative}\n", digest(bytes))));
    }
    lines.sort();
    let manifest: String = lines.into_iter().map(|(_, line)| line).collect();
    fs::write(root.join(".manifest"), &manifest).unwrap();
    fs::write(root.join("NOTICE.txt"), NOTICE).unwrap();
    manifest.into_bytes()
}

pub(crate) fn spec(manifest: &[u8], speakers: Vec<KokoroSpeaker>) -> KokoroBundle {
    KokoroBundle {
        archive: VoiceSpec {
            id: KOKORO_ID.to_string(),
            name: "Kokoro fixture".to_string(),
            language: "en-US".to_string(),
            size: 1,
            archive_hash: digest(b"fixture archive"),
            manifest_hash: digest(manifest),
            archive_root: "fixture".to_string(),
            url: "https://example.invalid/fixture".to_string(),
            license: "Fixture licence".to_string(),
            license_url: "https://example.invalid/licence".to_string(),
            notice: NOTICE.to_vec(),
            limits: Limits::KOKORO,
        },
        model: "model.onnx".to_string(),
        voices: "voices.bin".to_string(),
        tokens: "tokens.txt".to_string(),
        data_dir: "phonemes".to_string(),
        speakers,
    }
}

/// Publishes a verified generation under a models root, like the installer.
pub(crate) fn install(
    models: &Path,
    generation: &str,
    speakers: Vec<KokoroSpeaker>,
) -> KokoroBundle {
    let base = models.join(KOKORO_ID);
    let manifest = write_bundle(&base.join(generation), FILES);
    fs::write(base.join("current"), generation).unwrap();
    spec(&manifest, speakers)
}

/// One sentence rendered by a [`ScriptedRuntime`].
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Rendered {
    pub(crate) text: String,
    pub(crate) sid: i32,
    pub(crate) speed: f32,
}

/// Stands in for the native runtime and records what it was asked to render.
pub(crate) struct ScriptedRuntime(Arc<Mutex<Vec<Rendered>>>);

impl Runtime for ScriptedRuntime {
    fn speakers(&self) -> i32 {
        8
    }

    fn render(
        &self,
        text: &str,
        config: &GenerationConfig,
        _cancel: &CancelToken,
    ) -> Option<(i32, Vec<f32>)> {
        self.0.lock().unwrap().push(Rendered {
            text: text.to_string(),
            sid: config.sid,
            speed: config.speed,
        });
        Some((24_000, vec![0.0; 240]))
    }
}

/// An opener for scripted runtimes sharing one record of rendered sentences.
pub(crate) fn scripted() -> (Opener, Arc<Mutex<Vec<Rendered>>>) {
    let rendered = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&rendered);
    let open: Opener =
        Arc::new(move |_| Some(Box::new(ScriptedRuntime(Arc::clone(&log))) as Box<dyn Runtime>));
    (open, rendered)
}
