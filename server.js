/**
 * 视频比例转换工具 - 本地服务
 * 仅依赖 Node.js 内置模块 + 本机 ffmpeg / ffprobe，无第三方包、无上传、无云端。
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const ROOT = process.env.VARC_ROOT || __dirname;
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 9527;
const TEMP_ROOT = path.join(os.tmpdir(), 'video-ratio-converter');
const TEMP_TTL_MS = 30 * 60 * 1000; // 临时上传副本保留 30 分钟
const HOME = process.env.USERPROFILE || process.env.HOME || ROOT;
const DEFAULT_OUT_DIR = process.env.VRC_OUT_DIR || path.join(HOME, 'Videos', '比例转换输出');
const dragCache = new Map(); // "name|size" -> 真实路径
const BGM_DIR = path.join(ROOT, 'bgm');
let PYTHON = 'python';
let CUDA_OK = false;
let NVENC_OK = false;
const THUMB_DIR = path.join(os.tmpdir(), 'varc-thumbs');
const LOG_FILE = path.join(HOME, '.varc', 'varc.log');
const AI_CONFIG_FILE = path.join(HOME, '.varc', 'ai-config.json');
const APP_VERSION = '1.0.11';
const APP_BUILD = '2026-12-26';
const UPDATE_NOTES = [
  '移除免费生图：标题文本、生图、生视频改为三组独立配置，每组各自填写 Base URL + API Key + Model；免费通道仅保留文本，生图未配置时直接取视频关键帧 + 标题叠字封面',
  '标题与封面提示词基于视频文案（字幕文件 / 内嵌字幕轨 / 本地 faster-whisper 语音识别）生成，不再凭文件名瞎猜',
  '新增「文案提取」工具：去 BGM 保留人声 → 识别字幕 → 同时导出 TXT 与带时间码 SRT',
  '第三步任务卡片支持折叠与全部收起/展开，转换任务多时页面不再过长',
];
const SEP_CHUNK_SEC = Math.max(30, Math.min(600, Number(process.env.VARC_SEP_CHUNK) || 120));
// 同机 GPU 人声分离只跑 1 个 worker：GTX 1050 Ti 4GB 显存 + 12GB 内存下多开只会争抢资源
const SEP_CONCURRENCY = 1;

function freeBytes(dir) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const s = fs.statfsSync(dir);
      return s.bavail * s.bsize;
    }
  } catch (_) {}
  return 0;
}
function canWrite(dir) {
  try {
    const probe = path.join(dir, '.varc-w-' + process.pid);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch (_) { return false; }
}
function chooseSepRoot() {
  if (process.env.VARC_SEP_ROOT) {
    const d = path.resolve(process.env.VARC_SEP_ROOT);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }
  const candidates = new Set();
  if (process.platform === 'win32') {
    for (let c = 67; c <= 90; c++) {
      const root = String.fromCharCode(c) + ':\\';
      try { if (fs.statSync(root).isDirectory()) candidates.add(root); } catch (_) {}
    }
  } else {
    candidates.add('/');
    candidates.add(os.homedir());
  }
  let best = null, bestFree = -1;
  for (const root of candidates) {
    if (!canWrite(root)) continue;
    const fb = freeBytes(root);
    if (fb > bestFree) { bestFree = fb; best = root; }
  }
  const base = best ? path.join(best, 'varc-separate') : path.join(os.tmpdir(), 'varc-separate');
  try { fs.mkdirSync(base, { recursive: true }); } catch (_) {}
  return canWrite(base) ? base : path.join(os.tmpdir(), 'varc-separate');
}
const SEP_ROOT = chooseSepRoot();

function logLine(msg) {
  const line = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
  console.log(line);
  try {
    fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (_) {}
}

const CHANNELS = {
  general: {
    name: '通用 / 不指定', ratio: '', sizeMode: '', styles: [], bpm: [70, 180], volume: -10, beatSync: false,
    hint: '按视频内容与时长自动匹配',
  },
  youtube: {
    name: 'YouTube 长视频', ratio: '16:9', sizeMode: 'short1080',
    styles: ['cinematic', 'emotional', 'upbeat'], bpm: [75, 135], volume: -12, beatSync: false,
    hint: '叙事感 / 电影感配乐，音量克制不压人声',
  },
  shorts: {
    name: 'YouTube Shorts', ratio: '9:16', sizeMode: 'short1080',
    styles: ['upbeat'], bpm: [110, 155], volume: -10, beatSync: true,
    hint: '强节奏卡点，匹配镜头切换',
  },
  tiktok: {
    name: 'TikTok / 抖音', ratio: '9:16', sizeMode: 'short1080',
    styles: ['upbeat'], bpm: [110, 160], volume: -9, beatSync: true,
    hint: '高能量卡点节拍，对齐镜头切点',
  },
  reels: {
    name: 'Instagram Reels', ratio: '9:16', sizeMode: 'short1080',
    styles: ['upbeat'], bpm: [105, 150], volume: -10, beatSync: true,
    hint: '轻快卡点节拍，适合竖屏快切',
  },
  xhs: {
    name: '小红书', ratio: '4:5', sizeMode: 'short1080',
    styles: ['chill', 'emotional', 'upbeat'], bpm: [85, 130], volume: -11, beatSync: true,
    hint: '舒缓 / 治愈系轻节奏，贴合生活分享',
  },
  bilibili: {
    name: '哔哩哔哩 B站', ratio: '16:9', sizeMode: 'short1080',
    styles: ['upbeat', 'cinematic'], bpm: [95, 145], volume: -11, beatSync: true,
    hint: '明快有节奏感，兼顾长视频观感',
  },
};

function loadBgmLibrary() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(BGM_DIR, 'library.json'), 'utf8'));
    return list.filter((x) => fs.existsSync(path.join(BGM_DIR, x.file)));
  } catch (_) { return []; }
}
function checkDemucs() {
  return new Promise((resolve) => {
    execFile(PYTHON, ['-c', 'import demucs, soundfile; print("ok")'], { windowsHide: true, timeout: 15000 },
      (e, out) => resolve(!e && out.includes('ok') && fs.existsSync(path.join(ROOT, 'scripts', 'sep_worker.py'))));
  });
}

function hashStr(s) {
  let h = 0;
  for (const ch of String(s || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
}

function matchBgm(cfg, name, duration) {
  const lib = loadBgmLibrary();
  if (!lib.length) return null;
  const ch = CHANNELS[cfg.channel] || CHANNELS.general;
  const beatSync = cfg.bgmBeatSync === undefined ? ch.beatSync : !!cfg.bgmBeatSync;
  const n = String(name || '').toLowerCase();
  let style = '';
  if (/beast|love|romance|story|情感|爱情|故事|husband|heart|melancholic|sad|感人的?|虐/.test(n)) style = 'emotional';
  else if (/travel|vlog|city|happy|fun|comedy|搞笑|旅行|日常|开心|upbeat/.test(n)) style = 'upbeat';
  else if (/study|chill|lofi|夜|安静|学习|放松|咖啡/.test(n)) style = 'chill';
  else if (/nature|forest|cinema|film|风景|大片|纪录片|预告/.test(n)) style = 'cinematic';
  if (!style) {
    if (duration > 180) style = 'cinematic';
    else if (duration > 60) style = 'emotional';
    else style = 'upbeat';
  }
  const prefer = ch.styles.length ? ch.styles : [style];
  const pool = lib.filter((x) => prefer.includes(x.style));
  const candidates = pool.length ? pool : lib;
  const h = hashStr(n + '|' + ch.name);
  const [bpmLo, bpmHi] = ch.bpm;
  const scored = candidates.map((x) => {
    let score = 0;
    if (prefer.includes(x.style)) score += 40;
    if (ch.styles.length && x.style === ch.styles[0]) score += 12;
    if (!ch.styles.length && x.style === style) score += 25;
    const bpm = Number(x.bpm) || 120;
    if (beatSync) {
      // 卡点优先：节奏能量高、BPM 落在渠道推荐区间
      score += Math.min(30, (Number(x.energy) || 1) * 6);
      if (bpm >= bpmLo && bpm <= bpmHi) score += 28;
      else score -= Math.min(20, Math.min(Math.abs(bpm - bpmLo), Math.abs(bpm - bpmHi)) / 3);
    } else {
      if (bpm >= bpmLo && bpm <= bpmHi) score += 10;
    }
    // 时长接近视频（可循环，权重较低）
    score -= Math.min(12, Math.abs((x.duration || 60) - duration) / 20);
    // 确定性打散，避免每次同一渠道都选中同一首
    score += ((h ^ hashStr(x.id)) % 1000) / 1000 * 6;
    return { x, score };
  });
  scored.sort((a, b) => b.score - a.score || String(a.x.id).localeCompare(String(b.x.id)));
  return scored[0] ? scored[0].x : candidates[0];
}

// ---------- 发布渠道节奏 / 镜头切点检测（用于卡点 BGM） ----------
function detectCuePoints(file) {
  return new Promise((resolve) => {
    const args = ['-hide_banner', '-loglevel', 'info', '-i', file, '-t', '300',
      '-vf', "fps=4,select='gt(scene,0.28)',showinfo", '-an', '-f', 'null', '-'];
    const c = spawn(FFMPEG, args, { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => { err += d.toString(); if (err.length > 200000) err = err.slice(-200000); });
    c.on('error', () => resolve([]));
    c.on('close', () => {
      const times = [];
      for (const m of err.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)) {
        const t = Number(m[1]);
        if (Number.isFinite(t) && t >= 0.2 && (!times.length || t - times[times.length - 1] > 0.25)) times.push(t);
      }
      resolve(times.slice(0, 400));
    });
  });
}

function computeBeatSync(cues, track) {
  if (!cues || cues.length < 3) return null;
  const gaps = [];
  for (let i = 1; i < cues.length; i++) {
    const g = cues[i] - cues[i - 1];
    if (g >= 0.35 && g <= 5.0) gaps.push(g);
  }
  if (gaps.length < 2) return null;
  gaps.sort((a, b) => a - b);
  const cutPeriod = gaps[Math.floor(gaps.length / 2)];
  const srcBpm = Number(track && track.bpm) || 120;
  const targetBpm = Math.max(70, Math.min(180, Math.round(60 / cutPeriod)));
  let tempo = Math.max(0.80, Math.min(1.25, targetBpm / srcBpm));
  if (Math.abs(tempo - 1) < 0.03) tempo = 1;
  const bpm = Math.round(srcBpm * tempo);
  const period = 60 / bpm;
  const beatOffset = (Number(track && track.beatOffset) || 0) / tempo;
  const firstCut = cues[0];
  const cueOffset = ((beatOffset - firstCut) % period + period) % period;
  return {
    cuts: cues.length,
    cutPeriod: +cutPeriod.toFixed(2),
    srcBpm,
    bpm,
    tempo: +tempo.toFixed(3),
    cueOffset: +cueOffset.toFixed(3),
  };
}

function probeBgmGain(file) {
  return new Promise((resolve) => {
    const c = spawn(FFMPEG, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'],
      { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => { err += d.toString(); });
    c.on('error', () => resolve(0));
    c.on('close', () => {
      const mean = /mean_volume:\s*([-\d.]+)\s*dB/.exec(err);
      const peak = /max_volume:\s*([-\d.]+)\s*dB/.exec(err);
      if (!mean) return resolve(0);
      let gain = -20 - Number(mean[1]);
      if (peak) gain = Math.min(gain, -1.5 - Number(peak[1]));
      resolve(Math.round(Math.max(-18, Math.min(18, gain)) * 10) / 10);
    });
  });
}

// ---------- 查找 ffmpeg / ffprobe ----------
function findBin(name) {
  const exe = name + (process.platform === 'win32' ? '.exe' : '');
  const candidates = [
    process.env[name.toUpperCase() + '_PATH'],
    path.join(ROOT, 'bin', exe),
    path.join(path.dirname(process.execPath), 'bin', exe),
    path.join('D:\\Program Files\\ffmpeg-8.0-essentials_build\\bin', exe),
    path.join('C:\\Program Files\\ffmpeg\\bin', exe),
    path.join('C:\\ffmpeg\\bin', exe),
    '/opt/homebrew/bin/' + name,
    '/usr/local/bin/' + name,
    '/usr/bin/' + name,
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return name; // 交给 PATH
}
const FFMPEG = findBin('ffmpeg');
const FFPROBE = findBin('ffprobe');

function detectNvenc() {
  return new Promise((resolve) => {
    const c = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi',
      '-i', 'color=c=black:s=64x64:r=1:d=0.1', '-c:v', 'h264_nvenc', '-f', 'null', '-'],
    { windowsHide: true });
    c.on('error', () => resolve(false));
    c.on('close', (code) => resolve(code === 0));
  });
}
function probePython(exe) {
  return new Promise((resolve) => {
    let out = '';
    const c = spawn(exe, ['-c',
      'import demucs, torch; print("CUDA=" + ("1" if torch.cuda.is_available() else "0"))'],
    { windowsHide: true, timeout: 60000 });
    c.stdout.on('data', (d) => { out += d.toString(); });
    c.on('error', () => resolve(null));
    c.on('close', (code) => resolve(code === 0 && /CUDA=[01]/.test(out)
      ? { exe, cuda: /CUDA=1/.test(out) } : null));
  });
}
async function initRuntime() {
  const candidates = [
    process.env.VARC_PYTHON,
    'D:\\Program Files\\Python313\\python.exe',
    'D:\\Program Files\\Python312\\python.exe',
    'python',
  ].filter(Boolean);
  let fallback = null;
  for (const exe of candidates) {
    const r = await probePython(exe);
    if (!r) continue;
    if (!fallback) fallback = r;
    if (r.cuda) { PYTHON = r.exe; CUDA_OK = true; break; }
  }
  if (!CUDA_OK && fallback) PYTHON = fallback.exe;
  NVENC_OK = await detectNvenc();
  logLine(`运行环境：FFmpeg 编码 ${NVENC_OK ? 'GPU (h264_nvenc)' : 'CPU (libx264)'}；` +
    `AI 人声分离 ${CUDA_OK ? 'GPU (CUDA)' : 'CPU'}；Python ${PYTHON}`);
}
let runtimeReady = Promise.resolve();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

const VIDEO_EXT = new Set([
  '.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.flv', '.wmv',
  '.ts', '.mts', '.m2ts', '.mpg', '.mpeg', '.3gp', '.ogv',
]);

function json(res, data, code = 200) {
  const body = JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 2 * 1024 * 1024) reject(new Error('请求过大'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

const SKIP_DIRS = new Set([
  'appdata', 'node_modules', '.git', 'system volume information', '$recycle.bin',
  'windows', 'program files', 'program files (x86)', 'programdata', '.cache', 'temp',
]);

function getDriveRoots() {
  const roots = [];
  if (process.platform === 'win32') {
    for (let c = 65; c <= 90; c++) {
      const r = String.fromCharCode(c) + ':\\';
      try { if (fs.statSync(r).isDirectory()) roots.push(r); } catch (_) {}
    }
  } else roots.push(path.sep);
  return roots;
}

async function deepFindFileAsync(roots, name, size, options = {}) {
  const { maxDepth = 7, maxDirs = 40000, hintDirs = [] } = options;
  const seen = new Set();
  const q = [];
  const push = (dir, depth, front) => {
    const abs = path.resolve(dir || '');
    if (!abs) return;
    const key = abs.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (front) q.unshift({ dir: abs, depth });
    else q.push({ dir: abs, depth });
  };
  for (const r of roots) push(r, 0, false);
  const hintSet = new Set(hintDirs.map((s) => String(s || '').toLowerCase()).filter(Boolean));
  let checked = 0, batch = 0;
  while (q.length && checked < maxDirs) {
    const { dir, depth } = q.shift();
    checked++;
    try {
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (st.isFile() && (!size || st.size === size)) return full;
    } catch (_) {}
    if (depth >= maxDepth) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory()) continue;
        const low = e.name.toLowerCase();
        if (SKIP_DIRS.has(low)) continue;
        const p = path.join(dir, e.name);
        const isHint = hintSet.has(low);
        push(p, depth + 1, isHint);
        if (isHint) {
          try {
            const f = path.join(p, name);
            const st = fs.statSync(f);
            if (st.isFile() && (!size || st.size === size)) return f;
          } catch (_) {}
        }
      }
    } catch (_) {}
    if (++batch % 120 === 0) await new Promise((r) => setImmediate(r));
  }
  return null;
}

// ---------- 探测视频 ----------
function probeOne(file) {
  return new Promise((resolve) => {
    execFile(
      FFPROBE,
      ['-v', 'error', '-show_entries',
        'format=duration,size,format_name:stream=index,codec_type,codec_name,width,height,r_frame_rate,start_time,duration,side_data_list,tags',
        '-of', 'json', file],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          return resolve({ path: file, error: (stderr || err.message).trim().slice(0, 300) });
        }
        try {
          const info = JSON.parse(stdout);
          const v = (info.streams || []).find((s) => s.codec_type === 'video');
          const a = (info.streams || []).find((s) => s.codec_type === 'audio');
          if (!v) return resolve({ path: file, error: '未找到视频流' });
          let rotation = 0;
          const sd = v.side_data_list || [];
          for (const d of sd) {
            if (d && typeof d.rotation === 'number') rotation = d.rotation;
          }
          if (!rotation && v.tags && v.tags.rotate) rotation = Number(v.tags.rotate) || 0;
          const swapped = Math.abs(((rotation % 360) + 360) % 360 % 180) === 90;
          const width = swapped ? (v.height || 0) : (v.width || 0);
          const height = swapped ? (v.width || 0) : (v.height || 0);
          const fpsNum = (v.r_frame_rate || '0/1').split('/');
          const fps = fpsNum.length === 2 && Number(fpsNum[1])
            ? Math.round((Number(fpsNum[0]) / Number(fpsNum[1])) * 100) / 100 : 0;
          const size = Number(info.format && info.format.size) || fs.statSync(file).size;
          resolve({
            path: file,
            name: path.basename(file),
            width, height, rotation,
            fps,
            duration: Number(info.format && info.format.duration) || 0,
            size,
            videoCodec: v.codec_name,
            videoStart: Number(v.start_time) || 0,
            audioStart: a ? (Number(a.start_time) || 0) : 0,
            hasAudio: !!a,
            audioCodec: a ? a.codec_name : null,
            ratio: height ? +(width / height).toFixed(3) : 0,
          });
        } catch (e) {
          resolve({ path: file, error: '解析探测结果失败: ' + e.message });
        }
      }
    );
  });
}

// ---------- 尺寸与滤镜 ----------
function even(n) {
  return Math.max(2, Math.round(n / 2) * 2);
}

function parseRatio(str) {
  const m = String(str || '').trim().match(/^\s*(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)\s*$/);
  if (m && Number(m[2]) > 0) return Number(m[1]) / Number(m[2]);
  const n = Number(str);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function resolveTargetSize(cfg, srcW, srcH) {
  const r = parseRatio(cfg.ratio === 'custom' ? cfg.customRatio : cfg.ratio) || 16 / 9;
  let tw, th;
  const shortOf = (short) => {
    if (r >= 1) { th = even(short); tw = even(short * r); }
    else { tw = even(short); th = even(short / r); }
  };
  if (cfg.sizeMode === 'custom') {
    tw = even(Number(cfg.customW) || 1920);
    th = even(Number(cfg.customH) || 1080);
  } else if (cfg.sizeMode === 'source') {
    // 原分辨率：保持源视频短边像素不降采样，只按目标比例换算长边
    shortOf(Math.min(Math.max(srcW, 2), Math.max(srcH, 2)));
  } else if (/^short\d+$/.test(String(cfg.sizeMode || ''))) {
    shortOf(Number(cfg.sizeMode.slice(5)));
  } else {
    // auto：保持与源视频接近的总像素量，只改变画幅比例
    const p = Math.max(srcW, 2) * Math.max(srcH, 2);
    th = even(Math.sqrt(p / r));
    tw = even(th * r);
    const th2 = even(tw / r);
    if (Math.abs(th2 / tw - 1 / r) < Math.abs(th / tw - 1 / r)) th = th2;
  }
  return { tw: even(tw), th: even(th), ratio: r };
}

function buildFilter(cfg, srcW, srcH, tw, th) {
  const fill = cfg.fill || 'black';
  const blurLevel = Math.max(0, Math.min(100, Number(cfg.blur ?? 45))) / 100;
  const dim = Math.max(-0.4, Math.min(0.4, Number(cfg.dim ?? 0)));
  const fx = Math.max(0, Math.min(1, Number(cfg.focusX ?? 0.5)));
  const fy = Math.max(0, Math.min(1, Number(cfg.focusY ?? 0.5)));

  if (fill === 'stretch') {
    return {
      complex: null,
      vf: `scale=${tw}:${th}:flags=lanczos,setsar=1,format=yuv420p`,
      label: '拉伸',
    };
  }
  if (fill === 'crop') {
    const s = Math.max(tw / srcW, th / srcH);
    let sw = even(srcW * s);
    let sh = even(srcH * s);
    if (sw < tw) sw = tw;
    if (sh < th) sh = th;
    const x = Math.min(sw - tw, even((sw - tw) * fx));
    const y = Math.min(sh - th, even((sh - th) * fy));
    return {
      complex: null,
      vf: `scale=${sw}:${sh}:flags=lanczos,crop=${tw}:${th}:${x}:${y},setsar=1,format=yuv420p`,
      label: '裁剪铺满',
    };
  }
  if (fill === 'blur') {
    // 先缩小背景再高斯模糊，速度比全分辨率模糊快一个数量级
    const sw = even(Math.max(16, Math.round(tw / 10)));
    const sh = even(Math.max(16, Math.round(th / 10)));
    const sigma = +(0.6 + blurLevel * 7).toFixed(2);
    const dimPart = Math.abs(dim) > 0.001 ? `,eq=brightness=${dim}` : '';
    const bgUp = cfg.fast ? 'bilinear' : 'bicubic';
    return {
      complex: [
        `[0:v]split=2[bg][fg]`,
        `[bg]scale=${sw}:${sh}:force_original_aspect_ratio=increase:flags=bilinear,crop=${sw}:${sh},gblur=sigma=${sigma},scale=${tw}:${th}:flags=${bgUp}${dimPart}[bgblur]`,
        `[fg]scale=${tw}:${th}:force_original_aspect_ratio=decrease:flags=lanczos[fgscaled]`,
        `[bgblur][fgscaled]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[v]`,
      ].join(';'),
      vf: null,
      label: '模糊填充',
    };
  }
  // black / color
  let color = 'black';
  if (fill === 'color') {
    const hex = /^#?([0-9a-fA-F]{6})$/.exec(String(cfg.color || '').trim());
    color = hex ? '0x' + hex[1] : 'black';
  }
  return {
    complex: null,
    vf: `scale=${tw}:${th}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${tw}:${th}:(ow-iw)/2:(oh-ih)/2:color=${color},setsar=1,format=yuv420p`,
    label: fill === 'color' ? '纯色填充' : '黑边',
  };
}

function avOffsetMs(cfg) {
  // 允许更大范围的一键对齐校正（±10s），手动滑块仍为 ±1000ms
  return Math.max(-10000, Math.min(10000, Math.round(Number(cfg.avOffsetMs) || 0)));
}

// 音画同步微调：正值延后声音，负值提前声音；0 时保持直通
function audioSyncPart(label, cfg, dur) {
  const ms = avOffsetMs(cfg);
  if (ms > 0) {
    return `${label}adelay=${ms}:all=1[aout]`;
  }
  if (ms < 0) {
    return `${label}atrim=start=${(Math.abs(ms) / 1000).toFixed(3)},atrim=0:${dur.toFixed(2)},asetpts=PTS-STARTPTS[aout]`;
  }
  return `${label}anull[aout]`;
}

// 默认自动对齐：逐采样重建严格单调递增的音频 PTS，不增删采样、不改变时长。
// 合并/拼接类素材的音频常存在非单调 DTS 或重复时间戳，播放器越往后越容易累积错位。
function audioTimeBase(label, cfg) {
  return cfg.autoAlign === false ? `${label}asetpts=PTS-STARTPTS` : `${label}asetpts=N/SR/TB`;
}

function buildArgs(cfg, input, output, probe, audioOpts = {}, opts = {}) {
  const { tw, th } = resolveTargetSize(cfg, probe.width, probe.height);
  const f = buildFilter(cfg, probe.width, probe.height, tw, th);
  const enc = cfg.encoder === 'h264_nvenc' && NVENC_OK ? 'h264_nvenc' : 'libx264';
  const crf = Math.max(0, Math.min(51, Number(cfg.crf ?? 22)));
  const lossless = !!cfg.lossless;
  const fast = !!cfg.fast;
  let encOpts;
  if (enc === 'h264_nvenc') {
    const nvPreset = fast ? 'p1' : 'p4';
    encOpts = lossless
      ? ['-preset', nvPreset, '-rc', 'vbr', '-qp', '0', '-b:v', '0']
      : ['-preset', nvPreset, '-rc', 'vbr', '-cq', String(crf), '-b:v', '0'];
  } else {
    encOpts = ['-preset', fast ? 'veryfast' : (cfg.preset || 'medium'),
      '-crf', String(lossless ? 0 : crf)];
  }
  if (!lossless && Number(cfg.maxRate) > 0) {
    const kbps = Number(cfg.maxRate);
    encOpts.push('-maxrate', `${kbps}k`, '-bufsize', `${Math.round(kbps * 1.5)}k`);
  }

  const vocalsFile = opts.videoOnly ? '' : (audioOpts.vocalsFile || '');
  const bgmFile = opts.videoOnly ? '' : (audioOpts.bgmFile || '');
  const extraInputs = [];
  let vocalsIdx = 0, bgmIdx = 0;
  if (vocalsFile) { vocalsIdx = 1 + extraInputs.length; extraInputs.push({ file: vocalsFile, loop: false }); }
  if (bgmFile) { bgmIdx = 1 + extraInputs.length; extraInputs.push({ file: bgmFile, loop: true }); }
  const audioChain = !!(vocalsFile || bgmFile || avOffsetMs(cfg) !== 0);

  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', input];
  for (const x of extraInputs) {
    if (x.loop) args.push('-stream_loop', '-1');
    args.push('-i', x.file);
  }
  if (audioChain) {
    const parts = [];
    if (f.complex) parts.push(f.complex);
    else parts.push(`[0:v]${f.vf}[v]`);
    const dur = Math.max(1, Number(probe.duration) || 60);
    // 默认自动对齐：重建严格单调音频 PTS，并保留源音频起始偏移，避免改变源音画相对关系
    // 合并/拼接类素材的音频包时间戳可能被压缩（PCM 采样总长 > PTS 跨度），
    // 裸解码会多出数秒音频，导致成品声音相对画面随时间线性滞后。
    // aresample=async=1 按源 PTS 重建单调采样时钟，正常素材下为幂等操作。
    const aStart = vocalsIdx ? 0 : (Number(probe.audioStart) || 0);
    const ptsExpr = cfg.autoAlign === false ? 'PTS-STARTPTS'
      : (aStart > 0.0001 ? `N/SR/TB+${aStart.toFixed(6)}/TB` : 'N/SR/TB');
    const ptsFix = cfg.autoAlign === false ? '' : 'aresample=async=1:first_pts=0,';
    const baseRaw = vocalsIdx ? `[${vocalsIdx}:a]` : '[0:a]';
    parts.push(`${baseRaw}${ptsFix}asetpts=${ptsExpr}[base]`);
    const baseA = '[base]';
    if (bgmIdx) {
      // gainDb 将不同来源的曲目统一到接近的响度，避免部分 CC0 音频本身过轻导致几乎听不见
      const vol = Math.max(-40, Math.min(0, Number(cfg.bgmVolume ?? -10)));
      const gain = Math.max(-18, Math.min(18, Number(audioOpts.bgmGainDb) || 0));
      const totalVol = +(gain + vol).toFixed(1);
      const tempo = Math.max(0.8, Math.min(1.25, Number(audioOpts.bgmTempo) || 1));
      const cueOffset = Math.max(0, Number(audioOpts.bgmCueOffset) || 0);
      const chain = [`[${bgmIdx}:a]volume=${totalVol}dB`];
      if (Math.abs(tempo - 1) > 0.001) chain.push(`atempo=${tempo.toFixed(3)}`);
      if (cueOffset > 0.001) chain.push(`atrim=start=${cueOffset.toFixed(3)}`);
      chain.push(`atrim=0:${dur.toFixed(2)}`, 'asetpts=PTS-STARTPTS',
        'afade=t=in:st=0:d=0.6',
        `afade=t=out:st=${Math.max(0, dur - 1.2).toFixed(2)}:d=1.2[bg]`);
      parts.push(chain.join(','));
      if (vocalsIdx || probe.hasAudio) {
        parts.push(`${baseA}[bg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]`);
      } else {
        parts.push('[bg]anull[a]');
      }
    } else {
      parts.push(`${baseA}anull[a]`);
    }
    parts.push(audioSyncPart('[a]', cfg, dur));
    args.push('-filter_complex', parts.join(';'), '-map', '[v]', '-map', '[aout]');
  } else if (f.complex) {
    args.push('-filter_complex', f.complex, '-map', '[v]');
  } else {
    args.push('-vf', f.vf, '-map', '0:v:0');
  }
  if (opts.videoOnly) {
    args.push('-an', '-fps_mode', 'passthrough');
  } else if (!audioChain) args.push('-map', '0:a?');
  args.push('-map_metadata', '-1', '-map_chapters', '-1');
  args.push('-c:v', enc, ...encOpts, '-pix_fmt', 'yuv420p');
  if (audioChain) args.push('-c:a', 'aac', '-b:a', '128k');
  else if (cfg.audioCopy !== false) args.push('-c:a', 'copy');
  else args.push('-c:a', 'aac', '-b:a', '128k');
  if (!cfg.fastMux) args.push('-movflags', '+faststart');
  args.push('-metadata:s:v:0', 'rotate=0');
  args.push('-progress', 'pipe:1', '-nostats', output);
  const labels = [f.label];
  if (lossless) labels.push('原画质无损');
  if (vocalsFile) labels.push('纯人声');
  if (bgmFile) labels.push('BGM');
  return { args, tw, th, fillLabel: f.label, label: labels.join('_') };
}

function uniqueOutput(input, tw, th, label, outDir) {
  const base = path.basename(input, path.extname(input));
  const isTemp = path.resolve(input).toLowerCase().startsWith(TEMP_ROOT.toLowerCase() + path.sep);
  let dir = '';
  if (outDir) {
    try {
      fs.mkdirSync(outDir, { recursive: true });
      dir = outDir;
    } catch (_) {}
  }
  if (!dir && !isTemp) dir = path.dirname(input);
  if (!dir) {
    fs.mkdirSync(DEFAULT_OUT_DIR, { recursive: true });
    dir = DEFAULT_OUT_DIR;
  }
  let n = 1;
  let out;
  do {
    const suffix = n === 1 ? '' : `_${n}`;
    out = path.join(dir, `${base}_${tw}x${th}_${label}${suffix}.mp4`);
    n++;
  } while (fs.existsSync(out));
  return out;
}

// 并行方案：视频轨已编码为临时无声视频，这里只混音并无损封装视频流
function buildMuxArgs(cfg, videoTemp, audioOpts, probe, output) {
  // 纯视频编码会把视频起始 PTS 归一化到 0；若源文件视频流本身晚于音频流开始，
  // 混流时必须补回这段起始差，否则声音会整体提前/滞后（典型 0.16s，长视频更易察觉）
  const avStart = (Number(probe.videoStart) || 0) - (Number(probe.audioStart) || 0);
  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (Math.abs(avStart) > 0.001) args.push('-itsoffset', avStart.toFixed(6));
  args.push('-i', videoTemp);
  const vocalsFile = audioOpts.vocalsFile || '';
  const bgmFile = audioOpts.bgmFile || '';
  let idx = 1;
  let vocalsIdx = 0, bgmIdx = 0;
  if (vocalsFile) { vocalsIdx = idx++; args.push('-i', vocalsFile); }
  if (bgmFile) { bgmIdx = idx++; args.push('-stream_loop', '-1', '-i', bgmFile); }
  const parts = [];
  const dur = Math.max(1, Number(probe.duration) || 60);
  // 默认自动对齐：重建严格单调音频 PTS，不增删采样；分离人声从 0 开始，源原声保留起始偏移
  const aStart = vocalsIdx ? 0 : (Number(probe.audioStart) || 0);
  const ptsExpr = cfg.autoAlign === false ? 'PTS-STARTPTS'
    : (aStart > 0.0001 ? `N/SR/TB+${aStart.toFixed(6)}/TB` : 'N/SR/TB');
  const baseRaw = vocalsIdx ? `[${vocalsIdx}:a]` : '[0:a]';
  parts.push(`${baseRaw}asetpts=${ptsExpr}[base]`);
  const baseA = '[base]';
  if (bgmIdx) {
    const vol = Math.max(-40, Math.min(0, Number(cfg.bgmVolume ?? -10)));
    const gain = Math.max(-18, Math.min(18, Number(audioOpts.bgmGainDb) || 0));
    const totalVol = +(gain + vol).toFixed(1);
    const tempo = Math.max(0.8, Math.min(1.25, Number(audioOpts.bgmTempo) || 1));
    const cueOffset = Math.max(0, Number(audioOpts.bgmCueOffset) || 0);
    const chain = [`[${bgmIdx}:a]volume=${totalVol}dB`];
    if (Math.abs(tempo - 1) > 0.001) chain.push(`atempo=${tempo.toFixed(3)}`);
    if (cueOffset > 0.001) chain.push(`atrim=start=${cueOffset.toFixed(3)}`);
    chain.push(`atrim=0:${dur.toFixed(2)}`, 'asetpts=PTS-STARTPTS',
      'afade=t=in:st=0:d=0.6',
      `afade=t=out:st=${Math.max(0, dur - 1.2).toFixed(2)}:d=1.2[bg]`);
    parts.push(chain.join(','));
    parts.push(`${baseA}[bg]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a]`);
  } else {
    parts.push(`${baseA}anull[a]`);
  }
  parts.push(audioSyncPart('[a]', cfg, dur));
  args.push('-filter_complex', parts.join(';'), '-map', '0:v:0', '-map', '[aout]');
  args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k');
  args.push('-map_metadata', '-1', '-map_chapters', '-1');
  // +faststart 在写完后会再次搬移 moov atom，对数 GB 文件可能额外耗时数分钟；
  // 用户可勾选「快速封装」跳过，适合本地播放或后续再处理
  if (!cfg.fastMux) args.push('-movflags', '+faststart');
  args.push('-metadata:s:v:0', 'rotate=0');
  args.push('-t', dur.toFixed(2));
  args.push('-progress', 'pipe:1', '-nostats', output);
  return args;
}

function runFfmpeg(args, onProgress, onChild) {
  return new Promise((resolve) => {
    const child = spawn(FFMPEG, args, { windowsHide: true });
    if (onChild) onChild(child);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
    child.stdout.on('data', (d) => {
      if (!onProgress) return;
      for (const line of d.toString().split(/\r?\n/)) {
        const mu = /^out_time_us=(\d+)/.exec(line);
        const mm = /^out_time_ms=(\d+)/.exec(line);
        if (mu || mm) {
          const micros = mu ? Number(mu[1]) : Number(mm[1]);
          onProgress(micros / 1e6, false);
        }
        if (line === 'progress=end') onProgress(0, true);
      }
    });
    child.on('error', (e) => resolve({ code: -1, stderr: '无法启动 ffmpeg: ' + e.message }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

// ---------- 任务队列 ----------
// 转换任务占 convert 通道（GPU 密集，串行执行）；
// 一键对齐、平分切割、AI 封面标题各自独立通道，可彼此并发、互不排队阻塞。
const jobs = new Map();
let jobSeq = 0;
const lanes = new Map();

function laneOf(job) {
  if (job.kind === 'align') return 'align';
  if (job.kind === 'split') return 'split';
  if (job.kind === 'ai-meta') return 'ai-meta';
  if (job.kind === 'transcript') return 'transcript';
  return 'convert';
}

function getLane(name) {
  let lane = lanes.get(name);
  if (!lane) { lane = { name, running: false, queue: [] }; lanes.set(name, lane); }
  return lane;
}

function pushJob(job) {
  jobs.set(job.id, job);
  const lane = getLane(laneOf(job));
  lane.queue.push(job);
  drainLane(lane);
}

function drainLane(lane) {
  if (lane.running) return;
  const job = lane.queue.shift();
  if (!job) return;
  lane.running = true;
  runJob(job).finally(() => {
    lane.running = false;
    drainLane(lane);
  });
}

function separateVocals(input, onProgress, onChild, duration, existingDir) {
  return new Promise((resolve, reject) => {
    const worker = path.join(ROOT, 'scripts', 'sep_worker.py');
    if (!fs.existsSync(worker)) {
      return reject(new Error('缺少人声分离模块 scripts/sep_worker.py'));
    }
    const sepDir = existingDir || path.join(SEP_ROOT, 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    fs.mkdirSync(sepDir, { recursive: true });
    const logFile = path.join(sepDir, 'demucs.log');
    const vocalsFile = path.join(sepDir, 'vocals.wav');
    const sepArgs = [
      worker,
      '--input', input,
      '--output', vocalsFile,
      '--ffmpeg', FFMPEG,
      '--device', CUDA_OK ? 'cuda' : 'cpu',
      '--chunk', String(SEP_CHUNK_SEC),
      '--duration', String(Math.max(0, Number(duration) || 0)),
    ];
    logLine(`AI 人声分离启动（${CUDA_OK ? 'GPU/CUDA' : 'CPU'}，流式分块 ${SEP_CHUNK_SEC}s，` +
      `临时盘 ${SEP_ROOT}）：${path.basename(input)}`);
    const child = spawn(PYTHON, sepArgs, { windowsHide: true });
    if (onChild) onChild(child);
    let text = '';
    let outBuf = '';
    let done = false;
    let lastPct = 0;
    const report = (d, isStdout) => {
      const s = d.toString();
      try { fs.appendFileSync(logFile, s); } catch (_) {}
      text += s;
      if (text.length > 40000) text = text.slice(-40000);
      if (!isStdout) return;
      outBuf += s;
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        const m = /^VARC_SEP\|(\d{1,3})\|/.exec(line);
        if (m && onProgress) {
          const pct = Math.max(lastPct, Math.min(99, parseInt(m[1], 10)));
          lastPct = pct;
          onProgress(pct);
        }
        if (line.startsWith('VARC_SEP_DONE|')) done = true;
      }
    };
    child.stdout.on('data', (d) => report(d, true));
    child.stderr.on('data', (d) => report(d, false));
    child.on('error', (e) => reject(new Error('无法启动人声分离: ' + e.message)));
    child.on('close', (code) => {
      if (code !== 0) {
        const lines = text.split(/[\r\n]/).map((s) => s.trim())
          .filter((s) => s && !/^VARC_SEP\|/.test(s));
        const real = lines.filter((s) => /error|exception|traceback|memory|cuda|failed|killed|abort|permission/i.test(s));
        const clean = (real.length ? real : lines).slice(-3).join(' | ').slice(0, 320);
        const hint = clean || (`进程异常退出（退出码 ${code}，常见于任务被取消、内存不足或临时盘空间不足）`);
        const err = new Error(`人声分离失败：${hint}（详细日志：${logFile}）`);
        logLine(`AI 人声分离失败：${err.message}`);
        return reject(err);
      }
      if (!done || !fs.existsSync(vocalsFile) || fs.statSync(vocalsFile).size < 1000) {
        return reject(new Error(`未找到分离出的人声文件（详细日志：${logFile}）`));
      }
      resolve({ vocalsFile, sepDir });
    });
  });
}

// 视频文案提取：字幕文件 → 内嵌字幕轨 → 本地 faster-whisper ASR（只在本机运行）
function extractTranscript(input, outTxt, outSrt, onProgress, onChild, timeoutMs = 1800000) {
  return new Promise((resolve, reject) => {
    const worker = path.join(ROOT, 'scripts', 'transcript_worker.py');
    if (!fs.existsSync(worker)) {
      return reject(new Error('缺少文案提取模块 scripts/transcript_worker.py'));
    }
    // 将本机 ffmpeg/ffprobe 所在目录加入 PATH，保证打包版 Python worker 也能直接调用
    const binDirs = [path.dirname(FFMPEG), path.dirname(FFPROBE)].filter(Boolean);
    const env = Object.assign({}, process.env, {
      PATH: binDirs.concat(process.env.PATH || '').join(path.delimiter),
      VARC_ASR_MAX_SEC: String(Math.max(0, Number(process.env.VARC_ASR_MAX_SEC) || 0)),
      VARC_ASR_MODEL: process.env.VARC_ASR_MODEL || 'small',
    });
    const child = spawn(PYTHON, [worker, input, outTxt, outSrt].filter(Boolean), { windowsHide: true, env });
    if (onChild) onChild(child);
    let outBuf = '';
    let errTail = '';
    let result = null;
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} }, timeoutMs);
    const consume = (chunk, isErr) => {
      const s = chunk.toString();
      if (isErr) { errTail = (errTail + s).slice(-2500); return; }
      outBuf += s;
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        const m = /^VARC_ASR\|(.+)\|(\d{1,3})$/.exec(line);
        if (m && onProgress) onProgress(parseInt(m[2], 10), m[1]);
        if (line.startsWith('VARC_RESULT|')) {
          try { result = JSON.parse(line.slice('VARC_RESULT|'.length)); } catch (_) {}
        }
      }
    };
    child.stdout.on('data', (d) => consume(d, false));
    child.stderr.on('data', (d) => consume(d, true));
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('无法启动文案提取：' + e.message)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (result) return resolve(result);
      reject(new Error(`文案提取未完成（退出码 ${code}）${errTail ? '：' + errTail.slice(-300) : ''}`));
    });
  });
}

function resolveBgm(cfg, name, duration) {
  const mode = cfg.bgmMode || 'none';
  if (mode === 'none') return null;
  const lib = loadBgmLibrary();
  if (!lib.length) return null;
  let track = null;
  if (mode === 'manual') track = lib.find((x) => x.id === cfg.bgmId) || null;
  else track = matchBgm(cfg, name, duration);
  return track ? { track, file: path.join(BGM_DIR, track.file) } : null;
}

function runJob(job) {
  if (job.kind === 'align') return runAlignJob(job);
  if (job.kind === 'split') return runSplitJob(job);
  if (job.kind === 'ai-meta') return runAiMetaJob(job);
  if (job.kind === 'transcript') return runTranscriptJob(job);
  return runConvertJob(job);
}

function runConvertJob(job) {
  return new Promise((resolve) => {
    const item = job.items[job.index];
    job.status = 'running';
    job.startedAt = Date.now();
    item.status = 'running';
    logLine(`[${job.id}] 开始处理：${item.name} | 比例 ${job.cfg.ratio || '16:9'} | 编码 ` +
      `${job.cfg.encoder === 'h264_nvenc' ? 'h264_nvenc(GPU)' : 'libx264(CPU)'} | 去BGM ${job.cfg.vocalOnly ? '是' : '否'}`);
    let info;
    try { info = fs.statSync(item.path); } catch (e) {
      item.status = 'error'; item.error = '源文件不存在';
      job.errors.push(item.path + ': 源文件不存在');
      finishItem(job, resolve);
      return;
    }
    (async () => {
      const probe = await probeOne(item.path);
      if (probe.error) {
        item.status = 'error'; item.error = probe.error;
        job.errors.push(item.name + ': ' + probe.error);
        finishItem(job, resolve);
        return;
      }
      item.probe = { width: probe.width, height: probe.height, duration: probe.duration };
      const audioOpts = {};
      const bgmPicked = resolveBgm(job.cfg, item.name, probe.duration);
      const ch = CHANNELS[job.cfg.channel] || CHANNELS.general;
      const wantBeat = bgmPicked && job.cfg.bgmMode !== 'manual' &&
        (job.cfg.bgmBeatSync === undefined ? ch.beatSync : !!job.cfg.bgmBeatSync);
      // CPU 镜头切点检测与 GPU 人声分离并行，避免串行叠加耗时
      const cuePromise = wantBeat ? detectCuePoints(item.path) : null;

      item.encoder = job.cfg.encoder === 'h264_nvenc' && NVENC_OK ? 'GPU/NVENC' : 'CPU/libx264';
      const built = buildArgs(job.cfg, item.path, '', probe, audioOpts);
      const out = uniqueOutput(item.path, built.tw, built.th, built.label, job.cfg.outDir || '');
      item.output = out;
      item.target = `${built.tw}x${built.th}`;
      item.bgm = bgmPicked ? bgmPicked.track.title : '';

      // 方案 A：需要去 BGM 时，AI 人声分离与「纯视频编码」并行；两者完成后再快速混流封装
      const parallel = !!job.cfg.vocalOnly;
      let batchDir = null;
      let videoTemp = '';
      if (parallel) {
        batchDir = path.join(SEP_ROOT, 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
        fs.mkdirSync(batchDir, { recursive: true });
        item.sepDir = batchDir;
        videoTemp = path.join(batchDir, 'video_only.mp4');
        item.parallel = true;
        item.sepProgress = 0;
        item.videoProgress = 0;
        item.stage = 'AI 分离人声 + 画幅编码（并行）…';
        logLine(`[${job.id}] 并行启动：AI 人声分离 + 纯视频编码（${item.encoder}，${item.target}）`);
      } else {
        item.stage = '转换中…';
      }

      let lastSepLog = -10;
      let lastFfLog = -10;
      const sepPromise = parallel ? separateVocals(item.path, (p) => {
        item.sepProgress = p;
        if (p !== lastSepLog && (p >= lastSepLog + 20 || p === 99)) {
          lastSepLog = p;
          logLine(`[${job.id}] AI 人声分离（${CUDA_OK ? 'GPU' : 'CPU'}） ${p}%`);
        }
      }, (c) => { job.sepChild = c; }, probe.duration, batchDir) : null;

      const videoPromise = parallel ? (async () => {
        const args = buildArgs(job.cfg, item.path, videoTemp, probe, {}, { videoOnly: true }).args;
        item.command = `${FFMPEG} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
        job.currentCommand = item.command;
        const r = await runFfmpeg(args, (sec, isEnd) => {
          item.videoProgress = isEnd ? 100 : (probe.duration > 0
            ? Math.max(0, Math.min(99, Math.round(sec / probe.duration * 100))) : 0);
          if (item.videoProgress >= lastFfLog + 20) {
            lastFfLog = item.videoProgress;
            logLine(`[${job.id}] 纯视频编码 ${item.videoProgress}%`);
          }
        }, (c) => { job.videoChild = c; });
        job.videoChild = null;
        if (r.code !== 0 || !fs.existsSync(videoTemp)) {
          throw new Error('纯视频编码失败：' + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-400));
        }
        logLine(`[${job.id}] 纯视频编码完成，等待人声分离`);
      })() : null;

      const [sep] = parallel ? await Promise.all([sepPromise, videoPromise]) : [null];
      job.sepChild = null;
      if (parallel) {
        audioOpts.vocalsFile = sep.vocalsFile;
        item.sepProgress = 100;
        logLine(`[${job.id}] 人声分离完成，开始混流封装`);
      }

      if (bgmPicked) {
        audioOpts.bgmFile = bgmPicked.file;
        audioOpts.bgmGainDb = bgmPicked.track.gainDb || 0;
        if (wantBeat) {
          const cues = await cuePromise;
          const sync = computeBeatSync(cues, bgmPicked.track);
          if (sync) {
            audioOpts.bgmTempo = sync.tempo;
            audioOpts.bgmCueOffset = sync.cueOffset;
            item.beatSync = sync;
            logLine(`[${job.id}] BGM 卡点对齐：检测 ${sync.cuts} 个镜头切点，` +
              `平均 ${sync.cutPeriod}s，节拍 ${sync.srcBpm}→${sync.bpm} BPM（tempo ${sync.tempo}）`);
          } else {
            logLine(`[${job.id}] BGM 已匹配：${bgmPicked.track.title}（镜头切点不足，按原始节拍播放）`);
          }
        }
      }

      if (parallel) {
        const muxStart = Date.now();
        item.stage = '混流封装…';
        item.progress = 90;
        const muxArgs = buildMuxArgs(job.cfg, videoTemp, audioOpts, probe, out);
        item.command = `${FFMPEG} ${muxArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
        job.currentCommand = item.command;
        logLine(`[${job.id}] 混流封装（视频流直接复制${job.cfg.fastMux ? '，快速封装跳过 faststart' : '，含 faststart 重排'}）：${item.target} -> ${out}`);
        let lastMuxLog = 0;
        const r = await runFfmpeg(muxArgs, (sec, isEnd) => {
          item.progress = isEnd ? 100 : (probe.duration > 0
            ? Math.max(90, Math.min(99, 90 + Math.round(sec / probe.duration * 9))) : 90);
          if (item.progress >= lastMuxLog + 2) {
            lastMuxLog = item.progress;
            logLine(`[${job.id}] 混流封装 ${item.progress}%`);
          }
        }, (c) => { job.child = c; });
        job.child = null;
        if (r.code !== 0 || !fs.existsSync(out)) {
          throw new Error('混流封装失败：' + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-400));
        }
        const muxStat = fs.statSync(out);
        logLine(`[${job.id}] 混流封装完成，耗时 ${((Date.now() - muxStart) / 1000).toFixed(1)}s` +
          `（${(muxStat.size / 1048576).toFixed(1)} MB，${job.cfg.fastMux ? '未做 faststart' : '已做 faststart'}）`);
      } else {
        const finalArgs = buildArgs(job.cfg, item.path, out, probe, audioOpts).args;
        item.command = `${FFMPEG} ${finalArgs.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
        job.currentCommand = item.command;
        logLine(`[${job.id}] FFmpeg 编码（${item.encoder}）：${item.target} -> ${out}`);
        const r = await runFfmpeg(finalArgs, (sec, isEnd) => {
          item.progress = isEnd ? 100 : (probe.duration > 0
            ? Math.max(0, Math.min(99, Math.round(sec / probe.duration * 100))) : 0);
          if (item.progress >= lastFfLog + 10) {
            lastFfLog = item.progress;
            logLine(`[${job.id}] 画幅转换 ${item.progress}%`);
          }
        }, (c) => { job.child = c; });
        job.child = null;
        if (r.code !== 0 || !fs.existsSync(out)) {
          throw new Error('转换失败：' + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-400));
        }
      }

      item.stage = '';
      item.progress = 100;
      const outStat = fs.statSync(out);
      item.status = 'done'; item.outSize = outStat.size;
      item.saved = info.size > 0 ? Math.round((1 - outStat.size / info.size) * 1000) / 10 : 0;
      logLine(`[${job.id}] 完成：${item.name} -> ${out}（${(outStat.size / 1048576).toFixed(1)} MB，` +
        `总耗时 ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s）`);
      if (item.sepDir) { try { fs.rmSync(item.sepDir, { recursive: true, force: true }); } catch (_) {} delete item.sepDir; }
      finishItem(job, resolve);
    })().catch((e) => {
      if (job.queueRemoved) {
        item.status = 'cancelled'; item.error = ''; item.stage = '';
        logLine(`[${job.id}] 已取消：${item.name}`);
      } else {
        item.status = 'error'; item.error = e.message || String(e);
        job.errors.push(item.name + ': ' + item.error);
        item.stage = '';
        logLine(`[${job.id}] 失败：${item.name} - ${item.error}`);
      }
      if (item.sepDir) { try { fs.rmSync(item.sepDir, { recursive: true, force: true }); } catch (_) {} delete item.sepDir; }
      finishItem(job, resolve);
    });
  });
}

function finishItem(job, resolve) {
  job.index++;
  if (job.queueRemoved) {
    job.status = 'cancelled';
    job.finishedAt = Date.now();
    resolve();
    return;
  }
  if (job.index < job.items.length) {
    drainLane(getLane(laneOf(job)));
    resolve();
  } else {
    job.status = job.errors.length ? 'done_with_errors' : 'done';
    job.finishedAt = Date.now();
    resolve();
  }
}

function siblingOutput(input, suffix, ext) {
  let dir = path.dirname(input);
  try { if (!fs.statSync(dir).isDirectory()) dir = DEFAULT_OUT_DIR; } catch (_) { dir = DEFAULT_OUT_DIR; }
  const base = path.basename(input, path.extname(input));
  let n = 1, out;
  do {
    out = path.join(dir, `${base}_${suffix}${n === 1 ? '' : '_' + n}${ext}`);
    n++;
  } while (fs.existsSync(out));
  return out;
}

// ---------- 一键对齐音频 ----------
function runAlignDetect(input, onProgress, onChild) {
  return new Promise((resolve, reject) => {
    const worker = path.join(ROOT, 'scripts', 'align_audio.py');
    if (!fs.existsSync(worker)) return reject(new Error('缺少音画对齐检测模块 scripts/align_audio.py'));
    const args = [worker, '--video', input, '--ffmpeg', FFMPEG, '--progress'];
    const child = spawn(PYTHON, args, { windowsHide: true });
    if (onChild) onChild(child);
    let outBuf = '', allOut = '', errBuf = '';
    child.stdout.on('data', (d) => {
      const s = d.toString();
      allOut += s;
      if (allOut.length > 200000) allOut = allOut.slice(-200000);
      outBuf += s;
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() || '';
      for (const raw of lines) {
        const m = /^VARC_ALIGN\|(\d+)\|(\d+)/.exec(raw.trim());
        if (m && onProgress) onProgress(Number(m[1]), Number(m[2]));
      }
    });
    child.stderr.on('data', (d) => { errBuf += d.toString(); if (errBuf.length > 8000) errBuf = errBuf.slice(-8000); });
    child.on('error', (e) => reject(new Error('无法启动对齐检测: ' + e.message)));
    child.on('close', (code) => {
      const jsonLine = (outBuf + '\n' + allOut).split(/\r?\n/).reverse().find((s) => s.trim().startsWith('{'));
      try {
        if (jsonLine) return resolve(JSON.parse(jsonLine));
      } catch (_) {}
      reject(new Error(`音画对齐检测失败（退出码 ${code}）：${(errBuf.trim() || allOut.trim()).slice(-300)}`));
    });
  });
}

function buildAlignArgs(input, output, probe, info) {
  const dur = Math.max(1, Number(probe.duration) || 60);
  const offsetMs = Math.round(Number(info.appliedDelayMs) || 0);
  const tempo = Number(info.tempo) || 1;
  const chain = ['asetpts=N/SR/TB'];
  if (Math.abs(tempo - 1) > 0.000001) chain.push(`atempo=${tempo.toFixed(6)}`);
  if (offsetMs > 0) chain.push(`adelay=${offsetMs}:all=1`);
  else if (offsetMs < 0) chain.push(`atrim=start=${(Math.abs(offsetMs) / 1000).toFixed(3)},atrim=0:${dur.toFixed(2)},asetpts=N/SR/TB`);
  const filter = `[0:a]${chain.join(',')}[aout]`;
  return [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', input,
    '-filter_complex', filter, '-map', '0:v:0', '-map', '[aout]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-movflags', '+faststart', '-metadata:s:v:0', 'rotate=0',
    '-t', dur.toFixed(2), '-progress', 'pipe:1', '-nostats', output,
  ];
}

function runAlignJob(job) {
  return new Promise((resolve) => {
    const item = job.items[0];
    job.status = 'running'; job.startedAt = Date.now(); item.status = 'running';
    logLine(`[${job.id}] 一键对齐音频开始：${item.name}`);
    (async () => {
      const probe = await probeOne(item.path);
      if (probe.error || !probe.hasAudio) throw new Error(probe.error || '该文件没有音频轨');
      item.stage = '检测音画偏移…'; item.progress = 5;
      const info = await runAlignDetect(item.path, (done, total) => {
        item.progress = total ? Math.min(55, 5 + Math.round(done / total * 50)) : 30;
      }, (c) => { job.child = c; });
      job.child = null;
      if (info.error) throw new Error(info.error);
      const conf = Number(info.confidence) || 0;
      const offsetMs = Number(info.offsetMs) || 0;
      const driftMsPerHour = Number(info.driftMsPerHour) || 0;
      const residualMs = Number(info.residualMs) ?? 9999;
      // 仅在相关系数与一致性都达标时才自动施加校正，避免弱相关素材被误平移数百毫秒
      const reliable = conf >= 0.30 && Number(info.usable) >= 4 && residualMs < 500;
      const appliedDelayMs = reliable && Math.abs(offsetMs) >= 20 ? Math.round(offsetMs) : 0;
      // lag 随时长增长（正值）表示声音越来越滞后，需要极轻微加速音频追上画面
      const useTempo = reliable && Math.abs(driftMsPerHour) >= 60;
      const tempo = useTempo ? Math.max(0.95, Math.min(1.05, 1 + driftMsPerHour / 3600000)) : 1;
      const summary = {
        offsetMs: reliable ? offsetMs : 0,
        detectedOffsetMs: offsetMs,
        driftMsPerHour: useTempo ? driftMsPerHour : 0,
        detectedDriftMsPerHour: driftMsPerHour,
        residualMs,
        confidence: conf,
        usable: info.usable,
        anchors: info.anchors || [],
        appliedDelayMs, tempo,
        note: reliable ? (info.note || '') : '检测相关性或一致性不足，未自动施加偏移；可用「音画同步微调」手动校正',
      };
      item.alignInfo = summary;
      logLine(`[${job.id}] 检测结果：固定偏移 ${offsetMs > 0 ? '+' : ''}${offsetMs}ms` +
        ` · 渐进漂移 ${driftMsPerHour > 0 ? '+' : ''}${driftMsPerHour}ms/小时` +
        ` · 置信度 ${(conf * 100).toFixed(0)}%（有效锚点 ${info.usable}）` +
        ` · 应用：音频校正 ${appliedDelayMs}ms，tempo ${tempo.toFixed(6)}`);

      const out = siblingOutput(item.path, '音画对齐', '.mp4');
      item.output = out;
      item.stage = '音频校正封装…'; item.progress = 60;
      const args = buildAlignArgs(item.path, out, probe, summary);
      item.command = `${FFMPEG} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
      logLine(`[${job.id}] 对齐输出（视频流直接复制）：${out}`);
      const r = await runFfmpeg(args, (sec, isEnd) => {
        item.progress = isEnd ? 100 : Math.min(99, 60 + (probe.duration > 0
          ? Math.round(sec / probe.duration * 39) : 0));
      }, (c) => { job.child = c; });
      job.child = null;
      if (r.code !== 0 || !fs.existsSync(out)) {
        throw new Error('对齐封装失败：' + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-400));
      }
      item.outSize = fs.statSync(out).size;
      item.status = 'done'; item.progress = 100; item.stage = '';
      logLine(`[${job.id}] 一键对齐完成：${out}（${(item.outSize / 1048576).toFixed(1)} MB，` +
        `总耗时 ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s）`);
      finishItem(job, resolve);
    })().catch((e) => {
      if (job.queueRemoved) { item.status = 'cancelled'; item.error = ''; }
      else {
        item.status = 'error'; item.error = e.message || String(e);
        job.errors.push(item.name + ': ' + item.error);
      }
      item.stage = '';
      logLine(`[${job.id}] 一键对齐失败：${item.name} - ${item.error || '已取消'}`);
      finishItem(job, resolve);
    });
  });
}

// ---------- 按份数平分切割 ----------
function runSplitJob(job) {
  return new Promise((resolve) => {
    const item = job.items[0];
    const parts = Math.max(2, Math.min(30, Math.round(Number(job.cfg.parts) || 2)));
    const mode = job.cfg.splitMode === 'fast' ? 'fast' : 'exact';
    job.status = 'running'; job.startedAt = Date.now(); item.status = 'running';
    logLine(`[${job.id}] 平分切割开始：${item.name} · ${parts} 份 · ${mode === 'fast' ? '快速关键帧' : '精确等时长'}`);
    (async () => {
      const probe = await probeOne(item.path);
      if (probe.error) throw new Error(probe.error);
      const dur = Number(probe.duration) || 0;
      if (dur < 2) throw new Error('视频时长过短，无法切割');
      const base = path.basename(item.path, path.extname(item.path));
      const ext = path.extname(item.path) || '.mp4';
      const dir = path.join(path.dirname(item.path), `${base}_平分${parts}份`);
      fs.mkdirSync(dir, { recursive: true });
      const segDur = dur / parts;
      const outputs = [];
      let lastLog = -1;

      if (mode === 'fast') {
        const times = [];
        for (let i = 1; i < parts; i++) times.push((segDur * i).toFixed(3));
        item.stage = '流复制切割…';
        const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', item.path,
          '-map', '0', '-c', 'copy', '-f', 'segment',
          '-segment_times', times.join(','), '-segment_start_number', '1', '-reset_timestamps', '1',
          path.join(dir, `part_%02d${ext}`), '-progress', 'pipe:1', '-nostats'];
        item.command = `${FFMPEG} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
        const r = await runFfmpeg(args, (sec, isEnd) => {
          item.progress = isEnd ? 100 : Math.min(99, Math.max(0, Math.round(sec / dur * 100)));
          const p10 = Math.floor(item.progress / 10) * 10;
          if (p10 >= lastLog + 10) { lastLog = p10; logLine(`[${job.id}] 平分切割 ${p10}%`); }
        }, (c) => { job.child = c; });
        job.child = null;
        if (r.code !== 0) throw new Error('切割失败：' + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-400));
        for (let i = 1; i <= 60; i++) {
          const f = path.join(dir, `part_${String(i).padStart(2, '0')}${ext}`);
          if (fs.existsSync(f)) outputs.push(f);
        }
      } else {
        const enc = job.cfg.encoder === 'h264_nvenc' && NVENC_OK ? 'h264_nvenc' : 'libx264';
        const encOpts = enc === 'h264_nvenc'
          ? ['-preset', job.cfg.fast ? 'p1' : 'p4', '-rc', 'vbr', '-cq', String(job.cfg.crf ?? 22), '-b:v', '0']
          : ['-preset', 'veryfast', '-crf', String(job.cfg.crf ?? 22)];
        for (let i = 0; i < parts; i++) {
          if (job.queueRemoved) throw new Error('已取消');
          const start = segDur * i;
          const out = path.join(dir, `part_${String(i + 1).padStart(2, '0')}${ext}`);
          item.stage = `精确切割 ${i + 1}/${parts}…`;
          const args = ['-y', '-hide_banner', '-loglevel', 'error',
            '-ss', start.toFixed(3), '-i', item.path, '-t', (segDur + 0.02).toFixed(3),
            '-map', '0:v:0', '-map', '0:a?', '-c:v', enc, ...encOpts,
            '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
            '-map_metadata', '-1', '-metadata:s:v:0', 'rotate=0',
            '-progress', 'pipe:1', '-nostats', out];
          item.command = `${FFMPEG} ${args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
          const r = await runFfmpeg(args, (sec) => {
            const partPct = Math.max(0, Math.min(100, Math.round(sec / segDur * 100)));
            item.progress = Math.min(99, Math.round((i + partPct / 100) / parts * 100));
          }, (c) => { job.child = c; });
          job.child = null;
          if (r.code !== 0 || !fs.existsSync(out)) {
            throw new Error(`第 ${i + 1} 份切割失败：` + (r.stderr.trim() || `ffmpeg 退出码 ${r.code}`).slice(-300));
          }
          outputs.push(out);
          logLine(`[${job.id}] 平分切割 ${i + 1}/${parts} 完成：${path.basename(out)}`);
        }
      }
      item.splitOutputs = outputs;
      item.output = dir;
      item.outSize = outputs.reduce((a, f) => a + (fs.existsSync(f) ? fs.statSync(f).size : 0), 0);
      item.status = 'done'; item.progress = 100; item.stage = '';
      logLine(`[${job.id}] 平分切割完成：${outputs.length} 份 -> ${dir}` +
        `（总耗时 ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s）`);
      finishItem(job, resolve);
    })().catch((e) => {
      if (job.queueRemoved) { item.status = 'cancelled'; item.error = ''; }
      else {
        item.status = 'error'; item.error = e.message || String(e);
        job.errors.push(item.name + ': ' + item.error);
      }
      item.stage = ''; job.child = null;
      logLine(`[${job.id}] 平分切割失败：${item.name} - ${item.error || '已取消'}`);
      finishItem(job, resolve);
    });
  });
}

// ---------- AI / 第三方中转 API 封面与标题 ----------
// AI 配置按「文本 / 生图 / 生视频」三组独立保存：每组各自拥有 Base URL、API Key、Model
function emptyAiGroups() {
  return {
    text: { baseUrl: '', apiKey: '', model: '' },
    image: { baseUrl: '', apiKey: '', model: '' },
    video: { baseUrl: '', apiKey: '', model: '' },
  };
}
function normalizeAiConfig(c) {
  const out = emptyAiGroups();
  if (!c || typeof c !== 'object') return out;
  for (const g of ['text', 'image', 'video']) {
    const src = c[g] || {};
    out[g] = {
      baseUrl: String(src.baseUrl || '').trim().replace(/\/+$/, ''),
      apiKey: String(src.apiKey || '').trim(),
      model: String(src.model || '').trim(),
    };
  }
  // 兼容旧版扁平配置：baseUrl / apiKey / textModel / imageModel
  if (!out.text.baseUrl && c.baseUrl) {
    out.text = {
      baseUrl: String(c.baseUrl).trim().replace(/\/+$/, ''),
      apiKey: String(c.apiKey || '').trim(),
      model: String(c.textModel || '').trim(),
    };
    if (c.imageModel) {
      out.image = {
        baseUrl: out.text.baseUrl, apiKey: out.text.apiKey,
        model: String(c.imageModel).trim(),
      };
    }
  }
  return out;
}
function loadAiConfig() {
  try { return normalizeAiConfig(JSON.parse(fs.readFileSync(AI_CONFIG_FILE, 'utf8'))); }
  catch (_) { return emptyAiGroups(); }
}
function saveAiConfig(next) {
  const cur = loadAiConfig();
  const out = emptyAiGroups();
  for (const g of ['text', 'image', 'video']) {
    const input = (next && next[g]) || {};
    const prev = cur[g] || {};
    // 只更新某一组时，未提交的其它组保持原值，避免清空其 URL / Model
    out[g] = {
      baseUrl: input.baseUrl !== undefined ? String(input.baseUrl).trim().replace(/\/+$/, '') : prev.baseUrl,
      apiKey: input.clearKey ? '' : (String(input.apiKey || '').trim() || prev.apiKey),
      model: input.model !== undefined ? String(input.model).trim() : prev.model,
    };
  }
  fs.mkdirSync(path.dirname(AI_CONFIG_FILE), { recursive: true });
  fs.writeFileSync(AI_CONFIG_FILE, JSON.stringify(out, null, 2), 'utf8');
  return out;
}
function grabFrame(ffmpeg, input, at, out) {
  return new Promise((done) => {
    const c = spawn(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error',
      '-ss', String(at), '-i', input, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', out],
      { windowsHide: true });
    c.on('error', () => done(false));
    c.on('close', (code) => done(code === 0 && fs.existsSync(out)));
  });
}
// 内置免费 AI 仅保留文本通道（GitHub 开源清单 mnfst/awesome-free-llm-apis 收录的免 Key 端点），
// 按优先级自动故障转移（Kilo Code → OVHcloud → LLM7 → Pollinations），用于基于视频文案生成标题与封面画面提示词。
// 生图 / 生视频不使用免费通道：需在对应分组填写独立 Base URL + API Key + Model；未配置时封面直接取视频关键帧 + 标题叠字。
const FREE_TEXT_PROVIDERS = [
  { name: 'Kilo Code', url: 'https://api.kilo.ai/api/gateway/chat/completions', model: 'kilo-auto/free' },
  { name: 'OVHcloud', url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions', model: 'gpt-oss-20b' },
  { name: 'LLM7', url: 'https://api.llm7.io/v1/chat/completions', model: 'gpt-oss:20b' },
  { name: 'Pollinations', url: 'https://text.pollinations.ai/openai', model: 'openai' },
];
let freeTextCursor = 0;
let lastFreeTextProvider = '';

async function freeAiChat(messages, timeoutMs = 60000) {
  const errs = [];
  for (let i = 0; i < FREE_TEXT_PROVIDERS.length; i++) {
    const idx = (freeTextCursor + i) % FREE_TEXT_PROVIDERS.length;
    const p = FREE_TEXT_PROVIDERS[idx];
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(p.url, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: p.model, messages, stream: false }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error?.message || `HTTP ${r.status}`);
      const text = d.choices?.[0]?.message?.content || '';
      if (!text) throw new Error('返回内容为空');
      freeTextCursor = idx;
      lastFreeTextProvider = p.name;
      return text;
    } catch (e) {
      errs.push(`${p.name}: ${e.message}`);
    } finally { clearTimeout(timer); }
  }
  throw new Error('免费文本通道全部失败：' + errs.join('；'));
}
function isImageBuffer(buf) {
  if (!buf || buf.length < 1000) return false;
  return (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) ||
    (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) ||
    (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP');
}

async function aiChat(baseUrl, apiKey, model, messages, timeoutMs = 60000) {
  const u = baseUrl.replace(/\/+$/, '') + '/chat/completions';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(u, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({ model, messages, temperature: 0.7, max_tokens: 600 }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error?.message || `HTTP ${r.status}`);
    return d.choices?.[0]?.message?.content || '';
  } finally { clearTimeout(timer); }
}
async function aiImage(baseUrl, apiKey, model, prompt, timeoutMs = 120000) {
  const u = baseUrl.replace(/\/+$/, '') + '/images/generations';
  const variants = [
    { size: '1792x1024', response_format: 'b64_json' },
    { size: '1024x1024', response_format: 'b64_json' },
    { size: '1024x1024' },
  ];
  const errs = [];
  for (const v of variants) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(u, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify(Object.assign({ model, prompt, n: 1 }, v)),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error?.message || `HTTP ${r.status}`);
      const item = d.data?.[0] || {};
      const b64 = item.b64_json || item.url || (typeof d.image === 'string' ? d.image : '');
      if (!b64) throw new Error('接口未返回图片');
      const buf = b64.startsWith('http')
        ? Buffer.from(await (await fetch(b64)).arrayBuffer())
        : Buffer.from(b64, 'base64');
      if (!isImageBuffer(buf)) throw new Error('返回内容不是有效图片');
      return buf;
    } catch (e) {
      errs.push(e.message);
    } finally { clearTimeout(timer); }
  }
  throw new Error('生图接口失败：' + errs.join('；'));
}
function fallbackCover(ffmpeg, input, title, out) {
  return new Promise((done) => {
    const safe = String(title || '').replace(/[\\/:*?"<>|%]/g, ' ').slice(0, 40);
    const vf = `scale=1280:-2,drawbox=x=0:y=ih-140:w=iw:h=140:color=black@0.65:t=fill,` +
      `drawtext=text='${safe.replace(/'/g, "\\'")}':fontcolor=white:fontsize=44:x=48:y=h-96:box=0`;
    const c = spawn(ffmpeg, ['-y', '-hide_banner', '-loglevel', 'error',
      '-ss', '1', '-i', input, '-frames:v', '1', '-vf', vf, '-q:v', '2', out], { windowsHide: true });
    c.on('error', () => done(false));
    c.on('close', (code) => done(code === 0 && fs.existsSync(out)));
  });
}
// 文案提取：去 BGM 保留人声 → 识别字幕 → 导出 TXT 与带时间码 SRT
function runTranscriptJob(job) {
  return new Promise((resolve) => {
    const item = job.items[0];
    job.status = 'running'; job.startedAt = Date.now(); item.status = 'running';
    const cfg = job.cfg || {};
    const doSep = cfg.removeBgm !== false;
    const fmt = cfg.format || 'both';
    const wantTxt = fmt === 'both' || fmt === 'txt';
    const wantSrt = fmt === 'both' || fmt === 'srt';
    let sepDir = null;
    item.stage = '探测视频…'; item.progress = 2;
    (async () => {
      const probe = await probeOne(item.path);
      if (probe.error) throw new Error(probe.error);
      const dur = Number(probe.duration) || 0;
      let asrInput = item.path;
      if (doSep) {
        item.stage = 'AI 去 BGM 保留人声…'; item.progress = 3;
        const sep = await separateVocals(item.path, (pct) => {
          item.stage = `AI 去 BGM 保留人声 ${pct}%`;
          item.progress = 3 + Math.round(pct * 0.57);
        }, (child) => { job.child = child; }, dur);
        asrInput = sep.vocalsFile; sepDir = sep.sepDir;
      }
      const outTxt = wantTxt ? siblingOutput(item.path, '文案', '.txt') : '';
      const outSrt = wantSrt ? siblingOutput(item.path, '字幕', '.srt') : '';
      item.stage = '识别字幕文案…'; item.progress = 62;
      item.parallel = false;
      const res = await extractTranscript(asrInput, outTxt, outSrt, (pct, stage) => {
        item.stage = `识别字幕 · ${stage} ${pct}%`;
        item.progress = 62 + Math.round(pct * 0.36);
      }, (child) => { job.child = child; });
      if (!res.chars) throw new Error(res.error || '未能识别到任何文案内容（可检查音频或安装 faster-whisper）');
      item.transcriptInfo = {
        source: res.source, chars: res.chars, segments: res.segments,
        txtFile: res.txtFile, srtFile: res.srtFile,
        removeBgm: doSep, elapsed: res.elapsed,
      };
      item.output = res.srtFile || res.txtFile;
      item.status = 'done'; item.progress = 100; item.stage = '';
      logLine(`[${job.id}] 文案提取完成（${res.source}，${res.chars} 字，${res.segments} 段）：` +
        `${res.txtFile || ''}${res.srtFile ? ' | ' + res.srtFile : ''}` +
        `（总耗时 ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s）`);
      if (sepDir) { try { fs.rmSync(sepDir, { recursive: true, force: true }); } catch (_) {} }
      finishItem(job, resolve);
    })().catch((e) => {
      if (sepDir) { try { fs.rmSync(sepDir, { recursive: true, force: true }); } catch (_) {} }
      if (job.queueRemoved) { item.status = 'cancelled'; item.error = ''; }
      else {
        item.status = 'error'; item.error = e.message || String(e);
        job.errors.push(item.name + ': ' + item.error);
      }
      item.stage = ''; job.child = null;
      logLine(`[${job.id}] 文案提取失败：${item.name} - ${item.error || '已取消'}`);
      finishItem(job, resolve);
    });
  });
}

function mergeAiGroups(saved, override) {
  const out = normalizeAiConfig(saved);
  if (!override || typeof override !== 'object') return out;
  for (const g of ['text', 'image', 'video']) {
    const o = override[g];
    if (!o || typeof o !== 'object') continue;
    if (o.baseUrl !== undefined) out[g].baseUrl = String(o.baseUrl).trim().replace(/\/+$/, '');
    if (o.apiKey) out[g].apiKey = String(o.apiKey).trim();
    if (o.model !== undefined) out[g].model = String(o.model).trim();
  }
  return out;
}

function runAiMetaJob(job) {
  return new Promise((resolve) => {
    const item = job.items[0];
    job.status = 'running'; job.startedAt = Date.now(); item.status = 'running';
    const cfg = mergeAiGroups(loadAiConfig(), job.cfg.ai);
    const channel = CHANNELS[job.cfg.channel] || CHANNELS.general;
    item.stage = '提取视频文案…'; item.progress = 8;
    (async () => {
      const probe = await probeOne(item.path);
      if (probe.error) throw new Error(probe.error);
      const dur = Number(probe.duration) || 60;
      const tmp = path.join(TEMP_ROOT, 'ai-' + Date.now().toString(36));
      fs.mkdirSync(tmp, { recursive: true });
      const frames = [];
      for (const frac of [0.12, 0.45, 0.78]) {
        const f = path.join(tmp, `frame_${frames.length}.jpg`);
        if (await grabFrame(FFMPEG, item.path, Math.max(0, dur * frac), f)) {
          frames.push(f);
        }
      }
      const base = path.basename(item.path, path.extname(item.path));
      let title = base.replace(/[_-]+/g, ' ').trim();
      let coverPrompt = '';
      let source = 'local';
      let apiError = '';
      let textProvider = '';
      let coverSource = 'local';

      // 1) 先提取视频文案内容（字幕文件 / 内嵌字幕轨 / 本地语音识别），标题必须基于文案
      const transcriptFile = siblingOutput(item.path, '文案', '.txt');
      let tr = { chars: 0, source: '' };
      try {
        tr = await extractTranscript(item.path, transcriptFile, '', (pct, stage) => {
          item.stage = `提取视频文案 · ${stage} ${pct}%`;
          item.progress = 8 + Math.round(pct * 0.27);
        }, (child) => { job.child = child; });
      } catch (e) {
        apiError = '文案提取：' + e.message;
        logLine(`[${job.id}] 文案提取异常：${e.message}`);
      }
      const transcript = tr.chars ? fs.readFileSync(transcriptFile, 'utf8').trim().slice(0, 5000) : '';
      logLine(`[${job.id}] 文案提取结果：${tr.chars} 字（${tr.source || '无'}）`);

      // 2) 文案存在才调用文本模型；没有文案绝不凭文件名瞎猜标题
      if (transcript) {
        const prompt =
          `你是 ${channel.name || '视频'} 平台的内容编辑。请严格根据下方【视频文案】的实际内容生成标题与封面画面提示词，` +
          `不得凭文件名猜测剧情或编造文案中没有的情节。\n` +
          `【视频文案】\n${transcript}\n【参考信息】文件名：${base}；时长约 ${Math.round(dur)} 秒\n` +
          `输出：\n1) 一个准确概括文案核心、吸引点击但不夸大的中文标题（不超过 30 字）；\n` +
          `2) 一句英文封面画面提示词（仅描述文案里实际出现的人物、场景与冲突，不含任何文字，适合生成 16:9 封面）。\n` +
          `仅返回合法 JSON：{"title":"...","coverPrompt":"..."}`;
        const messages = [
          { role: 'system', content: '你是专业的视频内容编辑，只返回合法 JSON，不要输出 Markdown 代码块或额外解释。' },
          { role: 'user', content: prompt },
        ];
        item.stage = '根据文案生成标题…'; item.progress = 40;
        try {
          const text = (cfg.text.baseUrl && cfg.text.apiKey)
            ? await aiChat(cfg.text.baseUrl, cfg.text.apiKey, cfg.text.model || 'gpt-4o-mini', messages)
            : await freeAiChat(messages);
          textProvider = (cfg.text.baseUrl && cfg.text.apiKey) ? '自定义文本模型' : lastFreeTextProvider;
          const m = /\{[\s\S]*\}/.exec(text);
          if (!m) throw new Error('模型未返回合法 JSON');
          const d = JSON.parse(m[0]);
          if (!d.title) throw new Error('模型未返回标题');
          title = String(d.title).trim().slice(0, 60);
          coverPrompt = String(d.coverPrompt || '').trim().replace(/,?\s*(with\s+)?(bold\s+)?title text overlay/gi, '');
          source = (cfg.text.baseUrl && cfg.text.apiKey) ? 'ai-title-from-transcript' : 'free-ai-title-from-transcript';
          logLine(`[${job.id}] 文案驱动标题生成成功（${textProvider}）：${title}`);
        } catch (e) {
          apiError += (apiError ? '；' : '') + '标题接口：' + e.message;
          logLine(`[${job.id}] 文案驱动标题失败：${e.message}`);
        }
      } else {
        apiError += (apiError ? '；' : '') + '未获取到视频文案，未使用 AI 猜测标题（可提供字幕文件或安装 faster-whisper 后重试）';
        logLine(`[${job.id}] ${apiError}`);
      }

      // 3) 生图组单独配置：未配置 URL+Key+Model 时直接使用视频关键帧 + 标题叠字，不调用免费生图
      let coverFile = '';
      const img = cfg.image;
      if (coverPrompt && img.baseUrl && img.apiKey && img.model) {
        item.stage = '生图模型生成封面…'; item.progress = 70;
        try {
          const buf = await aiImage(img.baseUrl, img.apiKey, img.model, coverPrompt);
          coverFile = siblingOutput(item.path, 'AI封面', '.jpg');
          fs.writeFileSync(coverFile, buf);
          coverSource = 'ai-image';
          logLine(`[${job.id}] 生图模型封面生成成功：${coverFile}`);
        } catch (e) {
          apiError += (apiError ? '；' : '') + '生图接口：' + e.message;
          logLine(`[${job.id}] 生图模型封面失败，改用本地关键帧：${e.message}`);
        }
      }
      if (!coverFile) {
        coverFile = siblingOutput(item.path, '封面', '.jpg');
        const ok = await fallbackCover(FFMPEG, item.path, title, coverFile);
        if (!ok) {
          const f = frames[0] || path.join(tmp, 'fallback.jpg');
          if (!fs.existsSync(f)) await grabFrame(FFMPEG, item.path, 0.3, f);
          fs.copyFileSync(f, coverFile);
        }
        coverSource = 'local-keyframe';
        if (source !== 'local') source += '+local-cover';
      }
      const titleFile = siblingOutput(item.path, '标题', '.txt');
      fs.writeFileSync(titleFile, title + '\n', 'utf8');
      item.aiMeta = {
        title, coverPrompt, coverFile, titleFile, source, apiError, channel: channel.name,
        textProvider, coverSource,
        transcriptFile: tr.chars ? transcriptFile : '', transcriptSource: tr.source, transcriptChars: tr.chars,
      };
      item.output = coverFile;
      item.status = 'done'; item.progress = 100; item.stage = '';
      logLine(`[${job.id}] 封面与标题完成：${title} | ${coverFile} | ${titleFile}` +
        `（总耗时 ${((Date.now() - job.startedAt) / 1000).toFixed(1)}s）`);
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
      finishItem(job, resolve);
    })().catch((e) => {
      if (job.queueRemoved) { item.status = 'cancelled'; item.error = ''; }
      else {
        item.status = 'error'; item.error = e.message || String(e);
        job.errors.push(item.name + ': ' + item.error);
      }
      item.stage = ''; job.child = null;
      logLine(`[${job.id}] 封面与标题失败：${item.name} - ${item.error || '已取消'}`);
      finishItem(job, resolve);
    });
  });
}

// ---------- HTTP 路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  try {
    if (p === '/api/env' && req.method === 'GET') {
      let ffmpegOk = false, ffprobeOk = false;
      await Promise.all([
        new Promise((r) => execFile(FFMPEG, ['-version'], { windowsHide: true }, (e, out) => {
          ffmpegOk = !e && /ffmpeg version/.test(out || ''); r();
        })),
        new Promise((r) => execFile(FFPROBE, ['-version'], { windowsHide: true }, (e, out) => {
          ffprobeOk = !e && /ffprobe version/.test(out || ''); r();
        })),
      ]);
      const demucsOk = await checkDemucs();
      return json(res, {
        ffmpegOk, ffprobeOk, demucsOk, bgmCount: loadBgmLibrary().length,
        ffmpeg: FFMPEG, ffprobe: FFPROBE, cwd: ROOT,
        gpuEncode: NVENC_OK, cuda: CUDA_OK,
        defaultEncoder: NVENC_OK ? 'h264_nvenc' : 'libx264', python: PYTHON,
        sepRoot: SEP_ROOT, sepChunkSec: SEP_CHUNK_SEC, sepConcurrency: SEP_CONCURRENCY,
        channels: CHANNELS, version: APP_VERSION, build: APP_BUILD, updateNotes: UPDATE_NOTES,
      });
    }

    if (p === '/api/version' && req.method === 'GET') {
      return json(res, { version: APP_VERSION, build: APP_BUILD, notes: UPDATE_NOTES, releaseUrl: 'https://github.com/kmitwone/VARC/releases' });
    }

    // 一键对齐音频：对任意本地视频自动检测音画偏移并生成校正版本
    if (p === '/api/align-audio' && req.method === 'POST') {
      await runtimeReady;
      const body = await readBody(req);
      const src = String(body.path || '').trim();
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return json(res, { error: '视频文件不存在' }, 400);
      }
      const job = {
        id: 'job_' + (++jobSeq), kind: 'align', sessionId: body.sessionId || '',
        cfg: {}, items: [{ path: src, name: path.basename(src), status: 'pending', progress: 0 }],
        index: 0, status: 'queued', errors: [], createdAt: Date.now(),
      };
      logLine(`[${job.id}] 一键对齐音频已加入队列：${path.basename(src)}`);
      pushJob(job);
      return json(res, { jobId: job.id });
    }

    // 按份数平分切割
    if (p === '/api/split-equal' && req.method === 'POST') {
      await runtimeReady;
      const body = await readBody(req);
      const src = String(body.path || '').trim();
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return json(res, { error: '视频文件不存在' }, 400);
      }
      const parts = Math.max(2, Math.min(30, Math.round(Number(body.parts) || 2)));
      const job = {
        id: 'job_' + (++jobSeq), kind: 'split', sessionId: body.sessionId || '',
        cfg: { parts, splitMode: body.mode === 'fast' ? 'fast' : 'exact', encoder: body.encoder, fast: body.fast, crf: body.crf },
        items: [{ path: src, name: path.basename(src), status: 'pending', progress: 0 }],
        index: 0, status: 'queued', errors: [], createdAt: Date.now(),
      };
      logLine(`[${job.id}] 平分切割已加入队列：${path.basename(src)} · ${parts} 份`);
      pushJob(job);
      return json(res, { jobId: job.id });
    }

    // AI / 第三方中转 API 封面与标题生成
    if (p === '/api/ai-config' && req.method === 'GET') {
      const c = loadAiConfig();
      return json(res, {
        text: { baseUrl: c.text.baseUrl, model: c.text.model || 'gpt-4o-mini', hasKey: !!c.text.apiKey },
        image: { baseUrl: c.image.baseUrl, model: c.image.model, hasKey: !!c.image.apiKey },
        video: { baseUrl: c.video.baseUrl, model: c.video.model, hasKey: !!c.video.apiKey },
        freeTextProviders: FREE_TEXT_PROVIDERS.map((x) => x.name),
      });
    }
    if (p === '/api/ai-config' && req.method === 'POST') {
      const body = await readBody(req);
      const saved = saveAiConfig(body);
      return json(res, {
        ok: true,
        text: { baseUrl: saved.text.baseUrl, model: saved.text.model, hasKey: !!saved.text.apiKey },
        image: { baseUrl: saved.image.baseUrl, model: saved.image.model, hasKey: !!saved.image.apiKey },
        video: { baseUrl: saved.video.baseUrl, model: saved.video.model, hasKey: !!saved.video.apiKey },
      });
    }
    if (p === '/api/transcript' && req.method === 'POST') {
      await runtimeReady;
      const body = await readBody(req);
      const src = String(body.path || '').trim();
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return json(res, { error: '视频文件不存在' }, 400);
      }
      const job = {
        id: 'job_' + (++jobSeq), kind: 'transcript', sessionId: body.sessionId || '',
        cfg: { removeBgm: body.removeBgm !== false, format: body.format || 'both' },
        items: [{ path: src, name: path.basename(src), status: 'pending', progress: 0 }],
        index: 0, status: 'queued', errors: [], createdAt: Date.now(),
      };
      logLine(`[${job.id}] 文案提取已加入队列：${path.basename(src)}（去BGM ${job.cfg.removeBgm ? '是' : '否'}，格式 ${job.cfg.format}）`);
      pushJob(job);
      return json(res, { jobId: job.id });
    }
    if (p === '/api/ai-meta' && req.method === 'POST') {
      await runtimeReady;
      const body = await readBody(req);
      const src = String(body.path || '').trim();
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return json(res, { error: '视频文件不存在' }, 400);
      }
      const job = {
        id: 'job_' + (++jobSeq), kind: 'ai-meta', sessionId: body.sessionId || '',
        cfg: { channel: body.channel || 'general', ai: body.ai || {} },
        items: [{ path: src, name: path.basename(src), status: 'pending', progress: 0 }],
        index: 0, status: 'queued', errors: [], createdAt: Date.now(),
      };
      logLine(`[${job.id}] 封面与标题生成已加入队列：${path.basename(src)}`);
      pushJob(job);
      return json(res, { jobId: job.id });
    }

    if (p === '/api/thumbnail' && req.method === 'GET') {
      const file = url.searchParams.get('path') || '';
      let st = null;
      try { st = fs.statSync(file); } catch (_) {}
      if (!st || !st.isFile()) return json(res, { error: '视频文件不存在' }, 404);
      const key = crypto.createHash('sha1').update(`${file}|${st.size}|${st.mtimeMs}`).digest('hex');
      fs.mkdirSync(THUMB_DIR, { recursive: true });
      const out = path.join(THUMB_DIR, key + '.jpg');
      const grab = (seek) => new Promise((done) => {
        const args = ['-y', '-hide_banner', '-loglevel', 'error'];
        if (seek) args.push('-ss', String(seek));
        args.push('-i', file, '-frames:v', '1', '-vf', 'scale=360:-2', '-q:v', '4', out);
        const c = spawn(FFMPEG, args, { windowsHide: true });
        c.on('error', () => done());
        c.on('close', () => done());
      });
      if (!fs.existsSync(out)) {
        await grab(0.3);
        if (!fs.existsSync(out)) await grab(0);
      }
      if (!fs.existsSync(out)) return json(res, { error: '无法生成视频封面' }, 404);
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
      fs.createReadStream(out).pipe(res);
      return;
    }

    if (p.startsWith('/api/bgm/file/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/api/bgm/file/'.length));
      const lib = loadBgmLibrary();
      const track = lib.find((x) => x.id === id);
      if (!track) return json(res, { error: '曲目不存在' }, 404);
      const file = path.join(BGM_DIR, track.file);
      const st = fs.statSync(file);
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d+)-(\d*)/.exec(range);
        if (m) {
          const start = Number(m[1]);
          const end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          res.writeHead(206, {
            'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${st.size}`,
            'Content-Length': end - start + 1,
          });
          return fs.createReadStream(file, { start, end }).pipe(res);
        }
      }
      res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
      return fs.createReadStream(file).pipe(res);
    }

    if (p === '/api/bgm' && req.method === 'GET') {
      const lib = loadBgmLibrary();
      const name = url.searchParams.get('name') || '';
      const duration = Number(url.searchParams.get('duration')) || 0;
      const channel = url.searchParams.get('channel') || 'general';
      const beatSync = url.searchParams.get('beatSync') !== '0';
      const cfg = { channel, bgmBeatSync: beatSync };
      const auto = duration || name ? matchBgm(cfg, name, duration) : null;
      return json(res, { library: lib, auto, channel: CHANNELS[channel] || CHANNELS.general, channels: CHANNELS });
    }

    // 导入本地无版权音乐（如从 YouTube 音乐库下载的音频文件）
    if (p === '/api/bgm/import' && req.method === 'POST') {
      const body = await readBody(req);
      const src = String(body.path || '').trim();
      if (!src || !fs.existsSync(src) || !fs.statSync(src).isFile()) {
        return json(res, { error: '音频文件不存在' }, 400);
      }
      const ext = path.extname(src).toLowerCase();
      if (!['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac'].includes(ext)) {
        return json(res, { error: '仅支持 mp3 / wav / m4a / aac / ogg / flac' }, 400);
      }
      const lib = loadBgmLibrary();
      let maxN = 0;
      for (const x of lib) { const m = /^bgm(\d+)$/.exec(x.id); if (m) maxN = Math.max(maxN, Number(m[1])); }
      const id = 'bgm' + String(maxN + 1).padStart(2, '0');
      const file = id + '.mp3';
      const dest = path.join(BGM_DIR, file);
      const pr = await probeOne(src);
      await new Promise((done, fail) => {
        const ff = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', src,
          '-vn', '-c:a', 'libmp3lame', '-b:a', '192k', dest], { windowsHide: true });
        let err = '';
        ff.stderr.on('data', (d) => { err += d.toString(); });
        ff.on('error', fail);
        ff.on('close', (code) => code === 0 ? done() : fail(new Error(err.slice(-300) || '转码失败')));
      });
      const title = path.basename(src, ext);
      const entry = {
        id, title, style: 'custom', file, creator: '本地导入',
        license: 'USER-PROVIDED', licenseUrl: '',
        source: src, url: '', duration: Math.round(pr.duration || 0),
        tags: ['本地导入'], size: fs.statSync(dest).size,
        gainDb: await probeBgmGain(dest), bpm: 120, beatOffset: 0, energy: 1,
      };
      lib.push(entry);
      fs.writeFileSync(path.join(BGM_DIR, 'library.json'), JSON.stringify(lib, null, 2), 'utf8');
      return json(res, { track: entry, library: lib });
    }

    if (p === '/api/list-dir' && req.method === 'POST') {
      const body = await readBody(req);
      let dir = String(body.dir || '').trim();
      dir = dir.replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
      if (!dir) {
        const home = process.env.USERPROFILE || process.env.HOME || ROOT;
        dir = path.join(home, 'Videos');
        if (!fs.existsSync(dir)) dir = home;
      }
      dir = path.resolve(dir);
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        return json(res, { error: '目录不存在: ' + dir }, 400);
      }
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files = [], dirs = [];
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) dirs.push({ name: e.name, path: full });
        else if (VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
          try {
            const st = fs.statSync(full);
            files.push({ name: e.name, path: full, size: st.size, mtime: st.mtimeMs });
          } catch (_) {}
        }
      }
      files.sort((a, b) => b.mtime - a.mtime);
      const parent = path.dirname(dir);
      return json(res, {
        dir, parent: parent !== dir ? parent : null,
        files, dirs: dirs.slice(0, 100),
      });
    }

    if (p === '/api/resolve-drag' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const size = Number(body.size) || 0;
      if (!name) return json(res, { path: null });
      const key = name.toLowerCase() + '|' + size;
      if (body.hintPath) {
        const hp = path.resolve(String(body.hintPath));
        try {
          const st = fs.statSync(hp);
          if (st.isFile() && path.basename(hp).toLowerCase() === name.toLowerCase() && (!size || st.size === size)) {
            dragCache.set(key, hp);
            return json(res, { path: hp });
          }
        } catch (_) {}
      }
      const cached = dragCache.get(key);
      if (cached && fs.existsSync(cached)) {
        try { if (!size || fs.statSync(cached).size === size) return json(res, { path: cached }); } catch (_) {}
      }
      const expand = (s) => String(s || '').replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
      const roots = [];
      if (body.dir) roots.push(expand(body.dir));
      if (Array.isArray(body.extraDirs)) roots.push(...body.extraDirs.map(expand));
      for (const sub of ['Videos', 'Desktop', 'Downloads', 'Documents']) roots.push(path.join(HOME, sub));
      roots.push(HOME);
      // 浏览器拖拽无法直接提供绝对路径，覆盖所有本地磁盘（含 G: 等非系统盘）
      roots.push(...getDriveRoots());
      const hintDirs = Array.isArray(body.hintDirs) ? body.hintDirs : [];
      const hit = await deepFindFileAsync(roots, name, size, { hintDirs });
      if (hit) dragCache.set(key, hit);
      return json(res, { path: hit });
    }

    if (p === '/api/upload' && req.method === 'POST') {
      const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'upload.mp4'));
      const rel = rawName.replace(/\\/g, '/').split('/')
        .filter((s) => s && s !== '.' && s !== '..')
        .map((s) => s.replace(/[:*?"<>|]/g, '_')).join('/');
      if (!rel) return json(res, { error: '无效文件名' }, 400);
      const batch = String(req.headers['x-batch'] || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '') || String(Date.now());
      const destDir = path.join(TEMP_ROOT, batch);
      const dest = path.join(destDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const expected = Number(req.headers['x-file-size']) || 0;
      let received = 0, aborted = false;
      const ws = fs.createWriteStream(dest);
      req.on('data', (c) => { received += c.length; });
      req.on('aborted', () => { aborted = true; ws.destroy(); try { fs.rmSync(dest, { force: true }); } catch (_) {} });
      req.pipe(ws);
      ws.on('finish', () => {
        if (aborted) return;
        if (expected && received !== expected) {
          try { fs.rmSync(dest, { force: true }); } catch (_) {}
          return json(res, { error: `上传不完整 (${received}/${expected})` }, 400);
        }
        json(res, { path: dest, size: received, name: path.basename(dest), temp: true });
      });
      ws.on('error', (e) => { try { if (!res.headersSent) json(res, { error: e.message }, 500); } catch (_) {} });
      return;
    }

    if (p === '/api/probe' && req.method === 'POST') {
      const body = await readBody(req);
      const paths = Array.isArray(body.paths) ? body.paths.slice(0, 200) : [];
      const result = await Promise.all(paths.map((x) => probeOne(String(x))));
      return json(res, { items: result });
    }

    if (p === '/api/preview' && req.method === 'POST') {
      const body = await readBody(req);
      const s = body.sample || { width: 1080, height: 1920 };
      const cfg = body.cfg || {};
      const audioOpts = {};
      let bgmTrack = null;
      if (cfg.bgmMode === 'manual') {
        bgmTrack = loadBgmLibrary().find((x) => x.id === cfg.bgmId) || null;
      } else if (cfg.bgmMode === 'auto') {
        bgmTrack = matchBgm(cfg, s.name || '', Number(s.duration) || 0);
      }
      if (bgmTrack) {
        audioOpts.bgmFile = path.join(BGM_DIR, bgmTrack.file);
        audioOpts.bgmGainDb = bgmTrack.gainDb || 0;
      }
      const built = buildArgs(cfg, '<输入文件>', '<输出文件>.mp4', s, audioOpts);
      const cmd = `${FFMPEG} ${built.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
      return json(res, { command: cmd, tw: built.tw, th: built.th, fillLabel: built.fillLabel, bgm: bgmTrack });
    }

    if (p === '/api/convert' && req.method === 'POST') {
      await runtimeReady;
      const body = await readBody(req);
      const items = (Array.isArray(body.items) ? body.items : [])
        .filter((x) => x && typeof x.path === 'string')
        .map((x) => ({ path: x.path, name: path.basename(x.path), status: 'pending', progress: 0 }));
      if (!items.length) return json(res, { error: '没有待转换的视频' }, 400);
      const job = {
        id: 'job_' + (++jobSeq),
        sessionId: body.sessionId || '',
        cfg: body.cfg || {},
        items, index: 0, status: 'queued', errors: [], createdAt: Date.now(),
      };
      logLine(`[${job.id}] 已加入队列：${items.length} 个视频 | 编码 ` +
        `${job.cfg.encoder === 'h264_nvenc' ? 'h264_nvenc(GPU)' : 'libx264(CPU)'} | 去BGM ${job.cfg.vocalOnly ? '是' : '否'}`);
      pushJob(job);
      return json(res, { jobId: job.id });
    }

    if (p === '/api/jobs' && req.method === 'GET') {
      const sid = url.searchParams.get('sessionId');
      const list = Array.from(jobs.values()).filter((j) => !sid || j.sessionId === sid);
      return json(res, { jobs: list.map(publicJob) });
    }

    if (p === '/api/clear-jobs' && req.method === 'POST') {
      const body = await readBody(req);
      for (const j of jobs.values()) {
        if (!body.sessionId || j.sessionId === body.sessionId) {
          if (j.child) j.child.kill();
          if (j.sepChild) j.sepChild.kill();
          if (j.videoChild) j.videoChild.kill();
          logLine(`[${j.id}] 清空任务记录`);
          jobs.delete(j.id);
        }
      }
      return json(res, { ok: true });
    }

    if (p === '/api/cancel' && req.method === 'POST') {
      const body = await readBody(req);
      const job = jobs.get(body.jobId);
      if (!job) return json(res, { error: '任务不存在' }, 404);
      if (job.child) job.child.kill();
      if (job.sepChild) job.sepChild.kill();
      if (job.videoChild) job.videoChild.kill();
      job.queueRemoved = true;
      const laneQueue = getLane(laneOf(job)).queue;
      const qi = laneQueue.indexOf(job);
      if (qi >= 0) laneQueue.splice(qi, 1);
      for (let i = job.index; i < job.items.length; i++) {
        if (job.items[i].status === 'pending') job.items[i].status = 'cancelled';
      }
      job.status = 'cancelled';
      logLine(`[${job.id}] 用户取消剩余任务（已终止 ffmpeg / 人声分离进程）`);
      return json(res, { ok: true });
    }

    if (p === '/api/remove-temp' && req.method === 'POST') {
      const body = await readBody(req);
      const f = path.resolve(String(body.path || ''));
      if (f.toLowerCase().startsWith(TEMP_ROOT.toLowerCase() + path.sep)) {
        try { fs.rmSync(f, { force: true }); } catch (_) {}
      }
      return json(res, { ok: true });
    }

    if (p === '/api/open-folder' && req.method === 'POST') {
      const body = await readBody(req);
      const f = String(body.path || '');
      if (!f || !fs.existsSync(f)) return json(res, { error: '文件不存在' }, 400);
      const dir = fs.statSync(f).isDirectory() ? f : path.dirname(f);
      if (process.platform === 'win32') {
        const explorer = process.env.SystemRoot
          ? path.join(process.env.SystemRoot, 'explorer.exe') : 'explorer.exe';
        const child = spawn(explorer, [dir], { detached: true, stdio: 'ignore', windowsHide: false });
        child.on('error', () => {
          try {
            spawn('cmd', ['/c', 'start', '', dir], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
          } catch (_) {}
        });
        child.unref();
      }
      return json(res, { ok: true });
    }

    // 静态文件
    let filePath = path.join(PUBLIC, p === '/' ? 'index.html' : p);
    filePath = path.resolve(filePath);
    if (!filePath.startsWith(PUBLIC)) return json(res, { error: 'Forbidden' }, 403);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    fs.createReadStream(filePath).pipe(res);
  } catch (e) {
    json(res, { error: e.message || String(e) }, 500);
  }
});

function publicJob(j) {
  return {
    id: j.id, kind: j.kind || 'convert', status: j.status, createdAt: j.createdAt, finishedAt: j.finishedAt,
    errors: j.errors, items: j.items.map((it) => ({
      name: it.name, path: it.path, status: it.status, progress: it.progress,
      stage: it.stage, sepProgress: it.sepProgress, videoProgress: it.videoProgress,
      parallel: it.parallel, encoder: it.encoder,
      output: it.output, size: it.size, outSize: it.outSize, saved: it.saved,
      error: it.error, target: it.target, probe: it.probe, command: it.command,
      bgm: it.bgm, beatSync: it.beatSync,
      alignInfo: it.alignInfo, splitOutputs: it.splitOutputs, aiMeta: it.aiMeta,
      transcriptInfo: it.transcriptInfo,
    })),
  };
}

function cleanupTemp() {
  const now = Date.now();
  if (fs.existsSync(TEMP_ROOT)) {
    for (const entry of fs.readdirSync(TEMP_ROOT, { withFileTypes: true })) {
      const full = path.join(TEMP_ROOT, entry.name);
      if (now - entry.mtimeMs > TEMP_TTL_MS) {
        try { fs.rmSync(full, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }
  if (fs.existsSync(THUMB_DIR)) {
    for (const entry of fs.readdirSync(THUMB_DIR, { withFileTypes: true })) {
      const full = path.join(THUMB_DIR, entry.name);
      if (now - entry.mtimeMs > 24 * 3600 * 1000) {
        try { fs.rmSync(full, { force: true }); } catch (_) {}
      }
    }
  }
  if (fs.existsSync(SEP_ROOT)) {
    for (const entry of fs.readdirSync(SEP_ROOT, { withFileTypes: true })) {
      const full = path.join(SEP_ROOT, entry.name);
      if (now - entry.mtimeMs > 24 * 3600 * 1000) {
        try { fs.rmSync(full, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }
}

const LOCAL_URL = `http://127.0.0.1:${PORT}`;
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`\n端口 ${PORT} 已被占用，VARC 可能已在运行，请直接打开 ${LOCAL_URL}`);
    if (process.platform === 'win32' && !process.env.NO_BROWSER) {
      try {
        spawn('cmd', ['/c', 'start', '', LOCAL_URL], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
      } catch (_) {}
    }
    process.exit(0);
  }
  console.error('服务启动失败:', e.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  cleanupTemp();
  setInterval(cleanupTemp, 5 * 60 * 1000).unref();
  runtimeReady = initRuntime();
  runtimeReady.then(() => {
    logLine(`视频比例转换工具已启动: ${LOCAL_URL}`);
    logLine(`ffmpeg: ${FFMPEG}`);
    logLine(`人声分离临时盘: ${SEP_ROOT}（分块 ${SEP_CHUNK_SEC}s，并发 ${SEP_CONCURRENCY}）`);
    logLine(`日志文件: ${LOG_FILE}`);
    if (process.platform === 'win32' && !process.env.NO_BROWSER) {
      spawn('cmd', ['/c', 'start', '', LOCAL_URL], { windowsHide: true, detached: true, stdio: 'ignore' })
        .unref();
    }
  });
});
