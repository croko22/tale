//! Volume over 100%: gain that holds peaks back instead of distorting.
//!
//! The whole sentence is in memory when it is queued, so its peaks are followed
//! once, ahead of playback. The audio callback then only divides and multiplies,
//! and the volume can change at any sample without the output passing
//! [`CEILING`] and without delaying the sound.

use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};

use crate::tts::enhance::CEILING;

/// How quickly the gain gives way ahead of a peak.
const ATTACK_SECONDS: f32 = 0.005;
/// How slowly it comes back after one: long against a pitch period, so the gain
/// follows syllables and not the waveform itself.
const RELEASE_SECONDS: f32 = 0.200;
/// Time a change from 100% to 200% takes, so moving the slider never clicks.
const RAMP_SECONDS: f32 = 0.010;

/// The part of the volume over 100%, shared by every queued sentence.
#[derive(Clone)]
pub(super) struct Boost(Arc<AtomicU32>);

impl Boost {
    /// Starts at 100%, which leaves the audio alone.
    pub(super) fn new() -> Self {
        Self(Arc::new(AtomicU32::new(1.0_f32.to_bits())))
    }

    /// Takes `volume` from now on; anything up to 1.0 leaves the audio alone.
    pub(super) fn set(&self, volume: f32) {
        self.0.store(volume.max(1.0).to_bits(), Ordering::Relaxed);
    }

    /// The current gain, at least 1.0.
    pub(super) fn get(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
}

/// Amplifies one sentence by a [`Boost`] that can change while it plays.
pub(super) struct Amplifier {
    boost: Boost,
    /// Peak level around each frame, never under the frame itself.
    envelope: Vec<f32>,
    gain: f32,
    /// Largest change of `gain` in one frame.
    step: f32,
}

impl Amplifier {
    /// Follows the peaks of interleaved `samples`.
    pub(super) fn new(boost: Boost, samples: &[f32], channels: usize, sample_rate: u32) -> Self {
        #[allow(clippy::cast_precision_loss)]
        let rate = sample_rate as f32;
        Self {
            envelope: envelope(samples, channels.max(1), rate),
            gain: boost.get(),
            step: 1.0 / (RAMP_SECONDS * rate).max(1.0),
            boost,
        }
    }

    /// Moves on to `frame` and returns what its samples are multiplied by.
    pub(super) fn advance(&mut self, frame: usize) -> f32 {
        let target = self.boost.get();
        self.gain += (target - self.gain).clamp(-self.step, self.step);
        if self.gain <= 1.0 {
            return 1.0;
        }
        let peak = self.envelope.get(frame).copied().unwrap_or(1.0);
        // A hair under the ceiling, so rounding cannot step over it.
        self.gain.min(CEILING * (1.0 - 1e-6) / peak)
    }
}

/// The level of every frame's loudest sample, ramping up ahead of peaks and
/// decaying after them. It only ever lies on or over the samples.
fn envelope(samples: &[f32], channels: usize, rate: f32) -> Vec<f32> {
    let mut levels: Vec<f32> = samples
        .chunks(channels)
        .map(|frame| frame.iter().fold(0.0, |peak, x| x.abs().max(peak)))
        .collect();
    let follow = |level: &mut f32, previous: &mut f32, keep: f32| {
        *level = level.max(*previous * keep);
        *previous = *level;
    };
    let (attack, release) = (keep(ATTACK_SECONDS, rate), keep(RELEASE_SECONDS, rate));
    let mut next = 0.0;
    for level in levels.iter_mut().rev() {
        follow(level, &mut next, attack);
    }
    let mut previous = 0.0;
    for level in &mut levels {
        follow(level, &mut previous, release);
    }
    levels
}

/// Share of a level left one frame later when it decays over `seconds`.
fn keep(seconds: f32, rate: f32) -> f32 {
    (-1.0 / (seconds * rate).max(1.0)).exp()
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 24_000;

    /// A 200 Hz tone at `level`, half a second long.
    fn tone(level: f32) -> Vec<f32> {
        #[allow(clippy::cast_precision_loss)]
        (0..12_000)
            .map(|i| level * (std::f32::consts::TAU * 200.0 * i as f32 / 24_000.0).sin())
            .collect()
    }

    /// Plays `samples`, calling `at` before each one with the live volume.
    fn play(samples: &[f32], volume: f32, mut at: impl FnMut(usize, &Boost)) -> Vec<f32> {
        let boost = Boost::new();
        boost.set(volume);
        let mut amplifier = Amplifier::new(boost.clone(), samples, 1, RATE);
        (samples.iter().enumerate())
            .map(|(i, x)| {
                at(i, &boost);
                x * amplifier.advance(i)
            })
            .collect()
    }

    fn peak(samples: &[f32]) -> f32 {
        samples.iter().fold(0.0, |peak, x| x.abs().max(peak))
    }

    #[test]
    fn up_to_full_volume_every_sample_is_untouched() {
        let mut samples = tone(1.0);
        samples[6_000] = 1.7;
        for volume in [0.0, 0.5, 1.0] {
            assert_eq!(play(&samples, volume, |_, _| ()), samples, "{volume}");
        }
    }

    #[test]
    fn quiet_audio_gets_the_whole_gain() {
        let samples = tone(0.2);
        for volume in [1.5, 2.0] {
            let heard = play(&samples, volume, |_, _| ());
            for (out, x) in heard.iter().zip(&samples) {
                assert!((out - x * volume).abs() < 1e-6);
            }
        }
    }

    #[test]
    fn no_sample_passes_the_ceiling() {
        let mut spike = tone(0.1);
        spike[6_000] = 1.0;
        let mut bursts = tone(0.9);
        bursts[3_000..6_000].fill(0.0);
        for samples in [tone(0.89), tone(1.0), spike, bursts, vec![1.0; 50]] {
            for volume in [1.05, 1.5, 2.0] {
                let loudest = peak(&play(&samples, volume, |_, _| ()));
                assert!(loudest <= CEILING, "{volume}: {loudest}");
            }
        }
    }

    #[test]
    fn a_spike_only_turns_down_what_surrounds_it() {
        let mut samples = tone(0.1);
        samples[6_000] = 0.9;
        let heard = play(&samples, 2.0, |_, _| ());
        let far = 1_030;
        assert!((heard[far] - samples[far] * 2.0).abs() < 1e-6);
        // Close ahead of the spike the gain has already given way.
        assert!((heard[5_990] / samples[5_990]) < 1.2);
    }

    #[test]
    fn a_steady_loud_tone_keeps_its_shape() {
        let samples = tone(0.9);
        let heard = play(&samples, 2.0, |_, _| ());
        // Gain at neighboring quarter periods differs by less than 0.2 dB.
        let gain = |i: usize| heard[i] / samples[i];
        for quarter in (3_030..9_000)
            .step_by(30)
            .filter(|i| samples[*i].abs() > 0.1)
        {
            let change = gain(quarter + 60) / gain(quarter);
            assert!((0.977..1.024).contains(&change), "{quarter}: {change}");
        }
    }

    #[test]
    fn changing_the_volume_mid_sentence_is_smooth_and_stays_under_the_ceiling() {
        let samples = vec![0.3; 12_000];
        let heard = play(&samples, 1.0, |i, boost| match i {
            3_000 => boost.set(2.0),
            9_000 => boost.set(1.0),
            _ => {}
        });
        for pair in heard.windows(2) {
            assert!((pair[1] - pair[0]).abs() < 0.002, "{pair:?}");
        }
        assert!((heard[6_000] - 0.6).abs() < 1e-6);
        assert_eq!(heard[11_999], 0.3);

        let loud = play(&tone(1.0), 2.0, |i, boost| {
            boost.set(if i / 500 % 2 == 0 { 1.5 } else { 2.0 });
        });
        assert!(peak(&loud) <= CEILING);
    }

    #[test]
    fn channels_share_one_gain_and_silence_stays_silent() {
        let boost = Boost::new();
        boost.set(2.0);
        let mut amplifier = Amplifier::new(boost.clone(), &[0.1, 0.9, 0.1, 0.9], 2, RATE);
        assert!(amplifier.advance(0) * 0.9 <= CEILING);
        let mut silent = Amplifier::new(boost, &[0.0; 4], 1, RATE);
        assert_eq!(silent.advance(0) * 0.0, 0.0);
    }
}
