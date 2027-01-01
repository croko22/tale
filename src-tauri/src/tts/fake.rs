//! Deterministic test engine: renders a fixed waveform whose length follows
//! the sentence length, with optional holds that block a synthesis until it is cancelled.

use std::collections::HashSet;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::Sender;
use std::time::Duration;

use super::{
    CancelToken, EngineCapabilities, PcmBuffer, Support, SynthesisRequest, TtsEngine, Voice,
};
use crate::error::AppError;

/// Sample rate of the generated audio; ten samples per character.
pub(crate) const TONE_RATE: u32 = 1000;

/// A deterministic waveform engine for tests.
pub(crate) struct ToneEngine {
    id: String,
    unavailable: Option<String>,
    held: Mutex<HashSet<String>>,
    started: Mutex<Option<Sender<String>>>,
    sample_rate: AtomicU32,
}

impl ToneEngine {
    /// An available engine with id `tone` and one voice, `tone-a`.
    pub(crate) fn new() -> Self {
        Self {
            id: "tone".to_string(),
            unavailable: None,
            held: Mutex::new(HashSet::new()),
            started: Mutex::new(None),
            sample_rate: AtomicU32::new(TONE_RATE),
        }
    }

    /// An engine that reports it cannot render into a buffer.
    pub(crate) fn unavailable(id: &str, reason: &str) -> Self {
        Self {
            id: id.to_string(),
            unavailable: Some(reason.to_string()),
            ..Self::new()
        }
    }

    /// Sends the text of every synthesis as it begins.
    pub(crate) fn report_starts(&self, sender: Sender<String>) {
        *self.started.lock().unwrap() = Some(sender);
    }

    /// Labels later audio with another sample rate; the waveform is the same.
    pub(crate) fn set_sample_rate(&self, rate: u32) {
        self.sample_rate.store(rate, Ordering::SeqCst);
    }

    /// Makes synthesis of `text` block until it is cancelled.
    pub(crate) fn hold(&self, text: &str) {
        self.held.lock().unwrap().insert(text.to_string());
    }

    /// Lets a held synthesis of `text` complete.
    pub(crate) fn release(&self, text: &str) {
        self.held.lock().unwrap().remove(text);
    }
}

impl TtsEngine for ToneEngine {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &'static str {
        "Test tone"
    }

    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            synthesize_to_buffer: self
                .unavailable
                .clone()
                .map_or(Support::Supported, Support::Unsupported),
            rate_range: (0.5, 3.0),
            voices: vec![Voice {
                id: "tone-a".to_string(),
                name: "Tone A".to_string(),
                language: "en-US".to_string(),
            }],
            pause_resume: Support::Supported,
            streaming_callbacks: Support::Unsupported("synthesis is buffered".to_string()),
            cancellation: Support::Supported,
        }
    }

    fn synthesize(
        &self,
        request: &SynthesisRequest,
        cancel: &CancelToken,
    ) -> Result<PcmBuffer, AppError> {
        self.capabilities().validate(&request.voice, request.rate)?;
        if let Some(sender) = self.started.lock().unwrap().as_ref() {
            let _ = sender.send(request.text.clone());
        }
        while self.held.lock().unwrap().contains(&request.text) && !cancel.is_cancelled() {
            std::thread::sleep(Duration::from_millis(1));
        }
        if cancel.is_cancelled() {
            return Err(AppError::Tts("synthesis cancelled".to_string()));
        }
        #[allow(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            clippy::cast_precision_loss
        )]
        let len = (request.text.chars().count() as f32 * 10.0 / request.rate) as usize;
        #[allow(clippy::cast_precision_loss)]
        let samples = (0..len).map(|i| (i % 20) as f32 / 10.0 - 1.0).collect();
        Ok(PcmBuffer {
            sample_rate: self.sample_rate.load(Ordering::SeqCst),
            channels: 1,
            samples,
        })
    }
}
