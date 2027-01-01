//! End-to-end alpha checks that need the network or a real speech runtime.
//!
//! Run explicitly:
//! `cargo test --features neural-tts --test alpha_voice_e2e -- --ignored --nocapture`
//!
//! Everything happens under a temporary directory; no application data is read.

#![cfg(feature = "neural-tts")]
#![allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]

use std::path::Path;

use tale_lib::tts::piper::PiperEngine;
use tale_lib::tts::{CancelToken, SynthesisRequest, TtsEngine};
use tale_lib::voices::{DEFAULT_VOICE_ID, VoiceInstaller, verify_installed};

#[test]
#[ignore = "downloads the pinned voice archive over the network"]
fn installs_the_pinned_voice_and_speaks_with_it() {
    let home = tempfile::tempdir().expect("temp root");
    let root = home.path().join("models");
    let installer = VoiceInstaller::new(root.clone());
    let before = installer.catalog();
    assert!(
        before
            .iter()
            .any(|voice| voice.id == DEFAULT_VOICE_ID && !voice.installed)
    );

    installer
        .install(DEFAULT_VOICE_ID, |progress| {
            if progress.received == progress.total || progress.phase != "downloading" {
                println!(
                    "{} {}/{}",
                    progress.phase, progress.received, progress.total
                );
            }
        })
        .expect("install the pinned voice");

    let after = installer.catalog();
    assert!(
        after
            .iter()
            .any(|voice| voice.id == DEFAULT_VOICE_ID && voice.installed)
    );
    let directory = verify_installed(&root, DEFAULT_VOICE_ID).expect("verified install");
    assert!(directory.join(format!("{DEFAULT_VOICE_ID}.onnx")).is_file());
    assert!(directory.join("espeak-ng-data").is_dir());

    let engine = PiperEngine::new(Path::new(&root));
    assert!(engine.capabilities().synthesize_to_buffer.is_supported());
    let buffer = engine
        .synthesize(
            &SynthesisRequest {
                text: "Tale is reading this sentence aloud.".into(),
                voice: DEFAULT_VOICE_ID.into(),
                rate: 1.0,
            },
            &CancelToken::new(),
        )
        .expect("synthesize with the installed voice");
    assert!(buffer.sample_rate > 0);
    assert!(buffer.samples.iter().any(|sample| sample.abs() > 0.01));
    println!(
        "speech: {} bytes at {} Hz",
        buffer.samples.len(),
        buffer.sample_rate
    );
}
