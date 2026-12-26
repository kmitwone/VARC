#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""VARC 直接音画同步诊断：从零完整解码，测量「声音相对画面」的偏移曲线。

分别与源视频、成品视频各自计算：
  - 画面运动能量（8fps 灰度帧差）
  - 音频瞬态能量（16kHz 单声道短时能量一阶差分）
在每个锚点做局部互相关，得到 audio_lag（正=声音相对画面滞后）。
"""
import argparse
import subprocess

import numpy as np

FPS = 8
W, H = 48, 27
SR = 16000
HOP = SR // FPS


def video_motion(ffmpeg, path):
    cmd = [ffmpeg, '-v', 'error', '-i', path, '-map', '0:v:0',
           '-vf', f'fps={FPS},scale={W}:{H}:flags=area,format=gray',
           '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    fb = W * H
    prev = None
    vals = []
    while True:
        b = proc.stdout.read(fb * FPS)
        if not b:
            break
        n = len(b) // fb
        arr = np.frombuffer(b[:n * fb], dtype=np.uint8).reshape(n, H, W).astype(np.float32)
        if prev is not None:
            d = arr[0] - prev
            vals.append(float(np.abs(d).mean()))
            rest = np.abs(arr[1:] - arr[:-1]).mean(axis=(1, 2))
            vals.extend(rest.tolist())
        prev = arr[-1]
    proc.wait()
    return np.array(vals, dtype=np.float32)


def audio_onset(ffmpeg, path):
    cmd = [ffmpeg, '-v', 'error', '-i', path, '-map', '0:a:0',
           '-ac', '1', '-ar', str(SR), '-f', 'f32le', 'pipe:1']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    chunks = []
    while True:
        b = proc.stdout.read(SR * 4 * 60)
        if not b:
            break
        chunks.append(np.frombuffer(b, dtype='<f4'))
    proc.wait()
    x = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
    n = len(x) // HOP
    if n == 0:
        return np.zeros(0, dtype=np.float32)
    e = np.sqrt(np.mean(x[:n * HOP].reshape(n, HOP) ** 2, axis=1))
    o = np.maximum(0, np.diff(e, prepend=e[0]))
    return o.astype(np.float32)


def lag_at(motion, onset, t, win=12.0, max_lag=8.0):
    s = int(t * FPS)
    n = int(win * FPS)
    pad = int(max_lag * FPS)
    a = motion[s:s + n]
    b0 = max(0, s - pad)
    b = onset[b0:s + n + pad]
    if len(a) < n // 2 or len(b) < n // 2:
        return None
    a = a - a.mean()
    b = b - b.mean()
    L = 1 << (len(a) + len(b) - 1).bit_length()
    cc = np.fft.irfft(np.fft.rfft(b, L) * np.conj(np.fft.rfft(a, L)), L)
    lo, hi = 0, 2 * pad + 1
    k = lo + int(np.argmax(cc[lo:hi]))
    lag = (k - pad) / FPS
    corr = float(cc[k] / (np.linalg.norm(a) * np.linalg.norm(b[k:k + len(a)]) + 1e-9))
    return lag, corr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--marks', default='60,300,600,900,1200,1800,2400,3000,3500')
    args = ap.parse_args()
    marks = [float(x) for x in args.marks.split(',') if x.strip()]
    for label, path in [('源视频', args.src), ('成品视频', args.out)]:
        print(f'=== {label}: 声音相对画面 ===', flush=True)
        m = video_motion(args.ffmpeg, path)
        o = audio_onset(args.ffmpeg, path)
        print(f'  motion={len(m)/FPS:.2f}s onset={len(o)/FPS:.2f}s', flush=True)
        for t in marks:
            r = lag_at(m, o, t)
            if r:
                print(f'  t={t:7.1f}s  audio_vs_video={r[0]:+.3f}s  corr={r[1]:.3f}', flush=True)


if __name__ == '__main__':
    main()
