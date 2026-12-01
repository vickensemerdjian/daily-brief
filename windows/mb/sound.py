"""Procedural D-major-9 felt-chime synthesis and Windows playback."""

from __future__ import annotations

import math
import struct
import sys
import threading

SAMPLE_RATE = 22050


class AmbientSound:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cache: dict[str, bytes] = {}

    def prewarm(self) -> None:
        threading.Thread(target=lambda: self.wav_data("open"), name="AmbientSound.prewarm", daemon=True).start()

    def wav_data(self, cue: str) -> bytes:
        with self._lock:
            existing = self._cache.get(cue)
        if existing is not None:
            return existing
        if cue != "open":
            return b""
        generated = synthesize_open_wav()
        with self._lock:
            self._cache[cue] = generated
        return generated

    def play(self, cue: str) -> None:
        data = self.wav_data(cue)
        if not data:
            return
        if sys.platform == "win32":
            try:
                import winsound

                winsound.PlaySound(data, winsound.SND_MEMORY | winsound.SND_ASYNC)
            except Exception:
                pass


def synthesize_open_wav() -> bytes:
    """Deep, slow D major 9 felt-chime bloom (~4.8s), 16-bit stereo PCM WAV."""
    duration = 4.8
    total = int(SAMPLE_RATE * duration)
    left = [0.0] * total
    right = [0.0] * total

    notes = [
        (146.83, 0.00, 3.00, 0.070, 0.145, -0.26, 0.26, 0.05),  # D3
        (220.00, 0.52, 2.85, 0.075, 0.125, -0.09, 0.22, 0.04),  # A3
        (329.63, 1.08, 2.70, 0.085, 0.105, 0.10, 0.16, 0.03),   # E4
        (369.99, 1.68, 2.55, 0.095, 0.095, 0.26, 0.14, 0.02),   # F#4
    ]

    two_pi = 2.0 * math.pi
    inv_sr = 1.0 / SAMPLE_RATE

    for freq, start, decay, attack, amp, pan, h2, h3 in notes:
        start_sample = int(start * SAMPLE_RATE)
        if start_sample >= total:
            continue
        angle = (pan + 1.0) * (math.pi * 0.25)
        l_gain = math.cos(angle)
        r_gain = math.sin(angle)
        w1_k = two_pi * freq
        w2_k = two_pi * freq * 2.0
        w3_k = two_pi * freq * 3.0
        inv_decay = -1.0 / decay
        inv_d2 = -1.0 / (decay * 0.55)
        inv_d3 = -1.0 / (decay * 0.35)
        pi_over_attack = math.pi / attack

        for i in range(start_sample, total):
            lt = (i - start_sample) * inv_sr
            att = 0.5 * (1.0 - math.cos(pi_over_attack * lt)) if lt < attack else 1.0
            env = att * math.exp(lt * inv_decay)
            s = (
                math.sin(w1_k * lt)
                + math.sin(w2_k * lt) * h2 * math.exp(lt * inv_d2)
                + math.sin(w3_k * lt) * h3 * math.exp(lt * inv_d3)
            ) * amp * env
            left[i] += s * l_gain
            right[i] += s * r_gain

    d2_k = two_pi * 73.42
    a2_k = two_pi * 110.00
    tail_span = duration - 1.65
    for i in range(total):
        t = i * inv_sr
        if t < 1.65:
            env = 0.5 * (1.0 - math.cos(math.pi * t / 1.65))
        else:
            u = min(1.0, (t - 1.65) / (duration - 1.65))
            env = 0.5 * (1.0 + math.cos(math.pi * u))
        drone = (math.sin(d2_k * t) * 0.35 + math.sin(a2_k * t) * 0.65) * 0.042 * env
        left[i] += drone
        right[i] += drone

    fade_samples = min(total, int(SAMPLE_RATE * 0.08))
    if fade_samples > 0:
        start_fade = total - fade_samples
        for idx in range(fade_samples):
            fade = 0.5 * (1.0 + math.cos(math.pi * idx / fade_samples))
            left[start_fade + idx] *= fade
            right[start_fade + idx] *= fade

    pcm = bytearray(total * 4)
    pack_into = struct.pack_into
    for i in range(total):
        lc = max(-0.98, min(0.98, left[i]))
        rc = max(-0.98, min(0.98, right[i]))
        pack_into("<hh", pcm, i * 4, int(round(lc * 32767.0)), int(round(rc * 32767.0)))

    pcm_len = len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + pcm_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        2,
        SAMPLE_RATE,
        SAMPLE_RATE * 4,
        4,
        16,
        b"data",
        pcm_len,
    )
    return header + bytes(pcm)
