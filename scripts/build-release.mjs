/**
 * VARC 三平台发布包构建脚本
 * 使用 Node.js SEA 生成单文件可执行程序，并附带对应平台 FFmpeg / ffprobe。
 * 用法：npm install --no-save postject && node scripts/build-release.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUILD = path.join(ROOT, 'build');
const RELEASE = path.join(ROOT, 'release');
const CACHE = path.join(BUILD, 'cache');
const NODE_VER = process.env.VARC_NODE_VER || 'v22.23.4';
const FFMPEG_TAG = 'b6.1.1';
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const TARGETS = {
  'win-x64': {
    nodeUrl: `https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-win-x64.zip`,
    inner: `node-${NODE_VER}-win-x64/node.exe`,
    exe: 'VARC.exe', plat: 'win32', start: 'start.bat',
  },
  'darwin-arm64': {
    nodeUrl: `https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-darwin-arm64.tar.gz`,
    inner: `node-${NODE_VER}-darwin-arm64/bin/node`,
    exe: 'VARC', plat: 'darwin', start: 'start.command',
  },
  'darwin-x64': {
    nodeUrl: `https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-darwin-x64.tar.gz`,
    inner: `node-${NODE_VER}-darwin-x64/bin/node`,
    exe: 'VARC', plat: 'darwin', start: 'start.command',
  },
  'linux-x64': {
    nodeUrl: `https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-x64.tar.gz`,
    inner: `node-${NODE_VER}-linux-x64/bin/node`,
    exe: 'VARC', plat: 'linux', start: 'start.sh',
  },
};

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败，退出码 ${r.status}`);
}
function download(url, dest) {
  if (fs.existsSync(dest) && fs.statSync(dest).size > 10000) return;
  ensureDir(path.dirname(dest));
  console.log(`[下载] ${url}`);
  run('curl', ['-fL', '--retry', '3', '--max-time', '600', '-o', dest, url]);
}
function unzip(src, dest) {
  ensureDir(dest);
  run('python', ['-c',
    'import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])',
    src, dest]);
}
function untargz(src, dest) {
  ensureDir(dest);
  run('python', ['-c',
    'import sys,tarfile; tarfile.open(sys.argv[1],"r:gz").extractall(sys.argv[2])',
    src, dest]);
}
function walk(dir, relBase = '', exts = null) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = relBase ? `${relBase}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(full, rel, exts));
    else if (!exts || exts.includes(path.extname(e.name))) out.push(rel);
  }
  return out;
}
function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}
function stripPeSignature(file) {
  run('python', ['-c', `
import struct, sys
p = sys.argv[1]
b = bytearray(open(p, 'rb').read())
if b[:2] != b'MZ': raise SystemExit('not PE')
pe = struct.unpack_from('<I', b, 0x3c)[0]
if b[pe:pe+4] != bytes([80, 69, 0, 0]): raise SystemExit('bad PE signature')
opt = pe + 24
magic = struct.unpack_from('<H', b, opt)[0]
dd = opt + (112 if magic == 0x20b else 96)
off = dd + 4 * 8
rva, size = struct.unpack_from('<II', b, off)
if size:
    struct.pack_into('<II', b, off, 0, 0)
    open(p, 'wb').write(bytes(b[:rva]))
    print('已移除 Windows 签名:', size)
`, file]);
}
function makeZip(srcDir, zipPath) {
  run('python', ['-c', `
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for root, _, files in os.walk(src):
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.relpath(p, src))
`, srcDir, zipPath]);
}
function makeTarGz(srcDir, tarPath) {
  run('python', ['-c', `
import os, sys, tarfile
src, out = sys.argv[1], sys.argv[2]
with tarfile.open(out, 'w:gz') as t:
    t.add(src, arcname=os.path.basename(src))
`, srcDir, tarPath]);
}

// 1. 收集内置资源，生成 SEA blob
ensureDir(BUILD);
ensureDir(RELEASE);
ensureDir(CACHE);

const assets = [
  ...walk(path.join(ROOT, 'public'), 'public'),
  ...walk(path.join(ROOT, 'bgm'), 'bgm'),
  ...walk(path.join(ROOT, 'scripts'), 'scripts', ['.py']),
];
const hash = crypto.createHash('sha256');
for (const rel of assets) {
  hash.update(rel);
  hash.update(String(fs.statSync(path.join(ROOT, rel.replace(/\//g, path.sep))).size));
}
for (const src of ['server.js', 'sea/main.js']) {
  hash.update(src);
  hash.update(fs.readFileSync(path.join(ROOT, src.replace(/\//g, path.sep))));
}
const VERSION = '1.0.0-' + hash.digest('hex').slice(0, 8);
const manifest = { version: VERSION, assets };
fs.writeFileSync(path.join(BUILD, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

const seaAssets = { 'manifest.json': path.join(BUILD, 'manifest.json') };
for (const rel of assets) seaAssets['assets/' + rel] = path.join(ROOT, rel.replace(/\//g, path.sep));
const seaEntry = path.join(BUILD, 'sea-entry.js');
fs.writeFileSync(seaEntry,
  fs.readFileSync(path.join(ROOT, 'sea', 'main.js'), 'utf8') + '\n' +
  fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'), 'utf8');

const seaConfig = {
  main: 'build/sea-entry.js',
  output: path.join(BUILD, 'sea-prep.blob'),
  assets: seaAssets,
  disableExperimentalSEAWarning: true,
};
fs.writeFileSync(path.join(BUILD, 'sea-config.json'), JSON.stringify(seaConfig, null, 2), 'utf8');

console.log(`[SEA] 生成资源 blob（${assets.length} 个文件）...`);
run(process.execPath, ['--experimental-sea-config', path.join(BUILD, 'sea-config.json')], { cwd: ROOT });
const blob = path.join(BUILD, 'sea-prep.blob');

const postjectCli = path.join(ROOT, 'node_modules', 'postject', 'dist', 'cli.js');
if (!fs.existsSync(postjectCli)) {
  throw new Error('缺少 postject，请先执行：npm install --no-save postject');
}

const checksums = [];

for (const [key, t] of Object.entries(TARGETS)) {
  console.log(`\n===== 构建 ${key} =====`);
  const nodeCache = path.join(CACHE, 'node', key);
  const arc = path.join(CACHE, 'node', key + (t.nodeUrl.endsWith('.zip') ? '.zip' : '.tar.gz'));
  download(t.nodeUrl, arc);
  const nodeExe = path.join(nodeCache, t.inner.replace(/\//g, path.sep));
  if (!fs.existsSync(nodeExe)) {
    if (arc.endsWith('.zip')) unzip(arc, nodeCache);
    else untargz(arc, nodeCache);
  }
  if (!fs.existsSync(nodeExe)) throw new Error('未找到 Node 二进制: ' + nodeExe);

  const outDir = path.join(RELEASE, `VARC-${VERSION}-${key}`);
  ensureDir(path.join(outDir, 'bin'));
  const binOut = path.join(outDir, t.exe);
  fs.copyFileSync(nodeExe, binOut);
  fs.chmodSync(binOut, t.plat === 'win32' ? 0o666 : 0o755);

  if (t.plat === 'win32') stripPeSignature(binOut);
  const injectArgs = [postjectCli, binOut, 'NODE_SEA_BLOB', blob,
    '--sentinel-fuse', FUSE];
  if (t.plat === 'darwin') injectArgs.push('--macho-segment-name', 'NODE_SEA');
  run(process.execPath, injectArgs);
  if (t.plat !== 'win32') fs.chmodSync(binOut, 0o755);

  // 下载对应平台 ffmpeg / ffprobe
  const ffCache = path.join(CACHE, 'ffmpeg', key);
  ensureDir(ffCache);
  const ffKey = key === 'win-x64' ? 'win32-x64' : key;
  for (const name of ['ffmpeg', 'ffprobe']) {
    const asset = `${name}-${ffKey}.gz`;
    const gz = path.join(CACHE, 'ffmpeg', asset);
    download(`https://github.com/eugeneware/ffmpeg-static/releases/download/${FFMPEG_TAG}/${asset}`, gz);
    const dest = path.join(ffCache, name + (t.plat === 'win32' ? '.exe' : ''));
    if (!fs.existsSync(dest) || fs.statSync(dest).size < 10000) {
      run('python', ['-c', `
import gzip, shutil, sys
with gzip.open(sys.argv[1], 'rb') as src, open(sys.argv[2], 'wb') as dst:
    shutil.copyfileobj(src, dst)
`, gz, dest]);
    }
    fs.copyFileSync(dest, path.join(outDir, 'bin', path.basename(dest)));
    if (t.plat !== 'win32') fs.chmodSync(path.join(outDir, 'bin', path.basename(dest)), 0o755);
  }

  const startContent = t.plat === 'win32'
    ? '@echo off\r\nchcp 65001 >nul\r\ncd /d "%~dp0"\r\n"%~dp0VARC.exe"\r\npause\r\n'
    : t.plat === 'darwin'
      ? '#!/bin/bash\ncd "$(dirname "$0")"\nchmod +x VARC ./bin/ffmpeg ./bin/ffprobe\n./VARC\n'
      : '#!/bin/bash\ncd "$(dirname "$0")"\nchmod +x VARC ./bin/ffmpeg ./bin/ffprobe\n./VARC\n';
  const startPath = path.join(outDir, t.start);
  fs.writeFileSync(startPath, startContent, t.plat === 'win32' ? 'ascii' : 'utf8');
  if (t.plat !== 'win32') fs.chmodSync(startPath, 0o755);

  fs.copyFileSync(path.join(ROOT, 'README.md'), path.join(outDir, 'README.md'));

  const archive = path.join(RELEASE, `VARC-${VERSION}-${key}` + (t.plat === 'linux' ? '.tar.gz' : '.zip'));
  if (t.plat === 'linux') makeTarGz(outDir, archive);
  else makeZip(outDir, archive);
  checksums.push(`${sha256File(archive)}  ${path.basename(archive)}`);
  console.log(`[完成] ${path.basename(archive)} (${(fs.statSync(archive).size / 1048576).toFixed(1)} MB)`);
}

fs.writeFileSync(path.join(RELEASE, 'checksums.txt'), checksums.join('\n') + '\n', 'utf8');
console.log(`\n全部完成，版本 ${VERSION}，产物位于 ${RELEASE}`);
