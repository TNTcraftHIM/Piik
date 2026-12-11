# mitemite A: singing, accompaniment and lead melody (2026-12-11)

Source: the candidate `mitemite-A` (seed 33), 125.000 s, 48 kHz stereo float. Both stems have its 6,000,000 frames, start at its first sample and are float WAV. Nobody here heard any of it: every figure below is a measurement.

**Tools** (CPU only, Python 3.12 in its own environment): Demucs 4.0.1 with model `htdemucs` (one pass, no random shift, so a rebuild gives the same stems), torch 2.5.1+cpu, soxr 1.2.0 (48 <-> 44.1 kHz); CREPE via torchcrepe 0.0.24 (model `full`, Viterbi) for pitch; librosa 1.0.1 for pYIN (second tracker), onsets and the beat tracker; Whisper large-v3 (transformers 4.57.6, read offline) and pykakasi 2.3.0 to place sections; mido 1.3.3, matplotlib 3.11.2, ffmpeg 8.1 (libmp3lame 192 kb/s).

**Stems**: inst = Demucs drums + bass + other (as `--two-stems` does, not source minus vocals). Source − (vocals + inst) = −26.2 dB of the source's energy (peak 0.099 against a source peak of 0.891). The resampling round trip alone is −62 dB, so the residual is the separator's.

**Melody**: 473 notes, A3 (57) to A5 (81), median length 0.13 s. 89.6 % are on the A major scale; the 49 off it are 16 A#4, 16 G4, 9 C5, 4 C4, 2 D#4, 1 A#3 and 1 F4. Notes cover 98.6 % of the 86.1 s of voiced singing (voiced = CREPE periodicity >= 0.5 and within 35 dB of the loudest frame). Tuning is +3 cents, not corrected.

Notes per section against the lyric's kana: Verse 1 54/57, Pre-Chorus 1 26/26, Chorus 1 94/88, Verse 2 53/57, Pre-Chorus 2 24/26, Chorus 2 89/88, Bridge 30/22, Chorus 3 85/86. Roughly one note per sung kana.

**Grid**: the beat tracker found 308 beats in the accompaniment, and a straight line through them gives 149.99 bpm. Against a fixed 150 bpm grid the beats deviate by a median of 1.9 ms (90th percentile 11.9 ms, standard deviation 15.5 ms); 98.4 % lie within ±25 ms. There is no drift: the mean deviation is −0.8 ms in the first half and +2.5 ms in the second.

Bar lines fall at −0.008 + 1.6·k s: bar 1 starts 8 ms before the audio, and the first downbeat inside the audio is at 1.592 s. The downbeat is the beat where the chord colour changes most: 0.228 there against 0.144, 0.123 and 0.100 at the other three beats (1.59 times the next). `-q16.mid` snaps to this grid, so its notes sit 10 ticks (8 ms) before the file's own grid lines (480 ticks a beat). 22 notes moved one sixteenth later because two notes would otherwise share one; none was dropped.

**Sections** (CSV column and MIDI markers): the recogniser's word times are aligned to the lyric in hiragana (447 of 466 lyric kana paired). Each section starts where the singing resumes after the singer's longest pause within 1 s of the words' boundary. As a cross-check, matching the pitch contour puts Verse 2, Pre-Chorus 2 and Chorus 2 exactly 24.0 bars after their first occurrences, and Chorus 3 44.0 bars after Chorus 1. Every start agrees within 0.12 s except Chorus 3 (words 105.97 s, melody 106.72 s); the 3 notes in between have an empty section.

Starts: Intro 0, Verse 1 17.37, Pre-Chorus 1 30.16, Chorus 1 36.32, Verse 2 55.65, Pre-Chorus 2 68.59, Chorus 2 74.72, Bridge 93.80, Chorus 3 105.97 s. The Outro "ねえ みてみて" was not heard, so it gets no time.

**What it cannot tell** (CSV `flags`):

- Lead or group: the vocal stem holds both, and the tracker follows one pitch, the dominant voice. `group` marks 39 notes inside the 11 answer spans the recogniser placed. The lyric has 13 answers; "(きいてるよ！)" was not heard in Chorus 2 (about 77 s) or Chorus 3 (about 109 s), so notes there carry no flag even if the group sings.
- Octave: no measured octave error. No note's fundamental is 30 dB or more below its octave partial, and none has a partial an octave below within 6 dB of it. Still, pYIN sits an octave below CREPE on 8 notes (`octave?`: 33.6, 66.3–66.5, 81.4–81.5, 100.2–100.6 s); check those by ear.
- Low confidence (`low`: mean CREPE periodicity < 0.7, or pYIN agrees on less than half the frames): 88 notes, 52 of them in choruses. The longest stretches:
  - 91.2–94.3 s, including a held A5 at 92.5–93.5 s that no recognised word covers (ad-lib, harmony or synth bleed: not distinguishable here);
  - 103.9–106.8 s, including a held B4 at 104.0–105.6 s;
  - 32.4–34.3, 63.8–64.9, 53.8–54.8 and 77.0–77.9 s.
- Segmentation: repeated syllables on one pitch split only at a detected onset, and slides shorter than 60 ms merge into the nearer note. The vocal stem has no singing from 4.7 to 17.4 s.

**Check file** (`mitemite-A-melody-check.mp3`): left channel is the vocal stem (both channels summed). Right channel is the MIDI file read back from disk and played as sine tones. Both are about −22 dBFS RMS.

**CSV columns**: start s, end s, MIDI number, note name, median frequency, mean voicing confidence, share of frames where the second tracker agrees, flags (`group`, `octave?`, `low`), section.
