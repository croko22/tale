//! Measures the silence between consecutive sentences on real engines.
//!
//! Three parts are reported separately: silence the model renders around a
//! sentence, silence the queue or player adds between buffers, and synthesis
//! time, which only matters when it exceeds the buffered audio.

#![allow(clippy::cast_precision_loss)]

use std::time::{Duration, Instant};

use rodio::{ChannelCount, Player, SampleRate, buffer::SamplesBuffer};

use crate::tts::{
    CancelToken, PcmBuffer, SynthesisRequest, TtsEngine, kokoro::KokoroProvider, piper::PiperEngine,
};

/// Short, medium, long, dialogue, and abbreviation sentences.
const CORPUS: [&str; 8] = [
    "Chapter one.",
    "It was a bright cold day in April, and the clocks were striking thirteen.",
    "He stopped.",
    "The harbor lay quiet under a thin fog, and only the bells of the outer buoys told the fishermen where the channel turned toward the open sea.",
    "\"Are you coming with us?\" she asked.",
    "Dr. Smith measured 3.14 grams of salt.",
    "Nobody answered, because nobody had expected the question!",
    "The door closed behind them.",
];

/// Amplitude below which a sample counts as silence, about -46 dBFS.
const SILENCE: f32 = 0.005;

fn ms(samples: usize, rate: u32) -> f64 {
    samples as f64 * 1000.0 / f64::from(rate)
}

fn edges(pcm: &PcmBuffer) -> (f64, f64) {
    let loud = |sample: &f32| sample.abs() > SILENCE;
    let first = pcm.samples.iter().position(loud).unwrap();
    let last = pcm.samples.iter().rposition(loud).unwrap();
    (
        ms(first, pcm.sample_rate),
        ms(pcm.samples.len() - 1 - last, pcm.sample_rate),
    )
}

fn report(engine: &dyn TtsEngine, voice: &str, rate: f32) {
    let mut previous_tail = None;
    let mut transitions = Vec::new();
    let mut worst_load = 0.0_f64;
    for text in CORPUS {
        let request = SynthesisRequest {
            text: text.into(),
            voice: voice.into(),
            rate,
        };
        let begun = Instant::now();
        let pcm = engine.synthesize(&request, &CancelToken::new()).unwrap();
        let took = begun.elapsed();
        let (lead, tail) = edges(&pcm);
        println!(
            "{voice} {rate}x: lead {lead:4.0} ms, tail {tail:4.0} ms, audio {:5.0} ms, synthesis {:4.0} ms | {}",
            pcm.duration().as_secs_f64() * 1000.0,
            took.as_secs_f64() * 1000.0,
            &text[..text.len().min(32)]
        );
        // The first request also loads the model.
        if let Some(tail) = previous_tail {
            transitions.push(tail + lead);
            worst_load = worst_load.max(took.as_secs_f64() / pcm.duration().as_secs_f64());
        }
        previous_tail = Some(tail);
    }
    transitions.sort_by(f64::total_cmp);
    println!(
        "{voice} {rate}x: transition silence median {:.0} ms, worst {:.0} ms; worst synthesis/audio {worst_load:.2}",
        transitions[transitions.len() / 2],
        transitions[transitions.len() - 1]
    );
    // The launch target; the player itself adds nothing (see below).
    assert!(transitions[transitions.len() - 1] < 150.0);
}

#[test]
#[ignore = "needs installed models; set TALE_KOKORO_MODELS and run --ignored --no-capture"]
fn measures_transition_silence() {
    let models: std::path::PathBuf = std::env::var("TALE_KOKORO_MODELS").unwrap().into();
    let piper = PiperEngine::new(&models);
    let kokoro = KokoroProvider::new(&models, crate::voices::kokoro::pinned());
    for rate in [0.75, 1.0, 2.5] {
        report(&piper, crate::voices::DEFAULT_VOICE_ID, rate);
        report(&kokoro, "kokoro:af_bella", rate);
    }
}

#[test]
fn the_player_adds_no_silence_between_queued_sentences() {
    let rate = SampleRate::new(24_000).unwrap();
    let (player, output) = Player::new();
    for _ in 0..3 {
        player.append(SamplesBuffer::new(
            ChannelCount::MIN,
            rate,
            vec![0.5; 24_000],
        ));
    }
    let heard: Vec<f32> = output.skip_while(|s| *s == 0.0).take(3 * 24_000).collect();
    let silent = heard.iter().filter(|sample| **sample == 0.0).count();
    let gap = Duration::from_secs_f64(silent as f64 / 24_000.0);
    assert!(gap < Duration::from_millis(1), "player added {gap:?}");
}
