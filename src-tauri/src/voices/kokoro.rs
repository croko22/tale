//! The single pinned slot for a Kokoro bundle: one archive, many speakers.
//!
//! The archive itself is an ordinary [`VoiceSpec`], so download, extraction,
//! manifest and notice handling are the same code Piper voices use. This module
//! only adds what one ONNX model with a speaker table needs on top.

use std::collections::BTreeSet;
use std::path::{Component, Path};

use super::{CatalogEntry, Limits, SpeakerStatus, VoiceSpec};
use crate::error::AppError;

/// Install id and directory of the Kokoro bundle, and its provider id.
pub const KOKORO_ID: &str = "kokoro";

/// Why Kokoro is disabled in a build whose [`pinned`] slot is empty.
pub const UNPINNED: &str =
    "Kokoro is not available yet: this build has no verified model to install.";

/// Highest native speaker id accepted from a bundle.
pub(crate) const MAX_SPEAKER_ID: i32 = 1023;
/// Upper bound on distinct speakers before a bundle is rejected.
const MAX_SPEAKERS: usize = 1024;

/// One speaker of the bundle's voice table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KokoroSpeaker {
    /// Upstream speaker name; see [`KokoroSpeaker::voice_id`] for the public id.
    pub id: String,
    /// Name shown to the user.
    pub name: String,
    /// BCP 47 language tag, such as `en-US`.
    pub language: String,
    /// Native speaker id in the model's voice table.
    pub sid: i32,
}

impl KokoroSpeaker {
    /// The voice id used over IPC and in stored settings.
    ///
    /// The provider prefix keeps it distinct from every Piper catalog id, none
    /// of which contains a colon.
    #[must_use]
    pub fn voice_id(&self) -> String {
        format!("{KOKORO_ID}:{}", self.id)
    }
}

/// Pinned identity and layout of one Kokoro bundle.
#[derive(Debug, Clone)]
pub struct KokoroBundle {
    /// Archive identity, manifest hash, licence and notice.
    pub archive: VoiceSpec,
    /// Bundle-relative model file name.
    pub model: String,
    /// Bundle-relative speaker-embedding table name.
    pub voices: String,
    /// Bundle-relative token table name.
    pub tokens: String,
    /// Bundle-relative directory holding phoneme data.
    pub data_dir: String,
    /// Speaker whitelist with the native id of each speaker.
    pub speakers: Vec<KokoroSpeaker>,
}

/// Speakers of the pinned model in native id order, as recorded in its own
/// ONNX metadata (`speaker2id`).
const SPEAKERS: [(&str, &str, &str); 11] = [
    ("af", "Default", "en-US"),
    ("af_bella", "Bella", "en-US"),
    ("af_nicole", "Nicole", "en-US"),
    ("af_sarah", "Sarah", "en-US"),
    ("af_sky", "Sky", "en-US"),
    ("am_adam", "Adam", "en-US"),
    ("am_michael", "Michael", "en-US"),
    ("bf_emma", "Emma", "en-GB"),
    ("bf_isabella", "Isabella", "en-GB"),
    ("bm_george", "George", "en-GB"),
    ("bm_lewis", "Lewis", "en-GB"),
];

/// The Kokoro bundle this build trusts, if any.
///
/// Every fact was read from the verified archive; see
/// `docs/voice-provenance.md` for the evidence.
#[must_use]
pub fn pinned() -> Option<KokoroBundle> {
    Some(KokoroBundle {
        archive: VoiceSpec {
            id: KOKORO_ID.into(),
            name: "Kokoro (English, 11 voices)".into(),
            language: "en".into(),
            size: 319_625_534,
            archive_hash: "912804855a04745fa77a30be545b3f9a5d15c4d66db00b88cbcd4921df605ac7".into(),
            manifest_hash: "fd6ca8229f94cdaf97822b4c3ae4829e99e50e2caa25e65e98c9eb72b595e026".into(),
            archive_root: "kokoro-en-v0_19".into(),
            url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-en-v0_19.tar.bz2".into(),
            license: "Apache-2.0 model and voices; eSpeak-ng data: GPL-3.0-or-later".into(),
            license_url: "https://huggingface.co/hexgrad/kLegacy".into(),
            notice: include_bytes!("NOTICE-kokoro.txt").to_vec(),
            limits: Limits::KOKORO,
        },
        model: "model.onnx".into(),
        voices: "voices.bin".into(),
        tokens: "tokens.txt".into(),
        data_dir: "espeak-ng-data".into(),
        speakers: (0..)
            .zip(SPEAKERS)
            .map(|(sid, (id, name, language))| KokoroSpeaker {
                id: id.into(),
                name: name.into(),
                language: language.into(),
                sid,
            })
            .collect(),
    })
}

/// The catalog entry that installs `bundle`.
pub(super) fn entry(bundle: &KokoroBundle) -> CatalogEntry {
    CatalogEntry {
        provider: KOKORO_ID,
        archive: bundle.archive.clone(),
        speakers: bundle
            .speakers
            .iter()
            .map(|speaker| SpeakerStatus {
                id: speaker.voice_id(),
                name: speaker.name.clone(),
                language: speaker.language.clone(),
            })
            .collect(),
        refusal: bundle.check().err(),
    }
}

impl KokoroBundle {
    /// Rejects an entry that is incomplete, unlicensed, or unsafe to load.
    ///
    /// # Errors
    /// Returns [`AppError::Validation`] naming the first invalid pin.
    pub fn validate(&self) -> Result<(), AppError> {
        self.check()
            .map_err(|reason| AppError::Validation(reason.into()))
    }

    /// The first invalid pin, if any.
    fn check(&self) -> Result<(), &'static str> {
        let archive = &self.archive;
        if archive.id != KOKORO_ID {
            return Err("The Kokoro bundle id must be “kokoro”.");
        }
        if !is_sha256(&archive.archive_hash) || !is_sha256(&archive.manifest_hash) {
            return Err("Kokoro archive and manifest pins must be lowercase SHA-256 digests.");
        }
        if archive.license.trim().is_empty()
            || archive.license_url.trim().is_empty()
            || archive.notice.trim_ascii().is_empty()
        {
            return Err("The Kokoro bundle has no licence, licence source, or notice.");
        }
        let paths = [&self.model, &self.voices, &self.tokens, &self.data_dir];
        for path in paths {
            check_relative(path)?;
        }
        if paths.iter().copied().collect::<BTreeSet<_>>().len() != paths.len() {
            return Err("Kokoro bundle paths must be distinct.");
        }
        self.check_speakers()
    }

    fn check_speakers(&self) -> Result<(), &'static str> {
        if self.speakers.is_empty() {
            return Err("A Kokoro bundle must expose at least one speaker.");
        }
        if self.speakers.len() > MAX_SPEAKERS {
            return Err("A Kokoro bundle exposes too many speakers.");
        }
        let mut ids = BTreeSet::new();
        let mut sids = BTreeSet::new();
        for speaker in &self.speakers {
            if speaker.id.is_empty()
                || speaker.id.len() > 64
                || !speaker.id.bytes().all(|byte| byte.is_ascii_graphic())
            {
                return Err("Kokoro speaker ids must be short ASCII identifiers.");
            }
            if speaker.name.trim().is_empty() || speaker.name.len() > 128 {
                return Err("Kokoro speaker names are invalid.");
            }
            if speaker.language.trim().is_empty() || speaker.language.len() > 35 {
                return Err("Kokoro speaker languages are invalid.");
            }
            if !(0..=MAX_SPEAKER_ID).contains(&speaker.sid) {
                return Err("Kokoro native speaker ids must stay inside the supported table.");
            }
            if !ids.insert(speaker.id.as_str()) || !sids.insert(speaker.sid) {
                return Err("Kokoro catalog ids and native speaker ids must be unique.");
            }
        }
        Ok(())
    }
}

fn check_relative(value: &str) -> Result<(), &'static str> {
    if value.is_empty()
        || value.len() > 240
        || value.contains(['\\', '\n', '\r', '\0'])
        || !Path::new(value)
            .components()
            .all(|part| matches!(part, Component::Normal(_)))
    {
        return Err("Kokoro bundle paths must be plain relative names.");
    }
    Ok(())
}

fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}
