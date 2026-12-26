#!/usr/bin/env python3
"""流式分块人声分离：模型只加载一次，音频按块解码/推理/写盘，内存与视频长度无关。

输出进度行格式：VARC_SEP|<0-99>|<chunk_idx>/<total_chunks>|<stage>
"""
import argparse
import math
import os
import subprocess
import sys
import time

import numpy as np
import soundfile as sf
import torch


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            break
        buf.extend(chunk)
    return bytes(buf)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--input', required=True)
    ap.add_argument('--output', required=True)
    ap.add_argument('--ffmpeg', required=True)
    ap.add_argument('--device', default='cuda')
    ap.add_argument('--chunk', type=int, default=180)
    ap.add_argument('--overlap', type=float, default=1.5)
    ap.add_argument('--duration', type=float, default=0)
    args = ap.parse_args()

    sr = 44100
    ch = 2
    bytes_per_sec = sr * ch * 4
    ov = int(args.overlap * sr)
    chunk_frames = args.chunk * sr
    total_chunks = max(1, math.ceil(args.duration / args.chunk)) if args.duration > 0 else 0

    # 只加载一次模型
    from demucs.api import Separator
    device = 'cuda' if (args.device == 'cuda' and torch.cuda.is_available()) else 'cpu'
    sep = Separator(model='htdemucs', device=device, shifts=1, progress=False)
    print(f'VARC_SEP|0|0/{total_chunks}|模型已加载({device})', flush=True)

    # 关键：按源音频 PTS 时间轴重建单调采样流，而不是按裸解码顺序读 PCM。
    # 合并/拼接类素材的音频常存在「包数量×帧长 > PTS 跨度」的时间戳压缩，
    # 裸解码会多出数秒音频；若直接送去分离，成品声音会相对画面逐段滞后。
    # aresample=async=1 会按 PTS 增删采样对齐播放时钟，正常素材下为幂等操作。
    cmd = [args.ffmpeg, '-v', 'error', '-i', args.input, '-vn',
           '-af', 'aresample=async=1:first_pts=0',
           '-ac', str(ch), '-ar', str(sr), '-f', 'f32le', 'pipe:1']
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)

    tail_in = np.zeros((0, ch), dtype=np.float32)   # 上一块输入的尾部，用于重叠推理
    tail_out = np.zeros((0, ch), dtype=np.float32)  # 上一块估计的尾部，等待与下一块淡入淡出
    fade = np.linspace(0.0, 1.0, ov, dtype=np.float32)[:, None] if ov > 0 else None
    idx = 0
    pos = 0.0
    t0 = time.time()

    with sf.SoundFile(args.output, mode='w', samplerate=sr, channels=ch, subtype='FLOAT') as out:
        while True:
            raw = read_exact(proc.stdout, chunk_frames * ch * 4)
            if not raw:
                break
            new = np.frombuffer(raw, dtype='<f4').reshape(-1, ch).astype(np.float32, copy=True)
            merged = np.concatenate([tail_in, new], axis=0) if tail_in.shape[0] else new
            if merged.shape[0] < sr:
                break

            wav = torch.from_numpy(merged.T.copy())
            _, est = sep.separate_tensor(wav, sr)
            y = est['vocals'].detach().cpu().numpy().T.astype(np.float32, copy=False)

            if tail_out.shape[0] == ov and fade is not None:
                # 重叠区：新估计淡入、旧估计淡出，真正消除分块边界拼接痕
                out.write(y[:ov] * fade + tail_out * (1.0 - fade))
                body = y[ov:]
            else:
                body = y

            # 末尾 ov 帧留到下一块做交叉淡入淡出，避免硬切
            if body.shape[0] > ov and ov > 0:
                out.write(body[:-ov])
                tail_out = body[-ov:].copy()
            else:
                tail_out = body.copy()

            tail_in = new[-ov:].copy() if (ov > 0 and new.shape[0] > ov) else np.zeros((0, ch), dtype=np.float32)

            idx += 1
            pos += new.shape[0] / sr
            pct = min(99, int(pos / args.duration * 99)) if args.duration > 0 else min(99, idx * 2)
            print(f'VARC_SEP|{pct}|{idx}/{total_chunks}|分离中 {int(pos)}s', flush=True)

        if tail_out.shape[0]:
            out.write(tail_out)

        proc.stdout.close()
        err = proc.stderr.read().decode('utf-8', 'replace')
        code = proc.wait()
        if code != 0:
            raise RuntimeError(f'音频解码失败（ffmpeg {code}）：{err[-500:]}')

    print(f'VARC_SEP|99|{idx}/{total_chunks}|写入完成', flush=True)
    print(f'VARC_SEP_DONE|{args.output}|{time.time() - t0:.1f}', flush=True)


if __name__ == '__main__':
    import subprocess
    try:
        main()
    except Exception as e:
        import traceback
        traceback.print_exc()
        sys.exit(1)
