#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""VARC 音画同步诊断：直接比对画面内容与音频内容，定位累积错位。

对源视频与输出视频在多个时间点分别提取 ±5s 的低分辨率灰度帧序列，
用帧序列互相关求「输出画面相对源画面」的偏移；
同时从零解码音频做互相关求「输出声音相对源声音」的偏移。
"""
import argparse
import subprocess
import sys

import numpy as np

W, H = 64, 36
FPS = 4
SR = 16000


def grab_seq(ffmpeg, path, t, span=5.0):
    t0 = max(0, t - span)
    cmd = [
        ffmpeg, '-v', 'error', '-ss', f'{t0:.3f}', '-i', path,
        '-t', f'{span * 2:.3f}', '-map', '0:v:0',
        '-vf', f'fps={FPS},scale={W}:{H}:flags=area,format=gray',
        '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
    ]
    raw = subprocess.check_output(cmd)
    fb = W * H
    n = len(raw) // fb
    if n < 8:
        return None, t0
    return np.frombuffer(raw[:n * fb], dtype=np.uint8).reshape(n, H, W).astype(np.float32), t0


def seq_shift(a, b, max_shift=24):
    """a=源帧序列, b=输出帧序列；返回 b 相对 a 的偏移（正=输出画面滞后/内容更晚）。"""
    n = min(len(a), len(b))
    if n < 8:
        return None
    a = a[:n].reshape(n, -1)
    b = b[:n].reshape(n, -1)
    a = a - a.mean(axis=1, keepdims=True)
    b = b - b.mean(axis=1, keepdims=True)
    na = np.linalg.norm(a, axis=1) + 1e-6
    nb = np.linalg.norm(b, axis=1) + 1e-6
    a /= na[:, None]
    b /= nb[:, None]
    best = (0, -9.0)
    for k in range(-max_shift, max_shift + 1):
        if k >= 0:
            x, y = a[:n - k], b[k:]
        else:
            x, y = a[-k:], b[:n + k]
        score = float(np.mean(np.sum(x * y, axis=1)))
        if score > best[1]:
            best = (k / FPS, score)
    return best


def decode_audio(ffmpeg, path, seconds=0):
    cmd = [ffmpeg, '-v', 'error', '-i', path, '-vn', '-ac', '1',
           '-ar', str(SR), '-f', 'f32le', 'pipe:1']
    if seconds > 0:
        cmd += ['-t', str(seconds)]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    chunks = []
    while True:
        b = proc.stdout.read(SR * 4 * 60)
        if not b:
            break
        chunks.append(np.frombuffer(b, dtype='<f4'))
    proc.wait()
    return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)


def audio_lag(x, y, t, win=6.0, max_lag=8.0):
    s = int(t * SR)
    n = int(win * SR)
    pad = int(max_lag * SR)
    a = x[s:s + n]
    b0 = max(0, s - pad)
    b = y[b0:s + n + pad]
    if len(a) < n // 2 or len(b) < n // 2:
        return None
    a = a - a.mean()
    b = b - b.mean()
    L = 1 << (len(a) + len(b) - 1).bit_length()
    cc = np.fft.irfft(np.fft.rfft(b, L) * np.conj(np.fft.rfft(a, L)), L)
    lo, hi = 0, 2 * pad + 1
    k = lo + int(np.argmax(cc[lo:hi]))
    lag = (k - pad) / SR
    corr = float(cc[k] / (np.linalg.norm(a) * np.linalg.norm(b[k:k + len(a)]) + 1e-9))
    return lag, corr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--src', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--marks', default='60,300,600,900,1200,1800,2400,3000,3500')
    ap.add_argument('--audio', action='store_true')
    args = ap.parse_args()
    marks = [float(x) for x in args.marks.split(',') if x.strip()]
    print('=== 画面内容对齐（输出画面相对源画面） ===', flush=True)
    for t in marks:
        a, ta = grab_seq(args.ffmpeg, args.src, t)
        b, tb = grab_seq(args.ffmpeg, args.out, t)
        if a is None or b is None:
            print(f'  t={t:7.1f}s  no frames', flush=True)
            continue
        r = seq_shift(a, b)
        if r:
            print(f'  t={t:7.1f}s  video_shift={r[0]:+.3f}s  sim={r[1]:.3f}  (src@{ta:.2f} out@{tb:.2f})', flush=True)
    if args.audio:
        print('=== 音频内容对齐（输出声音相对源声音，从零完整解码） ===', flush=True)
        x = decode_audio(args.ffmpeg, args.src)
        y = decode_audio(args.ffmpeg, args.out)
        print(f'  src audio={len(x)/SR:.2f}s out audio={len(y)/SR:.2f}s', flush=True)
        for t in marks:
            r = audio_lag(x, y, t)
            if r:
                print(f'  t={t:7.1f}s  audio_lag={r[0]:+.4f}s  corr={r[1]:.3f}', flush=True)


if __name__ == '__main__':
    main()
