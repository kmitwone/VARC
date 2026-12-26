"""
VARC 视频文案提取（字幕文件 → 内嵌字幕轨 → 本地 faster-whisper ASR）
同时导出 TXT（纯文案）与 SRT（带时间码字幕）。
用法：python transcript_worker.py <输入(视频或人声wav)> <输出txt> <输出srt>
输出：VARC_ASR|<阶段>|<进度%> 与最终 VARC_RESULT|<JSON>
"""
import json
import os
import re
import subprocess
import sys
import time

src = sys.argv[1]
out_txt = sys.argv[2]
out_srt = sys.argv[3] if len(sys.argv) > 3 else ''
max_sec = int(os.environ.get('VARC_ASR_MAX_SEC', '0'))  # 0 = 全长识别
model_name = os.environ.get('VARC_ASR_MODEL', 'small')


def emit(tag, *parts):
    print('|'.join([tag] + [str(p) for p in parts]), flush=True)


def ts_srt(sec):
    sec = max(0.0, float(sec))
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = sec % 60
    return f'{h:02d}:{m:02d}:{s:06.3f}'.replace('.', ',')


def clean_line(s):
    s = re.sub(r'<[^>]+>', '', s)
    s = re.sub(r'\{\\[^}]+\}', '', s)
    return s.strip()


def parse_srt_like(text):
    """解析 SRT / VTT，返回 [(start_sec, end_sec, text)]"""
    text = text.replace('\r\n', '\n').replace('\r', '\n')
    blocks = re.split(r'\n\s*\n', text)
    out = []
    pat = re.compile(r'(\d{2}:)?(\d{2}):(\d{2})[,.](\d{1,3})\s*-->\s*(\d{2}:)?(\d{2}):(\d{2})[,.](\d{1,3})')
    for b in blocks:
        lines = [x for x in b.split('\n') if x.strip()]
        if not lines:
            continue
        ti = next((i for i, x in enumerate(lines) if '-->' in x), None)
        if ti is None:
            continue
        m = pat.search(lines[ti])
        if not m:
            continue
        def to_sec(hh, mm, ss, ms):
            return (int(hh) * 3600 if hh else 0) + int(mm) * 60 + int(ss) + int(ms) / (1000 if len(ms) == 3 else 100)
        st = to_sec(m.group(1)[:2] if m.group(1) else '00', m.group(2), m.group(3), m.group(4))
        en = to_sec(m.group(5)[:2] if m.group(5) else '00', m.group(6), m.group(7), m.group(8))
        body = '\n'.join(clean_line(x) for x in lines[ti + 1:] if clean_line(x))
        if body:
            out.append((st, en, body))
    return out


def parse_ass(text):
    out = []
    for line in text.replace('\r\n', '\n').split('\n'):
        if not line.startswith('Dialogue:'):
            continue
        parts = [p.strip() for p in line.split(',', 9)]
        if len(parts) < 10:
            continue
        def to_sec(t):
            m = re.match(r'(\d+):(\d{2}):(\d{2})[.,](\d{1,2})', t)
            if not m:
                return 0.0
            return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3)) + int(m.group(4)) / 100
        body = clean_line(parts[9].replace('\\N', ' ').replace('\\n', ' '))
        if body:
            out.append((to_sec(parts[1]), to_sec(parts[2]), body))
    return out


def build_srt(segments):
    lines = []
    for i, (st, en, txt) in enumerate(segments, 1):
        lines.append(f'{i}\n{ts_srt(st)} --> {ts_srt(en)}\n{txt}\n')
    return '\n'.join(lines).strip()


def build_txt(segments):
    return '\n'.join(txt for _, _, txt in segments).strip()


def write_outputs(segments):
    txt = build_txt(segments)
    srt = build_srt(segments) if out_srt else ''
    if txt and out_txt:
        os.makedirs(os.path.dirname(os.path.abspath(out_txt)), exist_ok=True)
        with open(out_txt, 'w', encoding='utf-8') as f:
            f.write(txt + '\n')
    if srt:
        os.makedirs(os.path.dirname(os.path.abspath(out_srt)), exist_ok=True)
        with open(out_srt, 'w', encoding='utf-8') as f:
            f.write(srt + '\n')
    return txt, srt


def run_ff(args, timeout=180):
    try:
        r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
        return r.stdout
    except Exception:
        return b''


def from_sidecar():
    base = os.path.splitext(src)[0]
    folder = os.path.dirname(src)
    stem = os.path.basename(base).lower()
    for ext in ('.srt', '.vtt', '.ass', '.ssa', '.txt'):
        for cand in (base + ext, os.path.join(folder, stem + ext)):
            if os.path.isfile(cand) and cand.lower() != src.lower():
                try:
                    raw = open(cand, 'r', encoding='utf-8-sig', errors='replace').read()
                    if ext in ('.srt', '.vtt'):
                        segs = parse_srt_like(raw)
                    elif ext in ('.ass', '.ssa'):
                        segs = parse_ass(raw)
                    else:
                        segs = [(0, 0, clean_line(x)) for x in raw.splitlines() if clean_line(x)]
                    if len(build_txt(segs)) >= 20:
                        return segs, '字幕文件 ' + os.path.basename(cand)
                except Exception:
                    pass
    return [], ''


def from_embedded():
    raw = run_ff(['ffprobe', '-v', 'error', '-select_streams', 's:0',
                  '-show_entries', 'stream=codec_name', '-of', 'default=nw=1:nk=1', src], 30)
    if not raw.strip():
        return [], ''
    srt = run_ff(['ffmpeg', '-v', 'error', '-i', src, '-map', '0:s:0', '-f', 'srt', '-'], 180)
    segs = parse_srt_like(srt.decode('utf-8', 'replace'))
    if len(build_txt(segs)) >= 20:
        return segs, '内嵌字幕轨'
    return [], ''


def from_asr():
    # ctranslate2 不会自动加载 PyTorch 自带的 CUDA DLL：先显式暴露 torch/lib，
    # 否则 faster-whisper 在缺 cublas64_12.dll 的 CUDA 环境下可能直接挂起。
    cuda_ok = False
    try:
        import torch
        torch_lib = os.path.join(os.path.dirname(torch.__file__), 'lib')
        if os.path.isfile(os.path.join(torch_lib, 'cublas64_12.dll')):
            if hasattr(os, 'add_dll_directory'):
                os.add_dll_directory(torch_lib)
            os.environ['PATH'] = torch_lib + os.pathsep + os.environ.get('PATH', '')
            cuda_ok = bool(torch.cuda.is_available())
    except Exception:
        cuda_ok = False
    try:
        from faster_whisper import WhisperModel
    except Exception as e:
        return [], '缺少 faster-whisper（pip install faster-whisper）: ' + str(e)

    # vad_filter 会尝试联网下载 Silero VAD 模型，离线/受限网络下会长时间卡住，默认关闭；
    # CUDA 用 beam_size=5，CPU 用 1 以保证长片可以接受的处理速度。
    kwargs = dict(language=None, vad_filter=False,
                  condition_on_previous_text=False)
    if max_sec > 0:
        kwargs['clip_timestamps'] = [0, max_sec]
    # 无可用 cuBLAS 时直接走 CPU，避免 CUDA 路径挂起；有则逐候选尝试「加载 + 真正识别」。
    candidates = ([('cuda', 'int8_float32'), ('cuda', 'int8')] if cuda_ok else []) + [('cpu', 'int8')]
    errs = []
    for device, compute in candidates:
        try:
            emit('VARC_ASR', '加载本地语音模型', 5)
            model = WhisperModel(model_name, device=device, compute_type=compute)
            emit('VARC_ASR', '识别视频语音', 10)
            segments, info = model.transcribe(src, beam_size=(5 if device == 'cuda' else 1), **kwargs)
            total = float(max_sec or getattr(info, 'duration', 0) or 0)
            out = []
            last_pct = 10
            for seg in segments:
                t = clean_line(seg.text)
                if t:
                    out.append((float(seg.start or 0), float(seg.end or 0), t))
                end = float(seg.end or 0)
                if total > 0:
                    pct = min(95, 10 + int(end / total * 85))
                    if pct >= last_pct + 5:
                        last_pct = pct
                        emit('VARC_ASR', '识别视频语音', pct)
                if len(build_txt(out)) > 100000:
                    break
            emit('VARC_ASR', '整理文案', 98)
            return out, '本地语音识别 ' + model_name + ' (' + device + ')'
        except Exception as e:
            errs.append(f'{device}/{compute}: {str(e)[:160]}')
            continue
    return [], '语音识别失败：' + '；'.join(errs[-2:])


def main():
    t0 = time.time()
    try:
        segs, source = from_sidecar()
        if not segs:
            segs, source = from_embedded()
        if not segs:
            segs, source = from_asr()
        txt, srt = write_outputs(segs) if segs else ('', '')
        emit('VARC_RESULT', json.dumps({
            'chars': len(txt), 'source': source,
            'txtFile': out_txt if (txt and out_txt) else '', 'srtFile': out_srt if srt else '',
            'segments': len(segs), 'elapsed': round(time.time() - t0, 1),
        }, ensure_ascii=False))
    except Exception as e:
        emit('VARC_RESULT', json.dumps({
            'chars': 0, 'source': '', 'txtFile': '', 'srtFile': '', 'segments': 0,
            'error': str(e), 'elapsed': round(time.time() - t0, 1),
        }, ensure_ascii=False))


if __name__ == '__main__':
    main()
