//! The pinned Piper voices: one archive, one voice each.

use super::{CatalogEntry, DEFAULT_VOICE_ID, Limits, VoiceSpec};

/// Provider id of the Piper engine.
pub const PIPER_ID: &str = "piper";

/// One pinned Piper voice, a model of its own.
#[derive(Debug)]
pub struct PiperVoice {
    /// Stable catalog identifier.
    pub id: &'static str,
    /// Human-readable name.
    pub name: &'static str,
    /// BCP 47 language tag.
    pub language: &'static str,
    /// Exact archive size in bytes.
    pub size: u32,
    /// SHA-256 of the compressed archive.
    pub archive_hash: &'static str,
    /// SHA-256 of the sorted file manifest.
    pub manifest_hash: &'static str,
    /// Single directory contained by the archive.
    pub archive_root: &'static str,
    /// Pinned HTTPS archive URL.
    pub url: &'static str,
    /// Model and accompanying data terms.
    pub license: &'static str,
    /// Model author's explicit permission statement.
    pub license_url: &'static str,
    /// Notice written into the installed generation.
    pub notice: &'static [u8],
}

impl From<&PiperVoice> for VoiceSpec {
    fn from(voice: &PiperVoice) -> Self {
        Self {
            id: voice.id.to_string(),
            name: voice.name.to_string(),
            language: voice.language.to_string(),
            size: voice.size,
            archive_hash: voice.archive_hash.to_string(),
            manifest_hash: voice.manifest_hash.to_string(),
            archive_root: voice.archive_root.to_string(),
            url: voice.url.to_string(),
            license: voice.license.to_string(),
            license_url: voice.license_url.to_string(),
            notice: voice.notice.to_vec(),
            limits: Limits::PIPER,
        }
    }
}

/// Pinned downloadable Piper voices. Licenses with unclear or non-commercial terms
/// are deliberately absent.
pub const VOICES: &[PiperVoice] = &[
    PiperVoice {
        id: DEFAULT_VOICE_ID,
        name: "LJSpeech (English, US)",
        language: "en-US",
        size: 67_169_893,
        archive_hash: "3dfb4b759d8be032a4903a9538d128b0fda2a06ab1de6cbc2d93a97e2dd83dba",
        manifest_hash: "80fd1ac45bf3cbd97b36aeeb3550548dd943e5dd90bef87f8d9ac3f6c95cb71c",
        archive_root: "vits-piper-en_US-ljspeech-medium",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-ljspeech-medium.tar.bz2",
        license: "Public-domain model and dataset; eSpeak-ng data: GPL-3.0-or-later",
        license_url: "https://brycebeattie.com/files/tts/",
        notice: include_bytes!("NOTICE.txt"),
    },
    PiperVoice {
        id: "en_GB-cori-high",
        name: "Cori (English, GB)",
        language: "en-GB",
        size: 115_574_061,
        archive_hash: "42922f07738fcde2e49eed4e959635692f73b933de35a6b7c1010162ff566292",
        manifest_hash: "78715221bebebc84cb088e11349968144feee5aac7c9a468202929ae9e875463",
        archive_root: "vits-piper-en_GB-cori-high",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_GB-cori-high.tar.bz2",
        license: "Public-domain LibriVox recordings; eSpeak-ng data: GPL-3.0-or-later",
        license_url: "https://brycebeattie.com/files/tts/",
        notice: include_bytes!("NOTICE-en_GB-cori-high.txt"),
    },
    PiperVoice {
        id: "es_ES-carlfm-x_low",
        name: "Carlfm (Spanish, Spain)",
        language: "es-ES",
        size: 26_520_563,
        archive_hash: "15585c5add2ab1915ce69e8c966c7c9fb0b6afb21f9b92f18110fda5a4787f99",
        manifest_hash: "a90e63cf903c7edbeaaddbcb3742dd12e46b013d0b737bfe71f5edb8271886b2",
        archive_root: "vits-piper-es_ES-carlfm-x_low",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_ES-carlfm-x_low.tar.bz2",
        license: "Public-domain dataset, trained from scratch; eSpeak-ng data: GPL-3.0-or-later",
        license_url: "https://github.com/carlfm01/my-speech-datasets",
        notice: include_bytes!("NOTICE-es_ES-carlfm-x_low.txt"),
    },
    PiperVoice {
        id: "es_MX-claude-high",
        name: "Claude (Spanish, Mexico)",
        language: "es-MX",
        size: 67_207_890,
        archive_hash: "ec33fb689c248fe64810aab564cba97babf0f506672cfd404928d46e751a4721",
        manifest_hash: "0577c010ae4eea67010fd17d7827a6a659c957a8bb5eb264106dc15c2fb54f62",
        archive_root: "vits-piper-es_MX-claude-high",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-es_MX-claude-high.tar.bz2",
        license: "Apache-2.0 dataset; eSpeak-ng data: GPL-3.0-or-later",
        license_url: "https://huggingface.co/spaces/HirCoir/Piper-TTS-Spanish",
        notice: include_bytes!("NOTICE-es_MX-claude-high.txt"),
    },
];

/// The catalog entries of every pinned voice.
pub(super) fn entries() -> impl Iterator<Item = CatalogEntry> {
    VOICES.iter().map(|voice| CatalogEntry {
        provider: PIPER_ID,
        archive: voice.into(),
        speakers: Vec::new(),
        refusal: None,
    })
}
