//! Times each step between pressing Play and the first audio, on real voices.
//!
//! Run with `--release`; every number printed is a median. The installed models
//! are only read.

#![allow(clippy::cast_precision_loss)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::mpsc::{self, Sender};
use std::time::Instant;

use sherpa_onnx::{
    GenerationConfig, OfflineTts, OfflineTtsConfig, OfflineTtsModelConfig,
    OfflineTtsVitsModelConfig,
};

use super::time_scale::time_scale;
use super::{
    CancelToken, PcmBuffer, SynthesisRequest, TtsEngine, kokoro::KokoroProvider, piper::PiperEngine,
};
use crate::audio::{
    AudioCache, AudioQueue, AudioSink, Enhancement, PlaybackKey, QueueLimits, Sound, Utterance,
    VoiceSettings,
};
use crate::document::SentenceLocator;
use crate::voices::{DEFAULT_VOICE_ID, verify_installed};

const SHORT: &str = "He stopped.";
const LONG: &str = "The harbor lay quiet under a thin fog, and only the bells of the outer \
    buoys told the fishermen where the channel turned toward the open sea.";
const RUNS: usize = 7;

fn models(variable: &str) -> PathBuf {
    std::env::var(variable).expect("models root").into()
}

/// Milliseconds taken by `work`.
fn timed<T>(work: impl FnOnce() -> T) -> (f64, T) {
    let begun = Instant::now();
    let value = work();
    (begun.elapsed().as_secs_f64() * 1000.0, value)
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

fn repeat(runs: usize, mut work: impl FnMut()) -> f64 {
    median((0..runs).map(|_| timed(&mut work).0).collect())
}

fn say(engine: &dyn TtsEngine, voice: &str, text: &str, rate: f32) -> PcmBuffer {
    let request = SynthesisRequest {
        text: text.into(),
        voice: voice.into(),
        rate,
    };
    engine.synthesize(&request, &CancelToken::new()).unwrap()
}

/// From a control to the first append, as the reader experiences it. Needs the
/// default voice and `other` installed.
fn measure_first_audio(root: &Path, other: &str) {
    let voice = |id: &str| VoiceSettings {
        voice: id.into(),
        rate: 1.0,
    };
    let texts = [
        LONG,
        "One more boat came in before the tide turned.",
        SHORT,
        LONG,
    ];
    let mut times = vec![Vec::new(); 6];
    for _ in 0..5 {
        let engine: Arc<dyn TtsEngine> = Arc::new(PiperEngine::new(root));
        let start = || {
            let (sender, appended) = mpsc::channel();
            let (queue, events) = AudioQueue::spawn(
                Arc::clone(&engine),
                Sound {
                    voice: voice(DEFAULT_VOICE_ID),
                    enhancement: Enhancement::On,
                },
                QueueLimits::default(),
                |_| Appends(sender),
            )
            .unwrap();
            (queue, appended, events)
        };
        let utterances = || {
            let locator = SentenceLocator {
                section: 0,
                paragraph: 0,
                sentence: 0,
            };
            let text = |text: &&str| Utterance {
                locator,
                text: (*text).into(),
            };
            texts.iter().map(text).collect::<Vec<_>>()
        };
        for slot in [0, 1] {
            let (queue, appended, _events) = start();
            let first = || {
                queue.load(utterances(), 0).unwrap();
                appended.recv().unwrap()
            };
            times[slot].push(timed(first).0);
            if slot == 0 {
                continue;
            }
            // The whole prefetch window is ready.
            for _ in 0..2 {
                appended.recv().unwrap();
            }
            let act = |control: &dyn Fn()| {
                timed(|| {
                    control();
                    appended.recv().unwrap()
                })
                .0
            };
            let settle = |more: usize| {
                for _ in 0..more {
                    appended.recv().unwrap();
                }
            };
            times[2].push(act(&|| queue.seek(1).unwrap()));
            settle(2);
            times[3].push(act(&|| queue.seek(0).unwrap()));
            settle(2);
            times[4].push(act(&|| {
                queue.set_voice(Arc::clone(&engine), voice(other)).unwrap();
            }));
            settle(2);
            let back = voice(DEFAULT_VOICE_ID);
            times[5].push(act(&|| {
                queue.set_voice(Arc::clone(&engine), back.clone()).unwrap();
            }));
        }
    }
    let names = [
        "first start",
        "start, model loaded",
        "next",
        "previous",
        "new voice",
        "voice back",
    ];
    for (name, times) in names.iter().zip(times) {
        println!("first audio: {name} {:.1} ms", median(times));
    }
}

/// Cold start, warm checks, model load, and synthesis of one provider.
fn measure_engine(name: &str, voice: &str, make: &dyn Fn() -> Arc<dyn TtsEngine>) {
    let mut cold = Vec::new();
    let mut first = Vec::new();
    for _ in 0..3 {
        let engine = make();
        cold.push(timed(|| engine.capabilities()).0);
        first.push(timed(|| say(engine.as_ref(), voice, SHORT, 1.0)).0);
    }
    let engine = make();
    say(engine.as_ref(), voice, SHORT, 1.0);
    let warm = repeat(50, || drop(engine.capabilities()));
    let short = repeat(RUNS, || drop(say(engine.as_ref(), voice, SHORT, 1.0)));
    let long = repeat(RUNS, || drop(say(engine.as_ref(), voice, LONG, 1.0)));
    println!(
        "{name}: capabilities cold {:.1} ms, warm {warm:.3} ms",
        median(cold)
    );
    println!(
        "{name}: model load about {:.0} ms; synthesis short {short:.0} ms, long {long:.0} ms",
        median(first) - short
    );
}

/// The Piper runtime at several thread counts. Only one runtime is alive at a
/// time, because idle inference threads slow the others, and every other round
/// visits the counts in reverse.
fn measure_piper_threads(root: &Path) {
    let directory = verify_installed(root, DEFAULT_VOICE_ID).unwrap();
    let path = |name: &str| Some(directory.join(name).to_str().unwrap().to_string());
    let open = |num_threads| {
        OfflineTts::create(&OfflineTtsConfig {
            model: OfflineTtsModelConfig {
                vits: OfflineTtsVitsModelConfig {
                    model: path(&format!("{DEFAULT_VOICE_ID}.onnx")),
                    tokens: path("tokens.txt"),
                    data_dir: path("espeak-ng-data"),
                    ..Default::default()
                },
                num_threads,
                ..Default::default()
            },
            ..Default::default()
        })
        .unwrap()
    };
    let speak = |engine: &OfflineTts, text| {
        let config = GenerationConfig {
            speed: 1.0,
            ..Default::default()
        };
        timed(|| {
            engine
                .generate_with_config(text, &config, None::<fn(&[f32], f32) -> bool>)
                .unwrap()
        })
        .0
    };
    let counts = [2, 4, 6];
    let mut times = vec![[Vec::new(), Vec::new()]; counts.len()];
    for round in 0..6 {
        let mut order: Vec<usize> = (0..counts.len()).collect();
        if round % 2 == 1 {
            order.reverse();
        }
        for index in order {
            let engine = open(counts[index]);
            speak(&engine, SHORT);
            for _ in 0..3 {
                times[index][0].push(speak(&engine, SHORT));
                times[index][1].push(speak(&engine, LONG));
            }
        }
    }
    for (count, [short, long]) in counts.iter().zip(times) {
        println!(
            "piper {count} threads: short {:.0} ms, long {:.0} ms",
            median(short),
            median(long)
        );
    }
}

struct Appends(Sender<usize>);

impl AudioSink for Appends {
    fn append(&mut self, key: PlaybackKey, _buffer: PcmBuffer) {
        let _ = self.0.send(key.index);
    }
    fn pause(&mut self) {}
    fn resume(&mut self) {}
    fn clear(&mut self) {}
    fn set_volume(&mut self, _volume: f32) {}
}

/// From a seek between two cached sentences to the first append.
fn measure_cache_hit(engine: Arc<dyn TtsEngine>) {
    let (sender, appended) = mpsc::channel();
    let voice = VoiceSettings {
        voice: DEFAULT_VOICE_ID.into(),
        rate: 1.0,
    };
    let (queue, _events) = AudioQueue::spawn_with_cache(
        engine,
        Sound {
            voice,
            enhancement: Enhancement::Off,
        },
        QueueLimits::default(),
        Arc::new(AudioCache::default()),
        |_| Appends(sender),
    )
    .unwrap();
    let utterances = [SHORT, LONG, "Nobody answered."]
        .into_iter()
        .map(|text| Utterance {
            locator: SentenceLocator {
                section: 0,
                paragraph: 0,
                sentence: 0,
            },
            text: text.into(),
        })
        .collect();
    queue.load(utterances, 0).unwrap();
    for _ in 0..3 {
        appended.recv().unwrap();
    }
    let mut times = Vec::new();
    for run in 0..200 {
        // Appends left from the previous seek.
        queue.control_generation().unwrap();
        while appended.try_recv().is_ok() {}
        let (took, index) = timed(|| {
            queue.seek(run % 2).unwrap();
            appended.recv().unwrap()
        });
        assert_eq!(index, run % 2);
        times.push(took);
    }
    println!("cache hit: seek to append {:.3} ms", median(times));
}

#[test]
#[ignore = "needs installed models; set TALE_PIPER_MODELS and TALE_KOKORO_MODELS, run --release --ignored"]
fn measures_time_to_first_audio() {
    let piper = models("TALE_PIPER_MODELS");
    let kokoro = models("TALE_KOKORO_MODELS");
    measure_engine("piper", DEFAULT_VOICE_ID, &|| {
        Arc::new(PiperEngine::new(&piper))
    });
    measure_engine("kokoro", "kokoro:af_bella", &|| {
        Arc::new(KokoroProvider::new(
            &kokoro,
            crate::voices::kokoro::pinned(),
        ))
    });
    for voice in ["en_US-ljspeech-medium", "en_GB-cori-high"] {
        let took = repeat(5, || drop(verify_installed(&piper, voice).unwrap()));
        println!("verify {voice}: {took:.0} ms");
    }
    let engine = PiperEngine::new(&piper);
    let pcm = say(&engine, DEFAULT_VOICE_ID, LONG, 1.0);
    for rate in [1.5_f32, 2.5] {
        let took = repeat(21, || {
            drop(time_scale(
                pcm.samples.to_vec(),
                pcm.sample_rate,
                rate,
                &CancelToken::new(),
            ));
        });
        println!(
            "time scale {rate}x of {:.1} s: {took:.1} ms",
            pcm.duration().as_secs_f64()
        );
    }
    measure_piper_threads(&piper);
    measure_cache_hit(Arc::new(engine));
}

#[test]
#[ignore = "needs installed models; set TALE_PIPER_MODELS and run --release --ignored --no-capture"]
fn measures_controls_to_first_audio() {
    measure_first_audio(&models("TALE_PIPER_MODELS"), "en_GB-cori-high");
}
