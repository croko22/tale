//! Post-processing of one synthesized sentence: rumble removal, loudness
//! leveling, compression and peak limiting, and for the voice boost also an
//! equalizer for clarity.
//!
//! The whole sentence is in memory, so the limiter looks ahead by reading later
//! samples: nothing is delayed and the length never changes.

#![allow(
    clippy::cast_possible_truncation,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss
)]

use std::f64::consts::{FRAC_1_SQRT_2, PI};

/// Lowest rate the filters are designed for; slower audio is left alone.
const MIN_SAMPLE_RATE: u32 = 8_000;
/// High-pass corner: under the lowest speaking voices (about 85 Hz) by little
/// enough to keep them, and 16 dB down at 30 Hz.
const HIGH_PASS_HZ: f64 = 75.0;
/// Loudness every sentence is moved to before compression (AES TD1008 speech
/// level), and where [`ENHANCE`] leaves it. -16 LUFS was tried first and needed
/// up to 5.7 dB of limiting on real voices.
const TARGET_LUFS: f64 = -18.0;
/// Most a sentence is turned up to level it: enough for a voice 18 dB under the
/// target.
const MAX_BOOST_DB: f64 = 18.0;
/// Most a sentence is turned down.
const MAX_CUT_DB: f64 = 20.0;
/// Quieter than this is silence or hiss and gets no gain.
const SILENCE_LUFS: f64 = -50.0;
/// Width of the soft knee around the threshold.
const KNEE_DB: f64 = 6.0;
/// Longer than a pitch period and near a syllable, so the gain does not pump.
const RELEASE_SECONDS: f64 = 0.150;
/// Level of a gap between words, for speech at [`TARGET_LUFS`].
const PAUSE_DB: f64 = -42.0;
const PAUSE_FRAME_SECONDS: f64 = 0.010;
const PAUSE_MARGIN: usize = 4;
/// -1 dBFS, the headroom EBU R128 asks for.
pub(crate) const CEILING: f32 = 0.891_250_9;
/// How early the limiter starts turning down before a peak.
const LOOKAHEAD_SECONDS: f64 = 0.005;
/// How fast the limiter lets go after a peak.
const LIMITER_RELEASE_SECONDS: f64 = 0.050;
/// Ramp on both edges, short against the silence kept around a sentence.
const FADE_SECONDS: f64 = 0.003;

/// How strongly a sentence is processed.
pub(crate) struct Profile {
    /// Bells as center in hertz, gain in decibels, and Q.
    bells: &'static [(f64, f64, f64)],
    /// Where compression starts, for speech at [`TARGET_LUFS`].
    threshold_db: f64,
    ratio: f64,
    attack_seconds: f64,
    /// Most gain compression may be made up with, counting the leveling.
    max_gain_db: f64,
    /// Most the gaps between words are turned down before compression, which
    /// would otherwise bring up their hiss.
    pause_cut_db: f64,
    /// Loudness after makeup gain.
    target_lufs: f64,
}

/// An even level that still sounds natural.
pub(crate) const ENHANCE: Profile = Profile {
    bells: &[],
    // 4 dB over the target: the loud syllables.
    threshold_db: -14.0,
    // The usual gentle ratio for speech.
    ratio: 2.0,
    // Slow enough to leave consonant onsets, fast enough to catch a syllable.
    attack_seconds: 0.010,
    max_gain_db: MAX_BOOST_DB,
    pause_cut_db: 0.0,
    target_lufs: TARGET_LUFS,
};

/// Words that stay clear in a noisy place or from a dull voice.
pub(crate) const BOOST: Profile = Profile {
    // Less of what muddies vowels, more of what carries consonants.
    bells: &[(250.0, -2.0, 1.0), (3_000.0, 4.0, 0.8)],
    // Low enough to even out quiet syllables too.
    threshold_db: -20.0,
    ratio: 3.0,
    // Catches consonants the equalizer lifted, which the limiter would hit hard.
    attack_seconds: 0.001,
    max_gain_db: 26.0,
    pause_cut_db: 6.0,
    target_lufs: -14.0,
};

/// What one pass changed, for measurements.
#[derive(Debug, Clone, Copy, Default)]
#[cfg_attr(not(all(test, feature = "neural-tts")), allow(dead_code))]
pub(crate) struct Report {
    /// Samples the limiter turned down.
    pub(crate) limited: usize,
    /// Deepest limiter gain reduction in decibels.
    pub(crate) limiter_db: f32,
    /// Deepest compressor gain reduction in decibels.
    pub(crate) compressor_db: f32,
}

/// Enhances mono `samples` in place, keeping their exact length and timing.
///
/// Audio under 8 kHz is returned unchanged, apart from non-finite samples,
/// which always become silence.
pub(crate) fn enhance(samples: &mut [f32], sample_rate: u32, profile: &Profile) -> Report {
    for sample in samples.iter_mut().filter(|sample| !sample.is_finite()) {
        *sample = 0.0;
    }
    if sample_rate < MIN_SAMPLE_RATE {
        return Report::default();
    }
    let rate = f64::from(sample_rate);
    high_pass(rate).apply(samples);
    for &(hertz, gain_db, q) in profile.bells {
        bell(rate, hertz, gain_db, q).apply(samples);
    }

    // Level first, so the compressor threshold means the same for every voice.
    let level = integrated_loudness(samples, sample_rate).filter(|lufs| *lufs > SILENCE_LUFS);
    let gain_db = level.map_or(0.0, |lufs| bounded(TARGET_LUFS - lufs));
    apply_gain(samples, gain_db);

    if profile.pause_cut_db > 0.0 {
        soften_pauses(samples, rate, profile.pause_cut_db);
    }
    let compressor_db = compress(samples, rate, profile);
    // Makeup: restore what compression took and go on to the target. The bounds
    // move with the target, so a louder one is not taken from a quiet voice.
    if level.is_some()
        && let Some(lufs) = integrated_loudness(samples, sample_rate)
    {
        let raise_db = profile.target_lufs - TARGET_LUFS;
        let total_db = (gain_db + TARGET_LUFS - lufs).clamp(-MAX_CUT_DB, profile.max_gain_db);
        let makeup_db = total_db - gain_db;
        apply_gain(samples, makeup_db + raise_db);
    }

    let (limited, limiter_db) = limit(samples, rate);
    fade_edges(samples, rate);
    Report {
        limited,
        limiter_db,
        compressor_db,
    }
}

fn bounded(gain_db: f64) -> f64 {
    gain_db.clamp(-MAX_CUT_DB, MAX_BOOST_DB)
}

fn apply_gain(samples: &mut [f32], gain_db: f64) {
    let gain = 10.0_f64.powf(gain_db / 20.0);
    for sample in samples {
        *sample = (f64::from(*sample) * gain) as f32;
    }
}

/// A second-order filter, `b` over `1, a`.
#[derive(Clone, Copy)]
struct Biquad {
    b: [f64; 3],
    a: [f64; 2],
}

impl Biquad {
    /// Filters in place from a silent start (transposed direct form II).
    fn apply(self, samples: &mut [f32]) {
        let mut state = [0.0; 2];
        for sample in samples {
            *sample = self.step(f64::from(*sample), &mut state) as f32;
        }
    }

    fn step(self, input: f64, state: &mut [f64; 2]) -> f64 {
        let output = self.b[0] * input + state[0];
        state[0] = self.b[1] * input - self.a[0] * output + state[1];
        state[1] = self.b[2] * input - self.a[1] * output;
        output
    }
}

/// Second-order Butterworth high-pass (bilinear transform, Q = 1/sqrt 2).
fn high_pass(rate: f64) -> Biquad {
    let k = (PI * HIGH_PASS_HZ / rate).tan();
    let a0 = 1.0 + k / FRAC_1_SQRT_2 + k * k;
    Biquad {
        b: [1.0 / a0, -2.0 / a0, 1.0 / a0],
        a: [
            2.0 * (k * k - 1.0) / a0,
            (1.0 - k / FRAC_1_SQRT_2 + k * k) / a0,
        ],
    }
}

/// A bell that changes the level around `hertz` by `gain_db` (RBJ cookbook).
fn bell(rate: f64, hertz: f64, gain_db: f64, q: f64) -> Biquad {
    let gain = 10.0_f64.powf(gain_db / 40.0);
    let angle = 2.0 * PI * hertz / rate;
    let alpha = angle.sin() / (2.0 * q);
    let a0 = 1.0 + alpha / gain;
    let middle = -2.0 * angle.cos() / a0;
    Biquad {
        b: [(1.0 + alpha * gain) / a0, middle, (1.0 - alpha * gain) / a0],
        a: [middle, (1.0 - alpha / gain) / a0],
    }
}

/// The two K-weighting filters of ITU-R BS.1770, designed for `rate`.
///
/// The analog parameters reproduce the standard's 48 kHz coefficient tables;
/// they are the ones published with libebur128.
fn k_weighting(rate: f64) -> [Biquad; 2] {
    // Stage 1: high shelf modelling the head.
    let (f0, gain_db, q) = (
        1_681.974_450_955_533,
        3.999_843_853_973_347,
        0.707_175_236_955_419_6,
    );
    let k = (PI * f0 / rate).tan();
    let high = 10.0_f64.powf(gain_db / 20.0);
    let band = high.powf(0.499_666_774_154_541_6);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad {
        b: [
            (high + band * k / q + k * k) / a0,
            2.0 * (k * k - high) / a0,
            (high - band * k / q + k * k) / a0,
        ],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    // Stage 2: the revised low-frequency B-weighting high-pass.
    let (f0, q) = (38.135_470_876_024_44, 0.500_327_037_323_877_3);
    let k = (PI * f0 / rate).tan();
    let a0 = 1.0 + k / q + k * k;
    let low = Biquad {
        b: [1.0, -2.0, 1.0],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    };
    [shelf, low]
}

/// Integrated loudness in LUFS (ITU-R BS.1770-4), or `None` when there is
/// nothing to measure. Audio shorter than one block is measured whole.
fn integrated_loudness(samples: &[f32], sample_rate: u32) -> Option<f64> {
    let rate = f64::from(sample_rate);
    let [shelf, low] = k_weighting(rate);
    let (mut first, mut second) = ([0.0; 2], [0.0; 2]);
    let power: Vec<f64> = samples
        .iter()
        .map(|&x| {
            let weighted = low.step(shelf.step(f64::from(x), &mut first), &mut second);
            weighted * weighted
        })
        .collect();
    let mean = |values: &[f64]| values.iter().sum::<f64>() / values.len() as f64;
    let lufs = |power: f64| -0.691 + 10.0 * power.log10();

    // 400 ms blocks overlapping by three quarters.
    let block = (rate * 0.4).round() as usize;
    let step = ((rate * 0.1).round() as usize).max(1);
    if power.len() < block || block == 0 {
        let whole = mean(&power);
        return (whole > 0.0).then(|| lufs(whole));
    }
    // Absolute gate at -70 LUFS, then 10 LU under what passed it.
    let mut blocks: Vec<f64> = power
        .windows(block)
        .step_by(step)
        .map(mean)
        .filter(|&block| lufs(block) > -70.0)
        .collect();
    if blocks.is_empty() {
        return None;
    }
    let gate = lufs(mean(&blocks)) - 10.0;
    blocks.retain(|&block| lufs(block) > gate);
    (!blocks.is_empty()).then(|| lufs(mean(&blocks)))
}

/// Share of the previous value a one-pole smoother keeps per sample.
fn smoothing(seconds: f64, rate: f64) -> f64 {
    (-1.0 / (seconds * rate)).exp()
}

/// Turns down what stays under [`PAUSE_DB`], a decibel for each decibel, by at
/// most `most_db`. Words keep [`PAUSE_MARGIN`] frames on both sides, so soft
/// starts and endings are not cut.
fn soften_pauses(samples: &mut [f32], rate: f64, most_db: f64) {
    let frame = ((rate * PAUSE_FRAME_SECONDS).round() as usize).max(1);
    let cuts: Vec<f64> = samples
        .chunks(frame)
        .map(|chunk| {
            let power = chunk.iter().map(|&x| f64::from(x).powi(2)).sum::<f64>();
            let level = 10.0 * (power / chunk.len() as f64).log10();
            (PAUSE_DB - level).clamp(0.0, most_db)
        })
        .collect();
    let cuts: Vec<f64> = (0..cuts.len())
        .map(|i| {
            let end = (i + PAUSE_MARGIN + 1).min(cuts.len());
            let near = &cuts[i.saturating_sub(PAUSE_MARGIN)..end];
            near.iter().copied().fold(most_db, f64::min)
        })
        .collect();
    // Glide between the middles of the frames.
    for (i, sample) in samples.iter_mut().enumerate() {
        let position = (i as f64 / frame as f64 - 0.5).clamp(0.0, (cuts.len() - 1) as f64);
        let (left, part) = (position as usize, position.fract());
        let right = (left + 1).min(cuts.len() - 1);
        let cut = cuts[left] + part * (cuts[right] - cuts[left]);
        *sample = (f64::from(*sample) * 10.0_f64.powf(-cut / 20.0)) as f32;
    }
}

/// Feed-forward soft-knee compressor with the reduction smoothed in decibels
/// (Giannoulis, Massberg and Reiss, JAES 2012). Returns the deepest reduction.
fn compress(samples: &mut [f32], rate: f64, profile: &Profile) -> f32 {
    let attack = smoothing(profile.attack_seconds, rate);
    let release = smoothing(RELEASE_SECONDS, rate);
    let slope = 1.0 - 1.0 / profile.ratio;
    let (mut reduction, mut deepest) = (0.0_f64, 0.0_f64);
    for sample in samples {
        let over = 20.0 * f64::from(sample.abs()).log10() - profile.threshold_db;
        let wanted = if over <= -KNEE_DB / 2.0 {
            0.0
        } else if over < KNEE_DB / 2.0 {
            slope * (over + KNEE_DB / 2.0).powi(2) / (2.0 * KNEE_DB)
        } else {
            slope * over
        };
        let keep = if wanted > reduction { attack } else { release };
        reduction = wanted + keep * (reduction - wanted);
        deepest = deepest.max(reduction);
        *sample = (f64::from(*sample) * 10.0_f64.powf(-reduction / 20.0)) as f32;
    }
    deepest as f32
}

/// Holds every sample under [`CEILING`] by moving the gain, never by clipping.
/// Returns how many samples were turned down and the deepest reduction.
fn limit(samples: &mut [f32], rate: f64) -> (usize, f32) {
    // A hair under the ceiling, so rounding cannot step over it.
    let ceiling = CEILING * (1.0 - 1e-6);
    let mut gain: Vec<f32> = samples
        .iter()
        .map(|x| (ceiling / x.abs()).min(1.0))
        .collect();
    // Backwards: ramp down ahead of each peak.
    let ramp = (1.0 / (LOOKAHEAD_SECONDS * rate)) as f32;
    let mut next = 1.0_f32;
    for value in gain.iter_mut().rev() {
        *value = value.min(next + ramp);
        next = *value;
    }
    // Forwards: recover smoothly after it. Both passes only lower the gain.
    let release = smoothing(LIMITER_RELEASE_SECONDS, rate) as f32;
    let mut previous = 1.0_f32;
    let (mut limited, mut lowest) = (0, 1.0_f32);
    for (sample, value) in samples.iter_mut().zip(gain) {
        previous = value.min(1.0 - (1.0 - previous) * release);
        // Ignore the inaudible end of the release (under 0.1 dB).
        limited += usize::from(previous < 0.989);
        lowest = lowest.min(previous);
        *sample *= previous;
    }
    (limited, -20.0 * lowest.log10())
}

/// Short ramps to zero, so back-to-back sentences never click.
fn fade_edges(samples: &mut [f32], rate: f64) {
    let length = ((rate * FADE_SECONDS) as usize).min(samples.len() / 2);
    let end = samples.len();
    for i in 0..length {
        let weight = i as f32 / length as f32;
        samples[i] *= weight;
        samples[end - 1 - i] *= weight;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 24_000;

    fn tone(rate: u32, hertz: f32, amplitude: f32, length: usize) -> Vec<f32> {
        (0..length)
            .map(|i| amplitude * (std::f32::consts::TAU * hertz * i as f32 / rate as f32).sin())
            .collect()
    }

    /// Harmonics of a 150 Hz voice in syllables, with soft edges.
    fn speech(rate: u32, amplitude: f32, seconds: f32) -> Vec<f32> {
        let length = (rate as f32 * seconds) as usize;
        (0..length)
            .map(|i| {
                let time = i as f32 / rate as f32;
                let phase = std::f32::consts::TAU * 150.0 * time;
                let syllable = (std::f32::consts::PI * 4.0 * time).sin().abs();
                let voice = phase.sin() + 0.5 * (2.0 * phase).sin() + 0.3 * (5.0 * phase).sin();
                amplitude * syllable * voice / 1.8
            })
            .collect()
    }

    fn enhanced(samples: &[f32], rate: u32) -> Vec<f32> {
        let mut output = samples.to_vec();
        enhance(&mut output, rate, &ENHANCE);
        output
    }

    fn boosted(samples: &[f32], rate: u32) -> Vec<f32> {
        let mut output = samples.to_vec();
        enhance(&mut output, rate, &BOOST);
        output
    }

    fn loudness(samples: &[f32], rate: u32) -> f64 {
        integrated_loudness(samples, rate).unwrap()
    }

    fn peak(samples: &[f32]) -> f32 {
        samples.iter().fold(0.0, |most, x| most.max(x.abs()))
    }

    /// Level in decibels of the `hertz` component over the steady second half.
    fn component(samples: &[f32], rate: u32, hertz: f64) -> f64 {
        let steady = &samples[samples.len() / 2..];
        let (mut real, mut imaginary) = (0.0_f64, 0.0_f64);
        for (i, x) in steady.iter().enumerate() {
            let phase = std::f64::consts::TAU * hertz * i as f64 / f64::from(rate);
            real += f64::from(*x) * phase.cos();
            imaginary += f64::from(*x) * phase.sin();
        }
        20.0 * (2.0 * real.hypot(imaginary) / steady.len() as f64).log10()
    }

    #[test]
    fn meter_reads_the_bs1770_reference_tone() {
        for rate in [16_000, 22_050, 24_000, 48_000] {
            let reference = tone(rate, 997.0, 1.0, rate as usize * 3);
            let read = loudness(&reference, rate);
            assert!((read + 3.01).abs() < 0.1, "{rate}: {read}");
        }
    }

    #[test]
    fn meter_gates_out_pauses() {
        let mut paused = tone(RATE, 997.0, 0.2, 48_000);
        let spoken = loudness(&paused, RATE);
        paused.extend(vec![0.0; 96_000]);
        assert!((loudness(&paused, RATE) - spoken).abs() < 0.5);
    }

    #[test]
    fn rumble_falls_and_the_voice_band_stays_even() {
        let frequencies = [30.0, 200.0, 1000.0, 4000.0];
        let mut mix = vec![0.0; 96_000];
        for hertz in frequencies {
            for (out, x) in mix.iter_mut().zip(tone(RATE, hertz, 0.03, 96_000)) {
                *out += x;
            }
        }
        let output = enhanced(&mix, RATE);
        let change: Vec<f64> = frequencies
            .iter()
            .map(|&hertz| {
                component(&output, RATE, f64::from(hertz)) - component(&mix, RATE, f64::from(hertz))
            })
            .collect();
        for voice in &change[1..] {
            assert!(voice - change[0] >= 12.0, "{change:?}");
            assert!((voice - change[2]).abs() < 1.0, "{change:?}");
        }
    }

    #[test]
    fn copies_twelve_decibels_apart_come_out_level() {
        let loud = speech(RATE, 0.4, 3.0);
        let quiet = speech(RATE, 0.1, 3.0);
        let a = loudness(&enhanced(&loud, RATE), RATE);
        let b = loudness(&enhanced(&quiet, RATE), RATE);
        assert!((a - b).abs() < 1.0, "{a} {b}");
        assert!((a - TARGET_LUFS).abs() < 1.0, "{a}");
    }

    #[test]
    fn a_sentence_shorter_than_one_block_is_leveled() {
        let short = tone(RATE, 500.0, 0.05, 4_800);
        let output = enhanced(&short, RATE);
        let read = loudness(&output, RATE);
        assert!((read - TARGET_LUFS).abs() < 1.0, "{read}");
    }

    #[test]
    fn gain_is_bounded_in_both_directions() {
        let faint = tone(RATE, 500.0, 0.008, 48_000);
        let lift = loudness(&enhanced(&faint, RATE), RATE) - loudness(&faint, RATE);
        assert!(lift <= MAX_BOOST_DB + 0.1, "{lift}");
        let huge = tone(RATE, 500.0, 40.0, 48_000);
        let mut output = huge.clone();
        enhance(&mut output, RATE, &ENHANCE);
        // Only MAX_CUT_DB is taken, so this stays well above the target.
        let read = loudness(&output, RATE);
        assert!(read > TARGET_LUFS + 6.0, "{read}");
    }

    #[test]
    fn no_sample_exceeds_the_ceiling_and_peaks_are_not_clipped() {
        let mut impulse = vec![0.0; 24_000];
        impulse[12_000] = 1.0;
        let mut spiky = speech(RATE, 0.1, 2.0);
        spiky[10_000] = 30.0;
        for input in [impulse, spiky, tone(RATE, 200.0, 8.0, 48_000)] {
            assert!(peak(&enhanced(&input, RATE)) <= CEILING);
        }
        // A limited steady tone keeps its shape instead of growing flat tops.
        let output = enhanced(&tone(RATE, 500.0, 40.0, 48_000), RATE);
        let tops = output[24_000..]
            .iter()
            .filter(|x| x.abs() > 0.99 * peak(&output[24_000..]))
            .count();
        assert!(tops < 24_000 / 5, "{tops}");
    }

    #[test]
    fn silence_and_quiet_noise_are_not_lifted() {
        let noise: Vec<f32> = (0..48_000_u32)
            .map(|i| ((i.wrapping_mul(2_654_435_761) >> 16) as f32 / 32_768.0 - 1.0) * 0.002)
            .collect();
        assert!(peak(&enhanced(&noise, RATE)) <= peak(&noise) * 1.2);
        assert_eq!(peak(&enhanced(&vec![0.0; 48_000], RATE)), 0.0);
    }

    #[test]
    fn length_is_kept_and_nothing_is_delayed() {
        for length in [0, 1, 2, 63, 9_599, 9_600, 100_003] {
            assert_eq!(enhanced(&vec![0.5; length], RATE).len(), length);
        }
        let mut click = vec![0.0; 24_000];
        click[9_000] = 0.5;
        let output = enhanced(&click, RATE);
        assert_eq!(peak(&output[9_000..=9_000]), peak(&output));
        assert_eq!(peak(&output[..9_000]), 0.0);
    }

    #[test]
    fn hostile_input_stays_finite() {
        for input in [
            vec![],
            vec![1.0],
            vec![0.0; 100],
            vec![f32::MAX; 100],
            vec![-f32::MAX; 20_000],
            vec![f32::MIN_POSITIVE; 20_000],
            vec![f32::NAN, f32::INFINITY, 0.5],
        ] {
            for rate in [0, 1, 100, RATE] {
                let output = enhanced(&input, rate);
                assert_eq!(output.len(), input.len());
                if rate > 0 {
                    assert!(output.iter().all(|x| x.is_finite()), "{rate}");
                }
            }
        }
    }

    #[test]
    fn edges_stay_near_zero() {
        let soft = speech(RATE, 0.3, 2.0);
        // Edges that are not silent are faded instead of clicking.
        let abrupt = tone(RATE, 100.0, 0.5, 24_123);
        for input in [soft, abrupt, vec![0.5; 24_000]] {
            let output = enhanced(&input, RATE);
            assert!(output[0].abs() < 0.01, "{}", output[0]);
            assert!(output[output.len() - 1].abs() < 0.01);
        }
    }

    #[test]
    fn the_boost_is_louder_clearer_and_more_even() {
        let input = speech(RATE, 0.2, 3.0);
        let (plain, boost) = (enhanced(&input, RATE), boosted(&input, RATE));
        let gain = loudness(&boost, RATE) - loudness(&plain, RATE);
        assert!(gain >= 3.0, "{gain}");

        // Steady tones too quiet to be compressed show the equalizer alone.
        let change = |hertz: f32| {
            let soft = tone(RATE, hertz, 0.001, 24_000);
            let mut output = soft.clone();
            enhance(&mut output, RATE, &BOOST);
            component(&output, RATE, hertz.into()) - component(&soft, RATE, hertz.into())
        };
        let level = change(1_000.0);
        assert!(change(3_000.0) - level > 2.5, "{}", change(3_000.0) - level);
        assert!(change(250.0) - level < -1.5, "{}", change(250.0) - level);

        // A quiet syllable after a loud one is closer to it.
        let mut uneven = tone(RATE, 500.0, 0.4, 48_000);
        uneven[24_000..].iter_mut().for_each(|x| *x *= 0.25);
        let drop = |x: &[f32]| peak(&x[12_000..20_000]) / peak(&x[36_000..44_000]);
        assert!(drop(&boosted(&uneven, RATE)) < 0.75 * drop(&enhanced(&uneven, RATE)));
    }

    #[test]
    fn the_boost_keeps_the_length_the_ceiling_and_silence() {
        let mut spiky = speech(RATE, 0.1, 2.0);
        spiky[10_000] = 30.0;
        let hostile = vec![f32::NAN, f32::INFINITY, 0.5];
        for input in [spiky, tone(RATE, 200.0, 8.0, 48_000), hostile, vec![]] {
            for rate in [8_000, 16_000, 22_050, RATE, 48_000] {
                let output = boosted(&input, rate);
                assert_eq!(output.len(), input.len());
                assert!(peak(&output) <= CEILING, "{rate}");
                assert!(output.iter().all(|x| x.is_finite()), "{rate}");
            }
        }
        assert_eq!(peak(&boosted(&vec![0.0; 48_000], RATE)), 0.0);
    }

    #[test]
    fn softening_pauses_keeps_words_and_their_edges() {
        // A word, a hissing gap, a word.
        let mut input = tone(RATE, 500.0, 0.1, 72_000);
        input[24_000..48_000].iter_mut().for_each(|x| *x *= 0.02);
        let mut output = input.clone();
        soften_pauses(&mut output, RATE.into(), 6.0);
        let cut = |range: std::ops::Range<usize>| {
            20.0 * (peak(&output[range.clone()]) / peak(&input[range])).log10()
        };
        assert!(
            (cut(30_000..42_000) + 6.0).abs() < 0.1,
            "{}",
            cut(30_000..42_000)
        );
        // Words and 30 ms on each side are untouched.
        let margin = RATE as usize * 3 / 100;
        for range in [0..24_000 + margin, 48_000 - margin..72_000] {
            assert_eq!(output[range.clone()], input[range]);
        }
    }

    #[test]
    fn every_sample_rate_works_and_the_result_is_repeatable() {
        for rate in (8_000..=48_000).step_by(50) {
            let input = speech(rate, 0.2, 0.6);
            let output = enhanced(&input, rate);
            assert_eq!(output.len(), input.len(), "{rate}");
            assert!(peak(&output) <= CEILING, "{rate}");
            let read = loudness(&output, rate);
            assert!((read - TARGET_LUFS).abs() < 1.5, "{rate}: {read}");
            assert_eq!(output, enhanced(&input, rate), "{rate}");
        }
    }

    /// Level of the quietest twentieth of a sentence, where hiss would show.
    #[cfg(feature = "neural-tts")]
    fn pauses(samples: &[f32], rate: u32) -> f32 {
        let mut levels: Vec<f32> = samples
            .chunks_exact(rate as usize / 50)
            .map(|block| block.iter().map(|x| x * x).sum::<f32>() / block.len() as f32)
            .filter(|power| *power > 0.0)
            .collect();
        levels.sort_by(f32::total_cmp);
        levels
            .get(levels.len() / 20)
            .map_or(f32::NAN, |x| 10.0 * x.log10())
    }

    /// Prints what the boost does to one sentence, and returns how much louder
    /// it is than the same sentence `enhanced`.
    #[cfg(feature = "neural-tts")]
    fn measure_boost(label: &str, pcm: &crate::tts::PcmBuffer, enhanced: &[f32]) -> f64 {
        let rate = pcm.sample_rate;
        let mut boost = pcm.samples.to_vec();
        let report = enhance(&mut boost, rate, &BOOST);
        let gain = loudness(&boost, rate) - loudness(enhanced, rate);
        println!(
            "{label} boost: {gain:+.1} LU, peak {:.1} dBFS, compressor {:.1} dB, limiter {:.1} dB \
             on {:.2}%, pauses {:.1} -> {:.1} -> {:.1} dBFS",
            20.0 * peak(&boost).log10(),
            report.compressor_db,
            report.limiter_db,
            100.0 * report.limited as f64 / boost.len() as f64,
            pauses(&pcm.samples, rate),
            pauses(enhanced, rate),
            pauses(&boost, rate),
        );
        assert!(peak(&boost) <= CEILING);
        gain
    }

    #[cfg(feature = "neural-tts")]
    #[test]
    #[ignore = "needs installed voices; set TALE_PIPER_MODELS and TALE_KOKORO_MODELS, run --release --ignored"]
    fn measures_real_voices() {
        use std::time::{Duration, Instant};

        use crate::tts::{CancelToken, SynthesisRequest, TtsEngine};
        use crate::tts::{kokoro::KokoroProvider, piper::PiperEngine};

        const SENTENCES: [&str; 4] = [
            "Yes, of course.",
            "Wait!",
            "It was a bright cold day in April, and the clocks were striking thirteen.",
            "Call me Ishmael. Some years ago, never mind how long precisely, having little \
             money in my purse, I thought I would sail about a little and see the world.",
        ];
        let models = |name| std::path::PathBuf::from(std::env::var(name).unwrap());
        let piper = PiperEngine::new(&models("TALE_PIPER_MODELS"));
        let kokoro = KokoroProvider::new(
            &models("TALE_KOKORO_MODELS"),
            crate::voices::kokoro::pinned(),
        );
        let mut voices: Vec<(&dyn TtsEngine, String)> = piper
            .capabilities()
            .voices
            .into_iter()
            .map(|voice| (&piper as &dyn TtsEngine, voice.id))
            .collect();
        for speaker in ["af_bella", "am_michael", "bm_george"] {
            voices.push((&kokoro, format!("kokoro:{speaker}")));
        }
        let db = |x: f32| 20.0 * x.log10();
        let spread = |values: &[f64]| {
            values.iter().copied().fold(f64::MIN, f64::max)
                - values.iter().copied().fold(f64::MAX, f64::min)
        };
        let (mut before, mut after) = (Vec::new(), Vec::new());
        for (engine, voice) in voices {
            let request = |text: &str| SynthesisRequest {
                text: text.into(),
                voice: voice.clone(),
                rate: 1.0,
            };
            // Load the model outside the timing.
            engine
                .synthesize(&request("Ready."), &CancelToken::new())
                .unwrap();
            let (mut synthesis, mut processing) = (Duration::ZERO, Duration::ZERO);
            let (mut limited, mut total) = (0, 0);
            let (mut sum_before, mut sum_after, mut louder) = (0.0, 0.0, 0.0);
            for (index, text) in SENTENCES.iter().enumerate() {
                let start = Instant::now();
                let pcm = engine
                    .synthesize(&request(text), &CancelToken::new())
                    .unwrap();
                synthesis += start.elapsed();
                let mut output = pcm.samples.to_vec();
                let start = Instant::now();
                let report = enhance(&mut output, pcm.sample_rate, &ENHANCE);
                processing += start.elapsed();
                let (input, result) = (
                    loudness(&pcm.samples, pcm.sample_rate),
                    loudness(&output, pcm.sample_rate),
                );
                sum_before += input;
                sum_after += result;
                limited += report.limited;
                total += output.len();
                println!(
                    "{voice} #{index} {:.1}s {} Hz: {input:.1} -> {result:.1} LUFS, peak {:.1} -> {:.1} dBFS, \
                     compressor {:.1} dB, limiter {:.1} dB on {:.2}%",
                    output.len() as f32 / pcm.sample_rate as f32,
                    pcm.sample_rate,
                    db(peak(&pcm.samples)),
                    db(peak(&output)),
                    report.compressor_db,
                    report.limiter_db,
                    100.0 * report.limited as f64 / output.len() as f64,
                );
                assert!(peak(&output) <= CEILING);
                louder += measure_boost(&format!("{voice} #{index}"), &pcm, &output);
            }
            let count = SENTENCES.len() as f64;
            println!("{voice}: the boost adds {:+.1} LU", louder / count);
            assert!(louder / count >= 3.0, "{voice}");
            before.push(sum_before / count);
            after.push(sum_after / count);
            println!(
                "{voice}: mean {:.1} -> {:.1} LUFS, limited {:.2}%, processing {:.2}% of synthesis ({processing:?} of {synthesis:?})",
                sum_before / count,
                sum_after / count,
                100.0 * limited as f64 / total as f64,
                100.0 * processing.as_secs_f64() / synthesis.as_secs_f64(),
            );
        }
        println!(
            "spread between voices: {:.1} -> {:.1} LU",
            spread(&before),
            spread(&after)
        );
    }
}
