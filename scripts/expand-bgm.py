#!/usr/bin/env python3
"""从 Freesound CC0 音乐分类抓取无版权 BGM，并分析响度 / BPM / 卡点相位，生成 bgm/library.json。"""
import html
import json
import math
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BGM_DIR = os.path.join(ROOT, "bgm")
LIB_PATH = os.path.join(BGM_DIR, "library.json")

QUERIES = [
    ("upbeat", "electronic beat loop"),
    ("upbeat", "upbeat music loop"),
    ("upbeat", "hip hop beat"),
    ("upbeat", "trap beat"),
    ("upbeat", "dance beat music"),
    ("upbeat", "energetic corporate"),
    ("upbeat", "funk groove loop"),
    ("cinematic", "cinematic music"),
    ("cinematic", "cinematic epic"),
    ("cinematic", "cinematic ambient"),
    ("cinematic", "film score"),
    ("cinematic", "trailer music"),
    ("emotional", "emotional piano"),
    ("emotional", "sad piano"),
    ("emotional", "romantic piano"),
    ("emotional", "acoustic guitar melody"),
    ("emotional", "strings emotional"),
    ("chill", "lofi hip hop"),
    ("chill", "lofi chill beat"),
    ("chill", "relaxing music loop"),
    ("chill", "ambient chill"),
    ("upbeat", "happy ukulele music"),
    ("upbeat", "party music loop"),
]

LICENSE_FILTER = 'license:"Creative Commons 0"+category:"Music"'
BAD_WORDS = re.compile(r"(sample|vocal|voice|sfx|sound effect|impact|whoosh|riser|foley|drum hit|kick only|snare only|meow|scream)", re.I)


def fetch_search(q, page=1):
    url = "https://freesound.org/search/?" + urllib.parse.urlencode({
        "q": q, "f": LICENSE_FILTER, "page": page,
    })
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (VARC local BGM builder)"})
        with urllib.request.urlopen(req, timeout=25) as r:
            return r.read().decode("utf-8", "replace")
    except Exception as e:
        print(f"  query failed [{q} p{page}]: {e}", flush=True)
        return ""


def parse_items(page_html, style):
    out = []
    for m in re.finditer(r'<div\s+class="bw-player"([^>]+)>', page_html, re.S):
        attrs = m.group(1)
        get = lambda k: html.unescape(re.search(rf'data-{k}="([^"]*)"', attrs).group(1)) if re.search(rf'data-{k}="([^"]*)"', attrs) else ""
        sid, mp3, title, dur = get("sound-id"), get("mp3"), get("title"), get("duration")
        if not (sid and mp3 and title):
            continue
        try: d = float(dur)
        except ValueError: continue
        if d < 18 or d > 260 or BAD_WORDS.search(title):
            continue
        user = get("username").lstrip("@") or "Freesound"
        uid = get("user-id") or "0"
        hq = re.sub(r"-lq\.(mp3|ogg)$", r"-hq.mp3", mp3)
        if not hq.endswith(".mp3"):
            hq = mp3.replace("-lq.ogg", "-hq.mp3")
        out.append({
            "title": title.strip()[:120],
            "style": style,
            "creator": user[:80],
            "license": "CC0",
            "licenseUrl": "https://creativecommons.org/publicdomain/zero/1.0/",
            "source": f"https://freesound.org/people/{urllib.parse.quote(user)}/sounds/{sid}/",
            "url": hq,
            "fallbackUrl": mp3,
            "duration": round(d),
            "tags": ["CC0", style],
            "_sid": sid,
        })
    return out


def find_ffmpeg():
    for p in [
        r"D:\Program Files\ffmpeg-8.0-essentials_build\bin\ffmpeg.exe",
        r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
        "/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg",
    ]:
        if os.path.exists(p): return p
    return "ffmpeg"


def curl_download(urls, dest):
    for u in urls:
        if not u: continue
        r = subprocess.run(["curl", "-fL", "-sS", "--max-time", "60", "-o", dest, u],
                           capture_output=True, text=True)
        if r.returncode != 0:
            continue
        try:
            with open(dest, "rb") as f:
                head = f.read(3)
            if head[:2] in (b"\xff\xfb", b"\xff\xf3", b"\xff\xf2") or head == b"ID3":
                if os.path.getsize(dest) > 20000:
                    return True
        except OSError:
            pass
    try: os.remove(dest)
    except OSError: pass
    return False


def analyze_audio(file):
    """解码为单声道 22050Hz float，计算响度归一化增益、BPM、第一拍相位。"""
    import numpy as np
    from scipy.signal import stft

    p = subprocess.run(
        [find_ffmpeg(), "-v", "error", "-i", file, "-vn", "-ac", "1", "-ar", "22050",
         "-f", "f32le", "pipe:1"],
        capture_output=True,
    )
    if p.returncode != 0:
        return {}
    x = np.frombuffer(p.stdout, dtype=np.float32)
    if x.size < 22050 * 5:
        return {}
    x = x[:22050 * 180]

    peak = float(np.max(np.abs(x)))
    rms = float(np.sqrt(np.mean(x * x)))
    peak_db = 20 * math.log10(max(peak, 1e-8))
    mean_db = 20 * math.log10(max(rms, 1e-8))
    # 归一化到平均 -20 dBFS，峰值不超过 -1.5 dBFS
    gain = min(-20.0 - mean_db, -1.5 - peak_db)
    gain = max(-18.0, min(18.0, gain))

    # 频谱通量作为起音包络：nperseg=2048, noverlap=1792 => hop=256 (~11.6ms)
    _, _, Z = stft(x, fs=22050, nperseg=2048, noverlap=1792)
    mag = np.abs(Z)
    flux = np.maximum(0, np.diff(mag, axis=1)).sum(axis=0)
    hop_sec = 256 / 22050.0
    flux = np.convolve(flux, np.ones(3) / 3, mode="same")
    flux = np.maximum(0, flux - np.percentile(flux, 35))

    lo_lag = max(2, int(round(60.0 / 180.0 / hop_sec)))
    hi_lag = min(len(flux) // 4, int(round(60.0 / 70.0 / hop_sec)))
    f = flux - flux.mean()
    ac = np.correlate(f, f, mode="full")[len(f) - 1:]
    ac = ac / (ac[0] + 1e-8)
    search = ac[lo_lag:hi_lag + 1]
    if len(search) and search.max() > 0.01:
        best_lag = lo_lag + int(np.argmax(search))
        bpm = round(60.0 / (best_lag * hop_sec))
        while bpm < 70: bpm *= 2
        while bpm > 180: bpm = round(bpm / 2)
    else:
        bpm = 120
    period = 60.0 / bpm

    best_phase, best_score = 0.0, -1.0
    for ph in np.arange(0, period, hop_sec):
        idx = np.arange(ph / hop_sec, len(flux), period / hop_sec).astype(int)
        idx = idx[idx < len(flux)]
        if idx.size < 4: continue
        score = float(np.mean(flux[idx]))
        if score > best_score:
            best_score, best_phase = score, float(ph)

    energy = round(float(np.percentile(flux, 90) / (np.mean(flux) + 1e-6)), 2)
    return {
        "gainDb": round(float(gain), 1),
        "bpm": int(bpm),
        "beatOffset": round(best_phase, 3),
        "energy": energy,
    }


def main():
    with open(LIB_PATH, "r", encoding="utf-8") as f:
        lib = json.load(f)
    existing_urls = {x.get("url", "").split("?")[0].lower().replace("-lq.mp3", "-hq.mp3") for x in lib if x.get("url")}
    existing_sids = {str(x.get("_sid") or "") for x in lib if x.get("_sid")}
    max_n = 0
    for x in lib:
        m = re.match(r"^bgm(\d+)$", x["id"])
        if m: max_n = max(max_n, int(m.group(1)))

    candidates = []
    seen = set()
    for style, q in QUERIES:
        for page in (1, 2):
            items = parse_items(fetch_search(q, page), style)
            added = 0
            for c in items:
                key = c["url"].lower()
                if key in seen or key in existing_urls or c["_sid"] in existing_sids:
                    continue
                seen.add(key)
                candidates.append(c)
                added += 1
            print(f"[{q} p{page}] +{added} (total {len(candidates)})", flush=True)

    quota = {"upbeat": 24, "cinematic": 12, "emotional": 12, "chill": 10}
    picked, count = [], {}
    for c in candidates:
        st = c["style"]
        if count.get(st, 0) >= quota.get(st, 10): continue
        count[st] = count.get(st, 0) + 1
        picked.append(c)
    print(f"downloading {len(picked)} new CC0 tracks...", flush=True)

    for i, c in enumerate(picked):
        c["_n"] = max_n + 1 + i

    def one(c):
        dest = os.path.join(BGM_DIR, f"bgm{c['_n']:02d}.mp3")
        if curl_download([c["url"], c.get("fallbackUrl")], dest):
            c["id"] = f"bgm{c['_n']:02d}"
            c["file"] = f"bgm{c['_n']:02d}.mp3"
            c["size"] = os.path.getsize(dest)
            return c
        return None

    with ThreadPoolExecutor(max_workers=8) as ex:
        for fut in as_completed([ex.submit(one, c) for c in picked]):
            r = fut.result()
            if r:
                lib.append({k: v for k, v in r.items() if not k.startswith("_") and k != "fallbackUrl"})
                # 保留 _sid 仅供本次脚本去重，不写入曲库元数据
                r2 = dict(r)
                r2["_sid"] = r.get("_sid")
                for item in lib:
                    if item["id"] == r["id"]:
                        item["_sid"] = r.get("_sid")

    print(f"library now {len(lib)} tracks; analyzing loudness + BPM...", flush=True)

    def ana(item):
        f = os.path.join(BGM_DIR, item["file"])
        if not os.path.exists(f): return
        a = analyze_audio(f)
        item.update(a)
        if a:
            print(f"  {item['id']} {item['title'][:42]} -> {a['gainDb']:+.1f}dB {a['bpm']}BPM e={a['energy']}", flush=True)

    with ThreadPoolExecutor(max_workers=4) as ex:
        list(ex.map(ana, lib))

    used = {x["file"] for x in lib}
    for fn in os.listdir(BGM_DIR):
        if fn.endswith(".mp3") and fn not in used:
            try: os.remove(os.path.join(BGM_DIR, fn))
            except OSError: pass

    for x in lib:
        x.pop("_sid", None)
    lib.sort(key=lambda x: int(re.search(r"(\d+)", x["id"]).group(1)) if re.search(r"(\d+)", x["id"]) else 999)
    with open(LIB_PATH, "w", encoding="utf-8") as f:
        json.dump(lib, f, ensure_ascii=False, indent=2)
    print(f"DONE: {len(lib)} tracks, {sum(os.path.getsize(os.path.join(BGM_DIR, x['file'])) for x in lib) / 1048576:.1f} MB", flush=True)


if __name__ == "__main__":
    main()
