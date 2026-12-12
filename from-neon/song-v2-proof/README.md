# "Mitemite" (みてみて) v2 — Editable Multitrack Proof (Chorus 1 + Two Transitions)

100% editable, deterministic, commercial-use-legal multitrack proof for Piik's promo theme song **《みてみて》**.

## Proof Scope (16 Bars, 25.600 s + 1.6 s natural fade tail, 150 BPM, A major)

| Section | Song Bars | Time Range | Arrangement & Transition Role |
| --- | --- | --- | --- |
| `pre_chorus_1_build` | Bars 21–22 | `0.000–3.200 s` | `ほら となりにいるみたい！` — accelerating snare/tom fill, rising noise sweep, reverse crash, opening supersaw filter into Chorus 1 |
| `chorus_1` | Bars 23–33 | `3.200–20.800 s` | Full Chorus 1 (`ねえ みてみて` → `きみの場所は ここにあるよ` → `もういっかい` → `終わらない 夜の続きを いっしょに見よう`), 4-on-the-floor kick/snare/clap, octave bass, wide kick-sidechained Kawaii Future Bass supersaw, double-tracked L/R electric guitars, upright piano stabs, 16th FM bell-pluck arp, soaring violin ensemble in Part 2, and 3-voice stereo friend call-and-response cheers |
| `post_chorus_interlude` | Bar 34 | `20.800–22.400 s` | Deliberate Night-City turnaround: Bell Tree shimmer, smoothly closing supersaw lowpass filter, arpeggiated upright piano, and sparkling glockenspiel motif leading into Verse 2 |
| `verse_2_entry` | Bars 35–36 | `22.400–25.600 s` | `つまずいたステージ かわってくれる？` — warm intimate upright piano, clean picked guitar, and halftime rimshot/shaker pocket |

## Included Editable Files

- `mitemite-proof.mid` — Standard Type-1 Multitrack MIDI (`150 BPM`, `480 PPQ`, 14 labeled tracks + section markers; opens directly in any DAW)
- `vocal-score.json` — Clean beat-aligned JSON vocal score (`lead`, `reply1`, `reply2`, `reply3`)
- `vocal-lead.ustx`, `vocal-reply1.ustx`, `vocal-reply2.ustx`, `vocal-reply3.ustx` — Native OpenUtau / DiffSinger project files (note: `OpenUtau.Cli ustx` adds a standard 1-bar / `1920`-tick pre-roll that `render_proof.py` strips cleanly so all timestamps and audio align to `0.000 s ± 0 ms`)
- `sections.json` — Exact section boundaries in milliseconds for MV editing
- `syllables.json` — Exact per-kana `start_ms` / `end_ms` exported directly from `OpenUtau.Cli` (pre-roll stripped; downbeat of `みてみて` = `3200.0 ms`, downbeat of `つまずいた` = `22400.0 ms`)
- `compose_proof.py` — Generates `mitemite-proof.mid`, `vocal-score.json`, `vocal-*.ustx`, and `sections.json`
- `render_proof.py` — Deterministic 48 kHz studio renderer & mixer producing 10 isolated 24-bit WAV stems, `syllables.json`, `mitemite-proof-chorus1.wav`, and `mitemite-proof-chorus1.mp3` (`-13.20 LUFS`, `-2.43 dBFS`)
- `mitemite-proof-chorus1.mp3` — 256 kbps stereo audition master

## Reproduction

Requires Python 3.11+ (`numpy`, `scipy`, `mido`, `soundfile`, `pyloudnorm`), `ffmpeg`, `OpenUtau.Cli` (`OpenUtau-Chiaki v1.2.1+` with `CHiAKi v1.8`), and the 4 CC0 sample libraries listed below under `<sfz-dir>`.

```bash
python compose_proof.py --out-dir . --openutau-cli <path/to/OpenUtau.Cli>
python render_proof.py --project-dir . --sfz-dir <path/to/sfz-libraries> --openutau-cli <path/to/OpenUtau.Cli> --ffmpeg <path/to/ffmpeg>
```

## Commercial-Safe Licenses & Credits (for `CREDITS.md`)

- **Lead & Friend Vocals**: `CHiAKi v1.8 (DiffSinger)` via `OpenUtau-Chiaki` (`Chiaki-Vocoder`, Apache-2.0) — free including commercial use; credit: `Vocal: CHiAKi (DiffSinger)`
- **Acoustic Drums**: `Virtuosity Drums` (`sfzinstruments/virtuosity_drums`) — CC0-1.0 (Public Domain)
- **Electric Guitars**: `Black and Green Guitars` (`sfzinstruments/karoryfer.black-and-green-guitars`) — CC0-1.0 (Public Domain)
- **Electric Bass**: `Black and Blue Basses` (`sfzinstruments/karoryfer.black-and-blue-basses`) — CC0-1.0 (Public Domain)
- **Upright Piano, Glockenspiel, Bell Tree, Tambourine, Shaker, Violin Section**: `VSCO 2 Community Edition` (`sgossner/VSCO-2-CE`) — CC0-1.0 (Public Domain)
- **Supersaw, Sub Bass, FM Sparkle Arp, Transition FX, Studio DSP**: Original synthesis in `render_proof.py`
