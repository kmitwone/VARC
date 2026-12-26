#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""VARC 音画对齐检测引擎。

从零完整解码视频与音频（不使用 -ss 跳转，避免关键帧定位误差），
以画面帧间运动能量与音频瞬态能量做多点互相关，检测：
  1) 固定音画偏移（声音滞后 / 提前）
  2) 随视频长度累积的渐进漂移（lag 斜率）

输出 JSON 到 stdout，由 Node 服务据此生成最小改动的校正命令。
"""
import argparse
import json
import subprocess
import sys

import numpy as np

FPS = 8
SR = 16000
W, H = 48, 27


def decode_video_motion(ffmpeg, path, hwaccel=False):
    cmd = [ffmpeg, '-v', 'error']
    if hwaccel:
        cmd += ['-hwaccel', 'cuda']
    cmd += [
        '-i', path, '-map', '0:v:0',
        '-vf', f'fps={FPS},scale={W}:{H}:flags=area,format=gray',
        '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    frame_bytes = W * H
    prev = None
    vals = []
    while True:
        buf = proc.stdout.read(frame_bytes * 60)
        if not buf:
            break
        n = len(buf) // frame_bytes
        arr = np.frombuffer(buf[:n * frame_bytes], dtype=np.uint8).reshape(n, H, W).astype(np.float32)
        if prev is not None:
            first = float(np.abs(arr[0] - prev).mean())
            rest = np.abs(arr[1:] - arr[:-1]).mean(axis=(1, 2))
            vals.append(first)
            vals.extend(rest.tolist())
        else:
            vals.extend([0.0] * (n - 1))
        prev = arr[-1]
    proc.stdout.close()
    proc.wait()
    return np.array(vals, dtype=np.float32)


def decode_audio_transient(ffmpeg, path):
    cmd = [
        ffmpeg, '-v', 'error', '-i', path, '-map', '0:a:0',
        '-vn', '-ac', '1', '-ar', str(SR), '-f', 'f32le', 'pipe:1',
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    hop = SR // FPS
    chunks = []
    carry = b''
    while True:
        buf = proc.stdout.read(hop * 4 * 600)
        if not buf:
            break
        data = carry + buf
        n = (len(data) // (hop * 4)) * hop * 4
        carry = data[n:]
        if n:
            arr = np.frombuffer(data[:n], dtype='<f4').reshape(-1, hop)
            chunks.append(np.sqrt(np.mean(arr * arr, axis=1)).astype(np.float32))
    if carry:
        arr = np.frombuffer(carry, dtype='<f4')
        if len(arr):
            pad = np.zeros(hop - len(arr), dtype=np.float32)
            chunks.append(np.sqrt(np.mean(np.concatenate([arr, pad]) ** 2, axis=0, keepdims=True).astype(np.float32)))
    proc.stdout.close()
    proc.wait()
    rms = np.concatenate(chunks) if chunks else np.zeros(0, dtype=np.float32)
    # 音频瞬态：能量上升沿 + 短期差分，弱化持续背景音
    trans = np.zeros_like(rms)
    if len(rms) > 1:
        trans[1:] = np.maximum(0, rms[1:] - rms[:-1])
    return trans


def detrend(x, win=24):
    """去除 3 秒移动平均，保留事件突变，降低内容题材对相关性的影响。"""
    if len(x) < win * 2:
        return x - x.mean()
    kernel = np.ones(win, dtype=np.float32) / win
    base = np.convolve(x, kernel, mode='same')
    return x - base


def norm(x):
    s = float(np.std(x))
    return (x - float(np.mean(x))) / (s + 1e-6)


def window_lag(m, a, t, win=20.0, max_lag=3.0):
    """在画面时间 t 附近，求音频相对画面的最佳 lag（正=声音滞后）。"""
    s = int(t * FPS)
    n = int(win * FPS)
    pad = int(max_lag * FPS)
    x = m[s:s + n]
    b0 = max(0, s - pad)
    y = a[b0:s + n + pad]
    if len(x) < n * 0.7 or len(y) < n * 0.7:
        return None
    x = norm(detrend(x))
    y = norm(detrend(y))
    L = 1 << (len(x) + len(y) - 1).bit_length()
    cc = np.fft.irfft(np.fft.rfft(y, L) * np.conj(np.fft.rfft(x, L)), L)
    # cc[k] = corr(y[k:k+len(x)], x)；y 起点比 x 早 pad 帧，
    # 因此 k=pad 对应 0 偏移，k>pad 表示音频滞后，k<pad 表示音频提前
    lo = 0
    hi = min(len(cc), 2 * pad + 1)
    k = lo + int(np.argmax(cc[lo:hi]))
    lag = (k - pad) / FPS
    corr = float(cc[k] / (np.linalg.norm(x) * np.linalg.norm(y[k:k + len(x)]) + 1e-9))
    return lag, corr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--video', required=True)
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--max-lag', type=float, default=3.0)
    ap.add_argument('--step', type=float, default=0.0, help='锚点间隔秒，0 自动')
    ap.add_argument('--progress', action='store_true')
    ap.add_argument('--hwaccel', action='store_true')
    args = ap.parse_args()

    m = np.zeros(0, dtype=np.float32)
    if args.hwaccel:
        try:
            m = decode_video_motion(args.ffmpeg, args.video, hwaccel=True)
        except Exception:
            m = np.zeros(0, dtype=np.float32)
    if len(m) < FPS * 20:
        m = decode_video_motion(args.ffmpeg, args.video, hwaccel=False)
    a = decode_audio_transient(args.ffmpeg, args.video)
    dur = max(len(m), len(a)) / FPS
    if len(m) < FPS * 20 or len(a) < FPS * 20:
        print(json.dumps({'error': '视频过短或缺少音频轨'}, ensure_ascii=False))
        sys.exit(2)

    step = args.step if args.step > 0 else max(45.0, min(180.0, dur / 14.0))
    win = min(20.0, max(8.0, dur / 6.0))
    marks = []
    t = min(15.0, dur * 0.05)
    while t + win / 2 < dur - 2:
        marks.append(t)
        t += step

    anchors = []
    for t in marks:
        r = window_lag(m, a, t, win=win, max_lag=args.max_lag)
        if not r:
            continue
        lag, corr = r
        anchors.append({'t': round(t, 2), 'lag': round(lag, 4), 'corr': round(corr, 4)})
        if args.progress:
            print('VARC_ALIGN|%d|%d' % (len(anchors), len(marks)), flush=True)

    good = [x for x in anchors if x['corr'] >= 0.22 and abs(x['lag']) < args.max_lag - 0.05]
    if not good:
        print(json.dumps({
            'duration': round(dur, 2), 'anchors': anchors, 'offsetMs': 0,
            'driftMsPerHour': 0, 'confidence': 0, 'usable': 0,
            'note': '画面与音频事件相关性不足，未检测到可靠偏移；建议指定参考源视频或手动微调',
        }, ensure_ascii=False))
        return

    ts = np.array([x['t'] for x in good], dtype=np.float64)
    ls = np.array([x['lag'] for x in good], dtype=np.float64)
    cs = np.array([x['corr'] for x in good], dtype=np.float64)
    weights = cs ** 2
    # 加权线性拟合 lag(t) = a + b * t
    if len(good) >= 3 and np.ptp(ts) > 120:
        A = np.vstack([np.ones_like(ts), ts]).T
        W = np.diag(weights)
        coef = np.linalg.lstsq(np.sqrt(W) @ A, np.sqrt(W) @ ls, rcond=None)[0]
        slope = float(coef[1])
        intercept = float(coef[0])
        pred = A @ coef
        resid = float(np.sqrt(np.average((ls - pred) ** 2, weights=weights)))
        usable_slope = slope if (resid < abs(slope) * 300 + 0.08 and abs(slope) * 3600 > 0.06) else 0.0
    else:
        slope = 0.0
        intercept = 0.0
        usable_slope = 0.0
        resid = float(np.sqrt(np.average((ls - np.average(ls, weights=weights)) ** 2, weights=weights)))

    offset = float(np.average(ls - usable_slope * ts, weights=weights)) if usable_slope else float(np.average(ls, weights=weights))
    conf = float(np.clip(np.average(cs, weights=weights), 0, 1))
    print(json.dumps({
        'duration': round(dur, 2),
        'anchors': anchors,
        'usable': len(good),
        'offsetMs': round(offset * 1000, 1),
        'driftMsPerHour': round(usable_slope * 3600 * 1000, 1),
        'residualMs': round(resid * 1000, 1),
        'confidence': round(conf, 3),
        'note': '正值表示声音滞后于画面，负值表示声音提前于画面',
    }, ensure_ascii=False))


if __name__ == '__main__':
    main()
