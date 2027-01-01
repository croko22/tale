use super::kokoro::{KOKORO_ID, KokoroBundle};
use super::piper::VOICES;
use super::*;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Write};

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn fixture(entries: &[(&str, &[u8], u8)]) -> Vec<u8> {
    let encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
    let mut tar = tar::Builder::new(encoder);
    for (path, bytes, kind) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::new(*kind));
        header.set_mode(0o600);
        header.set_size(bytes.len() as u64);
        // Raw names allow deliberately invalid paths through the real extractor.
        let raw = if path.starts_with('/') {
            (*path).to_owned()
        } else {
            format!("vits-piper-en_US-ljspeech-medium/{path}")
        };
        header.as_mut_bytes()[..raw.len()].copy_from_slice(raw.as_bytes());
        if *kind == b'1' || *kind == b'2' {
            header.set_link_name("tokens.txt").unwrap();
        }
        header.set_cksum();
        tar.append(&header, *bytes).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap()
}

fn installer(root: &Path, entries: &[(&str, &[u8], u8)]) -> VoiceInstaller {
    let archive = fixture(entries);
    let mut lines: Vec<_> = entries
        .iter()
        .filter(|e| e.2 == b'0')
        .map(|e| (e.0, format!("{}  {}\n", digest(e.1), e.0)))
        .collect();
    lines.sort_by_key(|e| e.0);
    let manifest: String = lines.into_iter().map(|e| e.1).collect();
    let mut installer = VoiceInstaller::new(root.to_path_buf());
    {
        let spec = &mut installer.entries[0].archive;
        spec.size = u32::try_from(archive.len()).unwrap();
        spec.archive_hash = digest(&archive);
        spec.manifest_hash = digest(manifest.as_bytes());
    }
    installer.download = Box::new(move |_, _, _| Ok(Box::new(Cursor::new(archive.clone()))));
    installer
}

const FILES: &[(&str, &[u8], u8)] = &[
    (
        "en_US-ljspeech-medium.onnx",
        b"test bytes, never passed to the runtime",
        b'0',
    ),
    ("tokens.txt", b"tokens", b'0'),
    ("espeak-ng-data/en_dict", b"dictionary", b'0'),
    ("MODEL_CARD", b"public domain fixture", b'0'),
];

#[test]
fn installs_verified_voice_with_progress_and_lists_it_offline() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    let phases = Mutex::new(Vec::new());
    installer
        .install(DEFAULT_VOICE_ID, |p| phases.lock().unwrap().push(p))
        .unwrap();
    let events = phases.into_inner().unwrap();
    assert_eq!(events.first().unwrap().phase, "downloading");
    assert_eq!(events.last().unwrap().phase, "ready");
    assert_eq!(
        events.last().unwrap().received,
        installer.entries[0].archive.size
    );
    assert!(events.iter().all(|p| p.voice_id == DEFAULT_VOICE_ID
        && p.total == installer.entries[0].archive.size
        && p.received <= p.total));
    installer.download = Box::new(|_, _, _| panic!("offline validation must not download"));
    assert!(installer.catalog()[0].installed);
}

fn snapshot(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn visit(root: &Path, directory: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(directory).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                visit(root, &path, files);
            } else {
                files.insert(
                    path.strip_prefix(root).unwrap().to_path_buf(),
                    fs::read(path).unwrap(),
                );
            }
        }
    }
    let mut files = BTreeMap::new();
    visit(root, root, &mut files);
    files
}

fn replace_download(installer: &mut VoiceInstaller, archive: Vec<u8>, pin_archive: bool) {
    if pin_archive {
        installer.entries[0].archive.size = archive.len().try_into().unwrap();
        installer.entries[0].archive.archive_hash = digest(&archive);
    }
    installer.download = Box::new(move |_, _, _| Ok(Box::new(Cursor::new(archive.clone()))));
}

#[test]
fn rejects_checksum_mismatch_without_replacing_a_working_install() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    let before = snapshot(root.path());
    let mut bytes = fixture(FILES);
    bytes[20] ^= 1;
    replace_download(&mut installer, bytes, false);
    let phases = Mutex::new(Vec::new());
    let error = installer
        .install(DEFAULT_VOICE_ID, |p| phases.lock().unwrap().push(p.phase))
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "tts error: Voice checksum mismatch; retry Install voice."
    );
    assert!(
        !phases
            .into_inner()
            .unwrap()
            .iter()
            .any(|phase| phase == "installing" || phase == "ready")
    );
    assert_eq!(snapshot(root.path()), before);
    assert!(installer.catalog()[0].installed);
}

#[test]
fn cancels_each_phase_preserves_working_files_and_retries_on_same_instance() {
    for phase in ["downloading", "verifying", "installing"] {
        let root = tempfile::Builder::new()
            .prefix("tale-voices-")
            .tempdir()
            .unwrap();
        let installer = installer(root.path(), FILES);
        installer.cancel(); // idle cancellation must not poison the first job.
        installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
        let before = snapshot(root.path());
        let phases = Mutex::new(Vec::new());
        let error = installer
            .install(DEFAULT_VOICE_ID, |p| {
                if p.phase == phase && (phase != "downloading" || p.received > 0) {
                    installer.cancel();
                }
                phases.lock().unwrap().push(p.phase);
            })
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "tts error: Voice installation cancelled; retry Install voice when ready."
        );
        let phases = phases.into_inner().unwrap();
        assert_eq!(phases.last().unwrap(), "cancelled");
        assert!(!phases.iter().any(|phase| phase == "ready"));
        assert_eq!(snapshot(root.path()), before);
        assert!(installer.catalog()[0].installed);
        installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
        assert!(installer.catalog()[0].installed);
        assert!(
            !fs::read_dir(root.path().join(DEFAULT_VOICE_ID))
                .unwrap()
                .any(|entry| entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".job-"))
        );
    }
}

#[test]
fn rejects_untrusted_ids_and_overlapping_jobs() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let installer = installer(root.path(), FILES);
    for id in [
        "../voice",
        "https://127.0.0.1/voice",
        "en_US-lessac-medium",
        "",
    ] {
        let error = installer
            .install(id, |_| panic!("rejected ids cannot emit progress"))
            .unwrap_err();
        assert!(matches!(error, AppError::Validation(_)));
        assert!(snapshot(root.path()).is_empty());
    }
    installer
        .install(DEFAULT_VOICE_ID, |p| {
            if p.phase == "downloading" {
                let error = installer
                    .install(DEFAULT_VOICE_ID, |_| panic!("overlap must not run"))
                    .unwrap_err();
                assert_eq!(
                    error.to_string(),
                    "tts error: A voice installation is already running."
                );
            }
        })
        .unwrap();
    assert!(installer.catalog()[0].installed);
}

#[test]
fn rejects_traversal_absolute_links_duplicates_oversize_and_entry_flood() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    let before = snapshot(root.path());
    let absolute = root.path().join("escape").to_string_lossy().into_owned();
    let cases: Vec<Vec<(&str, &[u8], u8)>> = vec![
        vec![("../escape", b"bad", b'0')],
        vec![(absolute.as_str(), b"bad", b'0')],
        vec![("link", b"", b'2')],
        vec![("link", b"", b'1')],
        vec![("same", b"a", b'0'), ("same", b"b", b'0')],
    ];
    for entries in cases {
        replace_download(&mut installer, fixture(&entries), true);
        let error = installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap_err();
        assert!(matches!(error, AppError::Tts(_)), "{error}");
        assert_eq!(snapshot(root.path()), before);
        assert!(installer.catalog()[0].installed);
    }
    let names: Vec<_> = (0..1025).map(|index| format!("dir-{index}")).collect();
    let entries: Vec<(&str, &[u8], u8)> = names
        .iter()
        .map(|name| (name.as_str(), b"".as_slice(), b'5'))
        .collect();
    replace_download(&mut installer, fixture(&entries), true);
    assert!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string()
            .contains("Too many")
    );
    assert_eq!(snapshot(root.path()), before);

    let mut raw = Vec::new();
    bzip2::read::BzDecoder::new(Cursor::new(fixture(FILES)))
        .read_to_end(&mut raw)
        .unwrap();
    let header = tar::Header::from_byte_slice(&raw[..512]).clone();
    let mut header = header;
    header.set_size(128 * 1024 * 1024 + 1);
    header.set_cksum();
    raw[..512].copy_from_slice(header.as_bytes());
    let mut encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
    encoder.write_all(&raw).unwrap();
    replace_download(&mut installer, encoder.finish().unwrap(), true);
    assert!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string()
            .contains("size limit")
    );
    assert_eq!(snapshot(root.path()), before);
}

#[test]
fn detects_damaged_model_manifest_notices_and_unexpected_files_offline() {
    for damaged in [
        "en_US-ljspeech-medium.onnx",
        "tokens.txt",
        "espeak-ng-data/en_dict",
        ".manifest",
        "NOTICE.txt",
        "extra.onnx",
    ] {
        let root = tempfile::Builder::new()
            .prefix("tale-voices-")
            .tempdir()
            .unwrap();
        let mut installer = installer(root.path(), FILES);
        installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
        let name = fs::read_to_string(root.path().join(DEFAULT_VOICE_ID).join("current")).unwrap();
        let directory = root.path().join(DEFAULT_VOICE_ID).join(name);
        fs::write(directory.join(damaged), b"corruption").unwrap();
        installer.download = Box::new(|_, _, _| panic!("damage detection must remain offline"));
        assert!(!installer.catalog()[0].installed, "{damaged}");
        assert!(verify_installed(root.path(), DEFAULT_VOICE_ID).is_err()); // Tiny fixtures are never real trusted models.
    }
}

#[test]
fn network_truncation_oversize_and_manifest_failures_allow_retry_and_preserve_install() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    let before = snapshot(root.path());
    installer.download = Box::new(|_, _, _| Err(failure("Connection timed out; Retry.")));
    assert_eq!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string(),
        "tts error: Connection timed out; Retry."
    );
    assert_eq!(snapshot(root.path()), before);
    let bytes = fixture(FILES);
    replace_download(&mut installer, bytes[..bytes.len() - 1].to_vec(), false);
    assert!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string()
            .contains("checksum")
    );
    assert_eq!(snapshot(root.path()), before);
    let mut oversized = bytes.clone();
    oversized.push(0);
    replace_download(&mut installer, oversized, false);
    assert!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string()
            .contains("pinned size")
    );
    assert_eq!(snapshot(root.path()), before);
    let mut changed = FILES.to_vec();
    changed[0].1 = b"different model bytes, never a real model";
    replace_download(&mut installer, fixture(&changed), true);
    assert!(
        installer
            .install(DEFAULT_VOICE_ID, |_| {})
            .unwrap_err()
            .to_string()
            .contains("manifest checksum")
    );
    assert_eq!(snapshot(root.path()), before);
    replace_download(&mut installer, bytes, true);
    installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    assert!(installer.catalog()[0].installed);
}

#[test]
fn independent_installers_on_the_same_root_cannot_overlap() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let first = installer(root.path(), FILES);
    let second = installer(root.path(), FILES);
    first
        .install(DEFAULT_VOICE_ID, |p| {
            if p.phase == "downloading" {
                assert_eq!(
                    second
                        .install(DEFAULT_VOICE_ID, |_| panic!("overlap must not start"))
                        .unwrap_err()
                        .to_string(),
                    "tts error: A voice installation is already running."
                );
            }
        })
        .unwrap();
    second.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    assert!(second.catalog()[0].installed);
}

#[cfg(unix)]
#[test]
fn rejects_installed_symlinks_and_a_dangling_installer_lock() {
    use std::os::unix::fs::symlink;
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let installer = installer(root.path(), FILES);
    let base = root.path().join(DEFAULT_VOICE_ID);
    fs::create_dir(&base).unwrap();
    let target = root.path().join("not-created");
    symlink(&target, base.join("install.lock")).unwrap();
    let error = installer
        .install(DEFAULT_VOICE_ID, |_| {
            panic!("link must be rejected before download")
        })
        .unwrap_err();
    assert!(error.to_string().contains("not a link"));
    assert!(!target.exists());
    // Separate fixture: never remove an existing lock to test another scenario.
    let other = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let other_installer = super::tests::installer(other.path(), FILES);
    other_installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    let base = other.path().join(DEFAULT_VOICE_ID);
    let name = fs::read_to_string(base.join("current")).unwrap();
    let generation = base.join(name);
    symlink(generation.join("tokens.txt"), generation.join("extra-link")).unwrap();
    assert!(!other_installer.catalog()[0].installed);
}

#[test]
fn caps_the_entire_decompressed_stream_even_after_the_tar_end_marker() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    let mut raw = Vec::new();
    bzip2::read::BzDecoder::new(Cursor::new(fixture(FILES)))
        .read_to_end(&mut raw)
        .unwrap();
    let mut encoder = bzip2::write::BzEncoder::new(Vec::new(), bzip2::Compression::fast());
    encoder.write_all(&raw).unwrap();
    let padding = vec![0; 64 * 1024];
    for _ in 0..2049 {
        encoder.write_all(&padding).unwrap();
    }
    replace_download(&mut installer, encoder.finish().unwrap(), true);
    let error = installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap_err();
    assert!(error.to_string().contains("decompressed"), "{error}");
    assert!(!installer.catalog()[0].installed);
    assert!(!root.path().join(DEFAULT_VOICE_ID).join("current").exists());
}

#[test]
fn rejects_hidden_tar_metadata_entries_rather_than_skipping_the_entry_budget() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut installer = installer(root.path(), FILES);
    // Without raw iteration, TAR consumes this GNU long-name record internally,
    // so neither the entry-type check nor the entry-count budget sees it.
    let mut entries = vec![(
        "metadata",
        b"vits-piper-en_US-ljspeech-medium/en_US-ljspeech-medium.onnx\0".as_slice(),
        b'L',
    )];
    entries.extend_from_slice(FILES);
    replace_download(&mut installer, fixture(&entries), true);
    let error = installer.install(DEFAULT_VOICE_ID, |_| {}).unwrap_err();
    assert!(error.to_string().contains("special entries"), "{error}");
    assert!(!installer.catalog()[0].installed);
    assert!(!root.path().join(DEFAULT_VOICE_ID).join("current").exists());
}

#[test]
fn installs_and_verifies_two_voices_independently() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let mut store = installer(root.path(), FILES);
    store.entries.truncate(1);
    let mut second = store.entries[0].archive.clone();
    second.id = "es_ES-test-medium".to_string();
    second.name = "Test Spanish".to_string();
    second.language = "es-ES".to_string();
    store.entries.push(CatalogEntry {
        provider: "piper",
        archive: second,
        speakers: Vec::new(),
        refusal: None,
    });
    store.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
    store.install("es_ES-test-medium", |_| {}).unwrap();
    let installed: Vec<_> = store
        .catalog()
        .into_iter()
        .map(|voice| (voice.id, voice.installed))
        .collect();
    assert_eq!(
        installed,
        [
            (DEFAULT_VOICE_ID.to_string(), true),
            ("es_ES-test-medium".to_string(), true),
        ]
    );

    let marker =
        std::fs::read_to_string(root.path().join("es_ES-test-medium").join("current")).unwrap();
    let damaged = root
        .path()
        .join("es_ES-test-medium")
        .join(marker)
        .join("tokens.txt");
    std::fs::write(damaged, b"tampered").unwrap();
    let installed: Vec<_> = store
        .catalog()
        .into_iter()
        .map(|voice| (voice.id, voice.installed))
        .collect();
    assert_eq!(
        installed,
        [
            (DEFAULT_VOICE_ID.to_string(), true),
            ("es_ES-test-medium".to_string(), false),
        ]
    );
}

#[test]
fn rejects_a_catalog_voice_that_is_not_pinned() {
    let root = tempfile::Builder::new()
        .prefix("tale-voices-")
        .tempdir()
        .unwrap();
    let store = installer(root.path(), FILES);
    let error = store.install("xx_YY-missing-low", |_| {}).unwrap_err();
    assert!(error.to_string().contains("Unknown voice"), "{error}");
}

/// Offers `bundle`, or nothing, in place of the shipped Kokoro entry.
fn offer_kokoro(store: &mut VoiceInstaller, bundle: Option<&KokoroBundle>) {
    store.entries.retain(|entry| entry.provider != KOKORO_ID);
    store.entries.extend(bundle.map(kokoro::entry));
}

#[test]
fn an_unpinned_kokoro_bundle_is_neither_offered_nor_installed() {
    let scratch = tempfile::tempdir().unwrap();
    let root = scratch.path().join("models");
    let mut store = VoiceInstaller::new(root.clone());
    offer_kokoro(&mut store, None);
    store.download = Box::new(|_, _, _| panic!("an unpinned bundle must never be downloaded"));
    let error = store
        .install(KOKORO_ID, |_| panic!("a refused install emits no progress"))
        .unwrap_err();
    assert!(matches!(&error, AppError::Validation(_)), "{error}");
    assert!(verify_installed(&root, KOKORO_ID).is_err());
    assert!(!root.exists());
    // The Piper catalog is unchanged and offers no phantom Kokoro download.
    assert_eq!(
        store
            .catalog()
            .into_iter()
            .map(|v| v.id)
            .collect::<Vec<_>>(),
        VOICES.iter().map(|v| v.id).collect::<Vec<_>>()
    );
}

const KOKORO_FILES: &[(&str, &[u8], u8)] = &[
    (
        "model.onnx",
        b"inert fixture, never passed to the runtime",
        b'0',
    ),
    ("voices.bin", b"speaker table", b'0'),
    ("tokens.txt", b"tokens", b'0'),
    ("espeak-ng-data/en_dict", b"dictionary", b'0'),
];

/// An installer of an inert Kokoro archive, and the bundle that pins it.
fn kokoro_fixture(root: &Path) -> (VoiceInstaller, KokoroBundle) {
    // The Piper fixture already derives the archive and manifest pins.
    let mut store = installer(root, KOKORO_FILES);
    let mut archive = store.entries[0].archive.clone();
    archive.id = KOKORO_ID.into();
    archive.name = "Kokoro fixture".into();
    archive.license = "Fixture licence".into();
    archive.license_url = "https://example.invalid/licence".into();
    archive.notice = b"Fixture notice".to_vec();
    archive.limits = Limits::KOKORO;
    let bundle = KokoroBundle {
        archive,
        model: "model.onnx".into(),
        voices: "voices.bin".into(),
        tokens: "tokens.txt".into(),
        data_dir: "espeak-ng-data".into(),
        speakers: vec![kokoro::KokoroSpeaker {
            id: "fixture".into(),
            name: "Fixture".into(),
            language: "en-US".into(),
            sid: 0,
        }],
    };
    store.entries = catalog();
    offer_kokoro(&mut store, Some(&bundle));
    (store, bundle)
}

fn kokoro_installer(root: &Path) -> VoiceInstaller {
    kokoro_fixture(root).0
}

#[test]
fn a_pinned_kokoro_bundle_installs_through_the_shared_path_and_lists_its_speakers() {
    let root = tempfile::tempdir().unwrap();
    let store = kokoro_installer(root.path());
    let entry = |store: &VoiceInstaller| store.catalog().pop().unwrap();
    assert!(!entry(&store).installed);
    store.install(KOKORO_ID, |_| {}).unwrap();

    let status = entry(&store);
    assert_eq!(status.id, KOKORO_ID);
    assert!(status.installed);
    assert_eq!(status.license, "Fixture licence");
    let speakers: Vec<_> = status.speakers.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(speakers, ["kokoro:fixture"]);
    let (_, generation) = current_marker(root.path(), KOKORO_ID).unwrap();
    assert_eq!(
        fs::read(generation.join("NOTICE.txt")).unwrap(),
        b"Fixture notice"
    );
    // Piper entries stay single voices that no bundle voice can shadow.
    for voice in store.catalog().iter().filter(|voice| voice.id != KOKORO_ID) {
        assert!(voice.speakers.is_empty());
        assert!(!voice.id.contains(':'), "{}", voice.id);
    }

    fs::write(generation.join("voices.bin"), b"tampered").unwrap();
    assert!(!entry(&store).installed);
}

#[test]
fn removing_either_install_leaves_the_other_one_working() {
    for (removed, kept) in [(KOKORO_ID, DEFAULT_VOICE_ID), (DEFAULT_VOICE_ID, KOKORO_ID)] {
        let root = tempfile::tempdir().unwrap();
        let (_, bundle) = kokoro_fixture(&root.path().join("unused"));
        let mut store = installer(root.path(), FILES);
        offer_kokoro(&mut store, Some(&bundle));
        store.install(DEFAULT_VOICE_ID, |_| {}).unwrap();
        store.download = kokoro_installer(root.path()).download;
        store.install(KOKORO_ID, |_| {}).unwrap();
        let installed = |id: &str| store.catalog().iter().any(|v| v.id == id && v.installed);
        assert!(installed(removed) && installed(kept));
        fs::remove_dir_all(root.path().join(removed)).unwrap();
        assert!(!installed(removed));
        assert!(installed(kept));
    }
}

#[test]
fn a_kokoro_pin_without_licence_or_notice_is_refused_before_download() {
    let strip: [fn(&mut VoiceSpec); 3] = [
        |spec| spec.license.clear(),
        |spec| spec.license_url.clear(),
        |spec| spec.notice.clear(),
    ];
    for remove in strip {
        let root = tempfile::tempdir().unwrap();
        let (mut store, mut bundle) = kokoro_fixture(root.path());
        store.download = Box::new(|_, _, _| panic!("an unlicensed bundle must not download"));
        remove(&mut bundle.archive);
        offer_kokoro(&mut store, Some(&bundle));
        let error = store.install(KOKORO_ID, |_| {}).unwrap_err();
        assert!(error.to_string().contains("licence"), "{error}");
        assert!(snapshot(root.path()).is_empty());
    }
}

#[test]
fn the_shipped_kokoro_pin_is_complete_and_offered_with_all_speakers() {
    kokoro::pinned().unwrap().validate().unwrap();
    let root = tempfile::tempdir().unwrap();
    let offer = VoiceInstaller::new(root.path().to_path_buf())
        .catalog()
        .pop()
        .unwrap();
    assert_eq!(offer.id, KOKORO_ID);
    assert!(!offer.installed);
    assert!(offer.license.contains("Apache-2.0") && offer.license.contains("GPL-3.0-or-later"));
    let speakers: Vec<_> = offer.speakers.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(speakers.len(), 11);
    assert_eq!(
        (speakers[0], speakers[10]),
        ("kokoro:af", "kokoro:bm_lewis")
    );
}

#[test]
fn every_catalog_entry_names_the_engine_that_speaks_it() {
    let root = tempfile::tempdir().unwrap();
    let owners: Vec<_> = kokoro_installer(root.path())
        .catalog()
        .into_iter()
        .map(|voice| (voice.id, voice.provider))
        .collect();
    assert!(owners.len() > 1);
    for (id, provider) in owners {
        assert_eq!(provider, if id == KOKORO_ID { "kokoro" } else { "piper" });
    }
}

#[test]
#[ignore = "downloads every pinned archive over the network; run with --ignored"]
fn every_catalog_voice_installs_from_its_pinned_archive() {
    let root = tempfile::Builder::new()
        .prefix("tale-catalog-")
        .tempdir()
        .unwrap();
    let installer = VoiceInstaller::new(root.path().to_path_buf());
    for voice in VOICES {
        installer
            .install(voice.id, |_| {})
            .unwrap_or_else(|error| panic!("{}: {error}", voice.id));
        assert!(
            verify_installed(root.path(), voice.id).is_ok(),
            "{}",
            voice.id
        );
    }
}

/// Installs over the real transport. Set `TALE_KOKORO_MODELS` to keep the
/// result as a models root for the ignored native playback tests.
#[test]
#[ignore = "downloads the 320 MB Kokoro bundle over the network; run with --ignored"]
fn the_kokoro_bundle_installs_from_its_pinned_archive() {
    let scratch = tempfile::tempdir().unwrap();
    let root = std::env::var_os("TALE_KOKORO_MODELS")
        .map_or_else(|| scratch.path().to_path_buf(), PathBuf::from);
    let installer = VoiceInstaller::new(root);
    installer.install(KOKORO_ID, |_| {}).unwrap();
    assert!(installer.catalog().pop().unwrap().installed);
}
