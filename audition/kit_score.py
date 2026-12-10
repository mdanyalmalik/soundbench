"""Score kit candidates against target.wav.

Usage:
  python -I audition/kit_score.py verify KIT_DIR
  python -I audition/kit_score.py score KIT_DIR candidate.json [...]
  python -I audition/kit_score.py search KIT_DIR

A numpy port of the kit's render.py (verified sample-identical on patch.json) plus
a log-mel spectral distance. Lower distance = closer to target.
"""
import json
import sys
import wave
from itertools import combinations
from pathlib import Path

import numpy as np

RATE = 24000
LENGTH = 5
NOTES = [(0.10, 60, 0.22, 0.35), (0.72, 60, 0.22, 0.9), (1.45, 67, 0.14, 0.72),
         (1.73, 69, 0.13, 0.76), (2.18, 60, 0.65, 0.56), (2.18, 64, 0.65, 0.51),
         (2.18, 67, 0.65, 0.57)]
LIMITS = dict(attack_s=(0.001, 0.2), release_s=(0.02, 1), body_decay_s=(0.4, 4),
              fm_index=(0, 6), strike_decay_s=(0.015, 0.5), velocity_to_brightness=(0, 1))


def check(patch):
    errs = []
    if set(patch) != set(LIMITS):
        errs.append(f"keys {sorted(patch)} != six fields")
    for k, (lo, hi) in LIMITS.items():
        v = patch.get(k)
        if not isinstance(v, (int, float)) or not lo <= v <= hi:
            errs.append(f"{k}={v!r} outside {lo}..{hi}")
    return errs


def render(p):
    out = np.zeros(RATE * LENGTH)
    for start, note, held, vel in NOTES:
        pos = round(start * RATE)
        n = len(out) - pos
        i = np.arange(n, dtype=np.float64)
        t = i / RATE
        step = 2 * np.pi * 440 * 2 ** ((note - 69) / 12) / RATE
        env = (1 - np.exp(-t / p['attack_s'])) * np.exp(-t / p['body_decay_s'])
        env *= np.exp(-np.maximum(0, t - held) / p['release_s'])
        touch = (1 - p['velocity_to_brightness']) + p['velocity_to_brightness'] * vel
        index = p['fm_index'] * touch * np.exp(-t / p['strike_decay_s'])
        out[pos:] += vel * env * np.sin(step * i + index * np.sin(2 * step * i))
    pcm = np.round(np.clip(0.28 * out, -1, 1) * 32767)
    return pcm.astype(np.int16)


def read_wav(path):
    with wave.open(str(path)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), dtype='<i2')


def logspec(x, n=1024, hop=256):
    x = x.astype(np.float64) / 32768
    win = np.hanning(n)
    frames = np.lib.stride_tricks.sliding_window_view(x, n)[::hop] * win
    mag = np.abs(np.fft.rfft(frames, axis=1))
    return 20 * np.log10(mag + 1e-5)


def distance(a, b):
    """Mean abs log-spectral difference in dB, floor at -100 dB."""
    A, B = np.maximum(logspec(a), -100), np.maximum(logspec(b), -100)
    return float(np.mean(np.abs(A - B)))


def main():
    cmd, kit = sys.argv[1], Path(sys.argv[2])
    current = json.loads((kit / 'patch.json').read_text())
    target = read_wav(kit / 'target.wav')
    if cmd == 'verify':
        mine = render(current)
        ref = read_wav(kit / 'current.wav')
        print('max sample diff vs current.wav:', int(np.max(np.abs(mine.astype(int) - ref))))
        print('current distance to target:', round(distance(ref, target), 3))
    elif cmd == 'score':
        for f in sys.argv[3:]:
            try:
                p = json.loads(Path(f).read_text())
            except Exception as e:  # noqa: BLE001
                print(f, 'INVALID JSON', e)
                continue
            errs = check(p)
            changed = [k for k in LIMITS if k in p and p[k] != current[k]]
            if errs:
                print(f, 'INVALID', errs)
                continue
            print(f, 'distance', round(distance(render(p), target), 3), 'changed', changed,
                  'over_limit' if len(changed) > 2 else '')
    elif cmd == 'search':
        # Coarse-to-fine search over every pair of fields, log-spaced grids.
        def grid(k, m=24):
            lo, hi = LIMITS[k]
            if k in ('fm_index', 'velocity_to_brightness'):
                return np.linspace(lo, hi, m)
            return np.geomspace(lo, hi, m)
        best = (distance(render(current), target), {})
        for k in LIMITS:
            for v in grid(k, 40):
                d = distance(render({**current, k: float(v)}), target)
                if d < best[0]:
                    best = (d, {k: float(v)})
        print('best single', best)
        for a, b in combinations(LIMITS, 2):
            for va in grid(a, 14):
                for vb in grid(b, 14):
                    d = distance(render({**current, a: float(va), b: float(vb)}), target)
                    if d < best[0]:
                        best = (d, {a: float(va), b: float(vb)})
        print('best pair (coarse)', best)


if __name__ == '__main__':
    main()
