# Subtitle Pipeline（字幕大师）

**字幕大师**是一款本地运行的四步式暗黑字幕处理桌面应用，基于 **Vite + React 19 + TypeScript + Tailwind CSS + Tauri v2**。前端负责交互与预览，Rust 核心层负责目录/便携模式、字体扫描、LLM 请求与全局代理、本机 HTTP MCP 服务以及 ASS → PGS 渲染；所有字幕处理与配置均在本机完成。

前 3 步围绕 `.srt` 工作，第 4 步接收 `.ass` 并产出 Blu-ray PGS `.sup`：

| 步骤 | 界面入口 | 能力 |
| :--- | :--- | :--- |
| ① 清理与审阅 | `/clean` | SDH 杂项清理、AI 审阅、字幕分离、查找替换、大小写修复、歌词后置、QA 检查 |
| ② 大模型翻译 | `/translate` | OpenAI 兼容协议、多文件排队、断点续传、术语表与风格提示词 |
| ③ SRT 转 ASS | `/srt-to-ass` | 双语上中下样式、独立歌词样式、16:9 实时预览、字体加载、BOM + CRLF 导出 |
| ④ ASS 转 PGS | `/ass-to-pgs` | 将 `.ass` 渲染为 Blu-ray PGS `.sup`，支持字体检查、任务队列与产物保留 |

> 输入格式：第 1–3 步支持 `.srt`（自动兼容 UTF-8 / UTF-8 BOM / GBK 与 CRLF / LF）；第 4 步接收 `.ass`，输出 `.sup`。

## 界面预览

| ① 清理与审阅 | ② 大模型翻译 |
| :---: | :---: |
| ![清理与审阅](docs/screenshots/clean.png) | ![大模型翻译](docs/screenshots/translate.png) |

| ③ SRT 转 ASS | ④ ASS 转 PGS |
| :---: | :---: |
| ![SRT 转 ASS](docs/screenshots/srt-to-ass.png) | ![ASS 转 PGS](docs/screenshots/ass-to-pgs.png) |

---

## 下载与安装（桌面版）

发布产物由 [`.github/workflows/build-desktop.yml`](./.github/workflows/build-desktop.yml) 在推送 `v*` 标签（或手动触发）时构建；资产文件名中的 `{VERSION}` 取自 `src-tauri/tauri.conf.json`（当前为 `1.3.2`）。发布页附带 `SHA256SUMS.txt` 校验文件。**不提供 Linux 桌面安装包**。

### Windows x64

- **安装版**：`subtitle-master-{VERSION}-windows-x64-setup.exe`
  - NSIS 安装包，简体中文界面，按当前用户安装。
  - 运行环境：Windows 10/11，需要 Microsoft Edge WebView2 Runtime（Windows 11 通常已内置；Windows 10 如缺失请从 Microsoft 官网安装）。
- **绿色免安装便携版**：`subtitle-master-{VERSION}-windows-x64-portable.zip`
  - 压缩包内含：`subtitle-master.exe`、`portable.flag`、`fonts-builtin/`、`fonts/README.md`、`README-PORTABLE.txt`（以及按需附带的 `WebView2Loader.dll`）。
  - 与 `subtitle-master.exe` 同级存在 `portable.flag` 时自动启用便携模式：配置、自定义字体、PGS 临时缓存与 WebView2 用户数据均保存在程序同级 `data/`，自定义字体放在同级 `fonts/`，内置字体位于同级 `fonts-builtin/`。

### macOS

- `subtitle-master-{VERSION}-macos-arm64.dmg`（Apple Silicon）
- `subtitle-master-{VERSION}-macos-x64.dmg`（Intel）
- 最低支持 macOS 10.15。

### 桌面版 mkvtool 配置（免重启热检测）

第 4 步需要第三方引擎 `mkvtool`（**GPL-3.0**，不随安装包打包；源码与许可证信息见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`licenses/GPL-3.0.txt`](./licenses/GPL-3.0.txt)）。

1. 从 [MkvAutoSubset Releases](https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4) 下载对应平台的文件。
2. 放入**程序可执行文件同级目录**或同级 `bin/` 目录：
   - Windows：`mkvtool.exe`、`mkvtool-windows-amd64.exe` / `mkvtool-windows-arm64.exe`；
   - macOS：官方命名的 `mkvtool-osx-arm64` / `mkvtool-osx-amd64`（同时兼容 `mkvtool` 与 `mkvtool-macos-*` 别名）。
3. 回到界面点击「重新检测」即可生效，**无需重启软件**。`pgs_capabilities` 与渲染执行都会动态重扫可执行文件同级目录与 `bin/`。
4. 未放置 `mkvtool` 时第 1–3 步仍可正常使用。

> 说明：桌面端 ASS → PGS 当前仅使用 `mkvtool` 引擎。

---

## 功能概览

### ① 清理与审阅

- **SDH / 听障字幕清理**：括号音效、说话人标签、全大写行、空块、粘连对白/歌词混排块等规则，内置预设并支持自定义规则组。
- **AI 审阅**：调用 OpenAI 兼容模型检查拼写、语法、标点、大小写与专有名词；建议逐条预览、可手动编辑、按不可变 `cueId` 应用。
- **手动修改覆盖层**：独立于 AI 审阅与歌词后置，随时清空恢复。
- **查找替换**：单条与批量规则、字面量 / 正则、大小写策略、行内 Diff 预览。
- **字幕分离**：把对白与歌词混排块拆分为独立子条目，保留父子关系与 QA 分组。
- **歌词后置**：识别音乐符号并将歌词块移动到合适位置。
- **QA 错误列表**：时间轴重叠、时长、CPS 等检查，支持定位跳转与原地编辑。
- **导出 / 送入下一步**：导出当前结果，或把文件送入第 2 / 3 步中转槽位。

### ② 大模型翻译

- 统一 **OpenAI 兼容协议**，可配置多套模型方案、影视风格提示词与术语表。
- 多文件排队、每批条数、并发数可调；多文件与文件内批次共享同一并发预算。
- **IndexedDB 断点续传**：每批进度落盘，续翻不重复计费。
- 编号、占位符与样式标签保护；协议错误重试、HTTP 413 折半拆分、HTTP 504 独立超时重试。
- 低延迟思考参数自动分级重试（见下文「桌面端 LLM 全局代理与用量统计」）。
- 逐条校对、错误标记、批量导出。

### ③ SRT 转 ASS

- 双语上中下样式、独立歌词样式（Lyric）与多套样式预设。
- 16:9 实时预览、设备画布切换、字幕越界提示。
- 本地字体池（内置 + 自定义）按需加载；字体缺失时提示回退。
- 导出 UTF-8 BOM + CRLF 的 `.ass`，支持单文件或批量 ZIP。
- 一键把 ASS 送入第 4 步。

### ④ ASS 转 PGS

- 将 `.ass` 渲染为 Blu-ray PGS `.sup`。
- 引擎：内置探测本机 `mkvtool`（支持运行期热检测，无需重启）。
- 支持分辨率 `1920x1080` / `3840x2160` / `1280x720`，帧率 `23.976` / `24` / `25` / `29.97` / `30` / `50` / `59.94` / `60`。
- 字体检查、缺失字体回退策略与用户确认。
- 任务队列、并发控制、超时、产物 TTL、终态元数据保留与 `[pgs]` 结构化日志。
- v1 一次渲染一个 ASS 文件。

---

## 本机 HTTP MCP 服务

桌面端内置本机 MCP 服务端，仅监听 `127.0.0.1:<port>`（默认端口 `8901`），采用 **Streamable HTTP（`2025-03-26`）** 协议：

- `POST /mcp`：JSON-RPC 2.0 / MCP 工具调用入口（默认地址 `http://127.0.0.1:8901/mcp`）。
- `GET /health`：健康检查（免鉴权）。
- 仅配置了非空 Bearer Token 时，`/mcp` 才要求 `Authorization: Bearer <token>`；同时校验 `Host` / `Origin`，拒绝非回环来源。
- 配置文件保存在 `<data_dir>/mcp-settings.json`（含端口、开关、自动启动与可选 Token）。
- `subtitle_pgs_save_job_sup` 等导出操作限定写入 `<data_dir>/exports/`，拒绝路径穿越与符号链接逃逸。

### 界面设置

应用顶栏「···」菜单 →「MCP 服务」打开 MCP 设置弹窗，可进行：

- 开启 / 关闭 MCP 服务、设置「启动时自动开启」；
- 修改监听端口（`1024–65535`，默认 `8901`）；
- 配置可选 Bearer Token（界面脱敏显示，支持随机生成与清空）；
- 一键复制连接地址与 `mcpServers` 客户端 JSON 配置，适配 Cursor / T3 Code / Cherry Studio 等客户端。

示例客户端配置（未启用 Token 时）：

```json
{
  "mcpServers": {
    "subtitle-master": {
      "type": "http",
      "url": "http://127.0.0.1:8901/mcp"
    }
  }
}
```

### 暴露的工具（11 个）

| 工具 | 说明 |
| :--- | :--- |
| `subtitle_app_info` | 获取版本、便携模式与各运行期目录 |
| `subtitle_list_fonts` | 列出内置与自定义字体及目录计数 |
| `subtitle_clean_srt` | 清理 SRT 文本（SDH、标签、空白与空块等） |
| `subtitle_srt_to_ass` | 将 SRT 转换为 ASS（字体、颜色、分辨率、双语拆分等） |
| `subtitle_pgs_capabilities` | 探测 PGS 引擎能力、分辨率/帧率与队列限制 |
| `subtitle_pgs_normalize_ass` | 校验并规范化 ASS 文本 |
| `subtitle_pgs_check_fonts` | 检查 ASS 引用字体是否在可用字体池中 |
| `subtitle_pgs_create_job` | 创建 ASS → PGS 渲染任务并入队 |
| `subtitle_pgs_get_job` | 查询任务状态与快照 |
| `subtitle_pgs_cancel_job` | 取消排队中或渲染中的任务 |
| `subtitle_pgs_save_job_sup` | 将已完成任务的 `.sup` 安全导出到 `<data_dir>/exports/` |

---

## 桌面端 LLM 全局代理与用量统计

桌面端已彻底移除早期 Web 形态的代理链路、连接模式切换、公网白名单与 CORS 提示。现在所有 LLM 请求（AI 审阅与批量翻译）统一由 **Rust 本地 HTTP 客户端**发出：

- **真实中断**：通过 IPC 命令 `llm_cancel` 取消在途请求，而非仅前端放弃等待。
- **全局代理（AI 审阅与翻译共享）**：在 AI 审阅 / 翻译设置弹窗的「全局代理设置」中配置，支持三种模式：
  - `direct`：直连（Rust 侧 `no_proxy()`）；
  - `system`：跟随操作系统原生系统代理与环境变量；
  - `custom`：自定义代理，支持 `http://`、`https://`、`socks5://`、`socks5h://`。
  - `localhost` / `127.0.0.1` 等本机回环地址自动直连，不受代理设置影响。
- **配置落盘**：代理配置保存于 `<data_dir>/llm-proxy-settings.json`（Unix 权限 `0o600`）；界面只展示脱敏后的代理地址与「已保存凭据」标记。
- **API Key 存储**：API Key 仍保存在桌面 WebView 的本地 `localStorage`，导出个人配置备份时会自动清空 Key。
- **低延迟思考降级**：对推理模型可选附带 `reasoning_effort` / `enable_thinking` 参数；上游不支持时自动分级剥离并重试。
- **SSE 流式保活（可选）**：翻译设置中可开启「SSE 流式保活（防代理超时）」，开启后请求携带 `stream: true`，边接收分片边保持长连接，收齐后再统一解析，可缓解慢模型或中转网关 504 超时（默认关闭）。
- **Token 用量统计**：翻译与 AI 审阅实时展示 `usage`（输入 / 输出 / 总计 / 思考 / 缓存命中）。
- **安全约束**：LLM 目标仅允许 `http` / `https`，禁用自动重定向并拦截 3xx，限制请求超时（`LLM_PROXY_TIMEOUT_MS`，默认 180s）与响应体上限（20MB），额外请求头走白名单。

---

## 数据目录与便携模式

| 场景 | `data_dir` | 自定义字体 | 内置字体 | PGS 临时目录 | WebView2 数据 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 标准安装 | 系统 AppData 数据目录 | `<data_dir>/fonts` | 安装资源目录 `fonts-builtin/` | `<data_dir>/pgs-tmp` | 系统默认用户数据目录 |
| 便携模式（同级有 `portable.flag`） | `<exe_dir>/data` | `<exe_dir>/fonts` | `<exe_dir>/fonts-builtin` | `<exe_dir>/data/pgs-tmp` | `<exe_dir>/data/webview2` |

配置文件与产物位置：

- MCP 配置：`<data_dir>/mcp-settings.json`
- LLM 全局代理配置：`<data_dir>/llm-proxy-settings.json`
- MCP `.sup` 导出目录：`<data_dir>/exports/`

---

## 本地开发与验证

环境要求：

- Node.js 22+ 与 npm（使用 `package-lock.json`）；
- Rust stable 与 Tauri v2 平台前置依赖（Windows 需 WebView2，macOS 需 Xcode Command Line Tools）。

常用命令：

```bash
npm install                       # 安装前端依赖
npm run dev                       # 仅启动 Vite 前端开发服务器（固定端口 1420）
npm run tauri dev                 # 启动 Tauri v2 桌面端开发环境
npm run build                     # TypeScript 类型检查 + Vite 生产构建（输出 dist/）
npm run tauri build               # 可选：构建当前平台桌面安装包
npx vitest run                    # 运行前端与核心逻辑单元测试（等价 npm test）
cd src-tauri && cargo test --workspace   # 运行 Rust 核心与 IPC 测试
```

其他质量检查：

```bash
npx tsc --noEmit
npm run lint
```

> `npm run dev` 只提供浏览器预览，不包含本机 MCP、LLM 代理与 PGS 渲染等 Tauri IPC 能力；完整桌面功能请使用 `npm run tauri dev`。

---

## 桌面端环境变量（可选）

桌面端支持以进程环境变量覆盖部分默认值，非法值会自动回退默认值：

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `LLM_PROXY_TIMEOUT_MS` | `180000`（180 秒） | LLM 上游请求超时；去除首尾空白后可解析为 `u64` 的越界值钳制至 `1000–600000` 毫秒；无法解析为 `u64` 的值（含负数、小数、非数字或超出 `u64` 范围）一律回退默认值 `180000` 毫秒 |
| `MKVTOOL_BIN` / `PGS_MKVTOOL_BIN` | 空（自动热扫描） | 显式指定 `mkvtool` 可执行文件路径，优先级高于同级目录与 `bin/` 扫描；修改后需重启应用生效 |
| `PGS_ENABLED_ENGINES` | 空（自动探测） | 逗号分隔启用引擎；桌面端当前提供 `mkvtool` |
| `PGS_DEFAULT_ENGINE` | 空（按探测结果） | 默认渲染引擎 |
| `PGS_FONT_DIR` | 空 | 额外字体目录，多个路径用系统分隔符拼接 |
| `PGS_MAX_ASS_BYTES` | `10485760`（10MB） | 单份 ASS 大小上限 |
| `PGS_MAX_QUEUE` | `5` | 排队上限（0–100） |
| `PGS_MAX_CONCURRENCY` | `1` | 并发渲染数（1–8） |
| `PGS_JOB_TIMEOUT_MS` | `600000`（10 分钟） | 单任务超时 |
| `PGS_JOB_TTL_MS` | `3600000`（60 分钟） | `.sup` 产物保留时长 |
| `PGS_JOB_METADATA_TTL_MS` | `86400000`（24 小时） | 终态任务元数据保留时长 |
| `PGS_MAX_TERMINAL_JOBS` | `50` | 终态任务记录条数上限（1–500） |

---

## 字体系统

### 内置字体

安装包 / 便携包随附 `fonts-builtin/`（开发模式回退到项目根 `fonts-builtin/`）：

| 字体 | 文件 | 许可证 |
| :--- | :--- | :--- |
| Noto Sans SC（思源黑体 SC） | `NotoSansSC-Medium.ttf` | SIL OFL 1.1 |
| Noto Sans JP | `NotoSansJP-Medium.ttf` | SIL OFL 1.1 |
| Pretendard | `Pretendard-Medium.otf` | SIL OFL 1.1 |
| Roboto | `Roboto-Medium.ttf` | Apache-2.0 |
| Roboto Condensed | `RobotoCondensed-Regular.ttf` | Apache-2.0 |

界面标题另使用自托管的 `src/assets/fonts/NotoSerifSC-700-subset.woff2`（SIL OFL 1.1），构建期不请求外部 CDN。

### 自定义字体

- 标准安装放在 `<data_dir>/fonts`，便携模式放在 `<exe_dir>/fonts`。
- 支持 `.ttf` / `.otf` / `.ttc` / `.woff2` / `.woff`，单文件上限 50MB；隐藏文件、符号链接与非普通文件会被忽略。
- 在「SRT 转 ASS」页面点击「刷新字体」即可看到自定义字体。
- 可选 `manifest.json` 补充展示名与 `langGroup`。
- PGS 渲染引擎仅能读取 `ttf` / `otf` / `ttc` 轮廓字体；`woff` / `woff2` 仅用于界面预览与 ASS 导出。
- 请只使用 OFL / Apache-2.0 / MIT 等可自由再分发的字体；不要放入商业闭源字体。

完整说明见 [`fonts/README.md`](./fonts/README.md)、[`fonts-builtin/LICENSES.md`](./fonts-builtin/LICENSES.md) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## ASS → PGS 使用说明

1. 在第 3 步点击「送入第 4 步」，或直接在「ASS 转 PGS」页上传 `.ass`。
2. 选择分辨率与帧率（`mkvtool` 自动探测；如未放置请先按上文配置并重新检测）。
3. 检查字体：缺失字体可先安装所需字体，或在创建渲染任务时明确指定可用的回退字体。
4. 提交渲染任务，等待队列与渲染完成。
5. 下载 `.sup`；产物超过 `PGS_JOB_TTL_MS` 后会被自动清理。也可通过 MCP 的 `subtitle_pgs_save_job_sup` 导出到 `<data_dir>/exports/`。

默认限制：

- 单份 ASS 最大 **10MB**；
- 队列上限 **5**，并发 **1**；
- 单任务超时 **10 分钟**；
- `.sup` 产物保留 **60 分钟**；
- 终态任务元数据保留 **24 小时**，最多 **50** 条。

每个任务使用独立临时目录，失败详情与日志会脱敏并截断；任务状态与 `[pgs]` 结构化事件可在界面与任务详情中查看。

### PGS 常见问题排查与合成样本

| 错误摘要 / 现象 | 常见原因 | 处理方式 |
| :--- | :--- | :--- |
| `缺失字体 …` / `Missing the font` / `fontselect:` | ASS 引用了不在字体池中的字体，或自定义字体只有 `woff` / `woff2` | PGS 引擎仅读取 `ttf` / `otf` / `ttc` 轮廓字体；将字体放入 `<data_dir>/fonts`（便携模式 `<exe_dir>/fonts`）或设置 `PGS_FONT_DIR`，或在创建渲染任务时明确传入可用的 `fallbackFont`；播放器无法为已栅格化的 `.sup` 替换字体 |
| `ASS 样式解析失败` / `ASS 中没有可渲染的对白事件` / `ASS 时间戳无效` | ASS 语法不完整、缺少 `[Events]` / `Dialogue`，或时间格式非法、时长为 0 | 先用 `subtitle_pgs_normalize_ass` 校验并规范化，确认包含 `[Script Info]`、`[V4+ Styles]` 与至少一条有效的 `Dialogue` 行 |
| `不支持的分辨率` / `不支持的帧率` | 选择了受支持列表之外的输出参数 | 使用界面支持的 `1920x1080` / `3840x2160` / `1280x720` 与 `23.976` / `24` / `25` / `29.97` / `30` / `50` / `59.94` / `60` |
| `mkvtool` 未找到 / 探测失败 | 未放置 `mkvtool` 或其不在扫描路径内 | 按「桌面版 mkvtool 配置」放入程序同级目录或 `bin/` 后点击「重新检测」；通过 `MKVTOOL_BIN` / `PGS_MKVTOOL_BIN` 显式指定时需重启应用生效 |
| `权限不足` / `磁盘空间不足` / 任务超时 | 临时目录或导出目录不可写、磁盘已满，或单任务超过 `PGS_JOB_TIMEOUT_MS` | 检查 `<data_dir>/pgs-tmp` 与 `<data_dir>/exports/` 的读写权限及剩余空间，清理过期产物或调整限制后重试 |
| 任务已过期 / 产物不存在 | 超过 `PGS_JOB_TTL_MS` 产物被自动清理，或任务被取消 | 在保留期内下载，或通过 MCP 及时导出到 `<data_dir>/exports/` |

可复现的合成样本：[`tests/fixtures/bilingual-sample.ass`](./tests/fixtures/bilingual-sample.ass)（1920x1080 / TV.709，`Default` / `Secondary` / `TopNote` 样式，双语底部字幕、`{\an8}` 顶部标题与行内 `{\fn…}` / `{\b1}` / `{\i1}` / `{\c&H…&}` 覆写）。最小 MCP PGS 工作流：

1. `subtitle_pgs_check_fonts`：传入 `{"assContent": "..."}` 检查命中 / 缺失字体（该步骤不接收 `fallbackFont`）；若缺字，先安装所需字体，或在下一步创建任务时明确传入可用的 `fallbackFont`；
2. `subtitle_pgs_create_job`：提交 ASS → PGS 渲染任务，传入 `assContent`、`resolution`（如 `"1920x1080"`）、`fps`（如 `"23.976"`），需要回退字体时传入 `fallbackFont`，并记录返回的任务 `id`；
3. `subtitle_pgs_get_job`：使用该 `id` 轮询任务状态与快照，直到渲染完成；
4. `subtitle_pgs_save_job_sup`：使用该 `id` 将完成的 `.sup` 安全导出；省略 `outputDir` 时导出到 `<data_dir>/exports/`。

---

## 安全基线

- 桌面端 LLM 请求统一由 Rust 本地 HTTP 客户端发出：仅允许 `http` / `https` 目标，禁用自动重定向并拦截 3xx，限制超时与响应体大小，额外请求头走白名单。
- API Key 仅保存在桌面 WebView 的本地 `localStorage`，不落盘、不写日志；导出个人配置备份时自动清空 Key。
- 全局代理配置以 `0o600` 权限写入 `<data_dir>/llm-proxy-settings.json`，界面与日志均脱敏展示凭据，代理地址中的用户名/密码不会回传到前端。
- 本机 MCP 服务仅监听 `127.0.0.1`，校验 `Host` / `Origin`，`/mcp` 可选 Bearer Token 鉴权，`/health` 免鉴权；`.sup` 导出限定在 `<data_dir>/exports/` 并拒绝路径穿越与符号链接逃逸。
- PGS 任务使用独立临时目录，产物与元数据按 TTL 淘汰；任务日志对 ID 与错误详情脱敏。
- 字体文件访问经过文件名白名单、`realpath` 与目录边界校验，阻止路径穿越与符号链接逃逸。
- 不要将真实 API Key、`.env`、真实剧集字幕或商业字体提交到仓库。

更多信息见 [`SECURITY.md`](./SECURITY.md)。

---

## 目录结构

```text
src/
  App.tsx                  HashRouter 四步路由与页面装配
  main.tsx                 React 19 入口
  components/              顶栏、配置备份、全局代理设置、MCP 设置弹窗等
  lib/
    llm/                   LLM 客户端封装、方案配置与请求协议处理
    pgs/                   PGS 配置、字体、任务状态与规范化
    tauri.ts               Tauri IPC 命令封装
  modules/
    cleaner/               清理、AI 审阅、替换、拆分、歌词、QA
    translator/            大模型批量翻译、批处理、断点续传与用量统计
    ass-converter/         SRT → ASS、样式、预览、字体加载
    ass-to-pgs/            PGS 工作区与任务 UI
    pipeline/              四步中转槽位与共享状态
src-tauri/
  src/lib.rs               Tauri 窗口、17 个 IPC 命令注册与退出清理
  crates/subtitle-core/
    src/
      subtitle.rs          SRT 清理与 SRT → ASS 核心实现
      llm.rs               Rust LLM HTTP 客户端、全局代理与超时控制
      mcp/                 本机 Streamable HTTP MCP 服务与 11 个工具
      pgs/                 mkvtool 探测/热检测、字体、队列与产物管理
      fonts.rs             内置 / 自定义字体扫描与安全读取
      paths.rs             标准与便携模式目录布局
.github/workflows/
  build-desktop.yml        桌面端检查、Windows/macOS 构建与 Release 发布
tests/                     Vitest 合成样本与核心逻辑测试
fonts-builtin/             5 款内置开源字体与清单
fonts/                     自定义字体目录（仅 README 入库）
docs/screenshots/          README 界面预览截图
scripts/                   构建与发布辅助脚本
```

---

## Tauri IPC 命令与本机 MCP 概览

### Tauri IPC 命令（17 个）

| 分组 | 命令 | 说明 |
| :--- | :--- | :--- |
| 应用与字体 | `app_info` | 返回版本、便携模式及运行期目录 |
| 应用与字体 | `open_custom_fonts_dir` | 打开自定义字体目录 |
| 应用与字体 | `list_fonts` | 扫描内置与自定义字体池 |
| 应用与字体 | `read_font_file` | 安全读取字体文件字节 |
| LLM 与全局代理 | `llm_request` | 经 Rust 本地客户端发起 LLM 请求（支持请求 ID 取消） |
| LLM 与全局代理 | `llm_cancel` | 取消指定在途 LLM 请求 |
| LLM 与全局代理 | `llm_get_proxy_settings` | 读取脱敏后的全局代理设置 |
| LLM 与全局代理 | `llm_update_proxy_settings` | 更新全局代理模式与自定义代理地址 |
| PGS 渲染与保存 | `pgs_capabilities` | 探测 mkvtool（热检测）、分辨率/帧率与队列限制 |
| PGS 渲染与保存 | `pgs_check_fonts` | 检查 ASS 引用字体 |
| PGS 渲染与保存 | `pgs_create_job` | 创建渲染任务并入队 |
| PGS 渲染与保存 | `pgs_get_job` | 查询任务快照 |
| PGS 渲染与保存 | `pgs_cancel_job` | 取消任务 |
| PGS 渲染与保存 | `pgs_read_job_sup` | 读取 `.sup` 产物字节 |
| PGS 渲染与保存 | `pgs_save_job_sup` | 将 `.sup` 另存到用户选择路径 |
| MCP 管理 | `mcp_get_status` | 读取 MCP 服务状态、工具列表与连接地址 |
| MCP 管理 | `mcp_update_settings` | 更新 MCP 开关、自动启动、端口与 Token |

### 本机 MCP

- 协议：Streamable HTTP `2025-03-26`，端点为 `POST /mcp` 与 `GET /health`。
- 默认地址：`http://127.0.0.1:8901/mcp`。
- 工具：共 11 个（清单见上文「本机 HTTP MCP 服务」）。
- 配置：`<data_dir>/mcp-settings.json`；导出目录：`<data_dir>/exports/`。

---

## 测试与质量门禁

```bash
npx vitest run       # Vitest 测试（等价 npm test）
npx tsc --noEmit     # TypeScript 类型检查
npm run lint         # ESLint
cd src-tauri && cargo test --workspace   # Rust workspace 测试
```

- 前端测试使用 `vitest.config.ts`，覆盖 `tests/**/*.test.ts`。
- `tests/fixtures/` 为可入库的自制合成样本；`tests/fixtures-local/` 由 `.gitignore` 忽略，供本地临时样本使用。
- `.github/workflows/build-desktop.yml` 在构建前依次执行类型检查、Lint、前端测试、前端构建与 Rust 核心测试。

---

## 已知事项 / 后续计划

- 桌面端 ASS → PGS 当前仅使用 `mkvtool`；`mkvtool` 为 GPL-3.0 第三方二进制，不随安装包打包，分发时请保留 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`licenses/GPL-3.0.txt`](./licenses/GPL-3.0.txt)。
- 发布产物仅包含 Windows x64（安装版 + 便携版）与 macOS arm64 / x64，无 Linux 桌面安装包。
- 本机 MCP 服务仅监听回环地址，不提供公网访问能力。
- 后续将继续补充 PGS 引擎兼容性样本、错误提示与更多合成测试样本。

---

## 开源许可证与第三方声明

- 本项目源码采用 **MIT License**，见 [`LICENSE`](./LICENSE)。
- 第三方工具、字体及完整许可证文本见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
- `mkvtool`（MkvAutoSubset/MkvAutoSubset v5.6.4，**GPL-3.0**）不随桌面安装包打包；对应源码与许可证信息见第三方声明。
- 内置字体采用 **SIL OFL 1.1** 或 **Apache-2.0**；全文见 `licenses/OFL-1.1.txt` 与 `licenses/APACHE-2.0.txt`。

---

## 致谢

- 批量翻译工作流设计参考 [`rockbenben/subtitle-translator`](https://github.com/rockbenben/subtitle-translator) 的交互与流程思路；
- AI 审阅交互参考 Subtitle Edit；
- PGS 渲染使用 [`MkvAutoSubset/MkvAutoSubset`](https://github.com/MkvAutoSubset/MkvAutoSubset) 提供的 `mkvtool`；
- 内置字体来自 Google Noto / Roboto、Adobe Source Han 与 Pretendard 开源项目。

本项目代码从零独立编写（Clean-room），遵循 MIT 协议开源。

---

> 历史遗留说明：根目录的 `Dockerfile`、`docker-compose.yml`、`start-windows.bat` 为早期 Next.js Web 形态遗留，仅供参考；当前桌面版不再通过 GHCR 分发镜像，桌面端构建与发布请使用 `.github/workflows/build-desktop.yml`。
