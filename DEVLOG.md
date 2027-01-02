# DEVLOG

## 2027-01-02 工作日志（CI Node 24 升级 + LLM SSE 流式保活开关 + PGS 错误提示/样本/文档补全收口）

- **CI Actions 升级至 Node 24（`.github/workflows/build-desktop.yml`）**：升级 `actions/checkout@v4` → `@v6`、`actions/setup-node@v4` → `@v6`、`actions/upload-artifact@v4` → `@v7`、`actions/download-artifact@v4` → `@v8`、`softprops/action-gh-release@v2` → `@v3`（与已基于 Node 24 的 `Swatinem/rust-cache@v2` 一致），消除 Node.js 20 弃用警告。
- **LLM 可选 `stream: true` SSE 流式保活开关（全链路落地）**：
  - 后端（`src-tauri/crates/subtitle-core/src/{vault.rs,llm.rs,ai_jobs/protocol.rs,ai_jobs/manager.rs}`）与前端（`src/lib/llm/{configStore.ts,desktopVaultBridge.ts,llmClient.ts}`、`src/lib/{tauri.ts,configExportImport.ts}`、`src/modules/translator/TranslatorSettingsModal.tsx`）贯通可选 `streamKeepAlive`（`stream_keep_alive`，默认关闭），覆盖模型方案持久化、Vault 同步、严格配置导出/导入、幂等指纹与翻译设置界面。
  - 支持 `/chat/completions` 与 `/responses` SSE 流式保活，`Accept: text/event-stream, application/json` 协商，严格空行分帧，跨分片 BOM/CRLF 终结检测与终结/错误事件立即提前完成，桌面端与浏览器端 20 MiB 原始字节上限，结构化 SSE 错误归类（不泄露上游原始 JSON）及普通 JSON 回退。
- **PGS 渲染错误提示、兼容性测试、合成样本与文档补全**：
  - Rust `pgs/manager.rs` 扩充确定性中文错误摘要（缺失字体变体含路径/引号噪声遮蔽与 160 字符上限、空事件/时间戳、不支持的分辨率/帧率、权限不足/磁盘已满），避免误命中正常 `fontselect:` 选择日志；
  - Rust `pgs/normalize.rs` 补充兼容性测试，覆盖 CJK 字体名、`@` 竖排字体、BOM/CRLF/CR、4 字节 GB18030（`𠀀`）、尾部 `&` 颜色与保留 `{\an8}` 的行内 `\fn` 回退；
  - 新增多风格双语 ASS 可复现样本 `tests/fixtures/bilingual-sample.ass`，扩充 `tests/pgsPreviewDecoders.test.ts` 的合成 `.sup` PGS RLE / crop / 多对象 / 清屏 / alpha / 错误用例，并在 `README.md` 补充 PGS 故障排查表、MCP 工作流与 SSE 流式保活说明。
- **v1.3.3 提交与发布收口**：上述改动提交为 Commit `1325bc5`（`feat(llm,pgs,ci): add optional SSE keep-alive, harden PGS diagnostics/samples, and upgrade CI to Node 24`）；同步全仓版本号至 `1.3.3`（`package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md`、`CHANGELOG.md`、`DEVLOG.md` 共 8 个文件），推送 `main` 与 `v1.3.3` 发布标签触发 GitHub Actions 自动构建与发布。
- **v1.3.2 Windows 实机反馈**：用户已安装 `v1.3.2` Windows 版，暂未发现问题。
- **全仓门禁验证**：
  - Rust：`cargo test --manifest-path src-tauri/Cargo.toml --workspace --locked` **602 passed, 0 failed**（`subtitle-core` 588 + `subtitle-master` 14）；`RUSTFLAGS=-Dwarnings cargo check --manifest-path src-tauri/Cargo.toml --workspace --locked` 通过（0 warnings）；
  - 前端：`npm run test`（Vitest）**42 files / 895 tests passed**；`npx tsc --noEmit`、`npm run lint`、`npm run build`、`git diff --check` 全部通过。
- **后续待办**：
  - 批量 MKV 混流 / 封装（`yaser01/mkv-muxing-batch-gui`）调研与集成；
  - 翻译第二批（`{\an8}` 顶部注释 / `<note id="N">` 协议）；
  - Windows / macOS 实机回归清单验证。

### 下一会话交接

- **CI 产物核对**：确认 GitHub Actions `v1.3.3` 构建全程零 Node 20 弃用警告，并下载 Windows / macOS 安装包。
- **下一功能方向二选一**：在批量 MKV 混流 / 封装（`yaser01/mkv-muxing-batch-gui`）与翻译第二批（文化梗 / 专有名词顶部注释 `{\an8}` / `<note id="N">`）之间确定下一阶段主线。
- **实机回归**：按清单完成 Windows / macOS 实机回归验证。

## 2026-12-31 工作日志（v1.3.1 真机验收通过 + v1.3.2 细节优化与发布收口）

- **v1.3.1 真机验收通过**：Windows 实机完成 `v1.3.1` 核心功能验收（多套预设管理、中文字体展示名、`strip_all` 标点后处理与 MCP 路径/导出修复），确认发布可用。
- **v1.3.2 细节优化全部审查闭环（Commit `2204c65`）**：
  - 移除冗余内置预设 `cinema_4k_harmony` 与 `cinema_1080p_harmony`，仅保留 `default` / `cinematic` / `large` / `box` 4 套基础内置预设；旧版本默认预设优雅回退为 `default`，用户自定义预设完全保留；
  - 字体设置区域（SRT 转 ASS 与 ASS 转 PGS）新增「更改目录」与「恢复默认」按钮，持久化至 `<data_dir>/font-settings.json` 并通过共享快照零重启实时同步至 Tauri、PGS 与 MCP `subtitle_app_info` / `subtitle_list_fonts`（保留 `<安装目录>\fonts` 兼容扫描与去重）；
  - 修复 MCP `subtitle_list_fonts` 与前端 `dirs.custom_count` / `dirs.builtin_count` 统计口径，统一按家族去重后的实际可用条目计数；
  - 修复中文标点 `strip_all` 模式下句中 `！`/`？`/`!`/`?` 直接删除导致文字粘连的问题，统一转为单空格并修正保护标签相邻引号/括号的可见性判定。
- **全量门禁验证**：Rust 565 passed / Vitest 42 files 859 passed / `npx tsc --noEmit` / `npm run lint` / `npm run build` 全部通过。
- **v1.3.2 发布准备**：同步全仓版本号至 `1.3.2`（`package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md`、`CHANGELOG.md`）。

### 下一会话交接

- **下一阶段重点**：**MKV 批量封装**（已完成现有媒体工具链摸底与三档工期评估，待确认目标档位及 `mkvmerge` 分发方式后启动阶段 0 架构设计）。
- **待真机/CI 关注项**：核对 GitHub Actions `v1.3.2` Windows/macOS 构建产物。

## 2026-12-31 工作日志（v1.3.0 实测修复 + 排版/标点引擎 + 多套 ASS 样式预设与字体中文名升级）

- **v1.3.1 正式版发布**：同步全仓版本号至 `1.3.1`（`package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md`、`CHANGELOG.md`），推送 `main` 与 `v1.3.1` 标签触发 `.github/workflows/build-desktop.yml` 自动构建与发布。
- **Windows / MCP 实测 Bug 修复**：
  - **Bug 1（`2d51db1`）**：Windows MCP 路径白名单统一剥离 `\\?\` 长路径前缀并忽略盘符大小写，修复授权目录匹配、存储与 UI 展示不一致问题。
  - **Bug 2**：修复 Windows `subtitle_export_file` 与 `subtitle_pgs_save_job_sup` 的 `os error 87` 与跨盘误报“硬链接不可用”问题，改用 `NtSetInformationFile(FileRenameInformation)` 句柄相对原子提交。
  - **Bug 4**：修复 `subtitle_ai_create_review_job` 传入 `profile` 未命中或重名歧义时静默回退旧模型的问题，改为明确报错。
  - **Bug 5**：安装版自定义字体双目录扫描（`<AppData>/fonts` 优先 + `<安装目录>/fonts` 兼容），界面展示真实生效目录并提供「打开字体目录」按钮。
- **ASS 排版升级**：新增双语独立图层下的 `primaryMarginV` / `secondaryMarginV`（`0..=2000`）、`autoFitLongLine`（超长行自动横向微缩防折行）、中/外语独立 `scaleX`、双语拆分自动独立图层（中文 `Layer 1` / 外语 `Layer 0`）及默认错位 `MarginV`；高清及以上画布（`>= 1280×720`）统一写入 `YCbCr Matrix: TV.709`；界面字号上限放宽至 `220`、边距上限放宽至 `300`。同步新增统一中英文标点与标签清理规则引擎（`zhPunctuation` / `enPunctuation` / `cleanup` / `collapseLines`，支持 `keep_all`/`strip_all`/`keep_only`、词内缩写撇号保留、分隔符防粘连、去 HTML/ASS 标签与双语 1+1 合并折行），供 MCP `subtitle_derive_bilingual` 与翻译页导出后处理共用。
- **`docs/ass-style-presets-upgrade-plan.md` 全部 4 阶段完成**：
  - **阶段 1（多套预设存储 + 影院内置预设）**：单一 `custom` 槽位升级为 `customStylePresets` + `defaultStylePresetId`，兼容旧 `customAssStyle` 自动迁移与旧同步载荷；`shared/builtin-presets.json` 新增 2 套只读影院预设「4K 影院双语（鸿蒙）」（`3840×2160`）与「1080p 影院双语（鸿蒙）」（`1920×1080`）。
  - **阶段 2（25 工具 MCP 与线性化提交）**：升级 `subtitle_list_style_presets`、`subtitle_save_style_preset`（多方案新建/更新/复制基准预设/设默认与严格 `anyOf` Schema 校验），新增 `subtitle_delete_style_preset`（受 `localProcess` 权限与无锁 `AtomicU8` 线性化授权提交保护）。
  - **阶段 3（双向水合与预设管理 UI）**：新增 Tauri `app_presets_load` 与基线增量同步、启动/窗口聚焦双向水合与并发冲突合并；「SRT 转 ASS」预设栏新增「另存为新方案」「保存当前修改」「重命名 / 删除 / 设为默认」管理与无障碍内嵌弹窗。
  - **阶段 4（OpenType 中文展示名与 `cmap` `zh` 分组）**：基于 OpenType `name` 表提取中文本地化名称（及中文文件名备注）到展示 `label`（保持 ASS `Style:` 与 PGS 匹配的规范 `family` 纯净），并通过 `cmap` 常用汉字三态探测 + 启发式升级 `zh`/`other` 分组归类与编辑器优先分组展示。
- **全仓门禁结果**：`RUSTFLAGS=-Dwarnings cargo check --workspace --locked`（0 warnings）、`cargo test --workspace --locked`（552 passed：`subtitle-core` 539 + `subtitle-master` 13）、`npx tsc --noEmit`、`npm run lint`、`npx vitest run`（40 files / 843 tests passed）、`npm run build` 全部通过。
- **后续待办**：
  - Windows 实机/CI 验证 `NtSetInformationFile` 与多预设/字体功能；
  - 按需发版 `v1.3.1`；
  - 批量 MKV 封装（`mkv-muxing-batch-gui`）调研与集成。

## 2026-12-30 工作日志（MCP 功能扩展全量落地：23 工具 / 4 档权限 / Rust 密钥库 / 异步 AI 引擎）

- **v1.3.0 正式版发布**：同步全仓版本号至 `1.3.0`（`package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md`、`CHANGELOG.md`），推送 `main` 与 `v1.3.0` 标签触发 `.github/workflows/build-desktop.yml` 自动构建与发布；相关提交为 `af0f046`（MCP 功能扩展全量落地）、`94c5ab8`（v1.3.0 版本号同步）、`aeed79c`（PGS 同毫秒终态淘汰热修），以及 `4e4e47a`（macOS `vault.rs` `E0617` 编译热修，并重建推送 `v1.3.0` 标签重新发版）。
- **macOS 编译热修（Commit `4e4e47a`）**：`Build macos-*` 复现 `src-tauri/crates/subtitle-core/src/vault.rs:1326` 的 `error[E0617]: can't pass u16 to variadic function`（macOS 上 `libc::mode_t` 为 `u16`，而 Linux 为 `u32`，不可直接传入可变参数 C 函数 `libc::openat`）。完成全仓 `src-tauri/` 下所有 `libc::` 与 `#[cfg(unix)]` 调用排查，确认仅此 1 处受影响（`fs_policy.rs`/`protocol.rs`/`token_store.rs` 均安全）；将 `0o600 as libc::mode_t` 改为 `0o600 as libc::c_uint`，经 `cargo test --workspace --locked`（473 passed, 0 failed）与独立代码审查通过后推送 `main` 并重建 `v1.3.0` 标签重新触发发版。
- **CI 竞态热修（Commit `aeed79c`）**：首次 `v1.3.0` CI 复现了 `src-tauri/crates/subtitle-core/src/pgs/manager.rs` 中 `deferred_cleanup_returns_evicted_and_expired_dirs_without_deleting_under_lock` 的同毫秒取消淘汰竞态（`max_terminal_jobs == 1` 且 `running`/`queued` 在同一毫秒结束时，按 `(finished_at, created_at)` 排序会在查找前把 `running` 自身淘汰）。修复为新增单调递增 `next_finish_seq` / `finish_seq`，按 `(finished_at, finish_seq, created_at)` 排序淘汰；在淘汰前捕获取消快照与去重后的 `not_started` `temp_dir`；并补充确定性冻结时钟回归测试 `cancelling_running_job_keeps_it_when_terminal_limit_ties_finished_at`。
- **架构评审**：开工前完成全仓基线调研与 `方案参谋` 独立架构盲审，前置吸收全部 8 项 P0/P1 安全与一致性约束（共享内置预设单一事实源、v2→v3 保守迁移与持久化撤权守护、目录描述符固定读写防 TOCTOU、Rust 权威密钥库防明文泄漏与 revision 冲突控制、异步 AI 任务并发与产物字节预算控制）。
- **Phase 1（基础底座：共享预设、4 档权限与安全文件策略）**：
  - **共享内置预设**：新增 `shared/builtin-presets.json` 与 `src-tauri/crates/subtitle-core/src/presets.rs`，TS（`src/modules/ass-converter/presets.ts`、`src/modules/translator/promptPresets.ts`）与 Rust（`subtitle.rs`）共用 4 套内置 ASS 样式预设与 6 套翻译提示词模板。
  - **v3 4 档权限与撤权闸门**（`mcp/{types,manager,protocol,server,mod}.rs`、`pgs/manager.rs`、`src-tauri/src/lib.rs`）：升级 Schema v3（`readInfo` / `localProcess` / `aiTools` / `fileAccess` + `allowedDirectories`），实现 v2→v3 保守迁移、`McpRevocationGuard` v3 持久化、`AuthorizationRequirements` 统一准入与 `execute_authorized_commit` 原子提交闸门，并将 PGS 过期目录清理移出鉴权锁。
  - **加固文件策略**（`mcp/fs_policy.rs`）：Unix 采用目录 FD 逐段 `openat`/`O_NOFOLLOW` 读与 `mkdirat`/`linkat`/`renameat`/`unlinkat`/`fsync` 原子导出，Windows 采用卷根逐段 `NtCreateFile` + `WinFileIdentity` 校验（其他平台 fail-closed），默认 `overwrite=false` 且仅允许 `.srt`/`.ass`/`.sup`。
- **Phase 2（核心取消注册表、Rust 权威密钥库与桌面端同步桥）**：
  - 将 `LlmCancelRegistry` 下沉至 `subtitle-core/src/llm.rs`；新增 `subtitle-core/src/vault.rs`（`LlmVaultStore` 落地 `llm-profiles-vault.json`，`0o600`/`O_NOFOLLOW`/`Debug` 与错误全面脱敏、单调 `revision`、坏文件 fail-closed；`AppPresetsStore` 落地 `app-presets-sync.json`）。
  - 接入 6 个 Tauri IPC 命令（`src-tauri/src/lib.rs`、`src/lib/tauri.ts`），新增 `src/lib/llm/{desktopVaultBridge,hydrationPersistGuard}.ts` 与 `tests/desktopVaultBridge.test.ts`，打通 `App.tsx` / `configStore.ts` / `TranslatorWorkspace.tsx` / `AssWorkspace.tsx` / `AiReviewModal.tsx` 桌面端权威同步与浏览器 `localStorage` 降级兼容。
- **Phase 3（纯 Rust 字幕与视频探测原语）**：
  - 新增 `subtitle-core/src/subtitle_ops.rs`：严格 SRT 时间轴校验（重叠/零负时长/序号错乱/空文本/非法时间戳）、192-bit 精确有理数平移与帧率换算、中文标点/省略号/保守口语词后处理，以及多版本双语衍生导出。
  - 升级 `subtitle-core/src/media/{ffmpeg,mod,server}.rs`：精确 `u128` 有理数帧率解析、精确 PGS 推荐参数，以及加固版 `probe_video_for_mcp`（`-protocol_whitelist file`、512KiB/64KiB 管道上限与入队/spawn 前超时取消检查）。
- **Phase 4（统一异步 AI 任务引擎）**：
  - 新增 `subtitle-core/src/ai_jobs/{mod,types,protocol,manager}.rs`：完整实现 AI 校对（`PreparedReviewCue` 强约束）与 AI 翻译（`<l id="N">` 锁定协议与标签掩码）编排，支持 `/chat/completions` 与 `/responses` 双协议、有界任务/HTTP 并发、可注入 `AiLlmExecutor`、`(kind, key)` 幂等键、全局产物字节预算与 TTL、413/超长响应拆分重试与退避、错误脱敏与优雅停机 `JoinHandle` 回收。
- **Phase 5（23 个 MCP 工具全量接入与生命周期联动）**：
  - 扩展 `McpContext` 挂载 `vault`/`presets`/`ai_jobs`，`shutdown_app_services` 统一按 `MCP → AI → media → PGS` 顺序停服，禁用 MCP 或撤销 `ai_tools` 时自动中止活跃 AI 任务。
  - 升级原有 11 个工具（`clean_srt`/`srt_to_ass`/`pgs_normalize_ass`/`pgs_create_job` 支持 `filePath`，`srt_to_ass` 支持 `preset`，`pgs_save_job_sup` 支持 `outputDir`），新增 6 个非 AI 工具（`subtitle_list_style_presets`、`subtitle_validate_timeline`、`subtitle_adjust_timeline`、`subtitle_derive_bilingual`、`subtitle_video_probe`、`subtitle_export_file`）与 6 个 AI 工具（`subtitle_ai_list_profiles`、`subtitle_ai_create_review_job`、`subtitle_ai_create_translate_job`、`subtitle_ai_get_job`、`subtitle_ai_get_job_result`、`subtitle_ai_cancel_job`），总计开放 **23 个 MCP 工具**；修正直调路径共享提交锁、异步 `spawn_blocking` 进度快照及超时优先于取消的判定顺序。
- **Phase 6（前端 4 档权限设置弹窗与全仓门禁验收）**：
  - 升级 `src/components/McpSettingsModal.tsx`、`src/lib/tauri.ts` 与 `tests/mcpSettingsModal.test.ts`（47 项）：提供 4 档独立权限开关、`@tauri-apps/plugin-dialog` 目录白名单单飞选择器与增删校验、付费 AI / 覆盖风险 / v2 保守升级提示及 4 档分组工具清单。
  - 修复 `TranslatorWorkspace.tsx` ESLint `react-hooks/refs` / `exhaustive-deps` 与 `tests/desktopVaultBridge.test.ts` 未使用导入。
- **全仓门禁验证**：
  - Rust：`cargo test --workspace --locked` **473 passed, 0 failed**（`subtitle-core` 461 + `subtitle-master` 12）；新增代码 0 警告，仅保留 `mcp/token_store.rs` 2 条既有 `dead_code` 警告；
  - 前端：`npx tsc --noEmit`（0 错误）、`npm run lint`（0 错误 / 0 警告）、`npx vitest run tests/`（**37 files / 759 tests passed**）、`npm run build` 全部通过。
  - 审查裁决放行备忘：Phase 1C 中 2 条非安全次要提示（同目录普通文件替换策略与非 Unix/Windows 第三平台 `#[cfg]` 测试门控）已核实核心安全闭环后由主控裁决放行；Windows `#[cfg(windows)]` 构建（`Build windows-x64`）现已在 GitHub Actions CI 通过（7m09s，产出 `setup.exe` 与 `portable.zip`），Windows 实机功能验证仍保留在待办中。
- **今日收工状态（`v1.3.0` 已重建标签触发重新发版）**：修复 macOS `vault.rs:1326` 编译错误（`4e4e47a`）后，已推送 `main` 并删除重推远端 `v1.3.0` 标签以触发 GitHub Actions 全平台构建与发布；此前 Windows `Build windows-x64` 已通过（7m09s，产出 `setup.exe` 与 `portable.zip`）。非阻塞 CI 提示：`actions/checkout@v4`、`actions/setup-node@v4`、`actions/upload-artifact@v4` 存在 Node.js 20 弃用警告。
- **后续接续**：
  - **跟进 `v1.3.0` CI 构建与发行版结果**：确认 GitHub Actions 上 `Build macos-arm64`、`Build macos-x64` 与 `Release` 任务顺利完成并产出 `v1.3.0` Release；后续择机升级 Actions 插件消除 Node 20 弃用警告。
  - 下一重点功能：调研并集成 `mkv-muxing-batch-gui` 批量 MKV 混流/封装能力；
  - 待办保留：翻译第二批（`{\an8}` 顶部文化/专名注释）、Windows/macOS 实机验证（含 `fs_policy.rs` Windows 分支实跑与 MCP 目录白名单验收）。

## 2026-12-29 工作日志（轨道 A 播放器流畅度 P0 + 媒体流服务加固 P1 + 轨道 B MCP 底座升级完成）

- **v1.2.0 正式版发布准备**：补全 `CHANGELOG.md` 的 `1.2.0` 版本记录并修正 `1.0.0` 日期与四步流水线摘要；新增 `scripts/extract-release-notes.mjs` 与 `tests/extractReleaseNotes.test.ts`，在 `.github/workflows/build-desktop.yml` 发布任务中自动从 `CHANGELOG.md` 提取发布说明（`body_path`）修复 GitHub Release 说明为空的问题；同步全仓版本号至 `1.2.0`。
- **归档**：`06fcf13` 收录 `2026-12-27` 的 OCR MCP 与播放器调研日志（`DEVLOG.md`、`docs/reference-ocr-mcp-and-player.md`）。
- **轨道 A 完成（Commit `34c9738`）**：
  - **前端播放器 P0**（`src/modules/video-preview/seekControl.ts`、`useVideoPlayback.ts`、`VideoPlayerBar.tsx`、`PgsVideoPreviewCard.tsx`、`AssWorkspace.tsx`）：
    - 进度条拖动与提交解耦：单调 gesture token 绑定 `videoActivationId`（切源 / 显式 seek / pause 自动失效），Direct 零延迟同步、非 Direct 150ms 防抖；
    - 作用域内时间轴快捷键（`←/→` ±1s、`Shift+←/→` ±10s、`Home`/`End`、`Space` 播放/暂停且不干扰音量/倍速/按钮）与 `-10s/-1s/+1s/+10s` 紧凑步进按钮；
    - 严格保留 ASS/PGS 红线（`toRealTimeMs`、`<video>` 常驻、`captureFreezeFrame`、PGS 缓存与 HTTP 410）。
  - **后端媒体流服务 P1**（`src-tauri/crates/subtitle-core/src/media/server.rs`、`src-tauri/src/media_ipc.rs`）：
    - 严格校验 `start_ms`（非法或 `>= duration_ms` 在 spawn FFmpeg 前返回 `400` + `Cache-Control: no-store`）及 3 段式 HTTP 请求行；
    - Direct 响应与错误响应统一补齐 `Cache-Control: no-store`；
    - 64 槽位分级 LRU 淘汰并取消被淘汰活跃流；
    - 同步 `Drop` + `shutting_down` 原子门禁，关闭后延迟连接返回 `503` 且不 spawn FFmpeg。
- **轨道 A 全量验证**：Vitest `35 files / 674 tests`、`npx tsc --noEmit`、`npm run lint`、`npm run build`、`cargo test --workspace`（`185 tests`）全部通过。
- **轨道 B 完成（Commit `d769f1b`）**：MCP 底座全面升级至 `axum 0.8` 无状态 Streamable HTTP 与 MCP `2025-06-18`（兼容协商 `2025-03-26`）：
  - **基础安全与存储（Step B1）**（`mcp/{types,auth,network,token_store}.rs`）：引入 `axum 0.8`/`sha2 0.11`/`if-addrs 0.13`（保持 `subtitle-core` 无 GUI）；五步顺序鉴权（query 凭证 400 → Origin 403 → Host 403 → 强制 Bearer SHA-256 常量时间比对 401 → `MCP-Protocol-Version` 400）；IPv4 网卡分类（Loopback/Tailscale 推荐/LAN/Other）；独立 `mcp_token` 文件（OS CSPRNG 32-hex、`0o600`、防符号链接/Windows 重解析点、原子首建与轮换）。
  - **协议层升级（Step B2a）**（`mcp/protocol.rs`、`pgs/manager.rs`）：保留全部 11 工具并按 8 只读 / 3 写入补充 `McpToolAnnotations`；按请求版本分流（`2025-06-18` 单信封、`2025-03-26`/无版本头保留 `≤32` batch 且保留已完成结果）；`AuthAdmissionGate` 统一撤权与写操作准入，缺失 `exports/` 延迟至 `CommitGate` 提交后创建（彻底消除撤权删目录 TOCTOU）；纯只读 `peek_job_readonly` 防预算预检误清过期任务。
  - **传输层与管理器（Step B2b / B2c）**（`mcp/{server,manager}.rs`）：`12 MiB` 请求体上限、32 并发 `503`、绝对请求头超时（含 CRLF/LF 流水线截留）与 Keep-Alive 空闲超时、路由前错误补齐 `Cache-Control: no-store`；`McpManager` 预写撤权守护 `mcp_revocation_guard.json`、旧 `mcp-settings.json` 崩溃安全一次性迁移（默认 `read_only`）、撤权优先预绑定回滚、独立后台无锁 `NotifyQueue` 与有界 `shutdown_for_app_exit`。
  - **IPC 与前端设置升级（Step B3）**（`mcp/mod.rs`、`src-tauri/src/lib.rs`、`src/lib/tauri.ts`、`src/components/McpSettingsModal.tsx`、`tests/mcpSettingsModal.test.ts`）：移除旧手写 HTTP 服务与遗留 IPC，切换为 5 个新 IPC（`get_mcp_status`/`apply_mcp_config`/`get_mcp_token`/`rotate_mcp_token`/`list_network_interfaces`）+ `mcp://status` 事件；保持 `MCP → media → PGS` 退出顺序；前端弹窗升级为独立草稿、网卡监听与明文 HTTP 警告、权限分级、按需 Token 读取与两步重置、IPv6 URL 与客户端配置复制及竞态防护。
- **轨道 B 全量验证**：Vitest `35 files / 689 tests`、`npx tsc --noEmit`、`npm run lint`、`npm run build`、`cargo check --workspace`、`cargo test --workspace`（`295 tests`：`subtitle-core` 281 + `subtitle-master` 14）全部通过。
- **收工与推送**：今日工作已完成，`ff25d97..bb66ab2`（轨道 A + 轨道 B + `DEVLOG.md`）已推送至 `origin/main`（`https://github.com/jialin4567/easy-translation.git`）。
- **后续接续**：
  - **新重点功能规划（下一阶段）**：调研并将 `https://github.com/yaser01/mkv-muxing-batch-gui`（MKV 批量混流 / 封装能力）合并集成到 `字幕大师` 中，补齐字幕处理 / PGS 导出后的批量 MKV 封装闭环；
  - 原有待办保留：翻译第二批（`{\an8}` 顶部文化/专名注释），以及按需实机回归（Windows/macOS、PGS 兼容性样本、LLM SSE keepalive）。
  - **MCP 功能扩展规划归档（需求待排期）**：已归档至 `docs/mcp-expansion-roadmap.md`，包含三块内容——① 内置 AI 校对 / 翻译异步任务（模型配置只读脱敏、创建进度结果取消接口）与本地目录白名单读写（默认防覆盖）；② 模板查询套用、双语衍生 / 标点后处理、时间轴校验平移与视频规格探测；③ 面向后续能力的统一异步任务模式与 4 档权限开关（只读 / 本地渲染 / 付费 AI / 白名单目录读写）。

## 2026-12-27 工作日志（收录 paseo/ocr 播放器与 MCP 可复用架构参考）

- **调研归档**：已完成对兄弟项目 `/home/wxkk/paseo/ocr` 的只读调研，并与 `字幕大师 v1.1.1` 逐项对比；完整迁移参考、文件坐标与实施路线已归档至 `docs/reference-ocr-mcp-and-player.md`。
- **MCP 结论**：`paseo/ocr` 的 `axum 0.8` 无状态 Streamable HTTP MCP 底座（`auth` / `network` / `token_store` / `server` / `protocol` / `manager` + `McpSection`）已有 **106 个 Rust 单测 + 18 个前端单测** 及 Windows 实机握手验证，可高复用套用至 `subtitle-core`；同时必须保留本项目 11 个字幕工具、12 MiB body 上限、JSON-RPC batch 及 `CancelSource`/`CommitGate`/`DispatchControl` 导出原子提交闸门，并处理默认端口 `8901` 与旧 `authToken`/`autoStart` 平滑迁移。
- **播放器核查结论**：确认 `paseo/ocr` **未使用 `mpv`/`libmpv`**，与本项目同为 HTML5 `<video>` + 本地回环 HTTP + FFmpeg fMP4 架构；体感更流畅的核心原因是本项目进度条 `step={1}` 且每次 `onChange` 立即重启 FFmpeg，导致非 Direct（`Remux`/`Transcode`）拖动出现 seek 风暴。优先落地“前端拖动预览与提交重启流解耦 + 方向键/步进导航 + 后端 `start_ms` 严格校验 / `no-store` / LRU 溢出加固”，并保留本项目更优的 canvas 冻结帧、无 `ffprobe` 降级探测与默认音轨选择。
- **今日状态**：仅完成只读调研与方案归档，**今日暂不开工改动源码**；工作区仅含纯文档记录，待下次开工时按需选择下述事项推进。
- **后续待办汇总（按推荐优先级）**：
  1. **播放器流畅度优化（轨道 A，小步快赢）**：P0 前端 seek 防抖解耦与键盘/步进导航 → P1 后端 `start_ms` 严格校验 / `no-store` / LRU 溢出加固（若完成后对大码率 HEVC/MKV 拖动仍有延迟诉求，再另立项评估 `libmpv` 嵌入）。
  2. **MCP 底座升级（轨道 B，套用 `paseo/ocr` 成熟代码）**：`subtitle-core` 引入 `axum`/`sha2`/`if-addrs` 与 `ocr` 成熟模块，融合协议层 `2025-06-18` 权限分级、独立 `mcp_token` + 撤权守护与 5 个新 IPC / `McpSettingsModal` UI 升级。
  3. **翻译质量第二批（跨模块）**：文化梗 / 专有名词顶部注释 `{\an8}` 联动（`<note id="N">` 协议、缓存与 SRT→ASS 顶部注释样式及视频预览叠加）。
  4. **低优先级与实机回归**：LLM 可选 `stream: true` SSE 流式保活开关、PGS 渲染引擎兼容性/测试样本补充，以及 Windows / macOS 实机验证（视频预览三种转码模式 + `.sup` 位图叠加、代理与 MCP 客户端接入）。

## 2026-12-22 工作日志（翻译核心质量升级第一批已完成）

> 基于 `v1.1.0` 实战翻译（欧美电影 `Proxies.2026`、韩剧 `Mary.Kills.People`）排查定案；其中「画面纯硬字幕缺失（原 SRT 无文本）」已确认超出纯文本翻译软件边界，明确忽略。

### 今日已完成（第一批 4 项全部落地并通过审查与全仓门禁验收）

1. **Bug #1：标点按输出模式自动分流 + 第 1 步防呆提示**
   - **提示词 + 翻译缓存层**：严禁混用英文半角 `?`/`!`，仅在原文明确带 `?`/`!` 时保留中文全角 `？`/`！`（原文无问号/叹号严禁擅自补加）；句号、逗号、分号、冒号、引号、书名号省去；后处理自动将模型偶发半角 `?`/`!` 规范为全角。
   - **输出/预览/送入第 3 步实时分流（切换输出模式无需重翻）**：
     - **单译文模式**：保留规范中文全角 `？`/`！`；
     - **双语模式**：中文行自动彻底去除一切常规标点（`?？!！,，.。;；:：、` 引号/书名号等；句中停顿标点转单空格，严格保护小数点 `3.5`、时间 `10:30`、内联标签与歌词音符 `♪♫`）。
   - **第 1 步清理防呆提示**：在自定义移除符号处提示「建议保留 `, . ? !` 等句型标点喂给第 2 步翻译，避免破坏反问/断句语境（如 `Someone will be with you shortly, all right?` 去标点后被误译为「好的」）」。
2. **问题 5：停顿禁脑补语气词 & 禁单条重复堆砌语气词铁律（默认始终生效）**
   - 内置提示词新增始终生效铁律：原文正常停顿、换行折叠空格、逗号或断句一律用单个空格自然断句，原文无语气词时严禁脑补添加「额、呃、啊、哦、嗯」；严禁单条内连续/多次在分句前堆砌语气词（如韩剧 `아, ... 아, ...` 译成 `啊 您要这么做吗? 啊 那感情好啊 好的`）；补充句尾附加问句（`all right / okay / right / huh`）防机械直译成「好的」规则。
3. **问题 4：精简原文冗余口语助词独立开关（默认关闭）**
   - 翻译高级设置新增「精简冗余口语助词」开关（**默认关闭**，持久化至配置）；
   - 开启后由翻译引擎动态注入强控提示词（覆盖英语 `Uh/Um/Er/Ah/Oh/Well/Like/You know`、韩语 `아/어/음/그`、日语 `あの/えっと/ええ` 禁用词清单 + 情绪独立句白名单 + 正反范例），并配合保守后处理兜底（仅清理句首或分句前紧跟正文的孤立 `额/呃` 及重复填充 `啊`，不误伤独立单字情绪句）。
4. **问题 1：减少省略主语猜错（上下文升级 + 无主句保守策略）**
   - 翻译引擎新增**「下文参考行数（Lookahead，只读不翻译）」**（如默认 3 行，上文默认 3–5 行可调），补齐批次边界前后对话上下文；
   - 翻译面板新增可选**「影片/人物背景备注」**输入框（注入全局系统上下文，降低代词“他/她/你/我”猜错率）；
   - 内置提示词补充「无主句保守策略」：上下文无法确定省略主语时，优先用自然中文无主句（如「已经走了」「没看见」），严禁硬猜代词。

- **全仓门禁验证基线与 `v1.1.1` 发版收口（Commit `ef38921` / Tag `v1.1.1`）**：
  - 改动文件：`src/modules/translator/{promptPresets,srtCodec,resumeStore,protocol,batchRunner,TranslatorWorkspace}.ts(x)`、`src/modules/cleaner/CleanerWorkspace.tsx`，新增 `tests/srtCodecPunctuationAndFillers.test.ts`（27 项）与 `tests/translatorContextAndOptions.test.ts`（19 项），并将 `v1.1.0` 4 套影视模板历史默认正文纳入 `V1_1_BUILTIN_PROMPT_CONTENT` 精确无感升级基准。
  - Rust：`cargo test --workspace` **179/179 通过**（`subtitle-core` 165 + `subtitle-master` 14，无警告）。
  - 前端：`npx tsc --noEmit`、`npx eslint src tests` 通过；`npx vitest run` **34 文件 / 646 项通过**；`npm run build` 与 `git diff --check` 通过。
  - 审查放行记录：Step 1 终审通过、Step 3 一审通过；Step 2 终审核销 HTTP 413 去下文兜底与 JSON 转义/长上文译文核心估算后，剩余 1 条 1 字节边界下 13 字节参考区头差值（相对 2 MiB 上限仅 0.0006%）由主控按规则裁决放行。
  - 同步升级版本号至 `v1.1.1`（`package.json`、`package-lock.json`、`src-tauri/tauri.conf.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`README.md`、`CHANGELOG.md`）并推送 `main` 与 `v1.1.1` 标签触发 `.github/workflows/build-desktop.yml` 自动构建。

### 明日接续规划（第二批 · 进阶跨模块功能）

5. **问题 3：可选文化梗 / 专有名词顶部注释 + SRT→ASS `{\an8}` 联动**
   - 扩展翻译协议支持可选 `<note id="N">` 注释字段与缓存，不污染主台词；送入第 3 步 SRT→ASS 时自动生成顶部 `{\an8}` 独立小号注释样式并支持视频预览叠加。

---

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
