# 字幕大师 MCP 功能扩展路线图（已落地实现）

- **记录日期**：2026-12-29（需求归档） / 2026-12-30（全量实施完成）
- **状态**：已全量落地并通过全仓测试与审查门禁（工作区待提交；Windows `#[cfg(windows)]` 分支待 Windows 实机/CI 复验）
- **当前能力**：共开放 **23 个 MCP 工具**（原 11 个升级 + 6 个非 AI 新工具 + 6 个异步 AI 工具），配套 Schema v3 4 档权限开关、目录白名单描述符加固读写、Rust 权威模型密钥库与统一异步 AI 任务引擎。

---

## 实现落地总览（2026-12-30）

| 模块 | 核心落地路径 | 交付摘要 |
| --- | --- | --- |
| 共享内置预设 | `shared/builtin-presets.json`、`subtitle-core/src/presets.rs` | TS 与 Rust 共用 4 套内置 ASS 样式预设 + 6 套内置翻译提示词模板 |
| v3 4 档权限与撤权守护 | `mcp/{types,manager,protocol,server}.rs`、`src/components/McpSettingsModal.tsx` | `readInfo` / `localProcess` / `aiTools` / `fileAccess` + `allowedDirectories`，v2→v3 保守迁移，持久化撤权守护 |
| 加固目录白名单读写 | `mcp/fs_policy.rs` | Unix `openat`/`O_NOFOLLOW`/`linkat`/`renameat` + Windows `NtCreateFile`/`WinFileIdentity`，默认 `overwrite=false`，仅允许 `.srt`/`.ass`/`.sup` |
| Rust 权威模型密钥库 | `subtitle-core/src/vault.rs`、`src/lib/llm/desktopVaultBridge.ts` | `llm-profiles-vault.json`（`0o600`、`O_NOFOLLOW`、`revision` 乐观并发、脱敏视图）+ `app-presets-sync.json` 桌面同步桥 |
| 字幕校验/平移/衍生与视频探测 | `subtitle-core/src/subtitle_ops.rs`、`media/ffmpeg.rs` | 严格 SRT 时间轴校验、192-bit 精确帧率换算/平移、中英双语多版本衍生、加固版 `probe_video_for_mcp` |
| 统一异步 AI 任务引擎 | `subtitle-core/src/ai_jobs/{types,protocol,manager}.rs` | AI 校对与 AI 翻译异步任务（有界并发、幂等键、产物字节预算/TTL、413 拆分重试、取消/撤权中止、`MCP → AI → media → PGS` 停服） |

### 已开放的 23 个 MCP 工具

- **原有 11 个工具（已升级 `filePath` / `preset` / `outputDir`）**：`subtitle_app_info`、`subtitle_list_fonts`、`subtitle_clean_srt`、`subtitle_srt_to_ass`、`subtitle_pgs_capabilities`、`subtitle_pgs_normalize_ass`、`subtitle_pgs_check_fonts`、`subtitle_pgs_create_job`、`subtitle_pgs_get_job`、`subtitle_pgs_cancel_job`、`subtitle_pgs_save_job_sup`。
- **新增 6 个非 AI 工具**：`subtitle_list_style_presets`、`subtitle_validate_timeline`、`subtitle_adjust_timeline`、`subtitle_derive_bilingual`、`subtitle_video_probe`、`subtitle_export_file`。
- **新增 6 个异步 AI 工具**：`subtitle_ai_list_profiles`、`subtitle_ai_create_review_job`、`subtitle_ai_create_translate_job`、`subtitle_ai_get_job`、`subtitle_ai_get_job_result`、`subtitle_ai_cancel_job`。

---

## 一、核心必加权限（目前最缺的 2 块）

### 1. 软件内置 AI 校对与翻译权限（最关键）

- **查看模型配置（只读，不含密钥）**：
  - 允许查询软件“默认设置”中已配置的方案（例如“校对默认：DeepSeek”、“翻译默认：Gemini 3.8 Flash”），方便直接选用。
  - 只返回方案名 / 模型名，**严禁返回 API 密钥明文**。
- **发起 AI 校对任务**：
  - 支持传入字幕内容或文件路径。
  - 支持选用校对预设 / 模型。
  - 支持自定义校对规则。
- **发起 AI 翻译任务**：
  - 支持传入字幕（内容或文件路径）。
  - 支持选用翻译预设 / 模型。
  - 支持目标语言。
  - 支持单语 / 双语模式。
  - 支持双语上下顺序。
  - 支持中文是否保留 / 去除标点。
  - 支持术语表或翻译风格要求。
- **任务进度控制（异步机制）**：
  - 参照现有 PGS 渲染，提供查进度（已完成条数 / 总条数、当前状态、报错原因）、取结果和中途取消接口。
  - 整部电影翻译耗时数分钟，必须异步执行以避免超时断线。

### 2. 本地目录安全读写权限（省心且避免大字幕卡顿）

- **按文件路径读取字幕**：
  - 清理、校对、翻译、转 ASS、渲染 PGS 均支持直接传本地文件路径（例如 `F:\临时目录\字幕\...`），避免将几千行字幕全文塞入参数。
- **导出成品到指定目录**：
  - 允许将生成的 `.srt`、`.ass`、`.sup` 直接保存到用户指定目录。
  - 默认禁止覆盖原文件，除非用户明确开启覆盖选项。
- **配套安全机制**：
  - 在软件设置中增加“允许 MCP 访问的文件夹白名单”。
  - MCP 仅允许读写用户授权的白名单目录及软件默认导出目录（`<data_dir>/exports/`）。

---

## 二、强烈建议顺手加上的权限（体验显著提升）

### 1. 读取样式模板 / 预设（只读）

- 将软件中调好的双语排版模板（字体、字号、颜色、描边、底边距等）开放为“查询模板列表 + 按模板名一键套用”，免去调用方猜测样式参数。

### 2. 双语衍生与标点后处理

- 支持把同一份翻译结果一键输出多个版本（例如同时产出“纯中文带标点 `.srt`”和“中英双语中文去标点 `.ass` / `.srt`”）。
- 补充基础时间轴校验（检查重叠、空条、错乱序号）。
- 支持时间轴平移 / 帧率换算。

### 3. 视频规格探测（只读）

- 传入视频文件路径即可读取分辨率和帧率（如 `1920x1080` / `23.976`），为 `.sup` 蓝光字幕渲染自动提供影片参数。

---

## 三、面向后期新功能的通用设计（扩展性基座）

面向后续可能加入的批量处理、语音转字幕、OCR 识别、MKV 抽轨 / 封装（如 `mkv-muxing-batch-gui` 集成）等能力，提前统一两项基础设计：

### 1. 统一的异步任务模式

- 所有耗时操作统一遵循 `创建任务 → 查状态/进度 → 获取产物 → 取消任务` 的接口风格，便于外部 Agent 稳定接管后续任何新能力。

### 2. 软件设置 4 档权限开关（用户精细掌控边界）

| 权限档位 | 涵盖能力 | 默认状态 |
| --- | --- | --- |
| 只读信息 | 版本、字体、预设名、任务状态、视频参数 | 默认开 |
| 本地处理与渲染 | 清理、转 ASS、渲染 `.sup` | 默认开 |
| 调用付费 AI 接口 | 触发软件内置 DeepSeek / Gemini 校对与翻译 | 单独开关，防止误消耗额度 |
| 指定目录文件读写 | 仅限用户勾选的白名单目录 | 单独开关 |

---

## 四、当前代码基线与落地约束（供后续实施参考）

以下为当前仓库确认事实，供后续实施时定位与评估改造范围：

- **现有 MCP 工具定义与分发**：位于 `src-tauri/crates/subtitle-core/src/mcp/protocol.rs`（共 11 个工具：8 只读 + 3 写入），暂未接入 `llm.rs`。
- **AI 编排逻辑位置**：
  - 现有 AI 校对（`src/modules/cleaner/AiReviewModal.tsx`、`aiReviewProtocol.ts`）与 AI 翻译（`src/modules/translator/batchRunner.ts`、`protocol.ts`、`promptPresets.ts`）编排逻辑在前端 TypeScript 侧。
  - 通过 Tauri IPC `llm_request`（`src-tauri/src/lib.rs` → `src-tauri/crates/subtitle-core/src/llm.rs`）转发。
- **关键前置改造**：
  - 目前模型方案与 API Key 仅存于 WebView `localStorage`，Rust 端 MCP 无法读取。
  - 落地时需将配置 / 密钥安全同步或下沉至 Rust 端存储（只对 MCP 暴露脱敏后的方案名 / 模型名）。
  - 并结合白名单路径 `canonicalize` 防目录穿越校验与防覆盖默认策略。
