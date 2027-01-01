//! Bounds the silence engines render around each sentence.
//!
//! Neural voices pad their output, and the padding of two neighbours adds up to
//! an audible hole between sentences. Only samples below [`QUIET`] are removed,
//! and a margin stays on both sides, so no speech is cut.

/// Amplitude treated as silence, about -46 dBFS: just above the hiss Piper
/// voices leave after a sentence.
const QUIET: f32 = 0.005;
/// Silence kept before the first audible sample, protecting soft onsets.
const LEAD_SECONDS: f32 = 0.030;
/// Longest silence kept after the last audible sample: the sentence pause.
const TAIL_SECONDS: f32 = 0.100;

/// Shortens leading and trailing silence of mono `samples` to those bounds.
///
/// Entirely silent audio is returned unchanged.
pub(crate) fn trim_edge_silence(mut samples: Vec<f32>, sample_rate: u32) -> Vec<f32> {
    #[allow(
        clippy::cast_possible_truncation,
        clippy::cast_precision_loss,
        clippy::cast_sign_loss
    )]
    let frames = |seconds: f32| (sample_rate as f32 * seconds) as usize;
    let audible = |sample: &f32| sample.abs() > QUIET;
    let (Some(first), Some(last)) = (
        samples.iter().position(audible),
        samples.iter().rposition(audible),
    ) else {
        return samples;
    };
    samples.truncate((last + 1).saturating_add(frames(TAIL_SECONDS)));
    samples.drain(..first.saturating_sub(frames(LEAD_SECONDS)));
    samples
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 1000;

    fn padded(lead: usize, tail: usize) -> Vec<f32> {
        let mut samples = vec![0.001; lead];
        samples.extend([0.5, 0.0, 0.0, -0.5]);
        samples.extend(vec![0.0; tail]);
        samples
    }

    #[test]
    fn long_padding_is_shortened_and_speech_is_untouched() {
        let trimmed = trim_edge_silence(padded(300, 400), RATE);
        assert_eq!(trimmed, padded(30, 100));
    }

    #[test]
    fn short_padding_and_inner_pauses_are_kept() {
        for samples in [padded(0, 0), padded(30, 100), padded(5, 40)] {
            assert_eq!(trim_edge_silence(samples.clone(), RATE), samples);
        }
        let mut pause = vec![0.5];
        pause.extend(vec![0.0; 900]);
        pause.push(0.5);
        assert_eq!(trim_edge_silence(pause.clone(), RATE), pause);
    }

    #[test]
    fn silent_or_empty_audio_is_unchanged() {
        assert_eq!(trim_edge_silence(Vec::new(), RATE), Vec::<f32>::new());
        assert_eq!(trim_edge_silence(vec![0.0; 500], RATE).len(), 500);
    }
}
