//! Changed Kokoro files never reach the native open.
use super::fixture::{FILES, install, scripted, speaker, spec, write_bundle};
use super::*;
use crate::tts::local::Opener;
use crate::tts::{CancelToken, SynthesisRequest, TtsEngine};
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// A provider whose verified bundle never opens, and how often it was asked to.
fn refusing(models: &Path) -> (KokoroProvider, Arc<AtomicUsize>) {
    let bundle = install(models, "voice-one", vec![speaker("a", 0)]);
    let opens = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&opens);
    let open: Opener = Arc::new(move |_| {
        count.fetch_add(1, Ordering::SeqCst);
        None
    });
    let provider = KokoroProvider::with_opener(models, Some(bundle), open);
    assert!(provider.capabilities().synthesize_to_buffer.is_supported());
    (provider, opens)
}

fn say(provider: &KokoroProvider) -> Result<(), AppError> {
    let request = SynthesisRequest {
        text: "Hi.".into(),
        voice: "kokoro:a".into(),
        rate: 1.0,
    };
    provider.synthesize(&request, &CancelToken::new()).map(drop)
}

fn flip(path: PathBuf) {
    let mut bytes = fs::read(&path).unwrap();
    bytes[0] ^= 1;
    fs::write(path, bytes).unwrap();
}

/// Moves `path` outside the bundle and links it back: identical bytes, linked.
fn relink(path: PathBuf, outside: &Path) {
    let target = outside.join("moved");
    fs::rename(&path, &target).unwrap();
    symlink(target, path).unwrap();
}

#[test]
fn every_mutation_after_verification_stops_before_the_native_seam() {
    type Mutation = fn(&Path, &Path);
    let cases: &[(&str, Mutation)] = &[
        ("same-length model", |r, _| flip(r.join("model.onnx"))),
        ("same-length voices", |r, _| flip(r.join("voices.bin"))),
        ("same-length tokens", |r, _| flip(r.join("tokens.txt"))),
        ("same-length data", |r, _| flip(r.join("phonemes/en_dict"))),
        ("same-length notice", |r, _| flip(r.join("NOTICE.txt"))),
        ("manifest", |r, _| flip(r.join(".manifest"))),
        ("added file", |r, _| fs::write(r.join("x"), b"x").unwrap()),
        ("added nested NOTICE", |r, _| {
            fs::write(r.join("phonemes/NOTICE.txt"), b"x").unwrap();
        }),
        ("added nested manifest", |r, _| {
            fs::write(r.join("phonemes/.manifest"), b"x").unwrap();
        }),
        ("removed model", |r, _| {
            fs::remove_file(r.join("model.onnx")).unwrap();
        }),
        ("removed notice", |r, _| {
            fs::remove_file(r.join("NOTICE.txt")).unwrap();
        }),
        ("removed manifest", |r, _| {
            fs::remove_file(r.join(".manifest")).unwrap();
        }),
        ("removed data", |r, _| {
            fs::remove_file(r.join("phonemes/en_dict")).unwrap();
        }),
        ("linked model", |r, o| relink(r.join("model.onnx"), o)),
        ("linked notice", |r, o| relink(r.join("NOTICE.txt"), o)),
        ("linked manifest", |r, o| relink(r.join(".manifest"), o)),
        ("linked data dir", |r, o| relink(r.join("phonemes"), o)),
        ("linked root", |r, o| relink(r.to_path_buf(), o)),
        ("added dir link", |r, o| {
            symlink(o, r.join("extra")).unwrap();
        }),
        ("fifo", |r, _| {
            assert!(
                std::process::Command::new("mkfifo")
                    .arg(r.join("p"))
                    .status()
                    .unwrap()
                    .success()
            );
        }),
    ];
    let mut passed_through = Vec::new();
    for (name, mutate) in cases {
        let scratch = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let (provider, opens) = refusing(scratch.path());
        mutate(&scratch.path().join("kokoro/voice-one"), outside.path());
        if say(&provider).is_ok() || opens.load(Ordering::SeqCst) > 0 {
            passed_through.push(*name);
        }
    }
    assert!(passed_through.is_empty(), "{passed_through:?}");
}

#[test]
fn limits_empty_data_and_traversal_are_rejected() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("gen");
    let pin = spec(&write_bundle(&root, FILES), vec![speaker("a", 0)]);
    let total: u64 = FILES.iter().map(|f| f.1.len() as u64).sum();
    let mut limited = pin.clone();
    limited.archive.limits.expanded = total;
    assert!(verify_bundle(&root, &limited).is_ok());
    limited.archive.limits.expanded = total - 1;
    assert!(verify_bundle(&root, &limited).is_err());
    let mut limited = pin.clone();
    limited.archive.limits.entries = 3;
    assert!(verify_bundle(&root, &limited).is_err());
    let mut limited = pin.clone();
    limited.archive.limits.manifest = 10;
    assert!(verify_bundle(&root, &limited).is_err());
    for bad in [
        "../model.onnx",
        "/etc/passwd",
        "a/../model.onnx",
        "a\\b",
        "",
        "NOTICE.txt",
        ".manifest",
    ] {
        let mut traversal = pin.clone();
        traversal.model = bad.into();
        let error = verify_bundle(&root, &traversal).err();
        assert!(error.is_some(), "{bad}");
    }
    let empty = scratch.path().join("empty");
    let files: Vec<(&str, &[u8])> = FILES[..3].to_vec();
    let pin = spec(&write_bundle(&empty, &files), vec![speaker("a", 0)]);
    fs::create_dir(empty.join("phonemes")).unwrap();
    assert!(verify_bundle(&empty, &pin).is_err());
}

#[test]
fn a_failed_open_rechecks_on_every_retry_through_the_provider() {
    let models = tempfile::tempdir().unwrap();
    let (provider, opens) = refusing(models.path());
    assert!(say(&provider).is_err());
    assert_eq!(
        opens.load(Ordering::SeqCst),
        1,
        "the valid bundle is opened"
    );
    flip(models.path().join("kokoro/voice-one/model.onnx"));
    assert!(say(&provider).is_err());
    assert_eq!(opens.load(Ordering::SeqCst), 1);
}

#[test]
fn a_marker_changed_after_verification_never_opens_unverified_bytes() {
    let models = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let bundle = install(models.path(), "voice-one", vec![speaker("a", 0)]);
    let base = models.path().join("kokoro");
    write_bundle(&base.join("voice-two"), FILES);
    flip(base.join("voice-two/model.onnx"));
    let opened = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&opened);
    let inner = scripted().0;
    let open: Opener = Arc::new(move |config| {
        log.lock()
            .unwrap()
            .push(config.model.kokoro.model.clone().unwrap());
        inner(config)
    });
    let provider = KokoroProvider::with_opener(models.path(), Some(bundle), open);
    let request = SynthesisRequest {
        text: "Hi.".into(),
        voice: "kokoro:a".into(),
        rate: 1.0,
    };
    assert!(provider.capabilities().synthesize_to_buffer.is_supported());
    for marker in [
        "voice-two",
        "voice-../voice-one",
        "../voice-one",
        "voice-",
        "voice-one\n",
        "voice-gone",
    ] {
        fs::write(base.join("current"), marker).unwrap();
        assert!(
            provider.synthesize(&request, &CancelToken::new()).is_err(),
            "{marker}"
        );
    }
    fs::write(base.join("current"), "voice-one").unwrap();
    relink(base.join("current"), outside.path());
    assert!(provider.synthesize(&request, &CancelToken::new()).is_err());
    fs::remove_file(base.join("current")).unwrap();
    fs::write(base.join("current"), "voice-one").unwrap();
    let moved = tempfile::tempdir().unwrap();
    relink(base, moved.path());
    assert!(provider.synthesize(&request, &CancelToken::new()).is_err());
    assert!(
        opened.lock().unwrap().is_empty(),
        "{:?}",
        opened.lock().unwrap()
    );
}
