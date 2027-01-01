//! Pitch-preserving time compression shared by the local speech engines.
//!
//! Neural voices only approximate a requested speed: at 2.5x they finish about
//! 1.8 to 2 times sooner. Engines therefore render at their natural speed, or at
//! a faster one they keep on average, and this step does the rest.
//!
//! The method is waveform-similarity overlap-add (WSOLA). Output frames sit at
//! a fixed hop; each is read near its ideal input position, moved by at most
//! [`SEARCH_SECONDS`] to where the waveform best continues the previous frame.
//! Moves never accumulate, so the length is exact and pauses scale with speech.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss
)]

use super::CancelToken;

/// Half of one overlapping frame: long enough for a low voice's pitch period.
const HOP_SECONDS: f32 = 0.015;
/// Farthest a frame may move from its ideal position to align waveforms.
const SEARCH_SECONDS: f32 = 0.010;

/// Changes the duration of mono `samples` to exactly `1 / rate`, keeping pitch.
///
/// Returns `None` when cancelled. `rate` must be finite and positive.
pub(crate) fn time_scale(
    samples: Vec<f32>,
    sample_rate: u32,
    rate: f32,
    cancel: &CancelToken,
) -> Option<Vec<f32>> {
    if cancel.is_cancelled() {
        return None;
    }
    if (rate - 1.0).abs() < f32::EPSILON || samples.is_empty() {
        return Some(samples);
    }
    let rate = f64::from(rate);
    let length = (samples.len() as f64 / rate).round() as usize;
    let hop = ((sample_rate as f32 * HOP_SECONDS) as usize).max(1);
    let search = (sample_rate as f32 * SEARCH_SECONDS) as usize;
    let frame = 2 * hop;

    // Silence around the input lets every frame and search window be a slice.
    let margin = 4 * frame + search;
    let mut input = vec![0.0; margin];
    input.extend(samples);
    input.resize(input.len() + margin, 0.0);

    // Two half-overlapped windows add up to one, so levels are unchanged.
    let window: Vec<f32> = (0..frame)
        .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / frame as f32).cos())
        .collect();

    // The first frame starts one hop early, so the first sample has full weight.
    let mut output = vec![0.0; length + 2 * frame];
    let mut previous: Option<usize> = None;
    for start in (0..length + hop).step_by(hop) {
        if cancel.is_cancelled() {
            return None;
        }
        let offset = ((start as f64 - hop as f64) * rate).round() as isize;
        let ideal = margin.saturating_add_signed(offset);
        let source = previous.map_or(ideal, |previous| {
            closest_match(
                &input,
                &input[previous + hop..previous + frame],
                ideal,
                search,
            )
        });
        for ((out, sample), weight) in output[start..]
            .iter_mut()
            .zip(&input[source..source + frame])
            .zip(&window)
        {
            *out += sample * weight;
        }
        previous = Some(source);
    }
    output.drain(..hop);
    output.truncate(length);
    Some(output)
}

/// The position within `search` of `ideal` whose waveform best continues as
/// `target`, by normalized correlation; ties keep the nearest to `ideal`.
fn closest_match(input: &[f32], target: &[f32], ideal: usize, search: usize) -> usize {
    let score = |position: usize| {
        let candidate = &input[position..position + target.len()];
        let (mut product, mut energy) = (0.0_f32, 1e-9_f32);
        for (a, b) in candidate.iter().zip(target) {
            product += a * b;
            energy += a * a;
        }
        product / energy.sqrt()
    };
    let mut best = (ideal, score(ideal));
    for distance in 1..=search {
        for position in [ideal - distance, ideal + distance] {
            let candidate = score(position);
            if candidate > best.1 {
                best = (position, candidate);
            }
        }
    }
    best.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tts::{SynthesisRequest, TtsEngine, kokoro::KokoroProvider, piper::PiperEngine};

    const RATES: [f32; 7] = [0.75, 1.0, 1.25, 1.5, 1.75, 2.0, 2.5];
    const SAMPLE_RATE: u32 = 24_000;

    /// A voiced sound: a fundamental with harmonics, one second long.
    fn voiced(pitch: f32) -> Vec<f32> {
        (0..SAMPLE_RATE)
            .map(|i| {
                let phase = std::f32::consts::TAU * pitch * i as f32 / SAMPLE_RATE as f32;
                0.3 * phase.sin() + 0.15 * (2.0 * phase).sin() + 0.1 * (3.0 * phase).sin()
            })
            .collect()
    }

    fn scale(samples: &[f32], rate: f32) -> Vec<f32> {
        time_scale(samples.to_vec(), SAMPLE_RATE, rate, &CancelToken::new()).unwrap()
    }

    fn rms(samples: &[f32]) -> f32 {
        (samples.iter().map(|x| x * x).sum::<f32>() / samples.len() as f32).sqrt()
    }

    /// Pitch in hertz from the strongest autocorrelation between 60 and 400 Hz.
    fn pitch(samples: &[f32]) -> f32 {
        let middle = &samples[samples.len() / 4..samples.len() * 3 / 4];
        let score = |lag: usize| -> f32 {
            let pairs = middle.iter().zip(&middle[lag..]);
            pairs.map(|(a, b)| a * b).sum::<f32>() / (middle.len() - lag) as f32
        };
        let scores: Vec<f32> = (60..400).map(score).collect();
        let strongest = scores.iter().copied().fold(f32::MIN, f32::max);
        // Multiples of the period score alike; the pitch is the shortest one.
        let peak = (1..scores.len() - 1).find(|&i| {
            scores[i] > 0.9 * strongest && scores[i] >= scores[i - 1] && scores[i] >= scores[i + 1]
        });
        SAMPLE_RATE as f32 / (60 + peak.unwrap()) as f32
    }

    #[test]
    fn duration_is_exact_at_every_rate_and_length() {
        for length in [0, 1, 7, 359, 720, 24_000, 100_003] {
            for rate in RATES {
                let expected = (length as f64 / f64::from(rate)).round() as usize;
                let scaled = scale(&vec![0.1; length], rate);
                assert_eq!(scaled.len(), expected, "{length} at {rate}");
            }
        }
    }

    #[test]
    fn pitch_and_loudness_are_kept() {
        for hertz in [85.0, 120.0, 210.0, 300.0_f32] {
            let source = voiced(hertz);
            for rate in RATES {
                let scaled = scale(&source, rate);
                let heard = pitch(&scaled);
                assert!(
                    (heard / hertz - 1.0).abs() < 0.02,
                    "{hertz} Hz at {rate}: {heard}"
                );
                let level = rms(&scaled) / rms(&source);
                assert!(
                    (0.93..1.05).contains(&level),
                    "{hertz} Hz at {rate}: level {level}"
                );
            }
        }
    }

    #[test]
    fn normal_speed_is_untouched_and_events_keep_their_relative_place() {
        let source = voiced(120.0);
        assert_eq!(scale(&source, 1.0), source);
        // Silence, then a sound starting at three quarters.
        let mut late = vec![0.0; 72_000];
        late.extend(voiced(120.0));
        for rate in [0.75, 1.5, 2.5] {
            let scaled = scale(&late, rate);
            let onset = scaled.iter().position(|x| x.abs() > 0.05).unwrap() as f32;
            let error = (onset - 72_000.0 / rate).abs() / SAMPLE_RATE as f32;
            assert!(error < 0.03, "onset moved {error} s at {rate}");
        }
    }

    #[test]
    fn output_stays_finite_and_never_louder_than_the_input() {
        let noise: Vec<f32> = (0..30_000_u32)
            .map(|i| (i.wrapping_mul(2_654_435_761) >> 16) as f32 / 32_768.0 - 1.0)
            .collect();
        for rate in RATES {
            assert!(
                scale(&noise, rate)
                    .iter()
                    .all(|x| x.is_finite() && x.abs() <= 1.0001)
            );
        }
    }

    #[test]
    fn cancellation_stops_the_work() {
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(time_scale(voiced(120.0), SAMPLE_RATE, 2.0, &cancel).is_none());
    }

    /// Asserts that the audible part of a real sentence, not only its buffer,
    /// shortens by the requested rate.
    fn assert_speaks_at_the_requested_rate(engine: &dyn TtsEngine, voice: &str, runs: u8) {
        const TEXTS: [&str; 6] = [
            "It was a bright cold day in April, and the clocks were striking.",
            "The door closed behind them.",
            "Nobody answered, because nobody had been listening to the old captain.",
            "Are you coming with us? she asked, though she already knew the answer.",
            "Dr. Smith measured 3.14 grams of salt and wrote it down.",
            "The harbor lay quiet under a thin fog, and only the bells of the outer buoys \
             told the fishermen where the channel turned.",
        ];
        // Single sentences vary around the rate, so compare a passage.
        let spoken = |rate| {
            let total: f32 = (0..usize::from(runs) * TEXTS.len())
                .map(|run| {
                    let request = SynthesisRequest {
                        text: TEXTS[run % TEXTS.len()].into(),
                        voice: voice.into(),
                        rate,
                    };
                    let pcm = engine.synthesize(&request, &CancelToken::new()).unwrap();
                    let loud = |x: &f32| x.abs() > 0.02;
                    let first = pcm.samples.iter().position(loud).unwrap();
                    let last = pcm.samples.iter().rposition(loud).unwrap();
                    (last - first) as f32 / pcm.sample_rate as f32
                })
                .sum();
            total / f32::from(runs)
        };
        let normal = spoken(1.0);
        for rate in [0.75, 1.45, 1.5, 2.0, 2.5] {
            let heard = normal / spoken(rate);
            println!("{voice} {rate}: heard {heard:.3}");
            assert!(
                (heard / rate - 1.0).abs() < 0.05,
                "{voice} at {rate}: {heard}"
            );
        }
    }

    fn models() -> std::path::PathBuf {
        std::env::var("TALE_KOKORO_MODELS").unwrap().into()
    }

    #[test]
    #[ignore = "needs an installed Piper voice; set TALE_KOKORO_MODELS and run --ignored"]
    fn piper_speaks_at_the_requested_rate() {
        // Piper varies its timing between runs, so compare averages.
        let engine = PiperEngine::new(&models());
        assert_speaks_at_the_requested_rate(&engine, crate::voices::DEFAULT_VOICE_ID, 4);
    }

    #[test]
    #[ignore = "needs the installed Kokoro model; set TALE_KOKORO_MODELS and run --ignored"]
    fn kokoro_speaks_at_the_requested_rate() {
        let engine = KokoroProvider::new(&models(), crate::voices::kokoro::pinned());
        assert_speaks_at_the_requested_rate(&engine, "kokoro:af_bella", 1);
        assert_speaks_at_the_requested_rate(&engine, "kokoro:bm_george", 1);
    }
}
