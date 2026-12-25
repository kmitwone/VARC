# VARC · 本地轻量视频比例转换工具

> **VARC = Video Aspect Ratio Converter**  
> 直连本机 FFmpeg 的本地 Web 工具，专门解决「9:16 ↔ 16:9、1:1、4:5 等画幅比例转换」这一件事。不经过剪映 / CapCut 再导出，避免文件被二次封装成臃肿大文件；所有处理在本机完成，视频不上传云端。

---

## 一、项目是干什么的

最初调研过 [kmitwone/openmotion](https://github.com/kmitwone/openmotion)：它是 AI Agent + HTML/CSS/JS 的全栈视频工作室（Apache-2.0，依赖 Node 26 / Chromium / Puppeteer / FFmpeg），自动重构图（automatic reframing）仍在路线图中，并不适合「纯画幅转换 + 精确控制体积」这个单一需求。

因此 VARC 选择更直接的路径：**Node.js 本地服务 + 浏览器界面 + 本机 FFmpeg 直转**。

- 只做比例转换与轻量音频处理，不引入视频工程、时间线与云端渲染。
- 用 CRF 恒定质量而非盲目高码率，默认 `-crf 22` + `-preset medium`，通常比剪映/CapCut 导出小很多。
- 默认音频流直接复制（`-c:a copy`），不因重编码而增大体积或损失音质。
- 支持黑边、纯色、模糊背景、裁剪铺满、拉伸；9:16 → 16:9 两侧默认留黑，也可一键换模糊/纯色填充。
- 可选「原画质不压缩（无损）」「去 BGM 只保留人声」「自动/手动无版权 BGM 配乐」。

### 功能一览

| 类别 | 功能 |
| --- | --- |
| 导入 | 直接拖入视频/文件夹自动识别原路径、浏览本地目录、粘贴多行完整路径、批量队列 |
| 画幅 | 16:9 / 9:16 / 1:1 / 4:5 / 4:3 / 21:9 / 自定义比例；自动保持原像素量、短边 720/1080/2160、自定义宽高 |
| 填充 | 黑边、纯色（选色）、模糊填充（强度/压暗）、裁剪铺满（水平/垂直焦点）、拉伸 |
| 画质 | x264 / NVENC、CRF 16–32、最大码率限制、**原画质不压缩（无损 CRF 0 / QP 0）** |
| 音频 | 音频流复制、AAC 128k 重编码、**AI 去 BGM 只保留人声（Demucs）** |
| BGM | 内置 12 首 CC0 无版权曲目、按文件名与时长自动匹配、手动选曲试听、音量默认 -18 dB、循环播放与首尾淡入淡出、可导入本地音乐 |
| 体验 | 左上角比例徽标随目标画幅动态变化、任务总耗时实时计时、源视频时长、体积对比与节省百分比、打开所在文件夹/复制路径、设置本机持久化 |
| 平台 | Windows / macOS / Linux 单文件可执行版本 + 独立发布包（自带 ffmpeg / ffprobe） |

---

## 二、更新了什么

### 2026-12-25（当前版本）

1. **基础能力**
   - 建立 FFmpeg 本地直转服务与中文 Web 界面，端口固定 `127.0.0.1:9527`。
   - 实现比例/尺寸/填充/CRF/码率/音频复制、实时进度、体积对比、命令预览。
2. **拖拽与路径识别**
   - 支持直接拖动视频或整个文件夹到「选择视频」区域。
   - 实现全盘（C–Z）按「文件名 + 大小 + 目录线索」异步定位原路径，并支持从 `file:///` 提取绝对路径，避免 G 盘文件被误认成 C 盘缓存。
   - 未命中原路径时上传临时副本，默认输出到「视频\比例转换输出」，并提供「指定原路径」重新关联。
3. **稳定性与交互修复**
   - 会话隔离，避免测试/历史任务混入；新增「清空记录」。
   - 修复「打开所在文件夹」无反应（去掉 `windowsHide`、错误提示与「复制路径」）。
   - 第 3 步结果面板居中；「浏览本地目录」随导入路径自动跳转到源文件所在目录；左上角比例徽标随目标画幅动态变化（含自定义比例）。
   - **转换设置本机持久化**（`localStorage`），重启或重开浏览器自动恢复，无需每次重设。
4. **音频与画质扩展**
   - 新增「原画质不压缩（无损）」：x264 `-crf 0` / NVENC `-qp 0`，自动禁用 CRF 与码率上限，输出文件名标注「原画质无损」。
   - 新增「去背景音乐 BGM，只保留人声」：基于 Demucs 的两轨人声分离，再与视频合成。
   - 新增 CC0 无版权 BGM 曲库（12 首本地 MP3），支持自动匹配、手动选择试听、音量调节、循环与淡入淡出、导入本地音频。
   - 新增任务「总耗时」实时计时与每条结果的源视频时长。
5. **分发**
   - 创建 GitHub 仓库 `kmitwone/VARC` 并推送源码。
   - 提供 Windows / macOS / Linux 三平台单文件可执行程序与带 FFmpeg 的发布包。

### 2026-12-25 补充（进度显示与稳定性）

1. **醒目进度条**：每个视频显示大号百分比 + 高对比动态条纹进度条，区分「AI 人声分离」与「画幅转换与编码」阶段；任务卡片顶部另显示任务总进度条与总耗时。
2. **人声分离真实进度**：解析 Demucs 输出的百分比并实时上报，不再长期停留在 `0%`；失败时过滤进度条噪声，给出可读错误与完整日志文件路径。
3. **刷新恢复**：会话 ID 统一保存在 `localStorage`，刷新或重开浏览器后自动恢复正在运行的任务并继续轮询；也支持通过 `?sid=<会话ID>` 手动恢复。
4. **取消更彻底**：点击「取消剩余」或「清空记录」时会同时终止正在运行的 Demucs 子进程；取消后状态明确显示为「已取消」，不再误报成失败。
5. **结果按钮化**：完成后的「打开所在文件夹」「复制路径」改为清晰的按钮样式。
6. **默认 GPU 加速**：启动时自动检测 `h264_nvenc`（N 卡）与 CUDA 版 PyTorch，可用时默认走 GPU 编码与 GPU 人声分离，避免 CPU 占满卡顿；无 N 卡自动回退 CPU。启动横幅与右上角状态徽标会显示当前是 GPU 还是 CPU。
7. **本地服务实时日志**：命令行窗口实时输出任务入队、分离百分比、转换百分比、输出路径、总耗时与错误；同时写入日志文件 `%USERPROFILE%\.varc\varc.log`，便于事后查看。

---

## 三、怎么部署

### 方式 A：直接运行可执行文件（推荐给普通用户）

从 `release/` 或 GitHub Releases 下载对应系统的发布包，解压后：

- **Windows**：双击 `start.bat`（或直接运行 `VARC.exe`），浏览器自动打开 `http://127.0.0.1:9527`。
- **macOS**：双击 `start.command`（首次可能需在「系统设置 → 隐私与安全性」允许运行，或执行 `chmod +x start.command VARC` 后运行）。
- **Linux**：终端执行 `chmod +x start.sh && ./start.sh`。

发布包内已附带 `bin/ffmpeg` 与 `bin/ffprobe`，无需另行安装 FFmpeg。

> 单文件可执行程序采用 Node.js SEA 技术，首次启动会把内置界面与 BGM 资源解压到 `~/.varc/app-<版本>/`，后续直接复用。

### 方式 B：源码运行

需要 **Node.js ≥ 22**（含 `node --experimental-sea-config` 与 `node:sea`）。

```bash
# 1. 进入项目目录
cd VARC

# 2. 启动服务（Windows 可直接双击 start.bat）
node server.js

# 3. 浏览器打开
# http://127.0.0.1:9527
```

源码运行需要本机 FFmpeg / ffprobe：

| 系统 | 安装方式 |
| --- | --- |
| Windows | 安装 [gyan.dev FFmpeg](https://www.gyan.dev/ffmpeg/builds/) 或把 `ffmpeg.exe` / `ffprobe.exe` 放到项目 `bin/` 目录 |
| macOS | `brew install ffmpeg` |
| Linux | `sudo apt install ffmpeg` 或 `sudo yum install ffmpeg` |

若使用「去 BGM 只保留人声」，还需 Python 3.10+ 与 Demucs：

```bash
python -m pip install demucs torch numpy scipy soundfile
```

### 环境变量

| 变量 | 说明 |
| --- | --- |
| `PORT` | 服务端口，默认 `9527` |
| `VRC_OUT_DIR` | 拖入临时副本且未指定输出目录时的兜底目录，默认 `%USERPROFILE%\Videos\比例转换输出` |
| `FFMPEG_PATH` / `FFPROBE_PATH` | 手动指定 ffmpeg / ffprobe 可执行文件路径 |
| `VARC_ROOT` | 指定界面与 BGM 资源根目录（打包程序内部使用） |
| `VARC_DATA_DIR` | 指定打包程序解压资源的目标目录，默认 `~/.varc/app-<版本>` |
| `NO_BROWSER=1` | 启动时不自动打开浏览器 |

---

## 四、怎么使用

1. **导入视频**
   - 直接把视频文件或整个文件夹拖到「选择视频」区域；或浏览本地目录勾选；或粘贴完整文件路径（每行一个）。
   - 拖入后「浏览本地目录」会自动跳转到该视频所在目录；若识别为临时副本，可点「指定原路径」关联真实源文件。
2. **设置画幅**
   - 选目标比例（如 16:9），再选输出尺寸（自动保持原像素量 / 短边 720/1080/2160 / 自定义）。
   - 选填充方式：黑边（无裁切）、纯色、模糊填充、裁剪铺满（可调焦点保人脸）、拉伸。
   - 所有设置会自动保存在本机，下次打开直接沿用。
3. **画质与体积**
   - 默认 CRF 22 均衡，追求更小可加大 CRF 或设最大码率。
   - 勾选「原画质不压缩（无损）」时关闭 CRF/码率上限，编码不再有损压缩，但文件会明显变大。
4. **音频处理（可选）**
   - 勾选「去掉背景音乐 BGM，只保留人声」进行 AI 人声分离（较耗时）。
   - BGM 可选「不使用 / 自动匹配 / 手动选择」：
     - 自动匹配按文件名关键词（情感、电影感、轻快、舒缓）与时长选曲；
     - 手动选择可试听并查看授权信息；
     - 音量默认 `-18 dB`，自动循环并首尾淡入淡出，不盖过人声；
     - 可点「导入本地音乐」加入自己从 YouTube 音乐库等渠道下载的免费音频。
5. **输出**
   - 输出目录留空 = 与源文件同目录（临时副本则输出到「视频\比例转换输出」）。
   - 点「开始转换」，第 3 步显示实时进度、**总耗时**、源视频时长、体积对比、「打开所在文件夹」与「复制路径」。

> 可展开「查看将执行的 FFmpeg 命令」核对实际参数。

---

## 五、怎么打包三平台可执行文件

项目内置 `scripts/build-release.mjs`，使用 **Node.js SEA（Single Executable Application）** 生成单文件可执行程序，并为每个平台附带对应 FFmpeg / ffprobe 与启动脚本。

```bash
npm install --no-save postject
node scripts/build-release.mjs
```

产物位于 `release/`：

```text
release/
├── VARC-<版本>-win-x64/          VARC.exe + bin\ffmpeg.exe + bin\ffprobe.exe + start.bat
├── VARC-<版本>-darwin-arm64/     VARC + bin/ffmpeg + bin/ffprobe + start.command
├── VARC-<版本>-darwin-x64/       VARC + bin/ffmpeg + bin/ffprobe + start.command
├── VARC-<版本>-linux-x64/        VARC + bin/ffmpeg + bin/ffprobe + start.sh
├── *.zip / *.tar.gz              对应平台的压缩包
└── checksums.txt                 SHA256 校验值
```

> 在 Windows 上即可交叉生成 macOS / Linux 的 ELF 与 Mach-O 可执行文件；macOS / Linux 上首次运行前需赋予可执行权限（发布包启动脚本会自动处理）。FFmpeg 二进制来自 [eugeneware/ffmpeg-static](https://github.com/eugeneware/ffmpeg-static) 的 GPL 构建，再分发请遵守相应许可。

---

## 六、目录结构

```text
VARC/
├── server.js              # 本地 HTTP 服务、FFprobe 探测、FFmpeg 命令构造、任务队列、路径恢复、BGM/人声分离
├── public/
│   ├── index.html         # 中文界面
│   ├── app.js             # 交互、拖拽识别、目录联动、设置持久化、任务轮询
│   └── style.css          # 样式
├── bgm/
│   ├── library.json       # 12 首 CC0 曲目索引（作者/授权/来源/时长）
│   └── bgm*.mp3           # 无版权背景音乐文件
├── sea/main.js            # SEA 单文件入口：解压内置资源并启动服务
├── scripts/build-release.mjs  # 三平台打包脚本
├── start.bat              # Windows 源码启动脚本
├── .gitignore
└── README.md
```

---

## 七、常见问题

**Q：为什么拖入后有时显示「临时副本」？**  
A：浏览器出于安全限制不向网页暴露文件绝对路径。VARC 会按「文件名 + 大小 + 目录线索」全盘查找原文件；若磁盘上找不到完全匹配项（如文件已被改名、来自网络位置或 U 盘），才会上传临时副本。可点队列中的「指定原路径」重新关联真实文件，输出目录也会随之恢复到该文件所在目录。

**Q：为什么「原画质不压缩」输出反而更大？**  
A：无损编码（CRF 0 / QP 0）不丢弃压缩细节，体积必然大于有损 CRF 22。若改变画幅，缩放滤波本身也会产生重采样；原画质选项保证的是「编码环节不额外有损」。

**Q：去 BGM 一直没反应？**  
A：Demucs 在 CPU 上分离音频较慢，且与视频长度相关（数分钟视频可能需要数分钟）。需要 Python 依赖 `demucs torch numpy scipy soundfile`，可在终端运行 `python -c "import demucs"` 自检。

**Q：BGM 是 YouTube 音乐库吗？**  
A：YouTube Audio Library 没有官方批量下载接口。内置曲库来自 Openverse / Freesound 的 **CC0 无版权**音频（可商用、可用于 YouTube），同时提供「导入本地音乐」按钮，可导入自己从 YouTube 音乐库下载的免费曲目。

**Q：转换设置重启后还在吗？**  
A：在。所有参数与上次浏览目录保存在浏览器 `localStorage`，同一台机器同一浏览器重开即自动恢复。

**Q：端口能改吗？**  
A：可以，设置环境变量 `PORT`，例如 `PORT=9528 node server.js`。

---

## 八、许可说明

- 本项目代码：见仓库许可文件（如未指定，仅供原作者与授权用户使用）。
- 内置 BGM：均为 **CC0 1.0 公共领域**，作者与来源见 `bgm/library.json`。
- 运行时依赖：Node.js（MIT）、FFmpeg（GPL/LGPL，随包二进制为 GPL 构建）、Demucs（MIT，可选）。
