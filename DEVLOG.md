# DEVLOG

## 2026-12-21 工作日志

### 今日已完成

- **内置本地视频回环流媒体播放器与双页面实时字幕预览（`v1.1.0`，Commit `81cf994`）**
  - **Rust 媒体探测与回环流媒体服务（`subtitle-core::media` + `src-tauri/src/media_ipc.rs`）**：
    - 新增 `src-tauri/crates/subtitle-core/src/media/ffmpeg.rs` 与 `mod.rs`：复用 `mkvtool` 同款热探测机制（`FFMPEG_BIN` / `FFPROBE_BIN` → 程序目录与 `bin/` → 系统 `PATH`），支持 Windows `CREATE_NO_WINDOW` 与 `stdin(null)`；实现 `probe_video`（跳过封面图、优先默认音轨并记录 `audio_stream_index`、无音轨安全返回 `None`）及无 FFmpeg 时标准 MP4/M4V/MOV/WebM 优雅降级（MKV/HEVC 明确返回 `ffmpeg_required`）。
    - 新增 `src-tauri/crates/subtitle-core/src/media/server.rs`：零新增 HTTP 框架依赖手写 `127.0.0.1:0` 回环 HTTP/1.1 服务，含随机 32-hex Token 常量时间鉴权、`/media/<id>` 路径白名单、64 槽 LRU 与活跃保护、`Direct / Remux / Transcode` 三级策略、HTTP Range 206 / 416 / HEAD、FFmpeg 实时 fMP4 推流（10s 首包缓冲防假 200、读/写全链路 `write_all_cancelable` 响应取消、`start_kill` + `wait` 防僵尸进程）。
    - 新增 `src-tauri/src/media_ipc.rs` 并接入 `src-tauri/src/lib.rs`：注册 `prepare_video_playback`、`stop_video_playback`、`media_probe_capabilities` 3 个 IPC 命令（总 IPC 命令数增至 20 个），实现 `AppState` 惰性初始化、`epoch` 并发仲裁与 `RunEvent::Exit` 3s 优雅回收。全部后端改动经交叉审查核销通过（二审闭环 FFmpeg 写阻塞可取消 High 项）。
  - **前端跨页共享视频状态与播放器核心（`src/modules/video-preview/`）**：
    - 新增 `ipc.ts`、`store.ts`、`useVideoPlayback.ts`、`VideoPlayerBar.tsx`：SRT→ASS 与 ASS→PGS 跨页共享本地片源、进度与倍速/音量/静音偏好；实现 5 Ref 防竞态、过期流局部回收、双模式 `toRealTimeMs`、暂停冻结帧 `<canvas>` 防黑屏、`onError` 自动回退强制转码 1 次与全局 `Space`/`M` 快捷键。经交叉审查终审核销 R1–R4 与 React 19 `StrictMode` 生命周期边界。
  - **SRT 转 ASS 真实视频预览改造（`src/modules/ass-converter/AssWorkspace.tsx`）**：
    - 保留未加载视频时的原模拟画布；加载本地视频后无缝替换片源底图，自动对齐真实视频分辨率并接管单一时间源，实时叠加字体/双语/描边/`picture` 与 `letterbox` 模式/安全区与坐标 HUD，支持字幕上下条跳转续播（审查核销空字幕不遮挡视频画面）。
  - **ASS 转 PGS 双模式真实视频预览与纯前端 `.sup` 解码器**：
    - 新增 `src/modules/ass-to-pgs/lib/assPreviewParser.ts`（完整解析 PlayRes、样式表、Alpha 反转颜色与常用覆写标签）与 `src/modules/ass-to-pgs/lib/pgsDecoder.ts`（零依赖纯 TypeScript Blu-ray PGS `.sup` 解码器：PCS/PDS/ODS/END、BT.709/BT.601 YCbCr→RGBA、5 分支 RLE、跨包拼接、`crop` 与非 Normal 状态缓存失效）。
    - 新增 `src/modules/ass-to-pgs/components/PgsVideoPreviewCard.tsx` 并接入 `src/modules/ass-to-pgs/AssToPgsWorkspace.tsx`：支持与 SRT→ASS 共享本地视频，提供「渲染前 ASS 样式预览」与「渲染后真实 PGS 位图 (.sup)」双模式一键对比、隐藏字幕对照、同名改内容绑定隔离与 HTTP 410 产物过期自动联动（二审核销 High-1/2/3 与 Medium-1/2 全部 5 项）。
- **`v1.1.0` 发版、CI 修复与正式发布（Commit `26d3ad8` / `6856b0b` / Tag `v1.1.0`）**
  - 修复挂载文件系统 `.git` 偶发 `000` 权限，恢复 `main...origin/main` 与既有 `v1.0.1` tag 状态。
  - 同步升级 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md` 与 `CHANGELOG.md` 归档 `## [1.1.0] - 2026-12-21`。
  - 首次推送 `v1.1.0` 时在 CI `ubuntu-latest` 并发测试中触发既有 `mcp::tests::mcp_dispatch_lifecycle_cancels_uncommitted_export_on_shutdown_and_timeout` 场景 C 的 `80ms` 超时偶发竞态；已提交 `6856b0b` 放宽至 `500ms`/`800ms` 并断言 `after_commit_approved` 钩子命中（经交叉审查通过）后重推 `v1.1.0` 标签。
  - GitHub Actions 构建全绿通过（Run `50762048221`：`Check`、`Build windows-x64`、`Build macos-arm64`、`Build macos-x64`、`Release` 全部 `success`），`v1.1.0` 正式发布于 `https://github.com/jialin4567/easy-translation/releases/tag/v1.1.0`，已产出 `subtitle-master-1.1.0-windows-x64-setup.exe`、`subtitle-master-1.1.0-windows-x64-portable.zip`、`subtitle-master-1.1.0-macos-arm64.dmg`、`subtitle-master-1.1.0-macos-x64.dmg` 与 `SHA256SUMS.txt`。
- **今日收工基线验证**：
  - Rust：`cargo test --workspace` **179/179 通过**（`subtitle-core` 165 + `subtitle-master` 14，无警告）
  - 前端：`npx tsc --noEmit`、`npx eslint src tests` 通过；`npx vitest run` **32 文件 / 600 项通过**（新增 `tests/videoPreview.test.ts` 22 项、`tests/pgsPreviewDecoders.test.ts` 13 项、`tests/pgsVideoPreviewCard.test.ts` 15 项）；`npm run build` 通过；`git diff --check` 通过。

### 今日收工节点与后续接续

- **收工节点**：`v1.1.0` 内置视频播放器与 SRT→ASS / ASS→PGS 双页真实视频字幕预览已全部研发、交叉审查闭环、验证并完成 GitHub Release 正式发布（Windows / macOS 全平台产物已上线）。
- **后续接续**：
  1. 在 Windows / macOS 实机下载 `v1.1.0` 安装版/便携版回归验收 MP4（`Direct`）、MKV（`Remux`）、HEVC（`Transcode`）及 `.sup` 真实位图叠加效果。
  2. 按 `[Unreleased]` 规划按需推进 LLM 可选 `stream: true` SSE 流式保活开关或 PGS 渲染引擎进一步优化。

## 2026-12-18 工作日志

### 今日已完成

- **仓库权限修复**
  - 恢复 `.git` 对象及 `tests/llmProxyAndUsage.test.ts` 的异常 `000` 权限，恢复完整 `git status` / `git log` 与测试执行。
- **收口 `llmClient.ts` 无结构化 HTTP 400 边界审查遗留（100% 核销）**
  - 修复 `src/lib/llm/llmClient.ts` 括号包裹目标参数与独立旁述区分、逐行防跨换行绑定、token 前后参数名边界与句末句号区分、`STANDALONE_REASONING_TOKEN` 互斥分支防回溯、多行配对引号词法扫描器 `sanitizeQuotedTargets`（含连续反斜杠奇偶转义判定 `isEscapedAt`、整句引号旁述透传、英文撇号免疫与保留换行占位符）。
  - `tests/llmClient.test.ts` 扩充至 45 条用例，已通过终审交叉审查全部核销。
- **`v1.0.1` 待办 ④：文档与 Compose 收尾**
  - 重写 `README.md` 全面对齐当前 Vite + React 19 + Tauri v2 桌面端架构（桌面安装版与 Windows 便携版、macOS arm64/x64 与 `SHA256SUMS.txt`、无 Linux 桌面包、`mkvtool` 免重启热检测、本机 HTTP MCP 11 工具与客户端配置示例、全局代理三模式与 `usage` 统计、17 个 Tauri IPC 命令分组、真实目录结构与本地开发命令），清理全部过时 GHCR / Next.js / `/api/llm-proxy` 描述；同步修正 `README.md:222` 的 `LLM_PROXY_TIMEOUT_MS` 说明（仅对去除首尾空白后可解析为 `u64` 的越界值钳制至 `1000–600000` 毫秒，无法解析为 `u64` 的值含负数、小数、非数字或超出 `u64` 范围一律回退默认值 `180000` 毫秒，与 `src-tauri/crates/subtitle-core/src/llm.rs:1144` 实现一致）。
  - 更新 `docker-compose.yml` 清理已删除的 `docker-publish.yml`、`ghcr.io` 与旧 `/api/llm-proxy` 注释（通过 `docker compose config -q` 校验）。
  - 更新 `CHANGELOG.md`：保持当前发布版本 `1.0.0`，补齐 `[1.0.0]` 桌面端正式发布与 13 个 IPC 命令说明，将已完成待发项归类至 `[Unreleased]`（含新增 4 个 IPC 命令累计 17 个），并通过交叉审查核销。
  - 同步重写 `fonts/README.md` 与 `bin/README.md`（去除旧 Docker/`nextjs` 残留，适配 Tauri 桌面版与 Windows 便携包分发）。
- **`v1.0.1` 版本号升级与发版准备**
  - 同步升级 `package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md` 与 `CHANGELOG.md` 归档 `## [1.0.1] - 2026-12-18`，完成前后端全量验证通过。
- **今日收工基线验证**：
  - Rust：`cargo test --workspace` **150/150 通过**（`subtitle-core` 142 + `subtitle-master` 8）
  - 前端：`npx tsc --noEmit`、`npx eslint src tests` 通过；`npx vitest run` **29 文件 / 550 项通过**（其中 `tests/llmClient.test.ts` 45 项）；`npm run build` 通过。
  - 差异检查：`git diff --check` 通过。

### 今日收工节点与后续接续

- **收工节点**：`v1.0.1` 核心开发、文档收尾、版本号升级与发版准备全部完成（待办 ①–⑤ 及 1 条 `llmClient.ts` 审查遗留均已闭环，前后端全量验证通过）。
- **后续接续**：可直接推送 `main` 并打 `v1.0.1` tag 触发 `.github/workflows/build-desktop.yml` 产出 Windows / macOS 安装包进行实机回归验收。

## 2026-12-17 工作日志

### 今日已完成

- **仓库与 `.git` 权限修复**
  - 修复 `.git` 及工作区异常 `000` 权限，恢复 `git status` / `git log` / 提交正常运作（注意挂载文件系统新建 `.git` 对象偶发 `000` 权限，后续如遇 git 报权限错误可先 `find .git -type f ! -perm -u+r -exec chmod u+rw {} +`）。
- **`v1.0.1` 待办 ①：窗口标题栏动态版本号**（Commit `badce66`）
  - `src-tauri/src/lib.rs` 统一由 `app.package_info().version` 生成 `字幕大师 vX.Y.Z` 作为主窗口标题，并同步至 `app_info.version`，去掉硬编码版本来源；已通过单测与交叉审查。
- **`v1.0.1` 待办 ②：`mkvtool` 动态热检测与跨平台指引**（Commit `badce66`）
  - `src-tauri/crates/subtitle-core/src/pgs/{config,engine,manager}.rs` 实现免重启热扫描：`PgsEngineConfig::resolve_mkvtool_bin_now()` 在能力检测（`pgs_capabilities`）与渲染执行时实时重扫 `exe_dir` 与 `bin/`；支持官方 `mkvtool-osx-arm64` / `mkvtool-osx-amd64` 命名，并在双架构文件共存时按本机 target 架构优先匹配。
  - `src/modules/ass-to-pgs/components/MkvtoolHelp.tsx` 补齐 Windows / macOS / Linux 以及 Web / Docker 形态的说明指引。
- **`v1.0.1` 待办 ③：桌面端本机 HTTP MCP 服务（全量暴露）**（Commit `7ac869e`）
  - 新增纯 Rust 字幕清理与 SRT→ASS 核心模块 `src-tauri/crates/subtitle-core/src/subtitle.rs`（含安全 SDH 清理、严格时间戳解析、ASS 注入防护与 PGS 联动测试）。
  - 新增零外部服务端依赖的本机 Streamable HTTP（`2025-03-26`）MCP 服务模块 `src-tauri/crates/subtitle-core/src/mcp/{mod,protocol}.rs`，仅监听 `127.0.0.1:<port>`（默认 `8901`），全量暴露 **11 个工具**（`subtitle_app_info`、`subtitle_list_fonts`、`subtitle_clean_srt`、`subtitle_srt_to_ass`、`subtitle_pgs_capabilities`、`subtitle_pgs_normalize_ass`、`subtitle_pgs_check_fonts`、`subtitle_pgs_create_job`、`subtitle_pgs_get_job`、`subtitle_pgs_cancel_job`、`subtitle_pgs_save_job_sup`）。
  - 安全与稳定性加固：可选 Bearer Token 鉴权 + 字段级更新意图（`keep`/`set`/`clear`）与 `hasAuthToken` 脱敏视图；`.sup` 导出限定在 `<data_dir>/exports/` 且 Unix 使用 `openat`/`renameat`/`unlinkat`、Windows 使用 `NtCreateFile` / `SetFileInformationByHandle` 句柄绑定防路径穿越与 TOCTOU；流式 16 MiB 预算序列化（`BoundedJsonWriter`）；`PgsFsGate` 同步写入门闩与 `shutdown_app_services` 应用退出顺序（先永久封停 MCP 再排空清理 PGS）。
  - 前端新增 `src/components/McpSettingsModal.tsx`（开关、启动时自动开启、运行状态、连接地址一键复制、端口配置、可选 Bearer Token 脱敏与客户端 JSON 示例、已暴露工具清单），并挂载到 `src/components/PipelineHeader.tsx` 顶栏「···」菜单；新增 `tests/mcpSettingsModal.test.ts`。
- **`v1.0.1` 待办 ⑤：桌面端 LLM 重构、全局统一代理与思考参数 / `usage` 展示**（本轮提交）
  - **Rust 全局统一代理**：`src-tauri/crates/subtitle-core/Cargo.toml` 为 `reqwest` 启用 `socks` 与 `system-proxy`；`src-tauri/crates/subtitle-core/src/llm.rs` 实现 `Direct`（`no_proxy()`）/ `System`（原生系统代理 + 环境变量）/ `Custom`（`http`/`https`/`socks5`/`socks5h`）三模式与 `<data_dir>/llm-proxy-settings.json` 持久化（Unix `0o600`）、前置 RFC 3986 原始 URI 校验、凭据脱敏 `LlmProxySettingsView` 与意图更新 `LlmProxySettingsUpdate`、本地回环地址（含 `localhost.` 与 IPv4-mapped IPv6）自动直连、取消安全原子提交；`src-tauri/src/lib.rs` 暴露 `llm_get_proxy_settings` / `llm_update_proxy_settings`（已通过 `code-review` 终审）。
  - **前端核心层清理与增强**：删除未引用的旧文件 `src/lib/llm/ssrfGuard.ts` 及 `tsconfig.json` 排除项；彻底移除 `LlmConnectionMode` / `connectionMode`、`/api/llm-proxy`、`proxyEndpoint` 与旧白名单/CORS 提示文案，同时保持旧个人备份导入兼容；`lowLatencyMode` 扩展为同时注入 `reasoning_effort: 'low'` 与 `enable_thinking: false` 并支持 HTTP 400 分级剥离重试；新增 `extractLlmUsage` 兼容 Chat Completions / Responses / DeepSeek / Anthropic 缓存与思考 token 统计。
  - **共享全局代理 UI 与 `usage` 展示**：新增 `src/components/LlmProxySettingsSection.tsx`（跨弹窗/工作区共享串行队列与状态广播），替换 `TranslatorSettingsModal.tsx`、`TranslatorWorkspace.tsx`、`AiReviewModal.tsx` 中的旧代理/直连控件；`batchRunner.ts` 实现非负安全整数 + `BigInt` 精确 `accumulateLlmUsage` 与 `formatLlmUsageSummary`（含仅零值明细展示），翻译与 AI 审阅均展示输入/输出/总计/思考/缓存命中用量；新增 `tests/llmProxyAndUsage.test.ts`。
- **今日收工基线验证**：
  - Rust：`cargo test --workspace` **150/150 通过**（`subtitle-core` 142 + `subtitle-master` 8）
  - 前端：`npx tsc --noEmit`、`npx eslint src tests`、`npx vitest run`（**29 文件 / 536 项通过**）、`npm run build` 均通过。

### 今日收工节点与明日接续

- **收工节点**：今日目标（权限修复 + ① 窗口标题版本号 + ② `mkvtool` 热检测 + ③ 本机 HTTP MCP 全量暴露 + ⑤ 桌面端 LLM 重构与全局统一代理 + 思考参数/`usage`）已全部落地并完成本地提交。
- **明日第一切入点（极小审查遗留）**：
  - `src/lib/llm/llmClient.ts:389-520`：终审仅余 1 条无结构化路径 HTTP 400 的括号边界 Medium（`Unknown parameter: (temperature)\nreasoning_effort is supported` 与 `Unknown parameter: (reasoning_effort)` 的括号包裹 vs 独立旁述区分，以及避免跨换行绑定），明日开工先花 5 分钟收口并补齐这两条测试即可 100% 核销。
- **`v1.0.1` 剩余待办清单**：
  1. ~~窗口标题栏版本号~~（已完成）
  2. ~~`mkvtool` 热检测与跨平台指引~~（已完成）
  3. ~~本机 HTTP MCP 服务（全量 11 工具 + 设置弹窗）~~（已完成）
  4. **文档收尾**：更新 `README.md` / `docker-compose.yml` / `CHANGELOG.md`（去除过时 GHCR 说明，补充桌面版安装版/Windows 便携版、本机 HTTP MCP 与全局代理使用说明）
  5. ~~桌面端 LLM 重构、全局统一代理与思考参数/`usage` 展示~~（主体完成，仅余上述 1 条 `llmClient.ts` 括号文本回退小边界）
  6. **（低优先级 / 可选）`stream: true` SSE 保活接收**
  7. **打包实机回归验证与发布 `v1.0.1`**（重点在 Windows / macOS 实机验证系统代理、自定义 SOCKS5 代理、本机 HTTP MCP 接入 Cursor/T3 Code/Cherry Studio 及 `mkvtool` 热检测）

## 2026-12-16 工作日志

### 今日已完成

- **仓库与环境**
  - 修复仓库及 `.git` 权限异常，跑通前后端基线测试。
- **Tauri v2 桌面端 IPC 贯通**
  - 新增 `tauri.ts` IPC 桥接层，打通前端与 Tauri v2 全部 IPC。
  - 字体目录与字体二进制加载。
  - LLM 代理：支持 `Retry-After`、去 BOM、通过 `llm_cancel` 实现真实中断。
  - ASS → PGS：接入 7 个命令及原生 `.sup` 保存对话框。
  - 修复 `PgsEngineReasonCode` 的 `snake_case` 序列化。
  - 补齐 19 项前端 Tauri IPC 单元测试。
- **Windows 构建修复**
  - 修复 `windows-sys` 缺少 `Win32_Security` feature 导致的 `CreateJobObjectW` 编译报错。
- **发布与验证**
  - 删除过时的 `.github/workflows/docker-publish.yml`。
  - 新增 `.github/workflows/build-desktop.yml`，成功在 GitHub Actions 发布 `v1.0.0`：
    - Windows x64 安装版 `.exe`
    - Windows 绿色免安装便携版 `.zip`
    - macOS Apple Silicon `.dmg`
    - macOS Intel `.dmg`
    - `SHA256SUMS.txt`
  - 已在 Windows 实机完整验证 `v1.0.0` 绿色便携版（`subtitle-master-1.0.0-windows-x64-portable.zip`）：
    - 应用启动正常；
    - 内置字体池加载正常；
    - 重启后可识别 `bin\mkvtool-windows-amd64.exe`；
    - 自定义中转站 API 翻译调用（非流式）实测通过。

### 今日收工节点与明日接续

- **收工节点**：`v1.0.0` 发布与 Windows 实机验收闭环完成，今日工作到此收尾。
- **明日接续入口**：优先按下方 `v1.0.1` 待办清单顺序推进（从第 1 项开始）。

### 下个版本（v1.0.1 / 计划待办）

1. **窗口标题栏显示版本号**：在 Tauri 桌面窗口标题栏（`字幕大师 vX.Y.Z`，动态读取应用版本，避免硬编码）展示版本号（参考用户截图红框位置）。
2. **修复 `mkvtool` 热检测 Bug**：改造 `src-tauri/crates/subtitle-core/src/pgs/manager.rs`，让「重新检测」（`pgs_capabilities`）与渲染执行动态重新扫描 `exe_dir` 与 `bin/`，放入 `mkvtool` 后点击「重新检测」免重启即可生效；同步补全 `MkvtoolHelp.tsx` 中 macOS / Linux 对应的文件名指引。
3. **开放 MCP 接口（便于 AI 调用检查）**：设计并实现面向本机 AI 客户端的 MCP 接口（如 stdio 或仅监听 `127.0.0.1` 的可选开关服务），暴露版本/便携路径、字体池、PGS 引擎能力、ASS 字体预检、任务状态等检查与诊断工具。
4. **文档收尾**：更新 `README.md` / `docker-compose.yml` 中过时的 GHCR Docker 自动发布说明，补充桌面版（安装版与 Windows 绿色便携版）使用说明。
5. **桌面端重构 LLM 连接模式并新增全局统一网络代理（审阅 + 翻译共用）**：
   - 移除/替换桌面端遗留的旧 Web 概念与误导文案：去掉「服务端安全代理 / 浏览器直连」二选一，以及 `src/lib/llm/configStore.ts:120` 中过时的 `ALLOWED_PUBLIC_LLM_HOSTS` 环境变量提示（可同步清理未被引用的旧服务端文件 `src/lib/llm/ssrfGuard.ts`）；
   - 桌面端统一走 Rust 本地 HTTP 客户端（免 CORS），新增**全局共享的网络代理设置**，同时套用到「清理与审阅（`AiReviewModal.tsx`）」与「大模型翻译（`TranslatorSettingsModal.tsx` / `TranslatorWorkspace.tsx`）」两处，支持三种清晰模式：
     1. **直连**（不经代理，Rust 侧 `no_proxy()`）
     2. **跟随系统代理**（自动沿用 Windows/macOS 系统代理）
     3. **自定义代理**（支持填写 `http://` / `https://` / `socks5://` 代理地址，如 `http://127.0.0.1:7890`）
   - 涉及文件：`src-tauri/crates/subtitle-core/src/llm.rs`（增加代理模式与自定义代理 URL 支持，含 HTTP/SOCKS5）、`src/lib/llm/configStore.ts`、`src/lib/llm/llmClient.ts`、`src/lib/configExportImport.ts`、`src/modules/translator/TranslatorSettingsModal.tsx`、`src/modules/translator/TranslatorWorkspace.tsx`、`src/modules/cleaner/AiReviewModal.tsx`。
6. **（低优先级 / 可选优化）LLM 可选流式接收（`stream: true`）开关**：为慢思考推理模型或易触发 60–100s 网关超时的中转站提供 SSE 流式保活接收；收齐分片后仍按完整 JSON 解析。
