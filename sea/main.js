/**
 * VARC 单文件可执行入口（Node.js Single Executable Application）
 * 此段由构建脚本与 server.js 内联合并为 build/sea-entry.js。
 * 启动时将内置的 public/ 与 bgm/ 资源解压到用户目录，随后直接执行内联的 server.js。
 */
{
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const sea = require('node:sea');

  const manifest = JSON.parse(Buffer.from(sea.getRawAsset('manifest.json')).toString('utf8'));
  const base = process.env.VARC_DATA_DIR || path.join(os.homedir(), '.varc', 'app-' + manifest.version);
  const marker = path.join(base, '.version');

  try {
    if (!fs.existsSync(marker) || fs.readFileSync(marker, 'utf8') !== manifest.version) {
      fs.rmSync(base, { recursive: true, force: true });
      fs.mkdirSync(base, { recursive: true });
      for (const rel of manifest.assets) {
        const dest = path.join(base, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, Buffer.from(sea.getRawAsset('assets/' + rel)));
      }
      fs.writeFileSync(marker, manifest.version, 'utf8');
    }
  } catch (e) {
    console.error('资源初始化失败:', e.message);
    process.exit(1);
  }

  process.env.VARC_ROOT = base;
}
