//! Bounded in-memory reuse of synthesized sentences.
//!
//! The cache outlives any one queue. Buffers share their sample memory with
//! the sink, so a cached sentence that is queued for playback is held once.

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};

use super::Sound;
use crate::tts::{PcmBuffer, SynthesisRequest};

/// Default memory bound: about 5 to 12 minutes of mono speech.
const DEFAULT_BYTES: usize = 64 * 1024 * 1024;

/// Everything that decides what a synthesized sentence sounds like.
///
/// The real text is compared, never only a hash of it.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct AudioKey {
    pub(super) engine: String,
    pub(super) sound: Sound,
    pub(super) text: String,
}

impl AudioKey {
    /// What the engine renders for this key.
    pub(super) fn request(&self) -> SynthesisRequest {
        SynthesisRequest {
            text: self.text.clone(),
            voice: self.sound.voice.voice.clone(),
            rate: self.sound.voice.rate,
        }
    }
}

struct State {
    /// Least recently used first.
    entries: VecDeque<(AudioKey, PcmBuffer)>,
    bytes: usize,
    /// Bumped by every invalidation.
    epoch: u64,
}

/// Synthesized audio kept for reuse, least recently used evicted first.
pub struct AudioCache {
    max_bytes: usize,
    state: Mutex<State>,
}

impl Default for AudioCache {
    fn default() -> Self {
        Self::new(DEFAULT_BYTES)
    }
}

impl AudioCache {
    /// An empty cache holding at most `max_bytes` of samples and their text.
    #[must_use]
    pub fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            state: Mutex::new(State {
                entries: VecDeque::new(),
                bytes: 0,
                epoch: 0,
            }),
        }
    }

    /// Drops everything, and refuses results of syntheses that began before
    /// this call. Call after installed voice files change.
    pub fn invalidate(&self) {
        let mut state = self.lock();
        state.entries.clear();
        state.bytes = 0;
        state.epoch += 1;
    }

    /// Read before a synthesis begins and pass to [`AudioCache::insert`].
    pub(super) fn epoch(&self) -> u64 {
        self.lock().epoch
    }

    pub(super) fn get(&self, key: &AudioKey) -> Option<PcmBuffer> {
        let mut state = self.lock();
        let found = state.entries.iter().position(|(held, _)| held == key)?;
        let entry = state.entries.remove(found)?;
        let buffer = entry.1.clone();
        state.entries.push_back(entry);
        Some(buffer)
    }

    pub(super) fn insert(&self, key: AudioKey, buffer: PcmBuffer, epoch: u64) {
        let cost = cost(&key, &buffer);
        let mut state = self.lock();
        if epoch != state.epoch || cost > self.max_bytes {
            return;
        }
        if let Some(found) = state.entries.iter().position(|(held, _)| *held == key)
            && let Some((held, old)) = state.entries.remove(found)
        {
            state.bytes -= self::cost(&held, &old);
        }
        while state.bytes + cost > self.max_bytes {
            let Some((held, old)) = state.entries.pop_front() else {
                break;
            };
            state.bytes -= self::cost(&held, &old);
        }
        state.bytes += cost;
        state.entries.push_back((key, buffer));
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        // No code panics while holding the lock, and the state stays coherent.
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn cost(key: &AudioKey, buffer: &PcmBuffer) -> usize {
    buffer.byte_len() + key.text.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::{Enhancement, VoiceSettings};

    fn sound(voice: &str, rate: f32, enhancement: Enhancement) -> Sound {
        let voice = VoiceSettings {
            voice: voice.into(),
            rate,
        };
        Sound { voice, enhancement }
    }

    fn key(text: &str) -> AudioKey {
        AudioKey {
            engine: "engine".into(),
            sound: sound("voice", 1.0, Enhancement::On),
            text: text.into(),
        }
    }

    /// Costs 41 bytes under a one-letter key.
    fn buffer() -> PcmBuffer {
        PcmBuffer {
            sample_rate: 1000,
            channels: 1,
            samples: vec![0.0; 10].into(),
        }
    }

    #[test]
    fn every_part_of_the_key_must_match() {
        let cache = AudioCache::default();
        cache.insert(key("a"), buffer(), cache.epoch());
        assert!(cache.get(&key("a")).is_some());
        let others = [
            AudioKey {
                engine: "other".into(),
                ..key("a")
            },
            AudioKey {
                sound: sound("other", 1.0, Enhancement::On),
                ..key("a")
            },
            AudioKey {
                sound: sound("voice", 1.000_000_1, Enhancement::On),
                ..key("a")
            },
            AudioKey {
                sound: sound("voice", 1.0, Enhancement::Boost),
                ..key("a")
            },
            key("b"),
        ];
        for other in others {
            assert!(cache.get(&other).is_none(), "{other:?}");
        }
    }

    #[test]
    fn a_hit_shares_the_samples() {
        let cache = AudioCache::default();
        let stored = buffer();
        cache.insert(key("a"), stored.clone(), cache.epoch());
        let found = cache.get(&key("a")).unwrap();
        assert!(std::sync::Arc::ptr_eq(&found.samples, &stored.samples));
    }

    #[test]
    fn the_least_recently_used_entry_leaves_first() {
        let cache = AudioCache::new(90);
        cache.insert(key("a"), buffer(), 0);
        cache.insert(key("b"), buffer(), 0);
        // Replacing an entry does not count it twice.
        cache.insert(key("b"), buffer(), 0);
        assert!(cache.get(&key("a")).is_some());
        cache.insert(key("c"), buffer(), 0);
        assert!(cache.get(&key("b")).is_none());
        assert!(cache.get(&key("a")).is_some());
        assert!(cache.get(&key("c")).is_some());
    }

    #[test]
    fn an_entry_larger_than_the_bound_is_refused_and_evicts_nothing() {
        let cache = AudioCache::new(50);
        cache.insert(key("a"), buffer(), 0);
        cache.insert(key(&"long".repeat(20)), buffer(), 0);
        assert!(cache.get(&key("a")).is_some());
        assert!(cache.get(&key(&"long".repeat(20))).is_none());
    }

    #[test]
    fn invalidation_clears_and_refuses_older_results() {
        let cache = AudioCache::default();
        let before = cache.epoch();
        cache.insert(key("a"), buffer(), before);
        cache.invalidate();
        assert!(cache.get(&key("a")).is_none());
        cache.insert(key("a"), buffer(), before);
        assert!(cache.get(&key("a")).is_none());
        cache.insert(key("a"), buffer(), cache.epoch());
        assert!(cache.get(&key("a")).is_some());
    }
}
