# paseo/ocr 播放器与 MCP 可复用代码参考（迁移至字幕大师指南）

> 来源仓库：`/home/wxkk/paseo/ocr`（Tauri v2 + Rust + Vite/React）
> 记录日期：2026-12-27；对照基线：`字幕大师 v1.1.1`（Commit `ff25d97`）
> 范围：只读调研与迁移蓝图，不修改任何业务代码、依赖配置或测试。

## 总览：两个核心结论

1. **MCP 基础设施（高可信，可近逐字移植）**
   `paseo/ocr` 的 MCP 已完成 Slice 1–5 收口，并通过 **106 个 Rust 单测**（`mcp/` 90 + `mcp_path_policy` 16）+ **18 个前端单测** 及 Windows 实机握手验证（整套 Rust 单测 908 项全绿）。其 `axum 0.8` 传输层、鉴权链、网卡绑定、Token 持久化与管理器骨架成熟度高，可直接套用或近逐字移植到 `字幕大师`；同时**必须保留** `字幕大师` 现有 11 个字幕工具、12 MiB 大 ASS / JSON-RPC batch / 原子导出能力。

2. **视频播放器真相核查（同源架构，差异在交互层）**
   经全仓排查（含 `Cargo.toml`、`package.json`、`worklog`、`bugs.md`），**`paseo/ocr` 并未使用 `mpv` / `libmpv`**。它与 `字幕大师` 一样，都是 **HTML5 `<video>` + 本地回环 HTTP/1.1 + 外部 FFmpeg fMP4 推流**（`Direct / Remux / Transcode` 三模式）的同源架构。`ocr` 体感更流畅的核心原因是前端交互与防抖设计不同——`字幕大师` 当前进度条 `step={1}` 且每次 `onChange` 直接触发重启 FFmpeg，导致非 Direct（Remux/Transcode）拖动时出现 **seek 风暴**，而非底层播放引擎差异。

---

# Part 1：MCP 基础设施参考与移植蓝图（高可信，可直接套用）

## 1.1 来源文件清单与成熟度

### 设计文档与依赖

| 文件 | 规模 / 关键内容 |
| --- | --- |
| `/home/wxkk/paseo/ocr/docs/plans/desktop-mcp-server-design.md` | 179 行，MCP 切片设计与安全边界说明 |
| `/home/wxkk/paseo/ocr/apps/desktop/src-tauri/Cargo.toml`（L30–32） | `axum = { version = "0.8", default-features = false, features = ["http1", "json", "tokio"] }`、`sha2 = "0.11"`、`if-addrs = "0.13"` |

### 后端核心模块（`/home/wxkk/paseo/ocr/apps/desktop/src-tauri/src/mcp/`）

| 文件 | 行数 / 测试 | 职责与关键实现 |
| --- | --- | --- |
| `mod.rs` | 409 行 | `McpAccessMode`（`ReadOnly` / `ReadWrite`）、`McpAuthSnapshot`（`Debug` 脱敏 + `generation` 版本号）、`McpAuthHandle = Arc<RwLock<Arc<McpAuthSnapshot>>>`、`ToolRegistry`、`McpToolDispatcher` trait、`McpContext` |
| `auth.rs` | 487 行，10 单测 | 五步校验链：query 凭证拦截 `400` → `Origin` `403` → `Host` `403` → Bearer `401` + `WWW-Authenticate` → `MCP-Protocol-Version` `400`；SHA-256 摘要定长 `constant_time_eq`；按监听地址生成 Host 白名单；静态拒绝文本不回显 token |
| `network.rs` | 269 行，4 单测 | `if_addrs` 枚举 IPv4 网卡，分类 `Loopback` / `Tailscale`（`100.64.0.0/10`，推荐）/ RFC1918 LAN / `Other`，过滤 `0.0.0.0` 与 link-local，异常回退 `127.0.0.1` |
| `protocol.rs` | 443 行，3 单测 | JSON-RPC 2.0 单条信封严格校验、通知返回 `202`、`initialize` 必填字段与协议版本协商（`2025-06-18` 兼容 `2025-03-26`）、`ping` / `tools/list` / `tools/call` 权限门禁与 `McpToolAnnotations` |
| `server.rs` | 1154 行，6 端到端测试 | `axum 0.8` 路由（`GET /health`、`POST /mcp`、`GET/DELETE /mcp` → `405` + `Allow: POST`）、`Content-Type`（`415`）/ `Accept`（`406`）校验、`validate_dispatch_boundary` 二次鉴权防竞态、`RunningMcpHttpServer` 优雅停服 + `Drop` 兜底 |
| `token_store.rs` | 795 行，13 单测 | 独立文件 `<app_config_dir>/mcp_token`（`0o600`）、OS CSPRNG 32-hex、`O_NOFOLLOW` / Windows reparse 防符号链接、首次 `hard_link + create_new`、轮换用临时文件 + `sync_all` + `rename` + Unix 目录 fsync（非 Unix no-op，已修复 Windows `os error 5`） |
| `manager.rs` | 3059 行，19 测试 | `McpServerManager`、`op_lock` 串行、`desired/effective` 分离、预绑定 listener 回滚、热切 `access_mode` / Token 不重启监听、跨重启撤权守护文件 `mcp_revocation_guard.json`、`start_initial_if_enabled`、`shutdown_and_wait(3s)`、`mcp://status` 事件推送 |
| 路径策略参考：`/home/wxkk/paseo/ocr/apps/desktop/src-tauri/src/mcp_path_policy.rs` | 2717 行，16 单测 | 仅参考通用安全原语（扩展名白名单、敏感目录黑名单、`O_NOFOLLOW` + 目录身份绑定、目标级互斥锁、SHA-256 `expected_revision` 乐观锁与原子替换），**不照搬** OCR 任务沙箱语义 |
| OCR 业务工具：`tools_read.rs` / `tools_media_sub.rs` / `tools_control.rs` / `tools_vision.rs` | — | **不移植**，仅作工具注册模式与 `McpToolAnnotations` 写法参考 |

### 前端 UI

| 文件 | 规模 / 关键内容 |
| --- | --- |
| `/home/wxkk/paseo/ocr/apps/desktop/src/components/settings/McpSection.tsx` | 815 行：状态徽章、监听地址下拉（`LocalOnly` / `Tailscale` 推荐 / `LAN` 明文警告）、端口 `1024–65535`、权限切换、独立草稿 + `draftVersionRef` / `tokenOpVersionRef` 竞态防护、Token 掩码/显隐/复制/二次确认轮换、复制占位符与真实 Token 配置、IPv6 URL 校验 |
| `/home/wxkk/paseo/ocr/apps/desktop/src/components/settings/McpSection.test.tsx` | 18 个前端单测用例 |

### 测试与实机成熟度

- **106 个 Rust 单测**：`mcp/` 90 + `mcp_path_policy` 16。
- **18 个前端单测**：覆盖状态切换、草稿竞态、Token 显隐/轮换确认、地址校验等。
- **实机验证**：2026-12-25 已在 Windows 实机打通 16 工具握手，并修复 Windows 目录 `sync_all` `os error 5` 等 3 项实机问题（提交 `912d07c` / `3456449`）。

## 1.2 与 `字幕大师` 现有 MCP 的核心差异对比

`字幕大师` 当前实现位于 `src-tauri/crates/subtitle-core/src/mcp/{mod,protocol}.rs`、`src-tauri/src/lib.rs` 与 `src/components/McpSettingsModal.tsx`。

| 维度 | `paseo/ocr`（目标参考） | `字幕大师 v1.1.1`（现状） |
| --- | --- | --- |
| 传输栈 | `axum 0.8`（`http1` / `json` / `tokio` 最小特性） | 手写 `tokio::TcpListener` + HTTP/1.1 解析与响应 |
| 协议版本 | `2025-06-18`（兼容协商 `2025-03-26`） | `2025-03-26` 固定协商 |
| JSON-RPC Batch / 响应上限 | 单条信封严格校验，通知 `202`；Body 上限 `MAX_MCP_BODY_BYTES = 2 MiB` | 支持 batch（≤32 条）；Body 上限 `MAX_HTTP_BODY_BYTES = 12 MiB`；响应 16 MiB 流式有界序列化 `BoundedJsonWriter` |
| 工具与权限模式 | `ToolRegistry` + `ReadOnly` / `ReadWrite` 权限分级门禁 + `McpToolAnnotations`；OCR 16 个业务工具 | 11 个字幕工具，无权限分级 / annotations；含 `CancelSource` / `CommitGate` / `DispatchControl` 原子提交与退出取消机制 |
| Token 管理与持久化 | 独立文件 `<app_config_dir>/mcp_token`（`0o600`、OS CSPRNG 32-hex、防符号链接、`sync_all` 原子轮换），不存业务配置 | `mcp-settings.json` 内明文 `authToken`，字段级 update 意图 `keep/set/clear` + `hasAuthToken` 脱敏视图；未支持独立 Token 轮换/生成 |
| 网络 / Host / Origin / Header 校验 | 五步校验链（query 凭证 `400`、Origin `403`、Host `403`、Bearer `401`+`WWW-Authenticate`、`MCP-Protocol-Version` `400`）、`constant_time_eq` | Host / Origin 白名单（回环 + `tauri://localhost`）`403`、`/mcp` Bearer `401` + `WWW-Authenticate: Bearer`、`constant_time_eq`；`/health` 免鉴权；无 `MCP-Protocol-Version` 独立校验 |
| 监听网卡 | 仅回环 / Tailscale / LAN / Other 分类选择，默认回环，支持非回环网卡绑定 | 仅 `127.0.0.1:<port>`（默认 `8901`） |
| 生命周期与撤权守护 | `op_lock` 串行、`desired/effective` 分离、预绑定 listener 回滚、热切权限/Token、跨重启 `mcp_revocation_guard.json`、`shutdown_and_wait(3s)`、`mcp://status` 事件 | 退出时 `shutdown_app_services` 先永久封停 MCP 再排空 PGS；期望/生效状态在 `lib.rs` 内管理，无跨重启撤权守护与事件推送 |
| 前端 UI | `McpSection.tsx` 独立草稿 + 版本号竞态防护、网卡下拉、权限切换、Token 轮换、真实/占位符复制、IPv6 校验 | `McpSettingsModal.tsx` 开关/自动启动/端口/可选 Token 输入/连接地址复制/工具清单 |

## 1.3 模块复用分级与迁移改造清单

### 近逐字复用（★★★）

放到 `src-tauri/crates/subtitle-core/src/mcp/`，依赖 `axum` / `sha2` / `if-addrs` 加在 `subtitle-core/Cargo.toml`，以保持 `subtitle-core` 无 GUI 边界：

- `auth.rs`
- `network.rs`
- `token_store.rs`
- `server.rs`
- `protocol.rs`

### 骨架复用 / 去耦合改写（★★☆）

- `manager.rs`
  - **保留**：`op_lock` 串行、状态机、热切 `access_mode` / Token 不重启监听、撤权守护、预绑定 listener 回滚、`shutdown_and_wait(3s)`。
  - **改造**：去掉 OCR `AppState` / `TaskService` / `EventSink` 强依赖，对接 `字幕大师` 的 `AppPaths` / `PgsJobManager` 与回调注入。
- `McpSection.tsx`
  - 将其状态与校验逻辑移植到现有 Tailwind 弹窗 `McpSettingsModal.tsx`，保留 `字幕大师` 视觉与服务现有功能。

### 保留 `字幕大师` 既有能力（不可丢弃）

- **11 个字幕工具**并补充 `annotations` 与权限分级：
  - 8 个只读（归 `ReadOnly`）：
    `subtitle_app_info`、`subtitle_list_fonts`、`subtitle_clean_srt`、`subtitle_srt_to_ass`、`subtitle_pgs_capabilities`、`subtitle_pgs_normalize_ass`、`subtitle_pgs_check_fonts`、`subtitle_pgs_get_job`
  - 3 个写入（归 `ReadWrite`）：
    `subtitle_pgs_create_job`、`subtitle_pgs_cancel_job`、`subtitle_pgs_save_job_sup`
- **Body 上限**：引入 `ocr server.rs` 的 `MAX_MCP_BODY_BYTES = 2 MiB` 时，**必须调大至 ≥12 MiB**（与 `字幕大师` 现有 `MAX_HTTP_BODY_BYTES = 12 MiB` 对齐，兼容大 ASS，不降级现有能力）。
- **保留** JSON-RPC batch（≤32 条）与 16 MiB 流式有界序列化（`BoundedJsonWriter`），以及 `CancelSource` / `CommitGate` / `DispatchControl` 的导出原子提交与退出取消机制。
- **保留默认端口 `8901`**；旧 `mcp-settings.json` 中的 `authToken` / `autoStart` 需平滑一次性迁移到独立 `mcp_token` 与新状态模型。
- **Origin 策略**：当前 `字幕大师` 白名单包含回环与 `tauri://localhost`；若直接套用 `ocr` 默认空 `allowed_origins` 会拒绝 WebView 直连（非浏览器客户端无影响），迁移时需明确是否显式放行 `tauri://localhost`。
- **IPC / DTO 命名**：注意 `字幕大师` 现有 IPC/DTO 命名与 camelCase 兼容。`ocr` 的 5 个新 IPC 为 `get_mcp_status`、`apply_mcp_config`、`get_mcp_token`、`rotate_mcp_token`、`list_network_interfaces`；可新增并对必要旧命令（现有 `mcp_get_status` / `mcp_update_settings`）保留别名或适配层，避免前端与既有调用断裂。

---

# Part 2：视频播放器调研真相与流畅度移植方案

## 2.1 引擎真相核查

- **明确结论**：`/home/wxkk/paseo/ocr` **没有使用 `mpv` / `libmpv`**，也无代理转码、磁盘缓存或硬解参数配置。
- 它与 `字幕大师` 同源：**HTML5 `<video>` + 本地回环 `127.0.0.1:0` HTTP/1.1 + 外部 FFmpeg fMP4 推流**（`Direct` / `Remux` / `Transcode` 三模式）。

### `paseo/ocr` 核心文件清单

- `/home/wxkk/paseo/ocr/apps/desktop/src-tauri/src/media_server.rs`（2561 行）
- `/home/wxkk/paseo/ocr/apps/desktop/src-tauri/src/commands.rs`（`probe_video` / `prepare_video_playback` / `stop_video_playback` / `extract_preview`）
- `/home/wxkk/paseo/ocr/crates/ocr-core/src/ffmpeg.rs`（2735 行）
- `/home/wxkk/paseo/ocr/apps/desktop/src/components/preview/PreviewCanvas.tsx`（632 行）、`Timeline.tsx`（213 行）
- `/home/wxkk/paseo/ocr/apps/desktop/src/App.tsx`（L900–1260 内联播放状态机）、`store/useProject.ts`（L378, L1039–1089）

### `字幕大师` 对应现有文件

- `src-tauri/crates/subtitle-core/src/media/{server,ffmpeg}.rs`
- `src-tauri/src/media_ipc.rs`
- `src/modules/video-preview/{ipc,store,useVideoPlayback,VideoPlayerBar}.ts(x)`

## 2.2 “为什么 `ocr` 用起来更流畅”的根因与对比表

| 维度 | `paseo/ocr` | `字幕大师 v1.1.1` |
| --- | --- | --- |
| 播放引擎 | HTML5 `<video>` + 回环 HTTP/1.1 + FFmpeg fMP4 | 同源：HTML5 `<video>` + 回环 HTTP/1.1 + FFmpeg fMP4 |
| 时间轴拖动与非 Direct Seek | 滑动 150ms 防抖，快速拖动只保留最后一次请求 | `step={1}` 且每次 `onChange` 立即 `onSeek` → 非 Direct 每次调用 `startStream` 重启 FFmpeg（seek 风暴） |
| 滑块步长与快捷键 | `step={500}`，`−10s/−1s/+1s/+10s` 按钮；`←/→` ±1s、`Shift` ±10s、`Home`/`End`；`Space` 切换播放（`Timeline.tsx:72-93`） | `step={1}`；仅 `Space`/`M` 全局快捷键与上下条字幕跳转，缺方向键/`Home`/`End` 时间导航 |
| 暂停静态帧 | 暂停抽帧（JPEG 预览图，存在 IPC 往返） | 前端 `<canvas>` `captureFreezeFrame` 冻结帧，零延迟，天然适配 ASS DOM / PGS canvas 叠字 |
| 后端 `start_ms` 校验 | 严格校验，`server.rs:515-525` 风格：非法值或 `>= duration_ms` 返回 `400` 且不启动 FFmpeg，兼容 `mode=` 参数与 `clamp_start_ms` | `parse_saturating_u64().unwrap_or(0).min(MAX_START_MS)`，宽松钳制，无 400 拦截与时长上限校验 |
| `Cache-Control` | `serve_direct`（`server.rs:770-835`）200/206/HEAD 全部带 `Cache-Control: no-store` | FFmpeg fMP4 响应已有 `Cache-Control: no-store`；`serve_direct` 的 200/206/HEAD 响应缺失该头 |
| LRU 溢出 | `register`（`server.rs:264-322`）64 槽 LRU：全活跃受保护时显式淘汰/错误语义，不突破上限 | `MAX_REGISTERED_MEDIA = 64`，仅淘汰未受保护且无活跃流的最旧记录；全活跃时 `break` 后仍插入，会突破 64 槽上限 |
| 音频轨选择 | 固定 `-map 0:a:0?` | `probe_video` 优先默认音轨并记录 `audio_stream_index`，FFmpeg 按该索引映射 |
| FFmpeg 降级探测 | 强制同时存在 `ffmpeg + ffprobe` | 无 `ffprobe` 时对标准 MP4/M4V/MOV/WebM 优雅降级，MKV/HEVC 返回 `ffmpeg_required`（422 提示） |
| 前端组织结构 | `App.tsx` 内联播放状态机 + `store/useProject.ts` | 独立 `useVideoPlayback` hook + 跨页共享 zustand store（`video-preview/store.ts`） + `VideoPlayerBar.tsx` |

### 根因定位

`字幕大师` 当前 `src/modules/video-preview/VideoPlayerBar.tsx:307-316` 使用 `step={1}`（1 ms）且每次 `onChange` 立即调用 `onSeek`；而 `useVideoPlayback.ts:440-515` 中，非 Direct（`Remux` / `Transcode`）播放时 `seekToMs` 会直接调用 `startStream(target, forceTranscode, true)` 重启 FFmpeg。拖动进度条时每一小步都触发一次流重启，形成 **拖动 seek 风暴 / 卡顿**。

对比 `paseo/ocr`：滑块 `step={500}`，带 `−10s/−1s/+1s/+10s` 按钮及 `←/→` ±1s、`Shift` ±10s、`Home` / `End` 键盘导航；滑动与暂停抽帧也有 150ms 防抖。

## 2.3 可落地吸收项（推荐）vs 不建议照搬项

### P0：前端交互流畅度升级（收益最大、风险最低）

1. **解耦“拖动实时预览”与“提交重启流”**
   - 拖动过程中即时更新 store `timeMs`，让 ASS / PGS 叠字丝滑跟随；
   - 非 Direct 模式下做 `120–200ms` 防抖，或在 `onPointerUp` / `onKeyUp` 时提交一次 `startStream`；
   - Direct 模式继续即时写 `video.currentTime`，不引入延迟。
2. **补齐键盘导航与步进按钮**
   - 参照 `ocr Timeline.tsx:72-93`：`←/→` ±1s、`Shift` ±10s、`Home` / `End`；
   - 可选增加 `±1s / ±10s` 微调按钮；
   - 注意与现有全局 `Space` / `M` 快捷键不冲突，且在按钮/输入控件上不拦截原生行为。

### P1：后端低风险加固（从 `ocr media_server.rs` 挑选移植）

- `server.rs:515-525` 增加严格 `start_ms` 校验：非法值或 `>= duration_ms` 返回 `400` 且不启动 FFmpeg，同时兼容 `mode=` 参数与 `clamp_start_ms`。
- `serve_direct`（`server.rs:770-835`）为 200/206/HEAD 响应补齐 `Cache-Control: no-store`（FFmpeg fMP4 响应已有该头，可统一测试覆盖）。
- `register`（`server.rs:264-322`）64 槽 LRU 全活跃受保护时改为显式淘汰或错误语义，避免突破上限。
- 可选为 `MediaServer` 补充 `impl Drop` 兜底清理。

### 明确不要反向移植（`字幕大师` 现有设计更优）

- 不要照搬 `ocr` 暂停抽帧 JPEG：`字幕大师` 现有 `captureFreezeFrame` canvas 冻结帧零延迟、无 IPC 往返，且天然适配 ASS DOM 与 PGS canvas 叠字。
- 不要照搬 `ocr` 强制同时存在 `ffmpeg + ffprobe`：保留 `字幕大师` 无 `ffprobe` 降级探测与 `ffmpeg_required` 422 提示。
- 不要照搬 `ocr` 固定 `-map 0:a:0?`：保留 `字幕大师` 探测默认音轨 `audio_stream_index` 的映射策略。
- 不要照搬 `ocr` 在 `App.tsx` 内联状态机：保留 `字幕大师` 独立 `useVideoPlayback` + 跨页 zustand store。

### ASS / PGS 叠字适配红线

- 保持 store `timeMs` 始终为片源真实毫秒；非 Direct 模式时间换算继续走 `toRealTimeMs`。
- 保持 `<video>` 始终挂载不卸载（避免重新加载与叠字闪断）。
- 保留 `PgsVideoPreviewCard.tsx` 的 `pgsTrackCache` 与 HTTP 410 产物过期逻辑。

### 关于后续是否真的需要引入 `mpv`

若完成上述 P0 前端解耦后，对大码率 HEVC / MKV 频繁拖动仍觉得 FFmpeg 启动延迟不可接受，再另立项评估 `libmpv` 原生嵌入；需权衡跨平台动态库打包体积及 ASS / PGS 自定义叠字的集成成本。

---

# Part 3：推荐后续分步实施路线

## 轨道 A：播放器流畅度优化（小步快赢）

- **Step A1**：前端 seek 防抖解耦 + 键盘导航 / 步进按钮 + 单测（覆盖 Direct 即时 seek、非 Direct 防抖/提交、键盘操作与全局快捷键互不冲突）。
- **Step A2**：后端 `start_ms` 严格校验 / `no-store` / LRU 溢出加固 + 单测（400 不启动 FFmpeg、HEAD/206 缓存头、64 槽全活跃不突破上限）。

## 轨道 B：MCP 基础设施升级（套用 `ocr` 成熟代码）

- **Step B1**：`subtitle-core` 引入 `axum` / `sha2` / `if-addrs` 与 `auth` / `network` / `token_store` / `server` 底座（保持 `subtitle-core` 无 GUI 边界）。
- **Step B2**：协议层融合（`2025-06-18` + 兼容 `2025-03-26` + `ToolRegistry` 权限分级 + 保留 11 工具 / 12 MiB body / batch / `CancelSource` 提交闸门）与 `manager.rs` 骨架 / 撤权守护。
- **Step B3**：Tauri 5 个新 IPC（`get_mcp_status`、`apply_mcp_config`、`get_mcp_token`、`rotate_mcp_token`、`list_network_interfaces`，必要时保留旧命令别名）+ 旧配置平滑一次性迁移 + `McpSettingsModal.tsx` UI 升级与前后端测试收口。
