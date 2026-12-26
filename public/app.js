const $ = (id) => document.getElementById(id);
const VIDEO_EXT = new Set([
  'mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'flv', 'wmv', 'ts', 'mts', 'm2ts', 'mpg', 'mpeg', '3gp', 'ogv',
]);
const BATCH_ID = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const urlSid = new URLSearchParams(location.search).get('sid');
let SESSION_ID = urlSid || localStorage.getItem('vrc_session') || sessionStorage.getItem('vrc_session');
if (!SESSION_ID) {
  SESSION_ID = 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}
// 统一迁移到 localStorage，保证刷新/重开浏览器后仍能关联到正在运行的任务
localStorage.setItem('vrc_session', SESSION_ID);

const state = {
  cfg: {
    channel: 'general', channelFormatSync: true,
    ratio: '16:9', customRatio: '2.35:1',
    sizeMode: 'source', customW: 1920, customH: 1080,
    fill: 'black', color: '#1f2937', blur: 45, dim: -0.10,
    focusX: 0.5, focusY: 0.5,
    encoder: 'h264_nvenc', preset: 'medium', crf: 22, maxRate: 0,
    audioCopy: true, outDir: '', lossless: false, fast: false,
    autoAlign: true, fastMux: false,
    vocalOnly: false, bgmMode: 'none', bgmId: '', bgmVolume: -10,
    bgmBeatSync: true, avOffsetMs: 0,
  },
  channels: {},
  selected: [],
  checkedPaths: new Set(),
  visitedDirs: new Set(),
  curDir: '',
  currentJobId: null,
  jobs: [],
  collapsedJobs: new Set(),
  manualExpand: new Set(),
  bgmLibrary: [],
  bgmAuto: null,
};

// ---------- 本机设置持久化（localStorage，重启/重开浏览器不丢失） ----------
const CFG_KEY = 'vrc_cfg_v1';
const DIR_KEY = 'vrc_last_dir';
function loadSavedCfg() {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (!raw) return null;
    const c = JSON.parse(raw);
    return c && typeof c === 'object' ? c : null;
  } catch (_) { return null; }
}
function saveCfg(c) {
  try { localStorage.setItem(CFG_KEY, JSON.stringify(Object.assign({}, loadSavedCfg(), c))); } catch (_) {}
}
function applyCfg(c) {
  if (!c) return;
  state.cfg = Object.assign({}, state.cfg, c);
  const put = (id, val) => { const el = $(id); if (el && val !== undefined && val !== null) el.value = val; };
  const check = (id, val) => { const el = $(id); if (el) el.checked = !!val; };
  setActive('ratioGrid', 'data-ratio', state.cfg.ratio);
  setActive('sizeSeg', 'data-size', state.cfg.sizeMode);
  setActive('fillGrid', 'data-fill', state.cfg.fill);
  setActive('bgmModeSeg', 'data-bgm', state.cfg.bgmMode);
  put('channelSelect', state.cfg.channel || 'general');
  check('channelFormatSync', state.cfg.channelFormatSync !== false);
  put('customRatio', state.cfg.customRatio);
  put('customW', state.cfg.customW);
  put('customH', state.cfg.customH);
  put('fillColor', state.cfg.color);
  put('fillColorHex', state.cfg.color);
  put('blurRange', state.cfg.blur);
  put('dimRange', Math.round(Number(state.cfg.dim || 0) * 100));
  put('fxRange', Math.round(Number(state.cfg.focusX ?? 0.5) * 100));
  put('fyRange', Math.round(Number(state.cfg.focusY ?? 0.5) * 100));
  put('encoder', state.cfg.encoder);
  put('preset', state.cfg.preset);
  put('crfRange', state.cfg.crf);
  put('maxRate', state.cfg.maxRate);
  put('audioMode', state.cfg.audioCopy === false ? 'aac' : 'copy');
  put('outDir', state.cfg.outDir);
  put('avOffset', state.cfg.avOffsetMs || 0);
  updateAvOffsetText(state.cfg.avOffsetMs || 0);
  put('bgmVolume', state.cfg.bgmVolume ?? -10);
  check('bgmBeatSync', state.cfg.bgmBeatSync !== false);
  check('vocalOnly', state.cfg.vocalOnly);
  check('lossless', state.cfg.lossless);
  check('fastMode', state.cfg.fast);
  check('fastMux', state.cfg.fastMux);
}

async function api(url, body) {
  let target = url;
  let opt;
  if (body === undefined) {
    opt = { method: 'GET' };
    if (url === '/api/jobs') target = url + '?sessionId=' + encodeURIComponent(SESSION_ID);
  } else {
    opt = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ sessionId: SESSION_ID }, body)),
    };
  }
  const r = await fetch(target, opt);
  const d = await r.json();
  if (!r.ok || d.error) throw new Error(d.error || '请求失败');
  return d;
}

function fmtSize(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}
function fmtDur(s) {
  if (!s) return '—';
  const m = Math.floor(s / 60), sec = Math.round(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}
function fmtElapsed(ms) {
  if (!ms || ms < 0) return '0:00';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
function esc(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- 环境 ----------
async function checkEnv() {
  const badge = $('envBadge');
  try {
    const e = await api('/api/env');
    if (e.channels) state.channels = e.channels;
    if (e.ffmpegOk && e.ffprobeOk) {
      badge.className = 'env ok';
      badge.textContent = `FFmpeg 就绪 · 本地直连 · 曲库 ${e.bgmCount || 0} 首` +
        `${e.gpuEncode ? ' · GPU 编码' : ''}` +
        `${e.cuda ? ' · AI 分离 GPU' : (e.demucsOk ? ' · AI 人声分离可用' : '')}`;
      const saved = loadSavedCfg();
      const volMigrated = localStorage.getItem('vrc_bgmvol_migrated') === '1';
      if (!volMigrated && saved && saved.bgmVolume !== undefined && saved.bgmVolume <= -18) {
        applyCfg(Object.assign({}, state.cfg, saved, { bgmVolume: -10 }));
        saveCfg(state.cfg);
        updatePreview();
        localStorage.setItem('vrc_bgmvol_migrated', '1');
      }
      const gpuMigrated = localStorage.getItem('vrc_gpu_migrated') === '1';
      if (e.gpuEncode && !gpuMigrated) {
        applyCfg(Object.assign({}, state.cfg, saved || {}, { encoder: 'h264_nvenc' }));
        saveCfg(state.cfg);
        updatePreview();
        localStorage.setItem('vrc_gpu_migrated', '1');
      } else if (!e.gpuEncode && (!saved || saved.encoder === 'h264_nvenc')) {
        applyCfg(Object.assign({}, state.cfg, saved || {}, { encoder: 'libx264' }));
        saveCfg(state.cfg);
        updatePreview();
      }
    } else {
      badge.className = 'env bad';
      badge.textContent = '未检测到 FFmpeg，请检查安装';
    }
  } catch (err) {
    badge.className = 'env bad';
    badge.textContent = '服务连接失败';
  }
}

// ---------- 版本号与更新提示 ----------
async function checkVersion() {
  try {
    const v = await api('/api/version');
    $('versionBadge').textContent = 'v' + v.version;
    $('updateTitle').textContent = `VARC v${v.version} 更新提示（${v.build || '最新'}）`;
    $('updateNotes').innerHTML = (v.notes || []).map((n) => `<li>${esc(n)}</li>`).join('');
    if (v.releaseUrl) $('releaseLink').href = v.releaseUrl;
    const seen = localStorage.getItem('vrc_update_seen');
    if (seen !== v.version) {
      $('updateBanner').classList.remove('hidden');
      $('updateBtn').classList.add('has-new');
    }
  } catch (_) {}
}

// ---------- 最近完成输出（供后处理工具自动取用） ----------
function latestOutput() {
  const list = state.jobs || [];
  for (let i = list.length - 1; i >= 0; i--) {
    const j = list[i];
    for (const it of (j.items || []).slice().reverse()) {
      if (it.output && it.status === 'done') return it.output;
    }
  }
  return '';
}

// ---------- BGM 曲库 ----------
async function loadBgm(selectId) {
  try {
    const d = await api('/api/bgm');
    state.bgmLibrary = d.library || [];
    const sel = $('bgmSelect');
    const prev = selectId || sel.value || state.cfg.bgmId;
    sel.innerHTML = state.bgmLibrary.length
      ? state.bgmLibrary.map((x) => `<option value="${esc(x.id)}">[${esc(styleName(x.style))}${x.bpm ? ' ' + x.bpm + 'BPM' : ''}] ${esc(x.title)} · ${esc(x.license)}</option>`).join('')
      : '<option value="">曲库为空，请导入本地音乐</option>';
    if (prev && state.bgmLibrary.some((x) => x.id === prev)) sel.value = prev;
    else if (state.bgmLibrary.length) sel.value = state.bgmLibrary[0].id;
    state.cfg.bgmId = sel.value;
    updateBgmMeta();
  } catch (_) {}
}
function styleName(s) {
  return { cinematic: '电影感', emotional: '情感', chill: '舒缓', upbeat: '轻快', custom: '本地' }[s] || s || '通用';
}
function updateBgmMeta() {
  const t = state.bgmLibrary.find((x) => x.id === $('bgmSelect').value);
  if (!t) { $('bgmMeta').textContent = '暂无曲目'; $('bgmPlayer').removeAttribute('src'); return; }
  $('bgmMeta').textContent = `${styleName(t.style)} · ${t.creator || '未知作者'} · ${t.license}${t.duration ? ' · ' + fmtDur(t.duration) : ''}${t.source ? ' · ' + t.source : ''}`;
  $('bgmPlayer').src = '/api/bgm/file/' + encodeURIComponent(t.id);
}
async function updateAutoBgm() {
  const first = state.selected.find((x) => x.width && x.height) || state.selected[0];
  if (!first) { $('bgmAutoHint').textContent = '选择视频后显示匹配曲目'; state.bgmAuto = null; return; }
  try {
    const c = readCfg();
    const q = `/api/bgm?name=${encodeURIComponent(first.name || '')}` +
      `&duration=${encodeURIComponent(first.duration || 0)}` +
      `&channel=${encodeURIComponent(c.channel || 'general')}` +
      `&beatSync=${c.bgmBeatSync ? '1' : '0'}`;
    const r = await fetch(q).then((x) => x.json());
    state.bgmAuto = r.auto || null;
    const ch = r.channel || {};
    const t = state.bgmAuto;
    $('bgmAutoHint').innerHTML = t
      ? `推荐：[${esc(styleName(t.style))}${t.bpm ? ' · ' + t.bpm + ' BPM' : ''}] ${esc(t.title)}（${esc(t.license)}）` +
        `<br><span class="note">渠道：${esc(ch.name || '通用')}${ch.hint ? ' · ' + esc(ch.hint) : ''}` +
        `${c.bgmBeatSync ? ' · 自动卡点对齐镜头切换' : ''}</span>`
      : '暂无匹配曲目';
  } catch (_) { $('bgmAutoHint').textContent = '匹配失败'; }
}

// ---------- 目录浏览 ----------
async function loadDir(dir) {
  try {
    const d = await api('/api/list-dir', { dir: dir || state.curDir });
    state.curDir = d.dir;
    state.visitedDirs.add(d.dir);
    try { localStorage.setItem(DIR_KEY, d.dir); } catch (_) {}
    $('dirInput').value = d.dir;
    const box = $('dirBrowser');
    if (!d.files.length && !d.dirs.length) {
      box.innerHTML = '<div class="empty">该目录下没有视频文件</div>';
      return;
    }
    let html = '';
    if (d.parent) html += `<div class="dir-item" data-dir="${esc(d.parent)}"><span class="icon">📁</span><span>.. 上一级</span></div>`;
    for (const x of d.dirs) {
      html += `<div class="dir-item" data-dir="${esc(x.path)}"><span class="icon">📁</span><span>${esc(x.name)}</span></div>`;
    }
    for (const f of d.files) {
      const checked = state.checkedPaths.has(f.path) ? 'checked' : '';
      html += `<label class="file-item ${checked ? 'checked' : ''}" data-path="${esc(f.path)}">
        <input type="checkbox" ${checked}>
        <span>${esc(f.name)}</span>
        <span class="meta">${fmtSize(f.size)}</span>
      </label>`;
    }
    box.innerHTML = html;
  } catch (err) {
    $('dirBrowser').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

function addSelected(items) {
  let added = 0;
  let jumpDir = '';
  for (const it of items) {
    if (!state.selected.some((x) => x.path === it.path)) {
      state.selected.push(it);
      added++;
    }
    state.checkedPaths.add(it.path);
    // 只有真实原文件路径才切换浏览目录，临时副本不跳转
    if (!jumpDir && !it.temp && it.path) {
      const dir = it.path.replace(/[\\/]+$/, '').split(/[\\/]/).slice(0, -1).join('\\');
      if (dir) jumpDir = dir;
    }
  }
  renderSelected();
  if (added) refreshMeta();
  updatePreview();
  if (jumpDir && jumpDir.toLowerCase() !== (state.curDir || '').toLowerCase()) {
    loadDir(jumpDir);
  }
}

function refreshMeta() {
  const paths = state.selected.filter((x) => !x.probed).map((x) => x.path);
  if (!paths.length) return;
  api('/api/probe', { paths }).then((d) => {
    for (const p of d.items) {
      const target = state.selected.find((x) => x.path === p.path);
      if (target) {
        target.probed = true;
        Object.assign(target, p);
      }
    }
    renderSelected();
    updatePreview();
  }).catch(() => {});
}

function renderSelected() {
  const box = $('selectedList');
  $('selectedCount').textContent = `已选 ${state.selected.length} 个`;
  $('startBtn').disabled = !state.selected.length;
  if (!state.selected.length) {
    box.innerHTML = '<div class="empty">勾选上方文件，或粘贴文件路径加入队列</div>';
    return;
  }
  box.innerHTML = state.selected.map((x, i) => {
    const meta = x.error ? `<span style="color:var(--err)">${esc(x.error)}</span>`
      : `${x.width ? x.width + '×' + x.height : '探测中…'} · ${fmtDur(x.duration)} · ${fmtSize(x.size)}`;
    return `<div class="sel-item">
      <span class="name" title="${esc(x.path)}">${esc(x.name)}</span>
      ${x.temp ? '<span class="note" style="white-space:nowrap;color:var(--warn)">临时副本</span>' : ''}
      <span class="meta">${meta}</span>
      ${x.temp ? `<button class="link-btn relink-btn" data-relink="${i}" title="指定原文件路径">指定原路径</button>` : ''}
      <button class="del" data-idx="${i}" title="移除">×</button>
      <div class="sel-path" title="${esc(x.path)}">${esc(x.path)}</div>
    </div>`;
  }).join('');
}

// ---------- 参数联动 ----------
function readCfg() {
  const c = Object.assign({}, state.cfg);
  c.customRatio = $('customRatio').value.trim() || '16:9';
  c.customW = Number($('customW').value) || 1920;
  c.customH = Number($('customH').value) || 1080;
  c.color = $('fillColorHex').value.trim() || '#1f2937';
  c.blur = Number($('blurRange').value);
  c.dim = Number($('dimRange').value) / 100;
  c.focusX = Number($('fxRange').value) / 100;
  c.focusY = Number($('fyRange').value) / 100;
  c.encoder = $('encoder').value;
  c.preset = $('preset').value;
  c.crf = Number($('crfRange').value);
  c.maxRate = Number($('maxRate').value) || 0;
  c.audioCopy = $('audioMode').value === 'copy';
  c.lossless = $('lossless').checked;
  c.fast = $('fastMode').checked;
  c.autoAlign = true; // 底层固定按源 PTS 播放时钟自动对齐，不再提供易混淆的开关
  c.fastMux = $('fastMux').checked;
  c.outDir = $('outDir').value.trim();
  c.vocalOnly = $('vocalOnly').checked;
  c.bgmMode = state.cfg.bgmMode;
  c.bgmId = $('bgmSelect').value;
  c.bgmVolume = Number($('bgmVolume').value);
  c.channel = $('channelSelect').value;
  c.channelFormatSync = $('channelFormatSync').checked;
  c.bgmBeatSync = $('bgmBeatSync').checked;
  c.avOffsetMs = Number($('avOffset').value) || 0;
  return c;
}

function updateAvOffsetText(ms) {
  const el = $('avOffsetVal');
  if (!el) return;
  if (!ms) el.textContent = '0 ms（已自动对齐）';
  else el.textContent = `${ms > 0 ? '+' : ''}${ms} ms（声音${ms > 0 ? '延后' : '提前'}）`;
  const hint = $('avOffsetHint');
  if (hint) hint.textContent = ms ? `当前手动偏移 ${ms > 0 ? '+' : ''}${ms} ms` : '默认 0，无需改动';
}

function crfText(v) {
  if (v <= 18) return '高画质 / 体积较大';
  if (v <= 23) return '均衡（推荐）';
  if (v <= 27) return '省体积';
  return '极限压缩';
}

function setActive(container, attr, val) {
  for (const b of $(container).querySelectorAll('[' + attr + ']')) {
    b.classList.toggle('active', b.getAttribute(attr) === val);
  }
}

function updatePreview() {
  const c = readCfg();
  saveCfg(c);
  const ratioLabel = c.ratio === 'custom' ? (c.customRatio || '16:9') : c.ratio;
  const logo = $('logoRatio');
  logo.textContent = ratioLabel;
  const ratioNum = parseRatio(ratioLabel) || 16 / 9;
  logo.classList.toggle('portrait', ratioNum < 0.95);
  logo.classList.toggle('square', ratioNum >= 0.95 && ratioNum <= 1.05);
  logo.classList.toggle('wide', ratioNum > 2.05);
  $('customRatioRow').classList.toggle('hidden', c.ratio !== 'custom');
  $('customSizeRow').classList.toggle('hidden', c.sizeMode !== 'custom');
  $('optColor').classList.toggle('hidden', c.fill !== 'color');
  $('optBlur').classList.toggle('hidden', c.fill !== 'blur');
  $('optCrop').classList.toggle('hidden', c.fill !== 'crop');
  $('blurVal').textContent = c.blur;
  $('dimVal').textContent = c.dim.toFixed(2);
  $('fxVal').textContent = Math.round(c.focusX * 100) + '%';
  $('fyVal').textContent = Math.round(c.focusY * 100) + '%';
  $('crfVal').textContent = c.lossless ? '原画质 / 无损（不压缩）' : `${c.crf} · ${crfText(c.crf)}`;
  $('crfRange').disabled = c.lossless;
  $('maxRate').disabled = c.lossless;
  $('preset').disabled = c.encoder === 'h264_nvenc';
  $('bgmOpts').classList.toggle('hidden', c.bgmMode === 'none');
  $('bgmAutoBox').classList.toggle('hidden', c.bgmMode !== 'auto');
  $('bgmManualBox').classList.toggle('hidden', c.bgmMode !== 'manual');
  $('bgmBeatRow').classList.toggle('hidden', c.bgmMode === 'none');
  $('bgmVolVal').textContent = `${c.bgmVolume} dB`;
  updateAvOffsetText(c.avOffsetMs);
  const chInfo = state.channels[c.channel] || {};
  $('channelHint').textContent = chInfo.hint || '按视频内容与时长自动匹配';
  if (c.bgmMode !== 'none') updateAutoBgm();

  const first = state.selected.find((x) => x.width && x.height);
  if (first) {
    const ratio = parseRatio(c.ratio === 'custom' ? c.customRatio : c.ratio) || 16 / 9;
    let tw, th;
    const shortOf = (short) => {
      if (ratio >= 1) { th = even(short); tw = even(short * ratio); }
      else { tw = even(short); th = even(short / ratio); }
    };
    if (c.sizeMode === 'custom') { tw = even(c.customW); th = even(c.customH); }
    else if (c.sizeMode === 'source') shortOf(Math.min(first.width, first.height));
    else if (/^short\d+$/.test(c.sizeMode)) shortOf(Number(c.sizeMode.slice(5)));
    else {
      const p = first.width * first.height;
      th = even(Math.sqrt(p / ratio)); tw = even(th * ratio);
      const th2 = even(tw / ratio);
      if (Math.abs(th2 / tw - 1 / ratio) < Math.abs(th / tw - 1 / ratio)) th = th2;
    }
    $('targetSizeHint').textContent = `目标尺寸 ${tw}×${th}`;
    if (!$('cmdPreview').dataset.hasJob) {
      api('/api/preview', { cfg: c, sample: { width: first.width, height: first.height, name: first.name, duration: first.duration } })
        .then((d) => { $('cmdPreview').textContent = d.command; }).catch(() => {});
    }
  } else {
    $('targetSizeHint').textContent = '目标尺寸 —';
    $('cmdPreview').textContent = '选择视频后显示';
  }
}
function even(n) { return Math.max(2, Math.round(n / 2) * 2); }
function parseRatio(s) {
  const m = String(s || '').trim().match(/^(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)$/);
  if (m && Number(m[2]) > 0) return Number(m[1]) / Number(m[2]);
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// ---------- 任务 ----------
let pollTimer = null;
async function startConvert() {
  const cfg = readCfg();
  if (!state.selected.length) return;
  const btn = $('startBtn');
  btn.disabled = true; btn.textContent = '已提交，处理中…';
  try {
    const r = await api('/api/convert', {
      cfg, items: state.selected.map((x) => ({ path: x.path })),
    });
    state.currentJobId = r.jobId;
    $('cmdPreview').dataset.hasJob = '1';
    startPolling();
  } catch (e) {
    alert('提交失败: ' + e.message);
    btn.disabled = false; btn.textContent = '开始转换';
  }
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(refreshJobs, 500);
  refreshJobs();
}
async function refreshJobs() {
  try {
    const d = await api('/api/jobs');
    state.jobs = d.jobs;
    renderJobs(d.jobs);
    const anyActive = d.jobs.some((j) => j.status === 'running' || j.status === 'queued');
    if (!anyActive && pollTimer) {
      clearInterval(pollTimer); pollTimer = null;
      const btn = $('startBtn');
      btn.disabled = !state.selected.length; btn.textContent = '开始转换';
    }
  } catch (_) {}
}

function renderJobs(jobs) {
  const box = $('jobsList');
  if (!jobs.length) {
    $('jobsHint').textContent = '尚无任务';
    box.innerHTML = '<div class="empty">开始转换后，这里显示实时进度与「源文件 vs 输出」体积对比</div>';
    return;
  }
  $('jobsHint').textContent = `${jobs.length} 个任务`;
  const itemPct = (it) => {
    if (it.status === 'done') return 100;
    if (it.status === 'error' || it.status === 'cancelled') return null;
    if (it.parallel && it.status === 'running') {
      if (it.stage && it.stage.includes('封装')) return Math.max(90, Math.min(99, Number(it.progress) || 90));
      return Math.max(0, Math.min(99, Math.max(Number(it.sepProgress) || 0, Number(it.videoProgress) || 0)));
    }
    if (it.stage && it.stage.includes('分离')) return Math.max(0, Math.min(99, Number(it.sepProgress) || 0));
    return Math.max(0, Math.min(99, Number(it.progress) || 0));
  };
  const jobPct = (j) => {
    const list = j.items || [];
    if (!list.length) return 0;
    const sum = list.reduce((a, it) => {
      if (it.status === 'done' || it.status === 'error' || it.status === 'cancelled') return a + 100;
      return a + (itemPct(it) || 0);
    }, 0);
    return Math.min(100, Math.round(sum / list.length));
  };
  const displayJobs = jobs.slice().reverse();
  const isTerminal = (s) => ['done', 'done_with_errors', 'cancelled'].includes(s);
  // 任务多时自动折叠较旧的已结束任务，保持最新任务展开；用户手动展开/收起优先
  displayJobs.forEach((j, idx) => {
    if (!isTerminal(j.status)) state.collapsedJobs.delete(j.id);
    else if (idx >= 2 && !state.manualExpand.has(j.id)) state.collapsedJobs.add(j.id);
  });
  $('foldAllJobs').textContent = state.jobs.length > 0 && state.jobs.every((j) => state.collapsedJobs.has(j.id))
    ? '全部展开' : '全部收起';
  box.innerHTML = displayJobs.map((j) => {
    const kindLabel = { align: '一键对齐音频', split: '平分切割', 'ai-meta': '封面与标题', transcript: '文案提取' }[j.kind] || '比例转换';
    const isTool = j.kind && j.kind !== 'convert';
    const statusText = kindLabel + ' · ' +
      ({ queued: '排队中', running: '运行中', done: '已完成', done_with_errors: '完成（有错误）', cancelled: '已取消' }[j.status] || j.status);
    const canCancel = j.status === 'running' || j.status === 'queued';
    const totalPct = jobPct(j);
    const items = j.items.map((it) => {
      const pct = itemPct(it);
      const isSep = it.status === 'running' && it.stage && it.stage.includes('分离') && !it.parallel;
      const isParallel = it.status === 'running' && it.parallel && it.stage && it.stage.includes('并行');
      const isMux = !isTool && it.status === 'running' && it.stage && it.stage.includes('封装');
      const encTag = it.encoder ? ` · ${it.encoder}` : '';
      const stageTitle = isParallel
        ? `AI 分离 + 画幅编码（并行${encTag}）`
        : isMux
          ? '混流封装（视频流直接复制）'
          : isSep
            ? 'AI 人声分离（阶段 1 / 2）'
            : (it.status === 'running'
              ? (isTool ? (it.stage || kindLabel) : `画幅转换与编码（阶段 2 / 2${encTag}）`)
              : (it.status === 'done' ? `已完成${encTag}`
                : (['pending', 'queued'].includes(it.status) ? '排队等待中' : '')));
      const runningLabel = isParallel
        ? `分离 ${it.sepProgress || 0}% · 编码 ${it.videoProgress || 0}%`
        : isSep
          ? `${it.stage} ${pct}%`
          : `${it.progress || 0}%`;
      const badge = { pending: '等待中', queued: '等待中', running: runningLabel, done: '完成', error: '失败', cancelled: '已取消' }[it.status] || it.status;
      let sizeLine = '';
      if (it.status === 'done') {
        const saved = it.saved;
        sizeLine = `<span class="res-size">${fmtSize(it.size)} → <b>${fmtSize(it.outSize)}</b>` +
          (saved !== undefined && saved !== null
            ? `<span class="saved ${saved < 0 ? 'bigger' : ''}">${saved >= 0 ? '减小 ' : '增大 '}${Math.abs(saved)}%</span>` : '') + '</span>';
      } else if (it.size) sizeLine = `<span class="res-size">${fmtSize(it.size)}</span>`;
      let detail = '';
      if (it.status === 'error') {
        detail = `<div class="res-detail" style="color:var(--err)">${esc(it.error)}</div>`;
      } else if (it.status === 'done') {
        let extra = '';
        if (it.alignInfo) {
          const a = it.alignInfo;
          extra += `<div class="res-detail">音画检测：固定偏移 ${a.detectedOffsetMs > 0 ? '+' : ''}${a.detectedOffsetMs || 0}ms` +
            ` · 渐进漂移 ${a.detectedDriftMsPerHour > 0 ? '+' : ''}${a.detectedDriftMsPerHour || 0}ms/小时` +
            ` · 置信度 ${Math.round((a.confidence || 0) * 100)}%（有效锚点 ${a.usable || 0}）` +
            ` · 已应用校正 ${a.appliedDelayMs || 0}ms / tempo ${(a.tempo || 1).toFixed(6)}</div>`;
        }
        if (it.splitOutputs && it.splitOutputs.length) {
          extra += `<div class="res-detail">平分结果：${it.splitOutputs.length} 份，位于 <code>${esc(it.output)}</code></div>`;
        }
        if (it.aiMeta) {
          const m = it.aiMeta;
          extra += `<div class="res-detail">标题：<b>${esc(m.title)}</b>${m.source && m.source !== 'local' ? ` · 来源 ${esc(m.source)}` : ''}` +
            `${m.textProvider ? ` · 文本通道 ${esc(m.textProvider)}` : ''}</div>` +
            `<div class="res-detail">封面：<code>${esc(m.coverFile)}</code>${m.coverSource ? ` · ${esc(m.coverSource)}` : ''}${m.apiError ? `（${esc(m.apiError)}）` : ''}</div>` +
            (m.transcriptFile
              ? `<div class="res-detail">文案依据：${m.transcriptChars} 字（${esc(m.transcriptSource)}）· <code>${esc(m.transcriptFile)}</code></div>`
              : '') +
            `<div class="res-actions"><a class="res-cover" href="/api/thumbnail?path=${encodeURIComponent(m.coverFile)}" target="_blank"><img src="/api/thumbnail?path=${encodeURIComponent(m.coverFile)}" alt="封面" onerror="this.parentElement.classList.add('no-cover')"></a></div>`;
        }
        if (it.transcriptInfo) {
          const t = it.transcriptInfo;
          extra += `<div class="res-detail">识别来源：${esc(t.source)} · ${t.chars} 字 / ${t.segments || 0} 段` +
            `${t.removeBgm ? ' · 已去 BGM 留人声' : ' · 未去 BGM'}</div>` +
            (t.txtFile ? `<div class="res-detail">TXT 文案：<code>${esc(t.txtFile)}</code></div>` : '') +
            (t.srtFile ? `<div class="res-detail">SRT 字幕：<code>${esc(t.srtFile)}</code></div>` : '');
        }
        const hasFileOutput = /\.(mp4|mov|mkv|avi|webm|m4v|flv|wmv|ts)$/i.test(it.output || '');
        const toolBtns = hasFileOutput
          ? `<button type="button" class="res-btn" data-tool="align" data-tool-path="${esc(it.output)}">一键对齐音频</button>` +
            `<button type="button" class="res-btn" data-tool="split" data-tool-path="${esc(it.output)}">平分切割</button>` +
            `<button type="button" class="res-btn" data-tool="ai" data-tool-path="${esc(it.output)}">封面与标题</button>` +
            `<button type="button" class="res-btn" data-tool="transcript" data-tool-path="${esc(it.output)}">提取文案/字幕</button>`
          : '';
        detail = `<div class="res-detail">源：<code>${esc(it.path)}</code></div>` +
          `<div class="res-detail">输出：<code>${esc(it.output)}</code></div>` +
          (it.bgm ? `<div class="res-detail">BGM：${esc(it.bgm)}${it.beatSync ? ` · 卡点对齐 ${it.beatSync.srcBpm}→${it.beatSync.bpm} BPM（${it.beatSync.cuts} 个切点）` : ''}</div>` : '') +
          extra +
          `<div class="res-actions">` +
          `<button type="button" class="res-btn primary" data-open="${esc(it.output)}">打开所在文件夹</button>` +
          `<button type="button" class="res-btn" data-copy="${esc(it.output)}">复制路径</button>` +
          toolBtns +
          `</div>`;
      }
      const isDone = it.status === 'done';
      const thumbUrl = isDone && it.output ? `/api/thumbnail?path=${encodeURIComponent(it.output)}` : '';
      const coverHtml = thumbUrl
        ? `<a class="res-cover" href="${thumbUrl}" target="_blank" title="点击查看视频封面"><img src="${thumbUrl}" alt="视频封面" loading="lazy" onerror="this.parentElement.classList.add('no-cover')"></a>`
        : '';
      const progressBox = pct !== null ? `<div class="progress-box ${isSep || isParallel ? 'sep' : ''} ${isDone ? 'finished' : ''}">
        <div class="progress-head">
          <span class="progress-stage">${stageTitle}</span>
          <span class="progress-pct">${pct}<small>%</small></span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
        ${isParallel ? '<div class="progress-note">人声分离与纯视频编码并行运行，完成后直接复制视频流做快速混流封装；主进度取两条分支的较大值。</div>'
          : isSep ? '<div class="progress-note">AI 人声分离采用流式分块（单 GPU worker，按块实时上报进度），内存占用与视频长度无关；分离完成后自动进入画幅转换。</div>' : ''}
      </div>` : '';
      return `<div class="result-item ${coverHtml ? 'has-cover' : ''}">
        ${coverHtml}
        <div class="res-content">
          <div class="res-top">
            <span class="res-name" title="${esc(it.path)}">${esc(it.name)}</span>
            <span class="res-badge ${it.status}">${badge}</span>
            ${it.target ? `<span class="note">${it.target}</span>` : ''}
            ${it.probe && it.probe.duration ? `<span class="note">视频时长 ${fmtDur(it.probe.duration)}</span>` : ''}
            ${sizeLine}
          </div>
          ${progressBox}
          ${detail}
        </div>
      </div>`;
    }).join('');
    const elapsed = j.createdAt
      ? (j.finishedAt ? j.finishedAt - j.createdAt : Date.now() - j.createdAt)
      : 0;
    const altClass = (jobs.indexOf(j) % 2 === 1) ? ' alt' : '';
    const collapsed = state.collapsedJobs.has(j.id);
    return `<div class="job-card${altClass} st-${esc(j.status)}${collapsed ? ' collapsed' : ''}">
      <div class="job-head">
        <button type="button" class="fold-btn" data-fold="${esc(j.id)}" title="${collapsed ? '展开任务' : '收起任务'}">${collapsed ? '▸' : '▾'}</button>
        <b>任务 ${esc(j.id)}</b>
        <span class="job-status ${j.status}">${statusText}</span>
        <span class="note">${j.items.length} 个视频</span>
        <span class="job-time">总耗时：<b>${fmtElapsed(elapsed)}</b></span>
        ${canCancel ? `<button class="cancel-btn" data-cancel="${esc(j.id)}">取消剩余</button>` : ''}
      </div>
      <div class="job-progress ${['done', 'done_with_errors', 'cancelled'].includes(j.status) ? 'finished' : ''}" title="任务总进度 ${totalPct}%">
        <div class="job-progress-fill" style="width:${totalPct}%"></div>
        <span class="job-progress-text">${totalPct}%</span>
      </div>
      ${items}
    </div>`;
  }).join('');
}

// ---------- 拖拽识别 ----------
async function collectDropFiles(dt) {
  const items = Array.from(dt.items || []);
  const entries = items
    .filter((i) => i.kind === 'file' && i.webkitGetAsEntry)
    .map((i) => i.webkitGetAsEntry())
    .filter(Boolean);
  if (!entries.length) {
    return Array.from(dt.files || []).map((f) => ({ file: f, rel: f.name }));
  }
  const out = [];
  for (const e of entries) await walkEntry(e, '', out);
  return out;
}

function walkEntry(entry, prefix, out) {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file((f) => { out.push({ file: f, rel: prefix + f.name }); resolve(); }, () => resolve());
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () => reader.readEntries(async (list) => {
        if (!list.length) return resolve();
        for (const e of list) await walkEntry(e, prefix + entry.name + '/', out);
        readBatch();
      }, () => resolve());
      readBatch();
    } else resolve();
  });
}

function uploadFile(file, rel) {
  return fetch('/api/upload', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'X-File-Name': encodeURIComponent(rel),
      'X-File-Size': String(file.size),
      'X-Batch': BATCH_ID,
    },
    body: file,
  }).then(async (r) => {
    const d = await r.json();
    if (!r.ok || d.error) throw new Error(d.error || '上传失败');
    return d;
  });
}

function setDropStatus(text, busy) {
  const el = $('dropStatus');
  el.textContent = text;
  el.className = 'drop-status' + (busy ? ' busy' : '');
  el.classList.remove('hidden');
  clearTimeout(setDropStatus._t);
  setDropStatus._t = setTimeout(() => el.classList.add('hidden'), 7000);
}

async function handleDrop(dt, rawTexts) {
  // 部分浏览器会在拖拽数据中附带 file:/// 绝对路径，直接提取可零成本定位原文件
  const uriMap = new Map();
  for (const text of rawTexts || []) {
    for (const u of String(text || '').match(/file:\/\/\/[^\r\n]+/gi) || []) {
      try {
        const p = decodeURIComponent(u.replace(/^file:\/\/\//i, '')).replace(/\//g, '\\');
        const name = p.split('\\').pop();
        if (name) uriMap.set(name.toLowerCase(), p);
      } catch (_) {}
    }
  }
  const collected = await collectDropFiles(dt);
  const videos = collected.filter(({ file }) =>
    VIDEO_EXT.has((file.name.split('.').pop() || '').toLowerCase()));
  if (!videos.length) {
    setDropStatus('未识别到视频文件（支持 mp4 / mov / mkv / avi / webm 等）', true);
    return;
  }
  setDropStatus(`正在本机磁盘定位 ${videos.length} 个视频的原路径…`, true);
  let direct = 0, uploaded = 0, failed = 0;
  for (const { file, rel } of videos) {
    try {
      const r = await api('/api/resolve-drag', {
        name: file.name, size: file.size, dir: state.curDir,
        extraDirs: Array.from(state.visitedDirs),
        hintPath: uriMap.get(file.name.toLowerCase()) || '',
        hintDirs: rel.split('/').slice(0, -1).filter(Boolean),
      });
      if (r.path) {
        addSelected([{ path: r.path, name: file.name, size: file.size }]);
        direct++;
      } else {
        const up = await uploadFile(file, rel);
        addSelected([{ path: up.path, name: up.name, size: up.size, temp: true }]);
        uploaded++;
      }
    } catch (e) { failed++; }
  }
  const parts = [];
  if (direct) parts.push(`${direct} 个直接引用原文件`);
  if (uploaded) parts.push(`${uploaded} 个载入临时副本`);
  if (failed) parts.push(`${failed} 个失败`);
  setDropStatus(
    `已识别 ${videos.length} 个视频：${parts.join('，')}` +
    (uploaded ? '；未定位到原路径的临时副本将输出到「视频\\比例转换输出」，可在右侧指定输出目录或点击「指定原路径」' : ''),
    failed > 0
  );
}

function bindDragDrop() {
  let depth = 0;
  const hasFiles = (dt) => dt && Array.from(dt.types || []).includes('Files');
  const show = (on) => {
    $('dropOverlay').classList.toggle('hidden', !on);
    $('dropZone').classList.toggle('dragover', on);
  };
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault(); depth++; show(true);
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; show(true);
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault(); depth = Math.max(0, depth - 1);
    if (depth === 0) show(false);
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e.dataTransfer)) return;
    e.preventDefault(); depth = 0; show(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length) {
      const rawTexts = [
        e.dataTransfer.getData('text/uri-list'),
        e.dataTransfer.getData('text/plain'),
      ];
      handleDrop(e.dataTransfer, rawTexts);
    }
  });
}

// ---------- 后处理工具 ----------
// 三组独立配置：文本 / 生图 / 生视频，每组各自管理 Base URL + API Key + Model
const AI_GROUP_IDS = {
  text: ['aiTextBaseUrl', 'aiTextApiKey', 'aiTextModel'],
  image: ['aiImageBaseUrl', 'aiImageApiKey', 'aiImageModel'],
  video: ['aiVideoBaseUrl', 'aiVideoApiKey', 'aiVideoModel'],
};
const AI_TEXT_PRESETS = {
  agnes: { baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-2.0-flash' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b' },
  zhipu: { baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4.7-flash' },
  modelscope: { baseUrl: 'https://api-inference.modelscope.cn/v1', model: 'Qwen/Qwen3.5-27B' },
  free: { baseUrl: '', model: '' },
};
const AI_IMAGE_PRESETS = {
  agnes: { baseUrl: 'https://apihub.agnes-ai.com/v1', model: 'agnes-image-2.1-flash' },
  clear: { baseUrl: '', model: '' },
};
function applyAiPreset(group, name) {
  const p = (group === 'text' ? AI_TEXT_PRESETS : AI_IMAGE_PRESETS)[name];
  if (!p) return;
  const [urlId, keyId, modelId] = AI_GROUP_IDS[group];
  $(urlId).value = p.baseUrl;
  $(modelId).value = p.model;
  if (!p.baseUrl) $(keyId).value = '';
  document.querySelectorAll(`.ai-preset[data-group="${group}"]`).forEach((b) =>
    b.classList.toggle('active', b.dataset.preset === name));
  if (!p.baseUrl) {
    const body = { [group]: { baseUrl: '', model: '', clearKey: true } };
    api('/api/ai-config', body).catch(() => {});
  }
}
function readAiCfgFromUi() {
  const out = {};
  for (const [g, ids] of Object.entries(AI_GROUP_IDS)) {
    out[g] = {
      baseUrl: $(ids[0]).value.trim(),
      apiKey: $(ids[1]).value.trim(),
      model: $(ids[2]).value.trim(),
    };
  }
  return out;
}
async function loadAiConfig() {
  try {
    const c = await api('/api/ai-config');
    for (const [g, ids] of Object.entries(AI_GROUP_IDS)) {
      const item = c[g] || {};
      $(ids[0]).value = item.baseUrl || '';
      $(ids[1]).value = '';
      $(ids[2]).value = item.model || '';
      if (item.hasKey) $(ids[1]).placeholder = 'API Key 已保存在本机（留空保持不变）';
      else $(ids[1]).placeholder = `${g} 组 API Key（仅保存在本机 ~/.varc/ai-config.json）`;
    }
    const t = c.text || {};
    document.querySelectorAll('.ai-preset[data-group="text"]').forEach((b) => {
      const p = AI_TEXT_PRESETS[b.dataset.preset];
      b.classList.toggle('active', !!p && p.baseUrl === (t.baseUrl || ''));
    });
    const im = c.image || {};
    document.querySelectorAll('.ai-preset[data-group="image"]').forEach((b) => {
      const p = AI_IMAGE_PRESETS[b.dataset.preset];
      b.classList.toggle('active', !!p && p.baseUrl === (im.baseUrl || ''));
    });
  } catch (_) {}
}
function runTool(kind, presetPath) {
  const map = { align: '/api/align-audio', split: '/api/split-equal', ai: '/api/ai-meta', transcript: '/api/transcript' };
  const inputId = { align: 'alignPath', split: 'splitPath', ai: 'aiMetaPath', transcript: 'transcriptPath' };
  const path = presetPath || $(inputId[kind]).value.trim() || latestOutput();
  if (!path) {
    alert('请先选择视频，或完成一次转换以自动获取最近输出');
    return;
  }
  $(inputId[kind]).value = path;
  const body = { path };
  const c = readCfg();
  if (kind === 'split') {
    body.parts = Number($('splitParts').value) || 4;
    body.mode = $('splitMode').value;
    body.encoder = c.encoder; body.fast = c.fast; body.crf = c.crf;
  } else if (kind === 'ai') {
    body.channel = c.channel;
    body.ai = readAiCfgFromUi();
  } else if (kind === 'transcript') {
    body.removeBgm = $('transcriptRemoveBgm').checked;
    body.format = $('transcriptFormat').value;
  }
  api(map[kind], body).then(() => {
    setDropStatus('已独立启动，可与转换或其他工具同时运行；在「转换进度与结果」查看实时进度', true);
    startPolling();
  }).catch((e) => alert('提交失败：' + e.message));
}

// ---------- 事件绑定 ----------
function bindEvents() {
  $('updateBtn').onclick = () => {
    const b = $('updateBanner');
    b.classList.toggle('hidden');
    if (!b.classList.contains('hidden')) $('updateBtn').classList.remove('has-new');
  };
  $('dismissUpdate').onclick = () => {
    $('updateBanner').classList.add('hidden');
    $('updateBtn').classList.remove('has-new');
    try { const v = $('versionBadge').textContent.replace(/^v/, ''); localStorage.setItem('vrc_update_seen', v); } catch (_) {}
  };
  $('alignAudioBtn').onclick = () => runTool('align');
  $('splitBtn').onclick = () => runTool('split');
  $('aiMetaBtn').onclick = () => runTool('ai');
  $('transcriptBtn').onclick = () => runTool('transcript');
  $('pickAlignRecent').onclick = () => { $('alignPath').value = latestOutput(); };
  $('pickSplitRecent').onclick = () => { $('splitPath').value = latestOutput(); };
  $('pickAiRecent').onclick = () => { $('aiMetaPath').value = latestOutput(); };
  $('pickTranscriptRecent').onclick = () => { $('transcriptPath').value = latestOutput(); };
  $('saveAiCfg').onclick = () => {
    api('/api/ai-config', readAiCfgFromUi()).then(() => {
      for (const ids of Object.values(AI_GROUP_IDS)) {
        $(ids[1]).value = '';
        $(ids[1]).placeholder = 'API Key 已保存在本机（留空保持不变）';
      }
      setDropStatus('三组 AI 接口配置已保存到本机（文本 / 生图 / 生视频各自独立）', false);
    }).catch((e) => alert('保存失败：' + e.message));
  };
  document.querySelectorAll('.ai-preset').forEach((b) => {
    b.onclick = () => applyAiPreset(b.dataset.group, b.dataset.preset);
  });
  $('foldAllJobs').onclick = () => {
    const allCollapsed = state.jobs.length > 0 && state.jobs.every((j) => state.collapsedJobs.has(j.id));
    if (allCollapsed) {
      state.collapsedJobs.clear();
      state.jobs.forEach((j) => state.manualExpand.add(j.id));
      $('foldAllJobs').textContent = '全部收起';
    } else {
      state.jobs.forEach((j) => state.collapsedJobs.add(j.id));
      state.manualExpand.clear();
      $('foldAllJobs').textContent = '全部展开';
    }
    renderJobs(state.jobs);
  };
  $('goDir').onclick = () => loadDir($('dirInput').value.trim());
  $('dirInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadDir($('dirInput').value.trim()); });
  $('upDir').onclick = () => {
    const parent = state.curDir ? require$parent(state.curDir) : '';
    if (parent) loadDir(parent);
  };
  function require$parent(p) {
    const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
    if (parts.length <= 1) return null;
    const drive = /^[A-Za-z]:$/.test(parts[0]) ? parts.shift() + '\\' : (parts.shift() || '');
    return drive + parts.join('\\');
  }

  $('dirBrowser').addEventListener('click', (e) => {
    const dir = e.target.closest('.dir-item');
    if (dir) loadDir(dir.dataset.dir);
  });
  $('dirBrowser').addEventListener('change', (e) => {
    const cb = e.target;
    if (cb.type !== 'checkbox') return;
    const label = cb.closest('.file-item');
    const p = label.dataset.path;
    label.classList.toggle('checked', cb.checked);
    if (cb.checked) {
      state.checkedPaths.add(p);
      addSelected([{ path: p, name: p.split(/[\\/]/).pop(), size: 0 }]);
    } else {
      state.checkedPaths.delete(p);
      state.selected = state.selected.filter((x) => x.path !== p);
      renderSelected(); updatePreview();
    }
  });

  document.querySelectorAll('.quick-dirs .chip').forEach((b) => {
    b.onclick = () => {
      const map = { HOME: '%USERPROFILE%', DESKTOP: '%USERPROFILE%\\Desktop', VIDEOS: '%USERPROFILE%\\Videos', DOWNLOADS: '%USERPROFILE%\\Downloads' };
      loadDir(map[b.dataset.dir]);
    };
  });

  $('addPaths').onclick = () => {
    const lines = $('pathPaste').value.split(/\r?\n/).map((s) => s.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
    if (!lines.length) return;
    addSelected(lines.map((p) => ({ path: p, name: p.split(/[\\/]/).pop(), size: 0 })));
    $('pathPaste').value = '';
  };

  $('selectedList').addEventListener('click', async (e) => {
    const relink = e.target.closest('.relink-btn');
    if (relink) {
      const idx = Number(relink.dataset.relink);
      const it = state.selected[idx];
      if (!it) return;
      const input = prompt('请输入该视频在磁盘上的完整路径（将替换临时副本）：', it.path);
      if (!input) return;
      const p = input.trim().replace(/^"+|"+$/g, '');
      try {
        const d = await api('/api/probe', { paths: [p] });
        const info = d.items[0];
        if (info.error) throw new Error(info.error);
        const oldTemp = it.temp ? it.path : null;
        Object.assign(it, {
          path: p, name: info.name, size: info.size, width: info.width, height: info.height,
          duration: info.duration, probed: true, error: null, temp: false,
        });
        if (oldTemp) api('/api/remove-temp', { path: oldTemp }).catch(() => {});
        renderSelected(); updatePreview();
        const dir = p.replace(/[\\/]+$/, '').split(/[\\/]/).slice(0, -1).join('\\');
        if (dir && dir.toLowerCase() !== (state.curDir || '').toLowerCase()) loadDir(dir);
        setDropStatus('已关联原文件路径：' + p, false);
      } catch (err) {
        alert('无法读取该路径：' + err.message);
      }
      return;
    }
    const del = e.target.closest('.del');
    if (!del) return;
    const idx = Number(del.dataset.idx);
    const removed = state.selected.splice(idx, 1)[0];
    if (removed) state.checkedPaths.delete(removed.path);
    renderSelected(); updatePreview();
    const lab = document.querySelector(`.file-item[data-path="${CSS.escape(removed ? removed.path : '')}"]`);
    if (lab) { lab.classList.remove('checked'); const cb = lab.querySelector('input'); if (cb) cb.checked = false; }
  });
  $('clearSelected').onclick = () => {
    state.selected = []; state.checkedPaths.clear();
    document.querySelectorAll('.file-item').forEach((l) => { l.classList.remove('checked'); const c = l.querySelector('input'); if (c) c.checked = false; });
    renderSelected(); updatePreview();
  };

  $('ratioGrid').addEventListener('click', (e) => {
    const b = e.target.closest('.ratio-btn'); if (!b) return;
    state.cfg.ratio = b.dataset.ratio;
    setActive('ratioGrid', 'data-ratio', state.cfg.ratio);
    updatePreview();
  });
  $('sizeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn'); if (!b) return;
    state.cfg.sizeMode = b.dataset.size;
    setActive('sizeSeg', 'data-size', state.cfg.sizeMode);
    updatePreview();
  });
  $('fillGrid').addEventListener('click', (e) => {
    const b = e.target.closest('.fill-btn'); if (!b) return;
    state.cfg.fill = b.dataset.fill;
    setActive('fillGrid', 'data-fill', state.cfg.fill);
    updatePreview();
  });

  $('fillColor').oninput = (e) => { $('fillColorHex').value = e.target.value; updatePreview(); };
  $('fillColorHex').oninput = (e) => {
    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value.trim())) $('fillColor').value = e.target.value.trim();
    updatePreview();
  };
  document.querySelectorAll('.color-row .chip').forEach((b) => {
    b.onclick = () => { $('fillColor').value = b.dataset.color; $('fillColorHex').value = b.dataset.color; updatePreview(); };
  });
  ['blurRange', 'dimRange', 'fxRange', 'fyRange', 'crfRange', 'customRatio', 'customW', 'customH', 'encoder', 'preset', 'maxRate', 'audioMode', 'outDir', 'bgmVolume', 'avOffset', 'vocalOnly', 'lossless', 'fastMode', 'fastMux', 'channelFormatSync', 'bgmBeatSync']
    .forEach((id) => { $(id).addEventListener('input', updatePreview); $(id).addEventListener('change', updatePreview); });
  $('channelSelect').addEventListener('change', () => {
    const ch = state.channels[$('channelSelect').value];
    if (ch && $('channelFormatSync').checked) {
      if (ch.ratio) { state.cfg.ratio = ch.ratio; setActive('ratioGrid', 'data-ratio', ch.ratio); }
      if (ch.sizeMode) { state.cfg.sizeMode = ch.sizeMode; setActive('sizeSeg', 'data-size', ch.sizeMode); }
      if (ch.volume !== undefined && state.cfg.bgmMode !== 'none') {
        state.cfg.bgmVolume = ch.volume;
        $('bgmVolume').value = ch.volume;
      }
    }
    updatePreview();
  });
  $('bgmModeSeg').addEventListener('click', (e) => {
    const b = e.target.closest('.seg-btn'); if (!b) return;
    state.cfg.bgmMode = b.dataset.bgm;
    setActive('bgmModeSeg', 'data-bgm', state.cfg.bgmMode);
    updatePreview();
  });
  $('bgmSelect').addEventListener('change', () => { updateBgmMeta(); updatePreview(); });
  $('importBgmBtn').onclick = () => $('bgmFileInput').click();
  $('bgmFileInput').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;
    let lastId = '';
    for (const f of files) {
      try {
        const up = await uploadFile(f, f.name);
        const r = await api('/api/bgm/import', { path: up.path });
        lastId = r.track.id;
      } catch (err) { alert('导入音乐失败：' + f.name + ' - ' + err.message); }
    }
    e.target.value = '';
    await loadBgm(lastId);
    if (lastId) { state.cfg.bgmMode = 'manual'; setActive('bgmModeSeg', 'data-bgm', 'manual'); }
    updatePreview();
  });
  $('pickOutDir').onclick = () => { $('outDir').value = ''; updatePreview(); };
  $('startBtn').onclick = startConvert;

  $('clearJobs').onclick = () => {
    api('/api/clear-jobs', {}).then(() => {
      state.currentJobId = null;
      renderJobs([]);
    });
  };

  $('jobsList').addEventListener('click', (e) => {
    const fold = e.target.closest('[data-fold]');
    if (fold) {
      const id = fold.dataset.fold;
      if (state.collapsedJobs.has(id)) {
        state.collapsedJobs.delete(id);
        state.manualExpand.add(id);
      } else {
        state.collapsedJobs.add(id);
        state.manualExpand.delete(id);
      }
      renderJobs(state.jobs);
      return;
    }
    const tool = e.target.closest('[data-tool]');
    if (tool) { runTool(tool.dataset.tool, tool.dataset.toolPath); return; }
    const cancel = e.target.closest('[data-cancel]');
    if (cancel) { api('/api/cancel', { jobId: cancel.dataset.cancel }).then(refreshJobs); return; }
    const open = e.target.closest('[data-open]');
    if (open) {
      api('/api/open-folder', { path: open.dataset.open })
        .catch((err) => alert('打开文件夹失败：' + err.message));
      return;
    }
    const copy = e.target.closest('[data-copy]');
    if (copy) {
      const text = copy.dataset.copy;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => setDropStatus('已复制输出路径', false))
          .catch(() => prompt('复制路径：', text));
      } else prompt('复制路径：', text);
    }
  });
}

const savedCfg = loadSavedCfg();
applyCfg(savedCfg);
bindEvents();
bindDragDrop();
checkEnv();
checkVersion();
loadAiConfig();
loadBgm(savedCfg && savedCfg.bgmId);
let lastDir = '';
try { lastDir = localStorage.getItem(DIR_KEY) || ''; } catch (_) {}
loadDir(lastDir);
renderSelected();
updatePreview();
refreshJobs().then(() => {
  // 刷新/重开页面后自动恢复正在进行的任务轮询
  api('/api/jobs').then((d) => {
    if (d.jobs.some((j) => j.status === 'running' || j.status === 'queued')) startPolling();
  }).catch(() => {});
});
