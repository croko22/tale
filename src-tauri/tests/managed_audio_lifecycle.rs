//! Managed lifecycle regression through the public queue API.
#![allow(clippy::pedantic, clippy::unwrap_used, clippy::panic)]

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
    mpsc::{self, Sender},
};
use std::time::Duration;
use tale_lib::{audio::*, document::SentenceLocator, error::AppError, tts::*};

struct Engine {
    entered: Sender<()>,
    drops: Arc<AtomicUsize>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.drops.fetch_add(1, Ordering::SeqCst);
    }
}

impl TtsEngine for Engine {
    fn id(&self) -> &str {
        "probe"
    }
    fn display_name(&self) -> &str {
        "Probe"
    }
    fn capabilities(&self) -> EngineCapabilities {
        EngineCapabilities {
            synthesize_to_buffer: Support::Supported,
            rate_range: (1.0, 1.0),
            voices: vec![Voice {
                id: "v".into(),
                name: "v".into(),
                language: "en".into(),
            }],
            pause_resume: Support::Supported,
            streaming_callbacks: Support::Unsupported("not needed".into()),
            cancellation: Support::Supported,
        }
    }
    fn synthesize(
        &self,
        _: &SynthesisRequest,
        cancel: &CancelToken,
    ) -> Result<PcmBuffer, AppError> {
        self.entered.send(()).unwrap();
        while !cancel.is_cancelled() {
            std::thread::sleep(Duration::from_millis(1));
        }
        Err(AppError::Tts("cancelled".into()))
    }
}

struct Sink(Arc<AtomicUsize>);

impl Drop for Sink {
    fn drop(&mut self) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

impl AudioSink for Sink {
    fn append(&mut self, _: PlaybackKey, _: PcmBuffer) {
        panic!("cancelled work must not install audio");
    }
    fn pause(&mut self) {}
    fn resume(&mut self) {}
    fn clear(&mut self) {}
    fn set_volume(&mut self, _: f32) {}
}

fn queue(drops: Arc<AtomicUsize>) -> (AudioQueue, mpsc::Receiver<()>) {
    let (entered, receiver) = mpsc::channel();
    let engine = Arc::new(Engine {
        entered,
        drops: Arc::clone(&drops),
    });
    let (queue, _events) = AudioQueue::spawn(
        engine,
        Sound {
            voice: VoiceSettings {
                voice: "v".into(),
                rate: 1.0,
            },
            enhancement: Enhancement::Off,
        },
        QueueLimits::default(),
        |_| Sink(drops),
    )
    .unwrap();
    (queue, receiver)
}

#[test]
fn managed_audio_shutdown_joins_workers_and_closes_admission() {
    let drops = Arc::new(AtomicUsize::new(0));
    let state = Arc::new(AudioState::default());
    let (active, entered) = queue(Arc::clone(&drops));
    active
        .load(
            vec![Utterance {
                locator: SentenceLocator {
                    section: 0,
                    paragraph: 0,
                    sentence: 0,
                },
                text: "Realistic sentence.".into(),
            }],
            0,
        )
        .unwrap();
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    state.install(active).unwrap();
    let threads: Vec<_> = (0..2)
        .map(|_| {
            let state = Arc::clone(&state);
            let drops = Arc::clone(&drops);
            std::thread::spawn(move || {
                state.shutdown();
                assert_eq!(drops.load(Ordering::SeqCst), 2);
            })
        })
        .collect();
    for thread in threads {
        thread.join().unwrap();
    }
    state.shutdown();
    let (rejected, _) = queue(Arc::clone(&drops));
    assert_eq!(
        state.install(rejected).unwrap_err().to_string(),
        "internal error: audio state is shut down"
    );
    assert_eq!(drops.load(Ordering::SeqCst), 4);
}
