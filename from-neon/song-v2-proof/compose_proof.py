#!/usr/bin/env python3
"""
Compose the editable 16-bar Proof of Concept for Piik's theme song "Mitemite"
(Pre-Chorus 1 build -> Chorus 1 full 12 bars -> Verse 2 opening transition).

Single source of truth outputs:
  - mitemite-proof.mid        : Standard Multitrack MIDI (150 BPM, 480 PPQ, 10 labeled tracks + markers)
  - vocal-score.json          : Human/machine-editable vocal notes for lead + 3 friend reply voices
  - vocal-{lead,reply1..3}.ustx : OpenUtau / DiffSinger CHiAKi project files
  - sections.json             : Exact section timestamps (ms) for MV alignment
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import mido

BPM = 150.0
PPQ = 480
BEAT_SEC = 60.0 / BPM  # 0.400 s
BAR_BEATS = 4.0
BAR_TICKS = int(PPQ * BAR_BEATS)  # 1920 ticks = 1.600 s

# Proof covers original Bars 21..36 (16 bars = 64 beats = 25.600 s) + 1 bar outro tail
# Local bar 0 = Song Bar 21 (Pre-Chorus 1 second half)
# Local bar 2 = Song Bar 23 (Chorus 1 start, t = 3.200 s)
# Local bar 13 = Song Bar 34 (Post-Chorus Night-City Interlude, t = 20.800 s)
# Local bar 14 = Song Bar 35 (Verse 2 start, t = 22.400 s)
TOTAL_BARS = 16

# Harmonic progression per half-bar (2 beats each), A major Royal Road (Oudo Shinkou)
# Format: (start_beat, dur_beats, chord_name, bass_midi, pad_voicing, piano_voicing, guitar_power_voicing)
CHORDS = [
    # Bar 0 (Song Bar 21, Pre-Chorus 1): Dmaj7 -> C#m7
    (0.0, 2.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 69], [50, 57, 62]),
    (2.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 68], [49, 56, 61]),
    # Bar 1 (Song Bar 22, Pre-Chorus 1 build): Bm7 -> E7sus4 -> E7
    (4.0, 2.0, "E7sus4", 40, [62, 64, 69, 71], [59, 62, 64, 69], [52, 59, 64]),
    (6.0, 2.0, "E7",     40, [62, 64, 68, 71], [59, 62, 68, 71], [52, 59, 64]),

    # === CHORUS 1 (Bars 2..13 = Song Bars 23..34) ===
    # Bar 2 (Song Bar 23): Dmaj7 -> E7  [ねえ みてみて (みてるよ!)]
    (8.0,  2.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 73], [50, 57, 62, 66]),
    (10.0, 2.0, "E7",     40, [64, 68, 71, 74], [59, 64, 68, 71], [52, 59, 64, 68]),
    # Bar 3 (Song Bar 24): C#m7 -> F#m7 [ねえ きいてきいて (きいてるよ!)]
    (12.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 71], [49, 56, 61, 64]),
    (14.0, 2.0, "F#m7",   42, [61, 64, 66, 69], [57, 61, 64, 69], [54, 61, 66, 69]),
    # Bar 4 (Song Bar 25): Bm7 -> E7    [離れてても]
    (16.0, 2.0, "Bm7",    35, [59, 62, 66, 69], [59, 62, 66, 69], [47, 54, 59, 62]),
    (18.0, 2.0, "E7",     40, [64, 68, 71, 74], [59, 64, 68, 74], [52, 59, 64, 68]),
    # Bar 5 (Song Bar 26): C#m7 -> F#m7 [同じ景色]
    (20.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 71], [49, 56, 61, 64]),
    (22.0, 2.0, "F#m7",   42, [61, 64, 66, 69], [57, 61, 64, 69], [54, 61, 66, 69]),
    # Bar 6 (Song Bar 27): Dmaj7 -> E7  [きみの場所は]
    (24.0, 2.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 73], [50, 57, 62, 66]),
    (26.0, 2.0, "E7",     40, [64, 68, 71, 74], [59, 64, 68, 71], [52, 59, 64, 68]),
    # Bar 7 (Song Bar 28): C#m7 -> F#m7 [ここにあるよ]
    (28.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 71], [49, 56, 61, 64]),
    (30.0, 2.0, "F#m7",   42, [61, 64, 66, 69], [57, 61, 64, 69], [54, 61, 66, 69]),
    # Bar 8 (Song Bar 29): Bm7 -> E7    [ねえ みてみて (みてるよ!)]
    (32.0, 2.0, "Bm7",    35, [59, 62, 66, 69], [59, 62, 66, 69], [47, 54, 59, 62]),
    (34.0, 2.0, "E7",     40, [64, 68, 71, 74], [59, 64, 68, 74], [52, 59, 64, 68]),
    # Bar 9 (Song Bar 30): C#m7 -> F#m7 [もういっかい (もういっかい!)]
    (36.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 71], [49, 56, 61, 64]),
    (38.0, 2.0, "F#m7",   42, [61, 64, 66, 69], [57, 61, 64, 69], [54, 61, 66, 69]),
    # Bar 10 (Song Bar 31): Dmaj7 -> Bm7 [終わらない]
    (40.0, 2.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 73], [50, 57, 62, 66]),
    (42.0, 2.0, "Bm7",    35, [59, 62, 66, 69], [59, 62, 66, 69], [47, 54, 59, 62]),
    # Bar 11 (Song Bar 32): C#m7 -> F#m7 [夜の続きを]
    (44.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 71], [49, 56, 61, 64]),
    (46.0, 2.0, "F#m7",   42, [61, 64, 66, 69], [57, 61, 64, 69], [54, 61, 66, 69]),
    # Bar 12 (Song Bar 33): Dmaj7 -> E9sus4 (D/E) [いっしょに見よう]
    (48.0, 2.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 73], [50, 57, 62, 66]),
    (50.0, 2.0, "E9sus4", 40, [62, 64, 69, 73], [57, 62, 64, 69], [52, 57, 62, 64]),
    # Bar 13 (Song Bar 34): Amaj7 -> Aadd9/E [Night City Interlude -> smooth Verse 2 transition!]
    (52.0, 2.0, "Amaj7",  33, [61, 64, 68, 69], [57, 61, 64, 68], [45, 52, 57, 61]),
    (54.0, 2.0, "E/G#",   44, [59, 64, 68, 71], [56, 59, 64, 68], [44, 52, 59]),

    # === VERSE 2 OPENING (Bars 14..15 = Song Bars 35..36) ===
    # Bar 14 (Song Bar 35): Dmaj7 [つまずいたステージ]
    (56.0, 4.0, "Dmaj7",  38, [62, 66, 69, 73], [57, 62, 66, 73], [50, 57, 62]),
    # Bar 15 (Song Bar 36): C#m7 -> Bm7 [かわってくれる？]
    (60.0, 2.0, "C#m7",   37, [61, 64, 68, 71], [56, 61, 64, 68], [49, 56, 61]),
    (62.0, 2.0, "Bm7",    35, [59, 62, 66, 69], [59, 62, 66, 69], [47, 54, 59]),
]

# GM Drum MIDI Notes used in our editable MIDI Drums track
DRUM_KICK = 36
DRUM_RIM = 37
DRUM_SNARE = 38
DRUM_CLAP = 39
DRUM_LTOM = 41
DRUM_CHH = 42
DRUM_HHH = 44   # Half-open hi-hat
DRUM_OHH = 46
DRUM_HTOM = 48
DRUM_CRASH = 49
DRUM_RIDE = 51
DRUM_SHAKER = 70
DRUM_TAMB = 54


def beats_to_ticks(beats: float) -> int:
    return int(round(beats * PPQ))


def events_to_track(name: str, channel: int, program: int, events: list[tuple[float, float, int, int]]) -> mido.MidiTrack:
    """Convert (start_beat, dur_beat, note, velocity) tuples into a valid sorted MidiTrack."""
    track = mido.MidiTrack()
    track.append(mido.MetaMessage("track_name", name=name, time=0))
    if channel != 9:
        track.append(mido.Message("program_change", channel=channel, program=program, time=0))
    raw: list[tuple[int, int, mido.Message]] = []
    for start_b, dur_b, note, vel in events:
        t_on = max(0, beats_to_ticks(start_b))
        t_off = max(t_on + 15, beats_to_ticks(start_b + dur_b))
        v = max(1, min(127, int(vel)))
        n = max(0, min(127, int(note)))
        # Order note_off (priority 0) before note_on (priority 1) at identical ticks
        raw.append((t_on, 1, mido.Message("note_on", channel=channel, note=n, velocity=v, time=0)))
        raw.append((t_off, 0, mido.Message("note_off", channel=channel, note=n, velocity=0, time=0)))
    raw.sort(key=lambda x: (x[0], x[1], x[2].note))
    cur = 0
    for tick, _prio, msg in raw:
        msg.time = tick - cur
        cur = tick
        track.append(msg)
    track.append(mido.MetaMessage("end_of_track", time=0))
    return track


def build_drums() -> list[tuple[float, float, int, int]]:
    ev: list[tuple[float, float, int, int]] = []
    # --- Pre-Chorus 1 (Bars 0..1, beats 0..8): building anticipation! ---
    # Bar 0: light kick + crisp closed hat + rimshot
    for b in [0.0, 1.5, 2.0, 3.5]:
        ev.append((b, 0.25, DRUM_KICK, 88 if b in (0.0, 2.0) else 72))
    for b in [1.0, 3.0]:
        ev.append((b, 0.25, DRUM_RIM, 85))
    for step in range(8):
        ev.append((step * 0.5, 0.2, DRUM_CHH, 76 if step % 2 == 0 else 58))
    # Bar 1 (beats 4..8): classic anime OP accelerating snare + tom build into Chorus!
    ev.append((4.0, 0.25, DRUM_KICK, 96))
    ev.append((5.0, 0.25, DRUM_KICK, 100))
    ev.append((6.0, 0.25, DRUM_KICK, 104))
    ev.append((7.0, 0.25, DRUM_KICK, 110))
    # Rising 8th -> 16th snare roll with crescendo into Bar 2.1 (beat 8.0)
    snare_build = [
        (4.0, 62), (4.5, 68), (5.0, 74), (5.5, 80),
        (6.0, 88), (6.5, 94), (6.75, 86),
        (7.0, 102), (7.25, 96), (7.5, 110), (7.75, 118),
    ]
    for b, v in snare_build:
        ev.append((b, 0.2, DRUM_SNARE, v))
    ev.append((7.5, 0.2, DRUM_HTOM, 100))
    ev.append((7.75, 0.2, DRUM_LTOM, 110))
    ev.append((7.75, 0.2, DRUM_CLAP, 108))

    # --- Chorus 1 (Bars 2..12, beats 8..52): Energetic J-Pop / Kawaii Future Bass drive ---
    for bar in range(2, 13):
        b0 = bar * 4.0
        # Crash cymbal on major 4-bar phrases (bars 2, 6, 10)
        if bar in (2, 6, 10):
            ev.append((b0, 2.0, DRUM_CRASH, 118 if bar == 2 else 108))
        # Punchy 4-on-the-floor kick with bouncy J-Pop syncopation
        kick_pattern = [0.0, 1.0, 2.0, 2.75, 3.0] if bar % 2 == 0 else [0.0, 1.0, 1.75, 2.0, 3.0, 3.5]
        if bar == 12:
            # Bar 12 (Song Bar 33, E9sus4 cadence): big lift into Bar 13 interlude
            kick_pattern = [0.0, 1.0, 2.0, 2.5, 3.0]
        for k in kick_pattern:
            vel = 118 if k in (0.0, 2.0) else (104 if k in (1.0, 3.0) else 88)
            ev.append((b0 + k, 0.25, DRUM_KICK, vel))
        # Snappy Snare + Clap backbeat on 2 and 4
        for s in (1.0, 3.0):
            ev.append((b0 + s, 0.25, DRUM_SNARE, 114))
            ev.append((b0 + s, 0.2, DRUM_CLAP, 104))
        # Driving 8th + 16th sparkling hi-hats + tambourine + shaker
        for i in range(8):
            pos = b0 + i * 0.5
            # Open hat accent on beat 3.5 every odd bar
            if i == 7 and bar % 2 == 1 and bar < 12:
                ev.append((pos, 0.45, DRUM_OHH, 92))
            else:
                hat_note = DRUM_HHH if i % 2 == 0 else DRUM_CHH
                ev.append((pos, 0.2, hat_note, 94 if i % 2 == 0 else 72))
            ev.append((pos, 0.15, DRUM_SHAKER, 68 if i % 2 == 0 else 50))
            if i in (2, 6):  # Tambourine shimmer on backbeats 2 & 4
                ev.append((pos, 0.25, DRUM_TAMB, 84))
        # Musical drum fills at phrase boundaries (bars 5, 9, 12)
        if bar == 5:
            ev.extend([(b0 + 3.25, 0.2, DRUM_SNARE, 92), (b0 + 3.5, 0.2, DRUM_HTOM, 104), (b0 + 3.75, 0.2, DRUM_LTOM, 110)])
        elif bar == 9:
            ev.extend([(b0 + 3.0, 0.2, DRUM_SNARE, 116), (b0 + 3.25, 0.2, DRUM_SNARE, 94),
                       (b0 + 3.5, 0.2, DRUM_HTOM, 106), (b0 + 3.75, 0.2, DRUM_SNARE, 114)])
        elif bar == 12:
            # Smooth decrescendo fill leading gently into Bar 13 Night-City Interlude
            ev.extend([(b0 + 3.25, 0.2, DRUM_HTOM, 92), (b0 + 3.5, 0.2, DRUM_LTOM, 96), (b0 + 3.75, 0.2, DRUM_SNARE, 98)])

    # --- Bar 13 (Song Bar 34, Night-City Interlude -> smooth Verse 2 transition!) ---
    b13 = 52.0
    ev.append((b13, 2.5, DRUM_CRASH, 98))      # Shimmering crash rings out over Amaj7
    ev.append((b13, 0.25, DRUM_KICK, 102))     # Soft landing downbeat
    ev.append((b13 + 2.0, 0.25, DRUM_RIM, 84)) # Intimate halftime rimshot tap
    for step in range(8):
        vel = max(36, 68 - step * 4)
        ev.append((b13 + step * 0.5, 0.2, DRUM_CHH, vel))
    # Delicate 2-beat pickup into Verse 2 (Bar 14.1 = beat 56.0)
    ev.append((b13 + 3.5, 0.2, DRUM_KICK, 74))
    ev.append((b13 + 3.75, 0.2, DRUM_RIM, 78))

    # --- Verse 2 Opening (Bars 14..15, beats 56..64): warm intimate pocket ---
    for bar in (14, 15):
        b0 = bar * 4.0
        for k in (0.0, 1.5, 2.5):
            ev.append((b0 + k, 0.25, DRUM_KICK, 84 if k == 0.0 else 68))
        for r in (1.0, 3.0):
            ev.append((b0 + r, 0.25, DRUM_RIM, 80))
        for i in range(8):
            ev.append((b0 + i * 0.5, 0.2, DRUM_CHH, 66 if i % 2 == 0 else 48))
            ev.append((b0 + i * 0.5, 0.15, DRUM_SHAKER, 46 if i % 2 == 0 else 34))
    return ev


def build_bass() -> tuple[list[tuple[float, float, int, int]], list[tuple[float, float, int, int]]]:
    """Return (electric_bass_events, sub_bass_events)."""
    elec: list[tuple[float, float, int, int]] = []
    sub: list[tuple[float, float, int, int]] = []
    for start_b, dur_b, _name, root, _pad, _pno, _gtr in CHORDS:
        if start_b < 8.0:
            # Pre-Chorus: sustained warm root -> rising 8th pulse in Bar 1
            if start_b < 4.0:
                elec.append((start_b, dur_b - 0.1, root, 86))
                sub.append((start_b, dur_b - 0.05, root, 76))
            else:
                steps = int(dur_b * 2)
                for i in range(steps):
                    v = 84 + i * 7
                    elec.append((start_b + i * 0.5, 0.42, root + (12 if i % 2 == 1 and start_b >= 6.0 else 0), min(115, v)))
                sub.append((start_b, dur_b - 0.05, root, 90))
        elif start_b < 52.0:
            # Chorus 1: infectious octave-bouncing 8th-note J-Pop bassline!
            # Pattern per 2 beats: root (0.0), oct (0.5), root (1.0), oct (1.5)
            elec.append((start_b + 0.0, 0.44, root, 114))
            elec.append((start_b + 0.5, 0.40, root + 12, 98))
            elec.append((start_b + 1.0, 0.44, root, 110))
            elec.append((start_b + 1.5, 0.42, root + 12, 102))
            sub.append((start_b, dur_b - 0.05, root, 106))
        elif start_b < 56.0:
            # Bar 13 Interlude: long warm resonant root decaying gently
            elec.append((start_b, dur_b - 0.1, root, 86))
            sub.append((start_b, dur_b - 0.1, root, 78))
        else:
            # Verse 2 opening: relaxed syncopated pocket
            elec.append((start_b, 1.4, root, 84))
            if dur_b >= 4.0:
                elec.append((start_b + 1.5, 0.9, root + 12, 72))
                elec.append((start_b + 2.5, 1.3, root, 80))
            else:
                elec.append((start_b + 1.5, 0.45, root + 7, 72))
            sub.append((start_b, dur_b - 0.1, root, 72))
    return elec, sub


def build_chords_and_guitars():
    """Build supersaw chords, double-tracked electric guitars (L/R), upright piano, glockenspiel/arp, strings."""
    supersaw: list[tuple[float, float, int, int]] = []
    gtr_l: list[tuple[float, float, int, int]] = []
    gtr_r: list[tuple[float, float, int, int]] = []
    piano: list[tuple[float, float, int, int]] = []
    arp: list[tuple[float, float, int, int]] = []
    glock: list[tuple[float, float, int, int]] = []
    strings: list[tuple[float, float, int, int]] = []

    for start_b, dur_b, name, root, pad_v, pno_v, gtr_v in CHORDS:
        # 1. Supersaw Kawaii Future Bass chords
        if 4.0 <= start_b < 8.0:
            # Pre-Chorus Bar 1: swelling chords into Chorus
            for n in pad_v:
                supersaw.append((start_b, dur_b, n, 74 if start_b < 6.0 else 96))
        elif 8.0 <= start_b < 52.0:
            # Chorus 1: lush full-chord sustained pads (sidechained to kick in renderer!)
            for n in pad_v:
                supersaw.append((start_b, dur_b - 0.04, n, 108))
            # Top octave shimmer note
            supersaw.append((start_b, dur_b - 0.04, pad_v[-1] + 12, 74))
        elif 52.0 <= start_b < 54.0:
            # Bar 13 first half: warm tail that smoothly lowpass-closes in renderer
            for n in pad_v:
                supersaw.append((start_b, 2.0, n, 82))

        # 2. Double-tracked Electric Guitars (L = green twang, R = black twang)
        if 8.0 <= start_b < 52.0:
            # Energetic anime-rock 8th-note strums (1, 1&, 2&, 3, 3&, 4&)
            strum_offsets = [(0.0, 0.45, 108), (0.5, 0.35, 86), (1.0, 0.45, 102), (1.5, 0.38, 92)]
            for off, d, vel in strum_offsets:
                for idx, n in enumerate(gtr_v):
                    # Slight natural strum roll (10ms across strings)
                    gtr_l.append((start_b + off + idx * 0.015, d, n, vel))
                    gtr_r.append((start_b + off + (len(gtr_v) - 1 - idx) * 0.018, d, n, vel - 3))
        elif 56.0 <= start_b < 64.0:
            # Verse 2: gentle clean picked arpeggio
            steps = int(dur_b * 2)
            for i in range(steps):
                n = gtr_v[i % len(gtr_v)] + (12 if i >= len(gtr_v) else 0)
                gtr_l.append((start_b + i * 0.5, 0.7, n, 66))

        # 3. Acoustic Upright Piano (bright chord comps + syncopated J-Pop stabs)
        if start_b < 8.0:
            # Pre-Chorus: bouncy quarter-note/syncopated comps
            for off in (0.0, 0.75, 1.5):
                for n in pno_v:
                    piano.append((start_b + off, 0.55, n, 88 if off == 0.0 else 74))
        elif start_b < 52.0:
            # Chorus: crisp rhythmic stabs reinforcing the bounce
            for off, vel in ((0.0, 102), (0.75, 86), (1.5, 92)):
                for n in pno_v:
                    piano.append((start_b + off, 0.45, n, vel))
        elif start_b < 56.0:
            # Bar 13 Night-City Interlude: expressive arpeggiated piano turnaround
            for i, n in enumerate(pno_v):
                piano.append((start_b + i * 0.25, 1.6 - i * 0.2, n, 86 - i * 4))
            piano.append((start_b + 1.0, 1.0, pno_v[-1] + 12, 82))
        else:
            # Verse 2: warm intimate electric-pop piano chords
            for n in pno_v:
                piano.append((start_b, min(dur_b, 2.0) - 0.1, n, 76))
            if dur_b >= 4.0:
                for n in pno_v:
                    piano.append((start_b + 2.0, 1.8, n, 68))

        # 4. Kawaii 16th-note Bell Pluck Arp (sparkling high-energy motion in Chorus!)
        if 8.0 <= start_b < 52.0:
            arp_notes = [pno_v[0] + 12, pno_v[1] + 12, pno_v[2] + 12, pno_v[3] + 12,
                         pno_v[2] + 12, pno_v[1] + 12, pno_v[3] + 12, pno_v[0] + 24]
            for i in range(8):  # 8 sixteenth-notes per 2-beat chord!
                arp.append((start_b + i * 0.25, 0.20, arp_notes[i], 84 if i % 2 == 0 else 66))
        elif 52.0 <= start_b < 56.0:
            # Gentle descending sparkle arp in Bar 13 Interlude
            notes = [pno_v[3] + 12, pno_v[2] + 12, pno_v[1] + 12, pno_v[0] + 12]
            for i, n in enumerate(notes):
                arp.append((start_b + i * 0.5, 0.45, n, 70 - i * 6))

        # 5. Real Glockenspiel sparkle accents (in call-and-response gaps + Night-City Interlude!)
        if start_b in (8.0, 24.0, 32.0, 48.0):
            glock.append((start_b + 0.0, 0.75, pad_v[-1] + 12, 92))
            glock.append((start_b + 1.5, 0.50, pad_v[-2] + 12, 82))
        elif start_b == 52.0:
            # Signature sparkling glockenspiel motif for Shot 22 Night City!
            motif = [(0.0, 81), (0.5, 85), (1.0, 88), (1.5, 85), (2.0, 83), (2.5, 80), (3.0, 81)]
            for off, n in motif:
                glock.append((52.0 + off, 0.65, n, 92))

        # 6. Soaring Violin Section counter-pad in 2nd half of Chorus 1 (Bars 6..12, beats 24..52)
        if 24.0 <= start_b < 52.0:
            top = pad_v[-1] + (12 if pad_v[-1] < 72 else 0)
            mid = pad_v[-2] + (12 if pad_v[-2] < 68 else 0)
            strings.append((start_b, dur_b, top, 82))
            strings.append((start_b, dur_b, mid, 68))

    return supersaw, gtr_l, gtr_r, piano, arp, glock, strings


def build_fx() -> list[tuple[float, float, int, int]]:
    """Encoded FX triggers in MIDI Track 10:
    C4 (60) = 2-bar White Noise Riser
    D4 (62) = 1-bar Reverse Crash Swell
    E4 (64) = Sub Drop / Downbeat Impact
    F4 (65) = Bell Tree Shimmer
    """
    return [
        (4.0, 4.0, 60, 108),  # Pre-Chorus riser sweeping up into Chorus 1 (beat 8.0)
        (6.0, 2.0, 62, 104),  # Reverse crash peaking at Chorus 1 downbeat (beat 8.0)
        (8.0, 1.5, 64, 118),  # Chorus 1 downbeat impact!
        (23.0, 1.0, 62, 82),  # Subtle mini-swell into Chorus 1 second half (beat 24.0)
        (24.0, 1.0, 64, 92),  # Second-half impact
        (52.0, 2.0, 65, 88),  # Sparkling Bell Tree on Bar 13 Night-City Interlude!
    ]


def build_vocals() -> dict[str, list[tuple[float, float, int, str]]]:
    """Exact beat-aligned vocal score for Lead + 3 Friend Call-and-Response tracks.
    Each entry: (start_beat, dur_beats, midi_note, hiragana_lyric).
    Particle は is written as わ for native Japanese singing pronunciation;
    particle を is written as お; long vowel う after お-row is written as お.
    """
    lead: list[tuple[float, float, int, str]] = [
        # === Pre-Chorus 1 second half (Bars 0..1, beats 0.25..6.25) ===
        # Start ほ at beat 0.25 (100 ms) so the leading 'h' consonant onset fits cleanly after t=0.000 s!
        # ほら となりにいるみたい！
        (0.25, 0.42, 64, "ほ"), (0.70, 0.42, 64, "ら"),
        (1.25, 0.45, 64, "と"), (1.75, 0.45, 66, "な"), (2.25, 0.65, 64, "り"),
        (3.00, 0.45, 69, "に"), (3.50, 0.45, 71, "い"), (4.00, 0.50, 69, "る"),
        (4.75, 0.40, 69, "み"), (5.20, 0.40, 71, "た"), (5.65, 0.60, 71, "い"),

        # === Chorus 1 (Bars 2..13, beats 6.50..52.80) ===
        # Line 1: ねえ みてみて (pickup into Bar 2 = beat 8.0, widened for crystal-clear kana!)
        (6.50, 0.375, 71, "ね"), (6.875, 0.375, 73, "え"),
        (7.30, 0.325, 71, "み"), (7.65,  0.325, 69, "て"),
        (8.00, 0.375, 71, "み"), (8.375, 0.475, 69, "て"),

        # Line 2: ねえ きいてきいて (pickup into Bar 3 = beat 12.0, bouncy J-Pop phrasing!)
        (10.45, 0.325, 71, "ね"), (10.775, 0.30,  73, "え"),
        (11.125, 0.325, 71, "き"), (11.45, 0.25,  71, "い"), (11.70, 0.275, 69, "て"),
        (12.00, 0.35,  71, "き"), (12.35, 0.275, 73, "い"), (12.625, 0.425, 69, "て"),

        # Line 3: 離れてても 同じ景色 (Bars 4..5, beats 15.0..22.45)
        (15.00, 0.45, 64, "は"), (15.50, 0.45, 66, "な"),
        (16.00, 0.45, 69, "れ"), (16.50, 0.45, 68, "て"), (17.00, 0.45, 69, "て"), (17.50, 0.90, 64, "も"),
        (19.00, 0.45, 64, "お"), (19.50, 0.45, 66, "な"),
        (20.00, 0.45, 71, "じ"), (20.50, 0.45, 73, "け"), (21.00, 0.45, 71, "し"), (21.50, 0.95, 73, "き"),

        # Line 4: きみの場所は ここにあるよ (Bars 6..7, beats 23.15..29.95)
        (23.15, 0.40, 66, "き"), (23.575, 0.40, 69, "み"),
        (24.00, 0.45, 69, "の"), (24.50, 0.45, 69, "ば"), (25.00, 0.475, 68, "しょ"), (25.50, 0.70, 69, "わ"),
        (26.50, 0.375, 66, "こ"), (26.875, 0.375, 64, "こ"),
        (27.25, 0.45, 69, "に"), (27.75, 0.65, 71, "あ"), (28.50, 0.45, 71, "る"), (29.00, 0.95, 69, "よ"),

        # Line 5: ねえ みてみて (pickup into Bar 8 = beat 32.0)
        (30.50, 0.375, 71, "ね"), (30.875, 0.375, 73, "え"),
        (31.30, 0.325, 71, "み"), (31.65,  0.325, 69, "て"),
        (32.00, 0.375, 71, "み"), (32.375, 0.475, 69, "て"),

        # Line 6: もういっかい (pickup into Bar 9 = beat 36.0, snappy 72 ms sokuon stop!)
        (34.70, 0.35, 71, "も"), (35.05, 0.35,  73, "お"),
        (35.40, 0.42, 71, "い"),  # crisp 0.18-beat (72 ms) sokuon stop (っ) at 35.82..36.00
        (36.00, 0.38, 69, "か"), (36.40, 0.50,  69, "い"),

        # Line 7: 終わらない 夜の続きを (Bars 10..11, beats 39.0..46.75)
        (39.00, 0.45, 64, "お"), (39.50, 0.45, 66, "わ"),
        (40.00, 0.65, 69, "ら"), (40.75, 0.65, 69, "な"), (41.50, 0.70, 69, "い"),
        (42.50, 0.45, 68, "よ"), (43.00, 0.45, 69, "る"), (43.50, 0.65, 71, "の"),
        (44.25, 0.45, 71, "つ"), (44.75, 0.45, 71, "づ"), (45.25, 0.65, 73, "き"), (46.00, 0.75, 69, "お"),

        # Line 8: いっしょに見よう (Bar 12 -> Bar 13.1 release, beats 47.0..52.80)
        (47.00, 0.375, 64, "い"),  # crisp 0.25-beat (100 ms) sokuon rest (っ) at 47.375..47.625
        (47.625, 0.475, 68, "しょ"), (48.125, 0.60, 69, "に"),
        (49.00, 0.70, 69, "み"), (49.75, 0.75, 71, "よ"), (50.50, 2.25, 69, "お"),

        # === Verse 2 Opening (Bars 14..15, beats 55.40..64.25) ===
        # つまずいたステージ かわってくれる？
        (55.40, 0.30, 57, "つ"), (55.70, 0.30, 62, "ま"),
        (56.00, 0.45, 64, "ず"), (56.50, 0.65, 64, "い"), (57.25, 0.65, 64, "た"),
        (58.25, 0.45, 61, "す"), (58.75, 0.45, 61, "て"), (59.25, 0.45, 57, "え"), (59.75, 0.90, 59, "じ"),
        (61.00, 0.45, 57, "か"), (61.50, 0.45, 59, "わ"),  # crisp 72 ms sokuon stop 61.95..62.13
        (62.13, 0.45, 61, "て"), (62.625, 0.45, 57, "く"), (63.125, 0.45, 57, "れ"), (63.625, 0.65, 62, "る"),
    ]

    # 3 Friend Call-and-Response tracks (energetic group cheers with bright 3rd/5th harmony on top voice!)
    # Base unison/melody reply:
    r_mid: list[tuple[float, float, int, str]] = [
        # Bar 2: みてるよ！
        (9.00, 0.30, 73, "み"), (9.30, 0.30, 71, "て"), (9.60, 0.30, 69, "る"), (9.90, 0.45, 73, "よ"),
        # Bar 3: きいてるよ！
        (13.15, 0.30, 73, "き"), (13.45, 0.25, 71, "い"), (13.70, 0.30, 69, "て"), (14.00, 0.30, 71, "る"), (14.30, 0.45, 73, "よ"),
        # Bar 8: みてるよ！
        (33.00, 0.30, 73, "み"), (33.30, 0.30, 71, "て"), (33.60, 0.30, 69, "る"), (33.90, 0.45, 73, "よ"),
        # Bar 9: もういっかい！
        (37.00, 0.30, 71, "も"), (37.30, 0.28, 73, "お"), (37.58, 0.28, 71, "い"),
        (38.08, 0.32, 73, "か"), (38.42, 0.48, 76, "い"),
    ]
    # Bright upper harmony friend (3rd above on cheer accents, lively youthful timbre)
    r_high: list[tuple[float, float, int, str]] = [
        (9.00, 0.30, 76, "み"), (9.30, 0.30, 74, "て"), (9.60, 0.30, 73, "る"), (9.90, 0.45, 76, "よ"),
        (13.15, 0.30, 76, "き"), (13.45, 0.25, 74, "い"), (13.70, 0.30, 73, "て"), (14.00, 0.30, 74, "る"), (14.30, 0.45, 76, "よ"),
        (33.00, 0.30, 76, "み"), (33.30, 0.30, 74, "て"), (33.60, 0.30, 73, "る"), (33.90, 0.45, 76, "よ"),
        (37.00, 0.30, 74, "も"), (37.30, 0.28, 76, "お"), (37.58, 0.28, 74, "い"),
        (38.08, 0.32, 76, "か"), (38.42, 0.48, 81, "い"),
    ]
    # Warm lower/unison friend (grounded A4/C#5 cheer)
    r_low: list[tuple[float, float, int, str]] = [
        (9.00, 0.30, 69, "み"), (9.30, 0.30, 71, "て"), (9.60, 0.30, 69, "る"), (9.90, 0.45, 69, "よ"),
        (13.15, 0.30, 69, "き"), (13.45, 0.25, 71, "い"), (13.70, 0.30, 69, "て"), (14.00, 0.30, 69, "る"), (14.30, 0.45, 69, "よ"),
        (33.00, 0.30, 69, "み"), (33.30, 0.30, 71, "て"), (33.60, 0.30, 69, "る"), (33.90, 0.45, 69, "よ"),
        (37.00, 0.30, 69, "も"), (37.30, 0.28, 69, "お"), (37.58, 0.28, 69, "い"),
        (38.08, 0.32, 69, "か"), (38.42, 0.48, 73, "い"),
    ]
    return {"lead": lead, "reply1": r_mid, "reply2": r_high, "reply3": r_low}


def notes_to_ustx_items(notes: list[tuple[float, float, int, str]]) -> list[Any]:
    """Convert beat-based (start, dur, midi, lyric) into OpenUtau.Cli ustx JSON notes array."""
    items: list[Any] = []
    cur_tick = 0
    for start_b, dur_b, midi_note, lyric in sorted(notes, key=lambda x: x[0]):
        s_tick = beats_to_ticks(start_b)
        d_tick = max(60, beats_to_ticks(dur_b))
        if s_tick > cur_tick:
            items.append({"rest": s_tick - cur_tick})
            cur_tick = s_tick
        elif s_tick < cur_tick:
            # Clamp minor overlap
            s_tick = cur_tick
        items.append([lyric, midi_note, d_tick])
        cur_tick = s_tick + d_tick
    return items


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-dir", required=True)
    parser.add_argument("--openutau-cli", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1. Build Standard Multitrack MIDI
    mid = mido.MidiFile(ticks_per_beat=PPQ, type=1)
    tempo_track = mido.MidiTrack()
    tempo_track.append(mido.MetaMessage("track_name", name="Tempo & Sections", time=0))
    tempo_track.append(mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(BPM), time=0))
    tempo_track.append(mido.MetaMessage("time_signature", numerator=4, denominator=4, time=0))
    tempo_track.append(mido.MetaMessage("key_signature", key="A", time=0))

    markers = [
        (0.0,  "Pre-Chorus 1 (Build)"),
        (8.0,  "Chorus 1"),
        (24.0, "Chorus 1 (Part 2)"),
        (52.0, "Post-Chorus Interlude"),
        (56.0, "Verse 2 (Entry)"),
    ]
    last_t = 0
    for b, label in markers:
        t = beats_to_ticks(b)
        tempo_track.append(mido.MetaMessage("marker", text=label, time=t - last_t))
        last_t = t
    tempo_track.append(mido.MetaMessage("end_of_track", time=0))
    mid.tracks.append(tempo_track)

    drums = build_drums()
    elec_bass, sub_bass = build_bass()
    supersaw, gtr_l, gtr_r, piano, arp, glock, strings = build_chords_and_guitars()
    fx = build_fx()
    vocals = build_vocals()

    mid.tracks.append(events_to_track("Drums",             9,  0,  drums))
    mid.tracks.append(events_to_track("Electric Bass",     0, 33,  elec_bass))
    mid.tracks.append(events_to_track("Sub Bass",          1, 38,  sub_bass))
    mid.tracks.append(events_to_track("Supersaw Chords",   2, 81,  supersaw))
    mid.tracks.append(events_to_track("Electric Guitar L", 3, 27,  gtr_l))
    mid.tracks.append(events_to_track("Electric Guitar R", 4, 29,  gtr_r))
    mid.tracks.append(events_to_track("Upright Piano",     5,  0,  piano))
    mid.tracks.append(events_to_track("Sparkle Arp",       6, 80,  arp))
    mid.tracks.append(events_to_track("Glockenspiel",      7,  9,  glock))
    mid.tracks.append(events_to_track("Strings Pad",       8, 48,  strings))
    mid.tracks.append(events_to_track("Transitions FX",   10, 122, fx))
    # Reference guide vocal MIDI track (so opening mitemite-proof.mid in any DAW shows the vocal melody too!)
    mid.tracks.append(events_to_track("Vocal Lead Guide", 11, 52, [(s, d, n, 108) for s, d, n, _ in vocals["lead"]]))
    mid.tracks.append(events_to_track("Vocal Reply Guide", 12, 53, [(s, d, n, 102) for s, d, n, _ in vocals["reply1"]]))

    midi_path = out_dir / "mitemite-proof.mid"
    mid.save(str(midi_path))
    print(f"Wrote {midi_path} ({len(mid.tracks)} tracks, {TOTAL_BARS} bars = {TOTAL_BARS * 1.6:.3f} s)")

    # 2. Write editable vocal-score.json + OpenUtau .ustx project files
    vocal_meta = {
        "bpm": BPM,
        "ppq": PPQ,
        "singer": "Chiaki",
        "phonemizer": "OpenUtau.Core.DiffSinger.DiffSingerJapanesePhonemizer",
        "tracks": {
            name: [{"beat": s, "dur": d, "midi": n, "lyric": lyr} for s, d, n, lyr in seq]
            for name, seq in vocals.items()
        },
    }
    (out_dir / "vocal-score.json").write_text(json.dumps(vocal_meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    for name, seq in vocals.items():
        score_json = {
            "bpm": BPM,
            "singer": "Chiaki",
            "phonemizer": "OpenUtau.Core.DiffSinger.DiffSingerJapanesePhonemizer",
            "notes": notes_to_ustx_items(seq),
        }
        tmp_json = out_dir / f".tmp-{name}.json"
        ustx_path = out_dir / f"vocal-{name}.ustx"
        tmp_json.write_text(json.dumps(score_json, ensure_ascii=False, indent=2), encoding="utf-8")
        res = subprocess.run([args.openutau_cli, "ustx", str(tmp_json), "--out", str(ustx_path)],
                             capture_output=True, text=True, encoding="utf-8")
        tmp_json.unlink(missing_ok=True)
        if res.returncode != 0:
            raise RuntimeError(f"OpenUtau.Cli ustx failed for {name}: {res.stderr}")
        print(f"Wrote {ustx_path} ({len(seq)} notes)")

    # 3. Write sections.json (exact ms boundaries for MV alignment)
    sections = {
        "bpm": BPM,
        "key": "A major",
        "bar_ms": 1600.0,
        "proof_scope": "Song Bars 21-36 (Pre-Chorus 1 build -> Chorus 1 -> Verse 2 entry)",
        "sections": [
            {"id": "pre_chorus_1_build", "song_bar_start": 21, "bars": 2, "start_ms": 0.0,     "end_ms": 3200.0},
            {"id": "chorus_1",           "song_bar_start": 23, "bars": 11, "start_ms": 3200.0,  "end_ms": 20800.0},
            {"id": "post_chorus_interlude", "song_bar_start": 34, "bars": 1, "start_ms": 20800.0, "end_ms": 22400.0},
            {"id": "verse_2_entry",      "song_bar_start": 35, "bars": 2, "start_ms": 22400.0, "end_ms": 25600.0},
        ],
    }
    (out_dir / "sections.json").write_text(json.dumps(sections, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Wrote sections.json")


if __name__ == "__main__":
    main()
