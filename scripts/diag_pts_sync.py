#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""验证源音频 PTS 时间轴与裸 PCM 时间轴是否错位，并量化对成品音画同步的影响。"""
import argparse
import subprocess

import numpy as np

SR = 16000


def decode(ffmpeg, path, extra=None):
    cmd = [ffmpeg, '-v', 'error', '-i', path, '-map', '0:a:0']
    if extra:
        cmd += ['-af', extra]
    cmd += ['-ac', '1', '-ar', str(SR), '-f', 'f32le', 'pipe:1']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    chunks = []
    while True:
        b = proc.stdout.read(SR * 4 * 60)
        if not b:
            break
        chunks.append(np.frombuffer(b, dtype='<f4'))
    proc.wait()
    return np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)


def lag_at(x, y, t, win=6.0, max_lag=12.0):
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
    k = int(np.argmax(cc[:2 * pad + 1]))
    lag = (k - pad) / SR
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
    raw = decode(args.ffmpeg, args.src)
    pts = decode(args.ffmpeg, args.src, 'aresample=async=1:first_pts=0')
    out = decode(args.ffmpeg, args.out)
    print(f'src_raw={len(raw)/SR:.3f}s  src_pts={len(pts)/SR:.3f}s  out={len(out)/SR:.3f}s', flush=True)
    print('=== 成品声音相对「源 PTS 播放时间轴」的偏移（正=声音滞后/画面比声音快） ===', flush=True)
    for t in marks:
        r = lag_at(pts, out, t)
        if r:
            print(f'  t={t:7.1f}s  out_vs_src_pts={r[0]:+.4f}s  corr={r[1]:.3f}', flush=True)


if __name__ == '__main__':
    main()
