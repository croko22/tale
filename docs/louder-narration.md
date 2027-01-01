# Louder narration

Volume up to 200%, a voice boost for noisy places and weak voices, and a Settings dialog that
controls how far the volume goes.

Status: approved on 2027-01-01 and implemented. The listening check of every voice is still open.

## Goal

Hear narration clearly when the voice, the speakers, or the room make it hard: more volume than
100%, clearer speech in noise and from weaker voices, and a setting for how loud Tale may go.

## What exists today

- Volume goes from 0 to 100%. rodio's player multiplies the finished audio by it, live.
- **Enhance voice** (`src-tauri/src/tts/enhance.rs`, on by default) removes rumble, moves every
  sentence to -18 LUFS, compresses it gently, and limits peaks to -1 dBFS.

So an enhanced sentence already peaks close to full scale. Multiplying it by 2 would reach 1.78 times
full scale, which distorts. Going over 100% needs a limiter after the volume, not just a longer slider.

Volume and boost solve different problems, so this adds both:

| | Volume over 100% | Voice boost |
| --- | --- | --- |
| Helps when | everything is too quiet | words get lost in noise, or a voice sounds dull |
| Does | raises the whole signal, holding peaks back | evens out quiet and loud syllables, lifts the range that carries consonants |
| Applies | immediately, while speaking | restarts the current sentence, as Enhance voice does |

## S1. Volume over 100%

- The volume slider in the player goes from 0 to the volume limit (S3), in steps of 5.
- At 100% and below, the sound is exactly what it is today.
- Above 100%, a limiter keeps every sample at or under -1 dBFS. 200% is +6 dB before limiting; loud
  syllables gain less than quiet ones, so it will not sound twice as loud. Measured on LJSpeech, 200%
  adds 4.4 to 4.9 dB of loudness with Enhance voice on, and about 6 dB with it off.
- A change is heard immediately, without a click, a restart, or a gap. Cached sentences stay valid.
- The volume survives pausing, seeking, changing voice, and restarting Tale.

## S2. Voice boost

- A **Voice boost** checkbox sits under **Enhance voice** in the player's settings. It is off by default.
- Boost builds on the enhancement: turning it on also turns on Enhance voice, and turning Enhance
  voice off also turns off Boost.
- Compared with Enhance voice alone, it compresses harder, cuts some low-mid muddiness, lifts
  presence around 2 to 4 kHz, and aims for a louder target.
- Values, tuned by measuring every catalog voice: 3:1 ratio from -20 dBFS with a 1 ms attack, -2 dB
  near 250 Hz, +4 dB near 3 kHz, -14 LUFS. Gaps between words are turned down by up to 6 dB first.
- Measured over four sentences per voice, it adds 3.2 dB (Carlfm) to 3.9 dB of loudness to Enhance
  voice. Single sentences gain 2.5 to 4.0 dB.
- It keeps each sentence's exact length, so highlighting stays in step. Silence stays silent, but
  gaps between words rise more than the words do, by 2 to 3 dB on average, so a voice with audible
  hiss has a little more of it.
- It cannot fix mispronunciation, a robotic tone, or noise recorded in the voice itself.

## S3. Settings dialog

- A **Settings** button at the bottom of the sidebar opens a native `<dialog>`. The book stays open
  and narration keeps playing behind it.
- It has one section for now, **Sound**, with one setting, **Maximum volume**: 100% (default), 150%,
  or 200%. It includes the note "High volume can damage your hearing, especially with headphones."
- Raising the limit does not change the current volume; it only lets the slider go further.
- Lowering it below the current volume brings the volume down to the limit immediately.
- Theme, text size, and interface size stay under **Aa**, next to the book they change.

## S4. Saving and failures

- New settings keys: `voice.volume_limit` and `voice.boost`. No schema migration.
- A missing or invalid limit means 100%; a missing or invalid boost means off. A stored volume above
  the limit is read as the limit.
- Lowering the limit and the volume is one database write, so neither can be saved alone.
- If saving fails, the control returns to the last saved value and the error is shown, as today.

## Implementation notes

- **Volume:** keep rodio's player volume at or under 1.0 and apply the part above 1.0, with its
  limiter, in the source `RodioSink` appends. The whole sentence is in memory, so the limiter can look
  ahead without delaying the sound. Work out peaks when the sentence is appended; the audio callback
  must not allocate or wait. rodio's own `limit` has no look-ahead, so peaks could pass the ceiling.
- **Boost:** it changes how a sentence sounds, so it belongs in `Sound`, which keeps the cache right.
  Replace `enhance: bool` with a three-value mode (off, enhance, boost), so boost without enhancement
  cannot be expressed. Share the existing filters and limiter in `enhance.rs`.
- **Validation:** `validate_volume` accepts 0.0 to 2.0, and `Narration` applies the limit. Update the
  matching 0 to 1 checks in `src/audio/narration.ts`.

## Checks

- **Volume:** at 100% and below, samples equal today's output. At 150% and 200%, no sample passes
  -1 dBFS for loud, quiet, and single-peak audio, including when the volume changes mid-sentence.
- **Boost:** the length is unchanged, no sample passes -1 dBFS, and silence stays silent. Each catalog
  voice measures at least 3 dB louder than with Enhance voice alone.
- **Cache:** switching boost never plays audio made with the other mode.
- **Settings:** limits, clamping, invalid stored values, and a failed save; the dialog by keyboard.
- **By ear:** every voice at 100% and 200%, with and without boost, on speakers and headphones,
  listening for pumping, harshness, and raised hiss.

## Delivery

1. Volume over 100% with the Settings dialog (S1, S3, S4).
2. Voice boost (S2, S4).

Each ships with its tests and its part of the user guide.

## Left out

- An equalizer or adjustable boost strength.
- Measuring room noise through the microphone.
- A different volume or boost per voice or per book.
- Moving the existing appearance controls into Settings.
