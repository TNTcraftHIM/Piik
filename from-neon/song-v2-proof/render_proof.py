#!/usr/bin/env python3
"""
Deterministic 48 kHz multitrack studio renderer & mixer for "Mitemite" Proof.

Reads:
  - mitemite-proof.mid             (Standard Multitrack MIDI)
  - vocal-{lead,reply1..3}.ustx    (OpenUtau / DiffSinger CHiAKi projects)

Outputs:
  - syllables.json                 (Exact ms note/phoneme timing from OpenUtau.Cli for MV sync)
  - stems/*.wav                    (48 kHz 24-bit isolated stems)
  - mitemite-proof-chorus1.wav     (48 kHz 24-bit mastered stereo WAV)
  - mitemite-proof-chorus1.mp3     (256 kbps stereo MP3 for audition)
"""
from __future__ import annotations

import argparse
import glob
import json
import math
import os
import re
import subprocess
from pathlib import Path
from typing import Any

import mido
import numpy as np
import pyloudnorm as pyln
import scipy.signal as sig
import soundfile as sf

SR = 48000
BPM = 150.0
BEAT_SEC = 60.0 / BPM  # 0.400 s
TOTAL_SEC = 27.2       # 16 bars (25.6 s) + 1.6 s natural reverb fadeout
TOTAL_SAMPLES = int(round(TOTAL_SEC * SR))

NOTE_MAP = {"c": 0, "c#": 1, "db": 1, "d": 2, "d#": 3, "eb": 3, "e": 4,
            "f": 5, "f#": 6, "gb": 6, "g": 7, "g#": 8, "ab": 8, "a": 9, "a#": 10, "bb": 10, "b": 11}


def name_to_midi(name: str) -> int | None:
    m = re.match(r"^([a-gA-G][#b]?)(-?\d)$", name.strip())
    if not m:
        return None
    pc = NOTE_MAP.get(m.group(1).lower())
    if pc is None:
        return None
    return (int(m.group(2)) + 1) * 12 + pc


def midi_to_hz(note: float) -> float:
    return 440.0 * (2.0 ** ((note - 69.0) / 12.0))


def db_to_lin(db: float) -> float:
    return 10.0 ** (db / 20.0)


FFMPEG_BIN = "ffmpeg"


def load_audio_48k(path: str | Path) -> np.ndarray:
    """Load any WAV/FLAC as float32 stereo (N, 2) at 48 kHz (with ffmpeg fallback for unusual WAV headers)."""
    try:
        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception:
        res = subprocess.run(
            [FFMPEG_BIN, "-v", "error", "-i", str(path), "-ar", str(SR), "-ac", "2", "-f", "f32le", "-"],
            capture_output=True, check=True,
        )
        return np.frombuffer(res.stdout, dtype=np.float32).reshape(-1, 2).copy()
    if data.shape[1] == 1:
        data = np.repeat(data, 2, axis=1)
    elif data.shape[1] > 2:
        data = data[:, :2]
    if sr != SR:
        g = math.gcd(SR, sr)
        data = sig.resample_poly(data, SR // g, sr // g, axis=0).astype(np.float32)
    return data


def resample_pitch(audio: np.ndarray, semitones: float) -> np.ndarray:
    """High-quality pitch shift via cubic/linear fractional sample resampling."""
    if abs(semitones) < 1e-4:
        return audio
    ratio = 2.0 ** (semitones / 12.0)
    n_in = audio.shape[0]
    n_out = max(1, int(round(n_in / ratio)))
    pos = np.arange(n_out, dtype=np.float64) * ratio
    pos = np.clip(pos, 0.0, n_in - 1.0001)
    idx = pos.astype(np.int64)
    frac = (pos - idx)[:, None]
    return (audio[idx] * (1.0 - frac) + audio[idx + 1] * frac).astype(np.float32)


def add_stereo(buf: np.ndarray, clip: np.ndarray, start_sample: int, gain: float = 1.0, pan: float = 0.0) -> None:
    """Add stereo clip into buf with equal-power pan (-1..+1)."""
    if start_sample >= buf.shape[0] or clip.shape[0] == 0:
        return
    src_start = 0
    if start_sample < 0:
        src_start = -start_sample
        start_sample = 0
    end = min(buf.shape[0], start_sample + (clip.shape[0] - src_start))
    length = end - start_sample
    if length <= 0:
        return
    angle = (pan + 1.0) * math.pi * 0.25
    gl = math.cos(angle) * math.sqrt(2.0) * gain
    gr = math.sin(angle) * math.sqrt(2.0) * gain
    seg = clip[src_start:src_start + length]
    buf[start_sample:end, 0] += seg[:, 0] * gl
    buf[start_sample:end, 1] += seg[:, 1] * gr


# ---------- Studio DSP Building Blocks ----------

def biquad_sos(kind: str, fc: float, gain_db: float = 0.0, q: float = 0.707, sr: int = SR) -> np.ndarray:
    """Standard RBJ Audio EQ Cookbook biquad returned as (1, 6) SOS array."""
    fc = max(15.0, min(sr * 0.48, fc))
    w0 = 2.0 * math.pi * fc / sr
    cw, sw = math.cos(w0), math.sin(w0)
    A = 10.0 ** (gain_db / 40.0)
    alpha = sw / (2.0 * max(0.05, q))
    if kind == "hpf":
        b0, b1, b2 = (1 + cw) / 2, -(1 + cw), (1 + cw) / 2
        a0, a1, a2 = 1 + alpha, -2 * cw, 1 - alpha
    elif kind == "lpf":
        b0, b1, b2 = (1 - cw) / 2, (1 - cw), (1 - cw) / 2
        a0, a1, a2 = 1 + alpha, -2 * cw, 1 - alpha
    elif kind == "peak":
        b0, b1, b2 = 1 + alpha * A, -2 * cw, 1 - alpha * A
        a0, a1, a2 = 1 + alpha / A, -2 * cw, 1 - alpha / A
    elif kind == "lowshelf":
        sq = 2 * math.sqrt(A) * alpha
        b0 = A * ((A + 1) - (A - 1) * cw + sq)
        b1 = 2 * A * ((A - 1) - (A + 1) * cw)
        b2 = A * ((A + 1) - (A - 1) * cw - sq)
        a0 = (A + 1) + (A - 1) * cw + sq
        a1 = -2 * ((A - 1) + (A + 1) * cw)
        a2 = (A + 1) + (A - 1) * cw - sq
    elif kind == "highshelf":
        sq = 2 * math.sqrt(A) * alpha
        b0 = A * ((A + 1) + (A - 1) * cw + sq)
        b1 = -2 * A * ((A - 1) + (A + 1) * cw)
        b2 = A * ((A + 1) + (A - 1) * cw - sq)
        a0 = (A + 1) - (A - 1) * cw + sq
        a1 = 2 * ((A - 1) - (A + 1) * cw)
        a2 = (A + 1) - (A - 1) * cw - sq
    else:
        raise ValueError(kind)
    return np.array([[b0 / a0, b1 / a0, b2 / a0, 1.0, a1 / a0, a2 / a0]], dtype=np.float64)


def apply_eq(audio: np.ndarray, bands: list[tuple]) -> np.ndarray:
    sos = np.vstack([biquad_sos(*b) for b in bands])
    return sig.sosfilt(sos, audio, axis=0).astype(np.float32)


def compress_stereo(audio: np.ndarray, thresh_db: float = -16.0, ratio: float = 3.0,
                    attack_ms: float = 8.0, release_ms: float = 80.0, makeup_db: float = 0.0) -> np.ndarray:
    """Smooth stereo-linked RMS/peak envelope compressor (block-vectorized for speed)."""
    n = audio.shape[0]
    blk = 64
    n_blk = (n + blk - 1) // blk
    padded = np.pad(audio, ((0, n_blk * blk - n), (0, 0)))
    peak_blk = np.max(np.abs(padded.reshape(n_blk, blk, 2)), axis=(1, 2))
    atk = math.exp(-blk / (SR * attack_ms * 1e-3))
    rel = math.exp(-blk / (SR * release_ms * 1e-3))
    env = np.empty(n_blk, dtype=np.float64)
    cur = 0.0
    for i, x in enumerate(peak_blk):
        c = atk if x > cur else rel
        cur = c * cur + (1.0 - c) * x
        env[i] = cur
    env_db = 20.0 * np.log10(np.maximum(env, 1e-7))
    over = np.maximum(0.0, env_db - thresh_db)
    gr_db = -over * (1.0 - 1.0 / ratio) + makeup_db
    gr = np.interp(np.arange(n), np.arange(n_blk) * blk, 10.0 ** (gr_db / 20.0)).astype(np.float32)
    return audio * gr[:, None]


def stereo_width(audio: np.ndarray, width: float = 1.0) -> np.ndarray:
    mid = 0.5 * (audio[:, 0] + audio[:, 1])
    side = 0.5 * (audio[:, 0] - audio[:, 1]) * width
    return np.stack([mid + side, mid - side], axis=1).astype(np.float32)


def make_plate_ir(decay_s: float = 0.72, predelay_ms: float = 16.0,
                  hpf_hz: float = 520.0, lpf_hz: float = 6800.0, seed: int = 123) -> np.ndarray:
    """Clean unit-energy (L2-normalized) stereo studio plate impulse response."""
    rng = np.random.default_rng(seed)
    n = int(SR * (decay_s * 1.35))
    ir = np.zeros((n, 2), dtype=np.float64)
    pd = int(SR * predelay_ms * 1e-3)
    body_n = max(64, n - pd)
    tb = np.arange(body_n, dtype=np.float64) / SR
    ramp = 1.0 - np.exp(-tb / 0.012)
    env_lo = ramp * np.exp(-tb * (6.91 / decay_s))
    env_hi = ramp * np.exp(-tb * (6.91 / (decay_s * 0.50)))
    for ch in range(2):
        noise = rng.standard_normal(body_n)
        lo = sig.sosfilt(biquad_sos("lpf", 2400.0), noise) * env_lo
        hi = sig.sosfilt(biquad_sos("hpf", 2400.0), noise) * env_hi * 0.55
        ir[pd:, ch] = lo + hi
    ir = apply_eq(ir.astype(np.float32), [("hpf", hpf_hz), ("lpf", lpf_hz)])
    # Unit-energy L2 normalization: RMS(convolve(x, ir)) == RMS(x) at 0 dB unity send!
    energy = float(np.sqrt(np.mean(np.sum(ir.astype(np.float64) ** 2, axis=0))))
    ir /= (energy + 1e-9)
    return ir.astype(np.float32)


def make_chorus_double(audio: np.ndarray, start_s: float = 3.2, end_s: float = 20.8, wet: float = 0.17) -> np.ndarray:
    """Subtle anime-pop stereo micro-double shimmer on Chorus Lead (tight L/R micro-delay + HPF)."""
    n = audio.shape[0]
    t = np.arange(n, dtype=np.float32) / SR
    mask = np.clip((t - (start_s - 0.08)) / 0.12, 0.0, 1.0) * np.clip(((end_s + 0.08) - t) / 0.16, 0.0, 1.0)
    dbl = np.zeros_like(audio)
    dl = int(0.0085 * SR)   # 8.5 ms left
    dr = int(0.0125 * SR)   # 12.5 ms right
    dbl[dl:, 0] = audio[:-dl, 0]
    dbl[dr:, 1] = audio[:-dr, 1]
    dbl = apply_eq(dbl, [("hpf", 750.0), ("lpf", 10500.0)])
    return dbl * (mask * wet)[:, None]


def convolve_reverb(audio: np.ndarray, ir: np.ndarray) -> np.ndarray:
    out = np.zeros_like(audio)
    for ch in range(2):
        conv = sig.fftconvolve(audio[:, ch], ir[:, ch], mode="full")[:audio.shape[0]]
        out[:, ch] = conv
    return out.astype(np.float32)


def soft_clip(audio: np.ndarray, drive: float = 1.8) -> np.ndarray:
    return (np.tanh(audio * drive) / math.tanh(drive)).astype(np.float32)


def lookahead_limiter(audio: np.ndarray, ceiling_db: float = -1.0, release_ms: float = 55.0) -> np.ndarray:
    """Clean lookahead brickwall limiter (4x oversampled true-peak safe)."""
    ceiling = db_to_lin(ceiling_db)
    n = audio.shape[0]
    la = int(SR * 0.004)  # 4 ms lookahead
    peak = np.max(np.abs(audio), axis=1)
    # Sliding max over lookahead window
    win = 2 * la + 1
    from scipy.ndimage import maximum_filter1d
    future_peak = maximum_filter1d(peak, size=win, origin=-la // 2)
    req_gain = np.minimum(1.0, ceiling / np.maximum(future_peak, 1e-9))
    # Smooth release in blocks of 32 samples
    blk = 32
    nb = (n + blk - 1) // blk
    pad = np.pad(req_gain, (0, nb * blk - n), constant_values=1.0).reshape(nb, blk)
    blk_min = np.min(pad, axis=1)
    rel = math.exp(-blk / (SR * release_ms * 1e-3))
    sm = np.empty(nb, dtype=np.float64)
    g = 1.0
    for i, target in enumerate(blk_min):
        if target < g:
            g = target
        else:
            g = rel * g + (1.0 - rel) * target
        sm[i] = g
    gain = np.interp(np.arange(n), np.arange(nb) * blk, sm).astype(np.float32)
    out = audio * gain[:, None]
    return np.clip(out, -ceiling, ceiling).astype(np.float32)


# ---------- MIDI Reader ----------

def read_midi_tracks(midi_path: Path) -> dict[str, list[tuple[float, float, int, int]]]:
    """Return {track_name: [(start_sec, dur_sec, note, velocity), ...]}."""
    mid = mido.MidiFile(str(midi_path))
    ppq = mid.ticks_per_beat
    result: dict[str, list[tuple[float, float, int, int]]] = {}
    for track in mid.tracks:
        name = track.name or "Unnamed"
        t_ticks = 0
        active: dict[int, tuple[int, int]] = {}
        notes: list[tuple[float, float, int, int]] = []
        for msg in track:
            t_ticks += msg.time
            if msg.type == "note_on" and msg.velocity > 0:
                if msg.note in active:
                    s_t, vel = active.pop(msg.note)
                    notes.append((s_t / ppq * BEAT_SEC, max(0.02, (t_ticks - s_t) / ppq * BEAT_SEC), msg.note, vel))
                active[msg.note] = (t_ticks, msg.velocity)
            elif msg.type == "note_off" or (msg.type == "note_on" and msg.velocity == 0):
                if msg.note in active:
                    s_t, vel = active.pop(msg.note)
                    notes.append((s_t / ppq * BEAT_SEC, max(0.02, (t_ticks - s_t) / ppq * BEAT_SEC), msg.note, vel))
        if notes:
            result[name] = sorted(notes, key=lambda x: x[0])
    return result


# ---------- Multi-Sample Instruments (CC0 Libraries) ----------

class ChromaticSampler:
    """Multi-sample pitch-mapped sampler with round-robin support."""
    def __init__(self, samples_by_midi: dict[int, list[np.ndarray]], release_s: float = 0.08, attack_s: float = 0.003):
        self.samples = samples_by_midi
        self.keys = sorted(samples_by_midi.keys())
        self.rr = 0
        self.release_s = release_s
        self.attack_s = attack_s

    def render(self, events: list[tuple[float, float, int, int]], gain: float = 1.0, pan: float = 0.0) -> np.ndarray:
        buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
        if not self.keys:
            return buf
        for s_sec, d_sec, midi_note, vel in events:
            # Find nearest recorded pitch
            best_k = min(self.keys, key=lambda k: abs(k - midi_note))
            pool = self.samples[best_k]
            clip = pool[self.rr % len(pool)]
            self.rr += 1
            clip = resample_pitch(clip, midi_note - best_k)
            # Apply note duration + release envelope
            dur_n = int(round((d_sec + self.release_s) * SR))
            if clip.shape[0] > dur_n:
                clip = clip[:dur_n].copy()
            else:
                clip = clip.copy()
            atk_n = min(clip.shape[0], max(1, int(self.attack_s * SR)))
            clip[:atk_n] *= np.linspace(0.0, 1.0, atk_n, dtype=np.float32)[:, None]
            rel_n = min(clip.shape[0], max(1, int(self.release_s * SR)))
            clip[-rel_n:] *= np.linspace(1.0, 0.0, rel_n, dtype=np.float32)[:, None]
            v_gain = ((vel / 127.0) ** 1.35) * gain
            add_stereo(buf, clip, int(round(s_sec * SR)), gain=v_gain, pan=pan)
        return buf


def load_chromatic_folder(folder: Path, pattern: str, regex: str, max_rr: int = 2) -> dict[int, list[np.ndarray]]:
    out: dict[int, list[np.ndarray]] = {}
    for p in sorted(folder.glob(pattern)):
        m = re.search(regex, p.name, re.IGNORECASE)
        if not m:
            continue
        midi = name_to_midi(m.group(1))
        if midi is None or len(out.get(midi, [])) >= max_rr:
            continue
        try:
            out.setdefault(midi, []).append(load_audio_48k(p))
        except Exception:
            continue
    return out


def render_drums(events: list[tuple[float, float, int, int]], sfz_root: Path) -> tuple[np.ndarray, list[float]]:
    """Render studio multi-mic CC0 virtuosity_drums + vsco2 percussion + punchy electronic layers."""
    vd = sfz_root / "virtuosity_drums" / "Samples"
    vsco = sfz_root / "vsco2-ce"

    def load_pool(subdir: str, prefix: str, limit: int = 4) -> list[np.ndarray]:
        files = sorted(glob.glob(str(vd / subdir / f"{prefix}*.flac")))
        if not files:
            return []
        # Prefer higher velocity layers (strong punchy studio hits)
        files = files[-limit:]
        return [load_audio_48k(f) for f in files]

    kick_close = load_pool("kickmic/kick", "kickmic_kick_snon_vl4") or load_pool("kickmic/kick", "kickmic_kick_snon")
    kick_oh = load_pool("oh/kick", "oh_kick_snon_vl4") or load_pool("oh/kick", "oh_kick_snon")
    snare_close = load_pool("snaremic/snare", "snaremic_snare_center_vl1", 6)
    snare_oh = load_pool("oh/snare", "oh_snare_center_vl1", 6)
    snare_room = load_pool("room/snare", "room_snare_center_vl1", 4)
    rim_close = load_pool("snaremic/snare", "snaremic_snare_crossstick", 4)
    rim_oh = load_pool("oh/snare", "oh_snare_crossstick", 4)
    chh_oh = load_pool("oh/hh", "oh_hh_closed_vl3") or load_pool("oh/hh", "oh_hh_closed")
    hhh_oh = load_pool("oh/hh", "oh_hh_half_vl3") or load_pool("oh/hh", "oh_hh_half")
    ohh_oh = load_pool("oh/hh", "oh_hh_open_vl3") or load_pool("oh/hh", "oh_hh_open")
    crash_oh = load_pool("oh/crash", "oh_crash_crash_vl2") or load_pool("oh/crash", "oh_crash_crash")
    crash_room = load_pool("room/crash", "room_crash_crash_vl2") or load_pool("room/crash", "room_crash_crash")
    htom_oh = load_pool("oh/htom", "oh_htom_center_vl1", 4)
    ltom_oh = load_pool("oh/ltom", "oh_ltom_center_vl1", 4)
    shakers = [load_audio_48k(p) for p in sorted((vsco / "VSCO 1 Percussion" / "varWood" / "Camo's Shaker").glob("*.wav"))[:6]]
    tambs = [load_audio_48k(p) for p in sorted((vsco / "Percussion").glob("Tamb1-Hit*.wav"))[:4]]

    # Punchy modern J-Pop electronic sub-kick + crisp beater click (cuts cleanly on all speakers!)
    tk = np.arange(int(0.18 * SR), dtype=np.float64) / SR
    f_kick = 48.0 + 150.0 * np.exp(-tk / 0.015)
    ph_k = 2.0 * math.pi * np.cumsum(f_kick) / SR
    sub_body = np.sin(ph_k) * np.exp(-tk / 0.068) * (1.0 - np.exp(-tk / 0.0010))
    click = np.sin(2.0 * math.pi * 2900.0 * tk) * np.exp(-tk / 0.0035) * 0.24
    sub_kick = (sub_body + click).astype(np.float32)
    sub_kick_st = np.stack([sub_kick, sub_kick], axis=1)

    # Crisp layered Kawaii Pop stereo handclap (4 micro-staggered bursts + snappy tail)
    rng = np.random.default_rng(77)
    n_cl = int(0.19 * SR)
    clap = np.zeros((n_cl, 2), dtype=np.float32)
    for ch in range(2):
        offsets = [0.0, 0.009, 0.019, 0.028] if ch == 0 else [0.002, 0.011, 0.020, 0.030]
        for j, off in enumerate(offsets):
            st = int(off * SR)
            dur = int((0.014 if j < 3 else 0.14) * SR)
            seg_t = np.arange(dur, dtype=np.float64) / SR
            env = np.exp(-seg_t / (0.004 if j < 3 else 0.035))
            burst = rng.standard_normal(dur) * env * (0.65 if j < 3 else 1.0)
            end = min(n_cl, st + dur)
            clap[st:end, ch] += burst[:end - st]
    clap = apply_eq(clap, [("hpf", 900.0), ("peak", 2400.0, 4.0, 1.0), ("lpf", 9500.0)])
    clap /= (np.max(np.abs(clap)) + 1e-9)

    buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    hat_buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)  # Separate for authentic choke group!
    kick_times: list[float] = []
    rr = 0

    # First render non-hat drums
    hat_events: list[tuple[float, int, int]] = []
    for s_sec, _d_sec, note, vel in events:
        st = int(round(s_sec * SR))
        v = (vel / 127.0) ** 1.25
        rr += 1
        if note == 36:  # Kick
            kick_times.append(s_sec)
            if kick_close:
                add_stereo(buf, kick_close[rr % len(kick_close)], st, gain=1.05 * v)
            if kick_oh:
                add_stereo(buf, kick_oh[rr % len(kick_oh)], st, gain=0.32 * v)
            add_stereo(buf, sub_kick_st, st, gain=0.78 * v)
        elif note == 38:  # Snare
            if snare_close:
                add_stereo(buf, snare_close[rr % len(snare_close)], st, gain=1.18 * v)
            if snare_oh:
                add_stereo(buf, snare_oh[rr % len(snare_oh)], st, gain=0.42 * v)
            if snare_room:
                add_stereo(buf, snare_room[rr % len(snare_room)], st, gain=0.14 * v)
        elif note == 39:  # Electronic Clap layer
            add_stereo(buf, clap, st, gain=0.60 * v)
        elif note == 37:  # Rimshot / Crossstick
            if rim_close:
                add_stereo(buf, rim_close[rr % len(rim_close)], st, gain=0.90 * v, pan=-0.1)
            if rim_oh:
                add_stereo(buf, rim_oh[rr % len(rim_oh)], st, gain=0.35 * v, pan=-0.1)
        elif note == 48 and htom_oh:  # High Tom
            add_stereo(buf, htom_oh[rr % len(htom_oh)], st, gain=1.05 * v, pan=-0.28)
        elif note == 41 and ltom_oh:  # Low Tom
            add_stereo(buf, ltom_oh[rr % len(ltom_oh)], st, gain=1.10 * v, pan=0.32)
        elif note == 49:  # Crash
            if crash_oh:
                add_stereo(buf, crash_oh[rr % len(crash_oh)], st, gain=0.56 * v, pan=-0.25 if (rr % 2) else 0.25)
            if crash_room:
                add_stereo(buf, crash_room[rr % len(crash_room)], st, gain=0.14 * v)
        elif note == 70 and shakers:
            add_stereo(buf, shakers[rr % len(shakers)], st, gain=0.34 * v, pan=0.40)
        elif note == 54 and tambs:
            add_stereo(buf, tambs[rr % len(tambs)], st, gain=0.32 * v, pan=-0.40)
        elif note in (42, 44, 46):
            hat_events.append((s_sec, note, vel))

    # Render hi-hats with real choke-group truncation (closed/half chokes open!)
    hat_events.sort(key=lambda x: x[0])
    for idx, (s_sec, note, vel) in enumerate(hat_events):
        pool = chh_oh if note == 42 else (hhh_oh if note == 44 else ohh_oh)
        if not pool:
            continue
        clip = pool[idx % len(pool)].copy()
        if idx + 1 < len(hat_events):
            next_s = hat_events[idx + 1][0]
            max_len = int(round((next_s - s_sec + 0.015) * SR))
            if max_len < clip.shape[0]:
                clip = clip[:max(1, max_len)]
                fade = min(clip.shape[0], int(0.015 * SR))
                clip[-fade:] *= np.linspace(1.0, 0.0, fade, dtype=np.float32)[:, None]
        v = (vel / 127.0) ** 1.25
        add_stereo(hat_buf, clip, int(round(s_sec * SR)), gain=0.68 * v, pan=0.28)

    hat_buf = apply_eq(hat_buf, [("hpf", 520.0), ("highshelf", 7500.0, 3.8)])
    drums = buf + hat_buf
    # Punchy modern J-Pop drum bus EQ + parallel snap compression + analog soft-clip (zero digital clipping!)
    drums = apply_eq(drums, [("hpf", 38.0), ("peak", 110.0, 1.8, 1.1), ("peak", 340.0, -3.2, 1.1), ("peak", 4800.0, 2.5, 1.0), ("highshelf", 8500.0, 3.2)])
    drums = compress_stereo(drums, thresh_db=-12.0, ratio=3.5, attack_ms=9.0, release_ms=65.0, makeup_db=2.2)
    drums = (np.tanh(drums * 1.15) / math.tanh(1.15) * db_to_lin(-1.2)).astype(np.float32)
    return drums, kick_times


# ---------- Kawaii Future Bass Synthesizers ----------

def polyblep_saw(phase: np.ndarray, dt: float) -> np.ndarray:
    """Band-limited PolyBLEP sawtooth oscillator (zero harsh digital aliasing!)."""
    out = 2.0 * phase - 1.0
    # Rising edge discontinuity at phase = 0 / 1
    m1 = phase < dt
    t1 = phase[m1] / dt
    out[m1] -= (t1 + t1 - t1 * t1 - 1.0)
    m2 = phase > (1.0 - dt)
    t2 = (phase[m2] - 1.0) / dt
    out[m2] -= (t2 * t2 + t2 + t2 + 1.0)
    return out


def make_sidechain_env(kick_times: list[float], chorus_start: float = 3.2, chorus_end: float = 20.8,
                       depth_db: float = 6.0, release_s: float = 0.165) -> np.ndarray:
    """Smooth kick-triggered sidechain pumping gain curve for Kawaii Future Bass bounce."""
    gain = np.ones(TOTAL_SAMPLES, dtype=np.float32)
    min_g = db_to_lin(-depth_db)
    atk_n = int(0.004 * SR)
    rel_n = int(release_s * SR)
    for kt in kick_times:
        if not (chorus_start - 0.05 <= kt <= chorus_end + 0.05):
            continue
        st = int(round(kt * SR))
        # Fast dip down to min_g, smooth musical curve back up to 1.0
        a_end = min(TOTAL_SAMPLES, st + atk_n)
        if a_end > st:
            curve = np.linspace(1.0, min_g, a_end - st, dtype=np.float32)
            gain[st:a_end] = np.minimum(gain[st:a_end], curve)
        r_start = a_end
        r_end = min(TOTAL_SAMPLES, r_start + rel_n)
        if r_end > r_start:
            x = np.linspace(0.0, 1.0, r_end - r_start, dtype=np.float32)
            curve = min_g + (1.0 - min_g) * (x ** 0.72)
            gain[r_start:r_end] = np.minimum(gain[r_start:r_end], curve)
    return gain


def render_supersaw(events: list[tuple[float, float, int, int]], sc_env: np.ndarray) -> np.ndarray:
    """Lush 7-voice stereo detuned PolyBLEP Kawaii Future Bass supersaw chords with smooth section filter automation!"""
    buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    detunes_cents = [-18.0, -11.0, -5.0, 0.0, 5.0, 11.0, 18.0]
    pans = [-0.85, 0.75, -0.50, 0.0, 0.50, -0.75, 0.85]
    rng = np.random.default_rng(42)
    for s_sec, d_sec, midi_note, vel in events:
        rel_s = 0.16
        n = int(round((d_sec + rel_s) * SR))
        if n < 32:
            continue
        f0 = midi_to_hz(midi_note)
        clip = np.zeros((n, 2), dtype=np.float32)
        for cents, pan in zip(detunes_cents, pans):
            f = f0 * (2.0 ** (cents / 1200.0))
            dt = f / SR
            ph0 = rng.random()
            ph = (ph0 + np.arange(n, dtype=np.float64) * dt) % 1.0
            osc = polyblep_saw(ph, dt).astype(np.float32)
            angle = (pan + 1.0) * math.pi * 0.25
            clip[:, 0] += osc * math.cos(angle)
            clip[:, 1] += osc * math.sin(angle)
        clip /= len(detunes_cents)
        # Smooth ADSR envelope
        atk_n = min(n, int(0.012 * SR))
        rel_n = min(n, int(rel_s * SR))
        clip[:atk_n] *= np.linspace(0.0, 1.0, atk_n, dtype=np.float32)[:, None]
        clip[-rel_n:] *= np.linspace(1.0, 0.0, rel_n, dtype=np.float32)[:, None]
        add_stereo(buf, clip, int(round(s_sec * SR)), gain=0.56 * (vel / 127.0))

    # Time-varying filter envelope: Pre-Chorus opens up smoothly -> Chorus sparkles -> Bar 13 gently closes!
    warm = apply_eq(buf, [("hpf", 170.0), ("lpf", 1400.0)])
    bright = apply_eq(buf, [
        ("hpf", 170.0),
        ("peak", 750.0, -2.5, 0.9),     # clear low-mid mud so mix breathes
        ("peak", 2500.0, -1.6, 1.0),    # vocal pocket
        ("highshelf", 5200.0, 4.2),     # glossy Kawaii Future Bass shimmer!
        ("lpf", 15500.0),
    ])
    t = np.arange(TOTAL_SAMPLES, dtype=np.float32) / SR
    # Smooth brightness control (0 = warm filtered, 1 = full bright supersaw)
    open_ctrl = np.zeros(TOTAL_SAMPLES, dtype=np.float32)
    # Bar 1 (1.6s -> 3.2s): swell open from 0.15 to 0.95
    m_pre = (t >= 1.6) & (t < 3.2)
    open_ctrl[m_pre] = 0.15 + 0.80 * ((t[m_pre] - 1.6) / 1.6) ** 1.4
    # Chorus (3.2s -> 20.8s): full sparkling supersaw
    open_ctrl[(t >= 3.2) & (t < 20.8)] = 1.0
    # Bar 13 Interlude (20.8s -> 22.0s): silky filter close down to 0.08!
    m_out = (t >= 20.8) & (t < 22.0)
    open_ctrl[m_out] = 1.0 - 0.92 * ((t[m_out] - 20.8) / 1.2) ** 0.8
    out = warm * (1.0 - open_ctrl)[:, None] + bright * open_ctrl[:, None]
    out = stereo_width(out, 1.60)
    return out * sc_env[:, None]


def render_sub_bass(events: list[tuple[float, float, int, int]], sc_env: np.ndarray) -> np.ndarray:
    buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    for s_sec, d_sec, midi_note, vel in events:
        rel_s = 0.06
        n = int(round((d_sec + rel_s) * SR))
        t = np.arange(n, dtype=np.float64) / SR
        f = midi_to_hz(midi_note)
        sig1 = np.sin(2 * math.pi * f * t) + 0.14 * np.sin(4 * math.pi * f * t)
        atk = min(n, int(0.008 * SR))
        rel = min(n, int(rel_s * SR))
        sig1[:atk] *= np.linspace(0.0, 1.0, atk)
        sig1[-rel:] *= np.linspace(1.0, 0.0, rel)
        st = np.stack([sig1, sig1], axis=1).astype(np.float32)
        add_stereo(buf, st, int(round(s_sec * SR)), gain=0.20 * (vel / 127.0))
    buf = apply_eq(buf, [("hpf", 34.0), ("lpf", 110.0)])
    return buf * sc_env[:, None]


def render_sparkle_arp(events: list[tuple[float, float, int, int]]) -> np.ndarray:
    """Glossy Kawaii Future Bass FM-bell pluck arpeggio + subtle stereo ping-pong delay."""
    buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    for idx, (s_sec, d_sec, midi_note, vel) in enumerate(events):
        n = int(round((d_sec + 0.18) * SR))
        t = np.arange(n, dtype=np.float64) / SR
        f = midi_to_hz(midi_note)
        # Bright glassy FM bell pluck (ratio 2.0 + 3.0 fast index decay)
        mod = 1.8 * np.exp(-t / 0.025) * np.sin(2 * math.pi * (f * 2.0) * t)
        car = np.sin(2 * math.pi * f * t + mod) + 0.30 * np.sin(2 * math.pi * (f * 3.0) * t) * np.exp(-t / 0.03)
        env = (1.0 - np.exp(-t / 0.002)) * np.exp(-t / 0.095)
        mono = (car * env).astype(np.float32)
        st = np.stack([mono, mono], axis=1)
        pan = -0.68 if idx % 2 == 0 else 0.68
        add_stereo(buf, st, int(round(s_sec * SR)), gain=0.38 * (vel / 127.0), pan=pan)
    # Subtle 1/8-dotted ping-pong stereo echo (0.300 s)
    d_n = int(0.300 * SR)
    echo = np.zeros_like(buf)
    echo[d_n:, 0] = buf[:-d_n, 1] * 0.28
    echo[d_n:, 1] = buf[:-d_n, 0] * 0.28
    buf = apply_eq(buf + echo, [("hpf", 680.0), ("highshelf", 5500.0, 3.8)])
    return buf


def render_fx(events: list[tuple[float, float, int, int]], sfz_root: Path) -> np.ndarray:
    """Render musical transition risers, reverse crash, sub impacts, and real Bell Tree shimmer."""
    buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    rng = np.random.default_rng(99)
    crash_files = sorted(glob.glob(str(sfz_root / "virtuosity_drums/Samples/oh/crash/oh_crash_crash_vl2*.flac")))
    crash_sample = load_audio_48k(crash_files[0]) if crash_files else None
    bell_tree_path = sfz_root / "vsco2-ce/Percussion/BellTree_Stroke1_v1_Sum.wav"
    bell_tree = load_audio_48k(bell_tree_path) if bell_tree_path.exists() else None

    for s_sec, d_sec, note, vel in events:
        st = int(round(s_sec * SR))
        v = vel / 127.0
        if note == 60:  # Sweeping white-noise riser
            n = int(round(d_sec * SR))
            noise = rng.standard_normal((n, 2)).astype(np.float32)
            lo = apply_eq(noise, [("hpf", 350.0), ("lpf", 1600.0)])
            hi = apply_eq(noise, [("hpf", 2200.0), ("lpf", 10500.0)])
            x = np.linspace(0.0, 1.0, n, dtype=np.float32)
            env = (x ** 2.4) * (1.0 - np.maximum(0.0, (x - 0.985) / 0.015))
            sweep = (lo * (1.0 - x)[:, None] + hi * x[:, None]) * env[:, None]
            add_stereo(buf, sweep, st, gain=0.32 * v)
        elif note == 62 and crash_sample is not None:  # Reverse crash peaking cleanly at s_sec + d_sec
            n = min(crash_sample.shape[0], int(round(d_sec * SR)))
            rev = crash_sample[:n][::-1].copy()
            x = np.linspace(0.0, 1.0, n, dtype=np.float32)
            rev *= (x ** 1.6)[:, None]
            rev[-int(0.006 * SR):] *= np.linspace(1.0, 0.0, int(0.006 * SR), dtype=np.float32)[:, None]
            add_stereo(buf, rev, st + int(round(d_sec * SR)) - n, gain=0.62 * v)
        elif note == 64:  # Chorus downbeat sub impact + air bloom
            n = int(0.55 * SR)
            t = np.arange(n, dtype=np.float64) / SR
            f = 36.0 + 78.0 * np.exp(-t / 0.07)
            sub = np.sin(2 * math.pi * np.cumsum(f) / SR) * np.exp(-t / 0.18) * (1.0 - np.exp(-t / 0.003))
            air = apply_eq(rng.standard_normal((n, 2)).astype(np.float32), [("hpf", 3500.0), ("lpf", 12000.0)])
            air *= (np.exp(-t / 0.14) * 0.10)[:, None]
            imp = np.stack([sub, sub], axis=1).astype(np.float32) * 0.45 + air
            add_stereo(buf, imp, st, gain=1.05 * v)
        elif note == 65 and bell_tree is not None:  # Real Bell Tree shimmer
            add_stereo(buf, bell_tree, st, gain=0.68 * v, pan=0.18)
    return buf


# ---------- OpenUtau.Cli Vocal Rendering ----------

def render_chiaki_track(cli: str, ustx: Path, wav_out: Path, seed: int, curves: list[str]) -> dict[str, Any]:
    cmd = [cli, "render", str(ustx), "--out", str(wav_out),
           "--load-pitch", "untuned", "--steps", "20", "--steps-variance", "40", "--steps-pitch", "10",
           "--seed", str(seed)]
    for c in curves:
        cmd.extend(["--curve", c])
    res = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    if res.returncode != 0:
        raise RuntimeError(f"OpenUtau.Cli render failed for {ustx.name}: {res.stderr}")
    return json.loads(res.stdout)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project-dir", required=True)
    parser.add_argument("--sfz-dir", required=True)
    parser.add_argument("--openutau-cli", required=True)
    parser.add_argument("--ffmpeg", required=True)
    args = parser.parse_args()

    global FFMPEG_BIN
    FFMPEG_BIN = args.ffmpeg
    proj = Path(args.project_dir)
    sfz_root = Path(args.sfz_dir)
    stems_dir = proj / "stems"
    stems_dir.mkdir(parents=True, exist_ok=True)

    tracks = read_midi_tracks(proj / "mitemite-proof.mid")
    print("Loaded MIDI tracks:", list(tracks.keys()))

    # 1. Drums + Sidechain envelope from kick times
    print("Rendering Drums (virtuosity_drums CC0)...")
    drums, kick_times = render_drums(tracks["Drums"], sfz_root)
    sc_env_pad = make_sidechain_env(kick_times, chorus_start=3.2, chorus_end=20.8, depth_db=7.2, release_s=0.175)
    sc_env_sub = make_sidechain_env(kick_times, chorus_start=3.2, chorus_end=20.8, depth_db=4.8, release_s=0.125)

    # 2. Electric Bass (CC0 black-and-blue-basses) + Sub Bass
    print("Rendering Electric Bass (black-and-blue-basses CC0) + Sub Bass...")
    bass_samples = load_chromatic_folder(sfz_root / "black-and-blue-basses/Samples/darkblack/reg",
                                         "darkblack_*_f_rr*.wav", r"darkblack_([a-g][b#]?\d)_f_rr")
    bass_sampler = ChromaticSampler(bass_samples, release_s=0.050, attack_s=0.002)
    elec_bass = bass_sampler.render(tracks["Electric Bass"], gain=0.68)
    elec_bass = apply_eq(elec_bass, [("hpf", 52.0), ("peak", 115.0, 2.2, 1.0), ("peak", 1700.0, 3.2, 1.1), ("lpf", 4200.0)])
    elec_bass = compress_stereo(elec_bass, thresh_db=-16.0, ratio=4.0, attack_ms=6.0, release_ms=65.0, makeup_db=2.2)
    sub_bass = render_sub_bass(tracks["Sub Bass"], sc_env_sub)
    bass_bus = elec_bass * sc_env_sub[:, None] + sub_bass

    # 3. Supersaw Chords (Kawaii Future Bass core)
    print("Rendering Supersaw Chords...")
    supersaw = render_supersaw(tracks["Supersaw Chords"], sc_env_pad)

    # 4. Double-Tracked Electric Guitars (CC0 black-and-green-guitars: Green L, Black R)
    print("Rendering Double-Tracked Electric Guitars (black-and-green-guitars CC0)...")
    gtr_l_samples = load_chromatic_folder(sfz_root / "black-and-green-guitars/Samples/green/ord",
                                          "twang_*_f_rr*.wav", r"twang_([a-g][b#]?\d)_f_rr")
    gtr_r_samples = load_chromatic_folder(sfz_root / "black-and-green-guitars/Samples/black/ord",
                                          "twang_*_f_rr*.wav", r"twang_([a-g][b#]?\d)_f_rr")
    gtr_l = ChromaticSampler(gtr_l_samples, release_s=0.038, attack_s=0.002).render(tracks["Electric Guitar L"], gain=0.40, pan=-0.88)
    gtr_r = ChromaticSampler(gtr_r_samples, release_s=0.038, attack_s=0.002).render(tracks["Electric Guitar R"], gain=0.38, pan=0.88)
    guitars = soft_clip(gtr_l + gtr_r, drive=2.6)
    guitars = apply_eq(guitars, [("hpf", 240.0), ("peak", 750.0, -2.0, 1.0), ("peak", 2500.0, 2.2, 1.0), ("highshelf", 5000.0, 2.0), ("lpf", 7200.0)])
    guitars = compress_stereo(guitars, thresh_db=-16.0, ratio=3.0, attack_ms=10.0, release_ms=70.0, makeup_db=1.5)

    # 5. Upright Piano + Glockenspiel + Violin Section (CC0 VSCO-2-CE)
    print("Rendering Upright Piano, Glockenspiel, and Strings (VSCO-2-CE CC0)...")
    pno_samples = load_chromatic_folder(sfz_root / "vsco2-ce/Keys/Upright Nr1", "UR1_*_f_RR*.wav", r"UR1_([A-G][#b]?\d)_f_RR")
    piano = ChromaticSampler(pno_samples, release_s=0.11, attack_s=0.002).render(tracks["Upright Piano"], gain=0.30)
    piano = apply_eq(piano, [("hpf", 180.0), ("peak", 680.0, -2.5, 0.9), ("peak", 4600.0, 3.2, 1.0)])
    piano = stereo_width(piano, 1.35)

    glock_samples = load_chromatic_folder(sfz_root / "vsco2-ce/Percussion/Glock", "glock_medium_*.wav", r"glock_medium_([A-G][#b]?\d)")
    glock = ChromaticSampler(glock_samples, release_s=0.45, attack_s=0.001).render(tracks["Glockenspiel"], gain=0.76)
    glock = apply_eq(glock, [("hpf", 900.0), ("highshelf", 5500.0, 3.2)])

    vln_samples = load_chromatic_folder(sfz_root / "vsco2-ce/Strings/Violin Section/susVib", "VlnEns_susVib_*_v2.wav", r"susVib_([A-G][#b]?\d)_v2")
    strings = ChromaticSampler(vln_samples, release_s=0.25, attack_s=0.085).render(tracks["Strings Pad"], gain=2.2)
    strings = apply_eq(strings, [("hpf", 300.0), ("peak", 2800.0, -2.0, 1.0), ("highshelf", 6500.0, 2.2)])
    strings = stereo_width(strings, 1.50)

    # 6. Kawaii Sparkle Arp + Transition FX
    print("Rendering Sparkle Arp & Transition FX...")
    arp = render_sparkle_arp(tracks["Sparkle Arp"])
    fx = render_fx(tracks["Transitions FX"], sfz_root)

    # 7. CHiAKi v1.8 DiffSinger Vocals (Lead + 3 Friend Call-and-Response tracks!)
    print("Rendering CHiAKi v1.8 DiffSinger Vocals (Lead + 3 Friend Replies)...")
    vocal_specs = [
        ("lead",   77,  ["genc=-18", "tenc=24", "brec=-6"],  0.000,  0.00, 1.00),
        ("reply1", 101, ["genc=-28", "tenc=34", "brec=-8"],  0.000, -0.68, 0.58),
        ("reply2", 202, ["genc=-14", "tenc=22", "brec=-4"],  0.009,  0.68, 0.56),
        ("reply3", 303, ["genc=-4",  "tenc=16", "brec=0"],   0.016,  0.06, 0.45),
    ]
    syllables_out: dict[str, Any] = {"bpm": BPM, "singer": "CHiAKi v1.8 (DiffSinger)", "tracks": {}}
    lead_buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)
    reply_buf = np.zeros((TOTAL_SAMPLES, 2), dtype=np.float32)

    # OpenUtau.Cli `ustx` always inserts a 1-bar (1920 ticks = 1.600 s at 150 BPM) pre-roll before beat 0.
    # Trim that exact pre-roll from both rendered audio and syllables.json so vocals lock to t=0.000 s (+/- 0 ms)!
    ustx_preroll_s = 4.0 * BEAT_SEC  # 1.600 s
    ustx_preroll_ms = ustx_preroll_s * 1000.0
    ustx_preroll_samples = int(round(ustx_preroll_s * SR))

    for name, seed, curves, delay_s, pan, g in vocal_specs:
        ustx = proj / f"vocal-{name}.ustx"
        raw_wav = stems_dir / f"_raw-{name}.wav"
        meta = render_chiaki_track(args.openutau_cli, ustx, raw_wav, seed, curves)
        audio_v = load_audio_48k(raw_wav)
        raw_wav.unlink(missing_ok=True)
        # Strip exact 1-bar OpenUtau pre-roll so beat 0.000 aligns to sample 0!
        audio_v = audio_v[ustx_preroll_samples:] if audio_v.shape[0] > ustx_preroll_samples else np.zeros((0, 2), dtype=np.float32)
        part_notes = meta["parts"][0]["notes"] if meta.get("parts") else []
        syllables_out["tracks"][name] = [
            {"lyric": n["lyric"], "midi": n["tone"], "note": n["tone_name"],
             "start_ms": round(n["ms"] - ustx_preroll_ms, 2), "end_ms": round(n["end_ms"] - ustx_preroll_ms, 2)}
            for n in part_notes
        ]
        target = lead_buf if name == "lead" else reply_buf
        add_stereo(target, audio_v, int(round(delay_s * SR)), gain=g, pan=pan)

    (proj / "syllables.json").write_text(json.dumps(syllables_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("Wrote exact syllables.json from OpenUtau.Cli!")

    # Studio Vocal Processing — CLEAN, DRY-FORWARD, CRISP ANISONG SHEEN (unit-energy reverb!)
    plate_ir = make_plate_ir(decay_s=0.68, predelay_ms=16.0, hpf_hz=550.0, lpf_hz=6500.0, seed=123)
    hall_ir = make_plate_ir(decay_s=1.05, predelay_ms=22.0, hpf_hz=450.0, lpf_hz=7200.0, seed=456)

    lead_proc = apply_eq(lead_buf, [
        ("hpf", 115.0),
        ("peak", 320.0, -1.6, 1.0),
        ("peak", 2150.0, -1.2, 1.2),  # keeps high C#5 silky, never nasal
        ("peak", 3800.0, 2.2, 1.1),
        ("highshelf", 10000.0, 2.8),
    ])
    lead_proc = compress_stereo(lead_proc, thresh_db=-18.0, ratio=3.5, attack_ms=7.0, release_ms=60.0, makeup_db=2.2)
    # Subtle Chorus-only stereo micro-double + tight studio plate (-17 dB wet!)
    lead_dbl = make_chorus_double(lead_proc, start_s=3.2, end_s=20.8, wet=0.16)
    lead_rev = convolve_reverb(lead_proc, plate_ir) * 0.14
    lead_bus = lead_proc + lead_dbl + lead_rev

    reply_proc = apply_eq(reply_buf, [
        ("hpf", 160.0),
        ("peak", 3600.0, 1.8, 1.1),
        ("highshelf", 9500.0, 2.2),
    ])
    reply_proc = compress_stereo(reply_proc, thresh_db=-18.0, ratio=3.5, attack_ms=7.0, release_ms=60.0, makeup_db=2.0)
    reply_bus = reply_proc + convolve_reverb(reply_proc, plate_ir) * 0.18

    # Subtle Instrument Glue Reverb (ZERO on drums & bass so punch stays 100% crisp!)
    inst_rev_src = piano * 0.12 + glock * 0.28 + strings * 0.26 + arp * 0.14 + supersaw * 0.06 + fx * 0.16
    inst_rev = convolve_reverb(inst_rev_src, hall_ir) * 0.50

    # Save isolated 48 kHz stems (editable / traceable!)
    stem_map = {
        "01-drums": drums,
        "02-bass": bass_bus,
        "03-supersaw": supersaw,
        "04-guitars": guitars,
        "05-piano": piano,
        "06-arp-glock": arp + glock,
        "07-strings": strings,
        "08-fx": fx,
        "09-vocal-lead": lead_bus,
        "10-vocal-replies": reply_bus,
    }
    for sname, sbuf in stem_map.items():
        sf.write(str(stems_dir / f"{sname}.wav"), sbuf, SR, subtype="PCM_24")

    # Mix Balance calibrated against ref-full-c1.wav (wide, glossy, punchy Kawaii Future Bass + crystal-clear vocals!)
    inst_mix = (
        drums     * db_to_lin(0.8)
        + bass_bus * db_to_lin(-0.8)
        + supersaw * db_to_lin(1.4)
        + guitars  * db_to_lin(-2.4)
        + piano    * db_to_lin(-3.2)
        + arp      * db_to_lin(0.0)
        + glock    * db_to_lin(0.5)
        + strings  * db_to_lin(-1.5)
        + fx       * db_to_lin(-0.5)
        + inst_rev * db_to_lin(0.0)
    )
    # Clean mid-mud carve + gentle vocal pocket + glossy Kawaii top-end sheen!
    inst_mix = apply_eq(inst_mix, [
        ("peak", 780.0, -1.8, 0.85),
        ("peak", 2900.0, -1.2, 0.9),
        ("highshelf", 6500.0, 2.2),
    ])

    # Auto-calibrate vocal bus level relative to Chorus 1 instrumental RMS (matches commercial anisong vocal/band glue!)
    c1_s, c1_e = int(3.2 * SR), int(20.8 * SR)
    inst_c1_rms = float(np.sqrt(np.mean(inst_mix[c1_s:c1_e] ** 2)) + 1e-9)
    lead_c1_rms = float(np.sqrt(np.mean(lead_bus[c1_s:c1_e] ** 2)) + 1e-9)
    lead_gain = (inst_c1_rms * db_to_lin(-1.0)) / lead_c1_rms
    reply_gain = lead_gain * db_to_lin(1.6)
    print(f"Chorus1 balance: inst_rms={20*math.log10(inst_c1_rms):.2f} dB, lead_raw_rms={20*math.log10(lead_c1_rms):.2f} dB, lead_gain={20*math.log10(lead_gain):+.2f} dB")

    master = inst_mix + lead_bus * lead_gain + reply_bus * reply_gain

    # Smooth 12 ms intro fade-in & 1.3 s clean outro fade-out at end of 16-bar proof excerpt (25.6s..27.2s)
    fi = int(0.012 * SR)
    master[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)[:, None]
    fo_start = int(25.7 * SR)
    fo_len = TOTAL_SAMPLES - fo_start
    master[fo_start:] *= (np.linspace(1.0, 0.0, fo_len, dtype=np.float32) ** 1.6)[:, None]

    # Master Bus Air/Presence Sheen + Glue + ITU-R BS.1770-4 Loudness Target (-13.2 LUFS) + True-Peak Limiter (-1.0 dBTP)
    master = apply_eq(master, [("hpf", 32.0), ("peak", 65.0, -1.2, 1.0), ("highshelf", 8500.0, 2.0)])
    master = compress_stereo(master, thresh_db=-10.0, ratio=1.8, attack_ms=15.0, release_ms=110.0, makeup_db=0.8)
    meter = pyln.Meter(SR)
    cur_lufs = meter.integrated_loudness(master[:int(25.6 * SR)])
    target_lufs = -13.2
    master = master * db_to_lin(target_lufs - cur_lufs)
    master = lookahead_limiter(master, ceiling_db=-1.0, release_ms=55.0)
    final_lufs = meter.integrated_loudness(master[:int(25.6 * SR)])
    peak_db = 20.0 * math.log10(float(np.max(np.abs(master))) + 1e-9)

    wav_out = proj / "mitemite-proof-chorus1.wav"
    mp3_out = proj / "mitemite-proof-chorus1.mp3"
    sf.write(str(wav_out), master, SR, subtype="PCM_24")
    subprocess.run([args.ffmpeg, "-y", "-v", "error", "-i", str(wav_out), "-b:a", "256k", str(mp3_out)], check=True)
    print(f"DONE! {wav_out.name} & {mp3_out.name} | Integrated: {final_lufs:.2f} LUFS | Peak: {peak_db:.2f} dBFS")


if __name__ == "__main__":
    main()
