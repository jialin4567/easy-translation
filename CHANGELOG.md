# Changelog

本项目遵循语义化版本。当前发布版本为 `1.3.3`。

## [Unreleased]

### 后续规划

- **批量 MKV 混流 / 封装**：调研并合并集成 [`yaser01/mkv-muxing-batch-gui`](https://github.com/yaser01/mkv-muxing-batch-gui)，补齐字幕处理与 PGS 导出后的批量 MKV 封装闭环。
- **翻译第二批（顶部注释）**：可选文化梗 / 专有名词顶部注释生成（`{\an8}` 与 `<note id="N">` 协议），并与第 3 步 SRT 转 ASS 的顶部独立小号注释样式及视频预览联动。
- **Windows / macOS 实机回归清单**：按清单完成 Windows / macOS 实机回归验证。

## [1.3.3] - 2027-01-02

### 新增

- **LLM 可选 `stream: true` SSE 流式保活开关（全链路落地）**：
  - 模型方案新增可选 `streamKeepAlive`（Rust / Vault 字段 `stream_keep_alive`，默认关闭），贯通 Rust 后端（`vault.rs`、`llm.rs`、`ai_jobs/protocol.rs`、`ai_jobs/manager.rs`）与前端（`configStore.ts`、`tauri.ts`、`desktopVaultBridge.ts`、`configExportImport.ts`、`TranslatorSettingsModal.tsx`、`llmClient.ts`），覆盖方案持久化、严格配置导出/导入、幂等指纹与翻译设置界面。
  - 支持 `/chat/completions` 与 `/responses` 的 SSE 流式保活接收：通过 `Accept: text/event-stream, application/json` 协商，严格空行分帧，跨分片检测 BOM/CRLF 与终结/错误事件并立即提前收束；桌面端与浏览器端均设 20 MiB 原始字节上限，结构化归类 SSE 错误且不泄露上游原始 JSON，服务端不支持流式时自动回退普通 JSON。

### 优化与修复

- **PGS 渲染错误提示、兼容性测试样本与文档补全**：
  - Rust `pgs/manager.rs` 扩充确定性中文错误摘要（缺失字体变体含路径/引号噪声遮蔽与 160 字符上限、空事件/时间戳、不支持的分辨率/帧率、权限不足/磁盘已满），且不误命中正常 `fontselect:` 选择日志。
  - Rust `pgs/normalize.rs` 补充兼容性测试，覆盖 CJK 字体名、`@` 竖排字体、BOM/CRLF/CR、4 字节 GB18030（`𠀀`）、尾部 `&` 颜色及保留 `{\an8}` 的行内 `\fn` 回退。
  - 新增可复现多风格双语 ASS 测试样本 `tests/fixtures/bilingual-sample.ass`，扩充 `tests/pgsPreviewDecoders.test.ts` 的合成 `.sup` PGS RLE / crop / 多对象 / 清屏 / alpha / 错误用例，并在 `README.md` 补充 PGS 故障排查表、MCP 工作流与 SSE 流式保活说明。
- **CI GitHub Actions 升级至 Node 24**：`.github/workflows/build-desktop.yml` 升级 `actions/checkout@v6`、`actions/setup-node@v6`、`actions/upload-artifact@v7`、`actions/download-artifact@v8` 与 `softprops/action-gh-release@v3`（与已基于 Node 24 的 `Swatinem/rust-cache@v2` 保持一致），消除 Node.js 20 弃用警告。

## [1.3.2] - 2026-12-31

### 优化与修复

- **精简内置 ASS 预设**：移除冗余的 `cinema_4k_harmony` 与 `cinema_1080p_harmony` 内置预设，仅保留 `default` / `cinematic` / `large` / `box` 4 套基础内置预设；旧版本默认预设优雅回退为 `default`，用户自定义预设完全保留。
- **自定义字体目录可修改与恢复默认**：「SRT 转 ASS」与「ASS 转 PGS」字体设置区域新增「更改目录」与「恢复默认」按钮，配置持久化至 `<data_dir>/font-settings.json`，并通过共享快照零重启实时同步至 Tauri、PGS 与 MCP 的 `subtitle_app_info` / `subtitle_list_fonts`（同时保留 `<安装目录>\fonts` 兼容扫描与去重）。
- **统一字体统计口径**：修复 MCP `subtitle_list_fonts` 与前端 `dirs.custom_count` / `dirs.builtin_count` 统计不一致的问题，统一按家族去重后的实际可用条目计数。
- **修复中文标点 `strip_all` 模式文字粘连**：`！` / `？` / `!` / `?` 不再直接删除导致句中文字粘连，统一转为单空格，并修正保护标签相邻引号/括号的可见性判定。

## [1.3.1] - 2026-12-31

### 新增

- **多套自定义 ASS 样式预设系统（前后端 + MCP 同步升级）**：
  - 将单一 `custom` 槽位升级为多套自定义样式方案数组（`customStylePresets` + `defaultStylePresetId`，兼容旧版 `customAssStyle` 自动迁移与旧同步载荷），新增 Tauri `app_presets_load` 与基线增量同步，支持启动/窗口聚焦双向水合与并发冲突合并；
  - 「SRT 转 ASS」预设栏新增「另存为新方案」「保存当前修改」「重命名 / 删除 / 设为默认」管理与无障碍内嵌弹窗，新增双语独立图层下的中文/外语垂直边距（`primaryMarginV` / `secondaryMarginV`，`0..=2000`）编辑；
  - 新增 2 套只读影院内置预设：「4K 影院双语（鸿蒙）」（`3840×2160`）与「1080p 影院双语（鸿蒙）」（`1920×1080`）；
  - MCP 升级至 **25 个工具**：升级 `subtitle_list_style_presets`、`subtitle_save_style_preset`（多方案新建/更新/复制基准预设/设默认与严格 `anyOf` Schema 校验），新增 `subtitle_delete_style_preset`（受 `localProcess` 权限与无锁 `AtomicU8` 线性化授权提交保护）。
- **ASS 高级排版与统一中英文标点后处理**：
  - 新增 `autoFitLongLine`（超长行自动横向微缩防折行）、中/外语独立 `scaleX`（横向缩放）、双语拆分自动独立图层（中文 `Layer 1` / 外语 `Layer 0`）及默认错位 `MarginV`；高清及以上画布（`>= 1280×720`）统一写入 `YCbCr Matrix: TV.709`；界面字号上限放宽至 `220`、边距上限放宽至 `300`、描边/阴影支持 `0.5` 步进并修复间距重叠；
  - 新增统一中英文标点与标签清理规则引擎（`zhPunctuation` / `enPunctuation` / `cleanup` / `collapseLines`，支持 `keep_all`/`strip_all`/`keep_only`、词内缩写撇号保留、分隔符防粘连、去 HTML/ASS 标签与双语 1+1 合并折行），供 MCP `subtitle_derive_bilingual` 与翻译页导出后处理共用。
- **自定义字体双目录扫描、中文展示名与 `zh` 分组归类**：
  - 安装版同步扫描 `<AppData>/fonts`（优先）与 `<安装目录>/fonts`，界面直接展示真实生效目录并提供「打开字体目录」按钮；
  - 基于 OpenType `name` 表提取中文本地化名称（及中文文件名备注）到展示 `label`（保持 ASS `Style:` 与 PGS 匹配的规范 `family` 纯净），并通过 `cmap` 常用汉字三态探测 + 启发式升级 `zh`/`other` 分组归类与编辑器优先分组展示。

### 优化与修复

- **Windows / MCP 实测 Bug 修复**：
  - Windows MCP 路径白名单统一剥离 `\\?\` 长路径前缀并忽略盘符大小写（已于 `2d51db1` 落地）；
  - 修复 Windows `subtitle_export_file` 与 `subtitle_pgs_save_job_sup` 的 `os error 87` 与跨盘误报“硬链接不可用”问题（改用 `NtSetInformationFile(FileRenameInformation)` 句柄相对原子提交）；
  - 修复 `subtitle_ai_create_review_job` 传入 `profile` 未命中或重名歧义时静默回退旧模型的问题（改为明确报错）。

## [1.3.0] - 2026-12-30

### 新增

- **MCP 全量功能扩展（11 → 23 个工具）**：
  - **6 个异步 AI 工具**：新增 `subtitle_ai_list_profiles`（脱敏查询方案与模型名，严禁暴露密钥）、`subtitle_ai_create_review_job`、`subtitle_ai_create_translate_job`、`subtitle_ai_get_job`、`subtitle_ai_get_job_result`、`subtitle_ai_cancel_job`。统一接入 Rust 异步 AI 任务引擎，支持 `/chat/completions` 与 `/responses` 双协议、有界任务与 HTTP 并发、幂等键、产物字节预算与 TTL、HTTP 413 / 超长响应拆分重试与退避，并在关闭 MCP 或撤销 `aiTools` 权限时即时中止活跃任务。
  - **6 个非 AI 实用工具**：新增 `subtitle_list_style_presets`（查询内置与自定义 ASS 样式预设）、`subtitle_validate_timeline`（严格校验重叠、零/负时长、序号错乱、空文本与非法时间戳）、`subtitle_adjust_timeline`（精确有理数平移与帧率换算）、`subtitle_derive_bilingual`（一键衍生多版本纯中文/双语 `.srt` / `.ass` 与标点后处理）、`subtitle_video_probe`（加固版视频分辨率与精确帧率探测）、`subtitle_export_file`（导出 `.srt` / `.ass` / `.sup`，默认禁止覆盖）。
  - **原有 11 个工具升级**：`subtitle_clean_srt`、`subtitle_srt_to_ass`、`subtitle_pgs_normalize_ass`、`subtitle_pgs_create_job` 支持直接传入白名单 `filePath` 读取大字幕；`subtitle_srt_to_ass` 支持按 `preset` 名称一键套用样式预设；`subtitle_pgs_save_job_sup` 支持 `outputDir` 导出至授权白名单目录。
- **MCP Schema v3 四档精细权限与目录白名单**：
  - 新增四档独立权限开关：`readInfo`（只读信息）、`localProcess`（本地处理与渲染）、`aiTools`（调用付费 AI 接口，默认关闭防误扣费）、`fileAccess`（指定目录白名单文件读写，默认关闭）及 `allowedDirectories` 授权目录清单；旧 v2 配置自动保守迁移并持久化撤权守护。
  - 全新 MCP 设置弹窗支持四档独立开关、`@tauri-apps/plugin-dialog` 文件夹白名单单飞选择器与增删校验、付费 AI / 文件覆盖风险与 v2 升级提示，以及按四档分组的 23 工具清单。
- **Rust 权威模型密钥库与共享预设单一事实源**：
  - 模型方案与 API 密钥下沉至 Rust 权威密钥库（`<data_dir>/llm-profiles-vault.json`，权限 `0o600`、`O_NOFOLLOW`、`revision` 乐观并发、日志与错误全程脱敏、坏文件 fail-closed），并通过 6 个新 Tauri IPC 命令与桌面端同步桥保持前端无感同步（浏览器开发模式保留 `localStorage` 降级）。
  - 新增 `shared/builtin-presets.json` 作为单一事实源，前后端共用 4 套内置 ASS 样式预设与 6 套翻译提示词模板。

### 优化与修复

- **白名单文件读写安全加固**：新增 `mcp::fs_policy`，Unix 侧采用目录描述符逐段 `openat`/`O_NOFOLLOW` 读与 `mkdirat`/`linkat`/`renameat`/`unlinkat`/`fsync` 原子写入，Windows 侧采用卷根逐段 `NtCreateFile` + `WinFileIdentity` 校验，彻底防御符号链接与目录替换 TOCTOU 竞争；默认禁止覆盖已有文件。
- **并发与生命周期稳定性**：统一 `MCP → AI → media → PGS` 应用退出停服顺序；修正 MCP 直调路径提交/快照共享锁与异步 `spawn_blocking` 进度快照，消除 Tokio runtime time driver 饥饿与超时/取消归类竞态；修复 `TranslatorWorkspace` 的 ESLint `react-hooks/refs` 与依赖告警。

## [1.2.0] - 2026-12-29

### 新增

- **视频预览与媒体流升级**：
  - 进度条拖动与提交解耦：Direct 播放零延迟同步跳转，非 Direct（Remux / Transcode）统一 150ms 防抖提交并绑定播放源代次，切源、手动跳转或暂停自动作废旧手势，显著缓解拖动 seek 风暴。
  - 新增作用域内时间轴快捷键（`←` / `→` ±1 秒、`Shift+←/→` ±10 秒、`Home` / `End` 跳至首尾、`Space` 播放/暂停，且不干扰音量 / 倍速等控件）与 `-10s / -1s / +1s / +10s` 紧凑步进按钮。
- **MCP 服务底座与安全升级**：
  - 升级至 `axum 0.8` 无状态 Streamable HTTP 与 MCP `2025-06-18` 协议（兼容协商 `2025-03-26`）。
  - 保留全部 11 个字幕工具并按 8 个只读 / 3 个写入权限分级（补充工具注解）；新增五步顺序鉴权链（query 凭证 → Origin → Host → 强制 Bearer 常量时间比对 → 协议版本校验）、独立安全 `mcp_token` 存储（`0o600`，支持热轮换）、预写撤权守护（`mcp_revocation_guard.json`）与旧 `mcp-settings.json` 崩溃安全一次性迁移（默认只读）。
  - 支持多网卡监听选择（本机回环 / Tailscale 推荐 / 局域网 IP），并对局域网明文 HTTP 监听给出明确警告；全新 MCP 设置弹窗支持权限分级展示、独立草稿保存、按需读取与两步重置 Token、IPv6 地址与客户端配置复制。

### 优化与修复

- **媒体流服务加固**：后端严格校验 `start_ms`（非法值或 `>= duration_ms` 在启动 FFmpeg 前返回 `400`）与 HTTP 请求行；全部响应（含 Direct 与错误响应）补齐 `Cache-Control: no-store`；新增 64 槽分级 LRU 淘汰并取消被淘汰活跃流；同步 `Drop` + `shutting_down` 原子门禁，服务关闭后延迟连接返回 `503` 且不再启动 FFmpeg。
- **MCP 传输层加固**：`12 MiB` 请求体上限、32 并发过载 `503`、绝对请求头超时（含 CRLF/LF 流水线截留防护）与 Keep-Alive 空闲超时，路由前错误统一补齐 `Cache-Control: no-store`；缺失 `exports/` 延迟至提交闸门后创建，消除撤权删目录竞态。

## [1.1.1] - 2026-12-22

### 新增

- **翻译上下文与防主语猜错升级**：
  - 高级设置新增 **「下文行数」（Lookahead，默认 3、范围 0–10）**，批次请求附带紧随其后的只读下文参考（含 HTTP 413 单条去下文有界重试兜底）。
  - 高级设置新增可选 **「影片背景与人物备注」（上限 2000 字）**，注入全局系统上下文辅助判断人物称谓与代词指代。
  - 4 套内置影视翻译预设新增始终生效的「省略主语保守策略」：前后文无法确定指代对象时优先采用自然中文无主句，减少硬猜「他/她/你/我」。
- **精简原文冗余口语助词开关（默认关闭）**：
  - 高级设置新增独立开关，开启后动态注入英/韩/日填充词（`Uh/Um/Well/아/어/あの/えっと` 等）强控提示词规则与保守后处理兜底（保护独立情绪叹词、正常词汇与歌词行），并自动隔离翻译缓存指纹。

### 优化与修复

- **中文标点按输出模式自动分流（切换输出模式无需重翻）**：
  - **单译文模式**：自动将半角 `?`/`!` 规范为中文全角 `？`/`！`，仅在原文明确带有问号/叹号时保留，剥离大模型擅自补加的问号/叹号。
  - **双语模式**：中文行在预览表格、导出 `.srt` 与送入第 3 步 `SRT→ASS` 时自动彻底去除一切常规标点（句中停顿标点转单空格，精准保护 URL、数字小数点 `3.5`、时间 `10:30`、英文撇号、内联样式标签、歌词音符与舞台括号），且绝不覆盖用户手动编辑译文。
- **停顿禁脑补语气词与防重复堆砌铁律**：4 套内置影视预设新增始终生效规则，严禁原文无口语词时在正常停顿/空格处脑补「额、呃、啊、哦、嗯」，严禁单条内分句前连环堆砌重复语气词，并明确句尾附加问句（`all right? / okay? / right?`）防机械直译为「好的」；旧版 `v1.1.0` 未手改预设自动无感迁移至新版规则。
- **第 1 步清理防呆提示**：在「删除自定义符号」选项及管理弹窗补充提示，建议保留 `, . ? !` 等句型标点留给第 2 步 AI 翻译准确判断疑问与反问语气。

## [1.1.0] - 2026-12-21

### 新增

- **内置本地视频回环流媒体播放器（Rust `subtitle-core::media` + Tauri IPC）**：
  - 零额外 HTTP 框架依赖手写 `127.0.0.1:0` 本机回环 HTTP/1.1 服务，支持随机 Token 常量时间鉴权、`/media/<id>` 路径白名单、64 槽 LRU 注册表与活跃流保护。
  - 实现 `Direct / Remux / Transcode` 三级播放策略：兼容 MP4/WebM 走 HTTP Range 206 零开销直出；不兼容容器或音轨自动 FFmpeg 无损换壳（`Remux`）或低延迟 `libx264` 实时 fMP4 转码（`Transcode`），全程不落盘临时文件，含 10s 防假 200 首包缓冲、读写全链路可取消及应用退出 3s 防僵尸进程回收。
  - 复用 `mkvtool` 同款热探测机制自动识别本机 `ffmpeg` / `ffprobe`（环境变量 → 程序目录与 `bin/` → 系统 `PATH`）；无 FFmpeg 时自动优雅降级，原生 MP4/WebM 仍可 Range 206 直出播放，MKV/HEVC 提供明确安装指引。
  - 新增 3 个 Tauri IPC 命令：`prepare_video_playback`、`stop_video_playback`、`media_probe_capabilities`（总 IPC 命令数由 17 个增至 20 个）。
- **跨页共享本地片源与防竞态播放器核心（`src/modules/video-preview/`）**：
  - SRT 转 ASS 与 ASS 转 PGS 跨页共享已加载本地视频、进度与倍速/音量/静音偏好，切换步骤无需重选片源。
  - 支持双模式时间轴换算、Remux/Transcode 暂停冻结帧防黑屏、播放失败自动回退一次强制转码、以及全局 `Space`（播放/暂停）与 `M`（静音）快捷键。
- **SRT 转 ASS 真实视频字幕预览**：
  - 未加载视频时完整保留原有模拟画布；加载本地视频后无缝替换片源底层，自动读取真实视频分辨率并同步单一时间源，实时叠加预览字体、双语、描边、`picture` / `letterbox` 画布模式、安全区与坐标 HUD，支持字幕上下条跳转续播。
- **ASS 转 PGS 双模式真实视频预览与纯前端 `.sup` 位图解码**：
  - **渲染前「ASS 样式预览」**：完整解析 `.ass` 样式表、颜色（含 Alpha 反转）、九宫格对齐、边距与常用覆写标签（`\an`/`\pos`/`\b`/`\i`/`\fn`/`\fs`/`\c`/`\3c`/`\bord`/`\shad`/`\r`/`\N`），实时叠加在真实视频画面上。
  - **渲染后「真实 PGS 位图 (.sup)」**：内置零外部依赖纯 TypeScript Blu-ray PGS `.sup` 二进制解码器（`PCS/PDS/ODS/END`、BT.709/BT.601 YCbCr→RGBA、RLE 解码、跨包拼接与 `crop`），渲染完成后一键切换对比真实 `.sup` 位图流，支持隐藏字幕对照、同名内容绑定隔离与 410 产物过期自动联动。

## [1.0.1] - 2026-12-18

### 新增

- 桌面窗口标题栏动态显示版本号（`字幕大师 vX.Y.Z`）。
- 本机 HTTP MCP 服务与设置弹窗：
  - 仅监听 `127.0.0.1:<port>`（默认端口 `8901`），采用 Streamable HTTP（`2025-03-26`）：`POST /mcp`、`GET /health`（`/health` 免鉴权），默认地址 `http://127.0.0.1:8901/mcp`，支持可选 Bearer Token 鉴权。
  - 应用顶栏「···」菜单 →「MCP 服务」设置弹窗：开关、启动时自动开启、端口修改、Token 脱敏展示、一键复制连接地址与 `mcpServers` 客户端 JSON 配置（适配 Cursor / T3 Code / Cherry Studio 等）。
  - 全量暴露 11 个工具：`subtitle_app_info`、`subtitle_list_fonts`、`subtitle_clean_srt`、`subtitle_srt_to_ass`、`subtitle_pgs_capabilities`、`subtitle_pgs_normalize_ass`、`subtitle_pgs_check_fonts`、`subtitle_pgs_create_job`、`subtitle_pgs_get_job`、`subtitle_pgs_cancel_job`、`subtitle_pgs_save_job_sup`。
  - 配置持久化到 `<data_dir>/mcp-settings.json`，`.sup` 导出限定写入 `<data_dir>/exports/`。
  - 新增 Tauri IPC 命令 `mcp_get_status`、`mcp_update_settings` 管理 MCP 服务状态与设置。
- 桌面端新增全局共享网络代理设置（AI 审阅与翻译共用），支持 `direct`（直连）、`system`（跟随系统代理）、`custom`（自定义 `http://` / `https://` / `socks5://` / `socks5h://` 代理），并新增 Tauri IPC 命令 `llm_get_proxy_settings`、`llm_update_proxy_settings`；上述 4 个新增 IPC 命令使总命令数由 13 个增至 17 个。

### 优化与修复

- 修复 `mkvtool` 探测：`pgs_capabilities` 与渲染执行动态重扫可执行文件同级目录与 `bin/`，支持免重启热检测；补全 Windows / macOS（官方 `mkvtool-osx-arm64` / `mkvtool-osx-amd64` 等）文件名指引。
- 桌面端重构 LLM 请求链路：彻底移除旧 Web 代理、连接模式切换、公网白名单与 CORS 提示，所有 LLM 请求统一由 Rust 本地 HTTP 客户端发出并支持真实中断（`llm_cancel`）；`localhost` / `127.0.0.1` 自动直连；代理配置落盘 `<data_dir>/llm-proxy-settings.json`（Unix 权限 `0o600`），界面脱敏展示凭据；API Key 仍保存在桌面 WebView 本地 `localStorage`，导出个人配置备份时自动清空 Key。
- 新增低延迟思考参数（`reasoning_effort` / `enable_thinking`）自动分级剥离重试，并在翻译与 AI 审阅中实时展示 token `usage`（输入 / 输出 / 总计 / 思考 / 缓存命中）。
- 文档与配置收尾：重写 `README.md` 为桌面版结构与使用说明，补充 Windows 安装版/便携版、macOS DMG、`mkvtool` 热检测、MCP 服务、全局代理与 Tauri IPC / 工具概览；清理 `docker-compose.yml` 中过时的镜像与代理注释。

## [1.0.0] - 2026-12-16

正式发布 1.0.0 桌面版。

### 桌面端正式发布

- 基于 Vite + React 19 + TypeScript + Tailwind CSS + Tauri v2 构建本地四步字幕流水线桌面应用：**清理与审阅（`/clean`）→ 大模型翻译（`/translate`）→ SRT 转 ASS（`/srt-to-ass`）→ ASS 转 PGS（`/ass-to-pgs`）**，四步核心能力见下方 `0.1.0` 版本记录。
- 完成 Tauri v2 桌面壳与前端 IPC 贯通：Vite + React 19 前端通过 13 个 Tauri IPC 命令调用 Rust `subtitle-core` 核心层，支持标准安装与 Windows 绿色便携模式。
- 删除过时的 `docker-publish.yml` 工作流，新增 `.github/workflows/build-desktop.yml`（检查、Windows x64 / macOS arm64 / macOS x64 构建与 Release 发布）。
- 发布产物：Windows x64 安装版（`subtitle-master-{VERSION}-windows-x64-setup.exe`）与绿色便携版（`subtitle-master-{VERSION}-windows-x64-portable.zip`）、macOS Apple Silicon / Intel 安装包（`subtitle-master-{VERSION}-macos-arm64.dmg`、`subtitle-master-{VERSION}-macos-x64.dmg`），并附带 `SHA256SUMS.txt` 校验文件。

### 修复

- `/clean` 删除自定义符号时正确处理 `<i>`、`<b>` 等行内标签内部及跨标签边界的符号，修复 `<i>- Nursing supervisor</i>` 等场景。
- 撇号保护改为按相邻可见字符判断，跨标签缩写（如 `<i>don</i>'t`、`it'<i>s</i>`）不再误删，标签属性中的引号不受影响。
- 符号清理后循环剥离空 HTML 标签对并统一空行判定，避免 `<i></i>`、`{\an8}` 等空标签行残留。

## [0.1.0] - 2026-12-02

首个可自托管版本，完成四步字幕流水线闭环。

### 四步流水线

- **第 1 步 `/clean` 清理与审阅**
  - SDH / 听障字幕杂项清理预设，支持自定义规则组。
  - AI 审阅：拼写、语法、标点、大小写与专有名词建议，支持逐条预览与手动编辑。
  - 手动修改覆盖层，独立于 AI 审阅与歌词后置。
  - 查找替换：单条与批量规则、正则 / 字面量、预览高亮与行内 Diff。
  - 字幕分离：对白与歌词混排块拆分。
  - 歌词块后置重排与音乐符号识别。
  - 字幕 QA 错误列表、时间轴 / 时长 / CPS 检查与定位跳转。
- **第 2 步 `/translate` LLM 批量翻译**
  - 统一 OpenAI 兼容协议，支持多模型方案、影视风格提示词与术语表。
  - 多文件排队、每批条数与并发数配置。
  - IndexedDB 断点续传，续翻不重复计费。
  - 编号 / 占位符 / 样式标签保护；协议错误、HTTP 413、HTTP 504 分别处理与重试。
  - 逐条校对、错误标记与导出。
- **第 3 步 `/srt-to-ass` SRT 转 ASS**
  - 双语上中下样式、独立歌词样式（Lyric）与样式预设。
  - 16:9 实时预览、设备画布切换与字体实时加载。
  - 服务端字体池（内置 + 自定义）与缺失字体提示。
  - UTF-8 BOM + CRLF 导出，支持单文件与批量 ZIP。
  - 一键将 ASS 送入第 4 步。
- **第 4 步 `/ass-to-pgs` ASS 转 PGS**
  - 将 `.ass` 渲染为 Blu-ray PGS `.sup`。
  - 支持 `mkvtool` 与可选 `ass2bdnxml` 引擎，自动探测能力。
  - 分辨率（1920x1080 / 3840x2160 / 1280x720）与帧率选择。
  - 字体检查、缺失字体回退策略与用户确认。
  - 任务队列、并发控制、超时、产物 TTL 与终态元数据保留。
  - `[pgs]` 结构化日志，任务 ID 与错误详情脱敏。

### 字体与资源

- 内置 5 款开源字体：Noto Sans SC、Noto Sans JP、Pretendard、Roboto、Roboto Condensed。
- 自托管 Noto Serif SC 700 子集，用于界面标题，构建期不请求外部 CDN。
- 支持通过 `./fonts` 只读挂载自定义字体，单文件上限 50MB。
- 新增 `licenses/` 完整许可证文本与 `THIRD_PARTY_NOTICES.md`。

### 安全与部署

- `/api/llm-proxy` SSRF 防护：公网 HTTPS 白名单、固定 IP 建连、私网 / 回环 / 元数据网段拦截、`redirect: 'error'`。
- API Key 仅保存在浏览器 `localStorage`，服务端不落盘、不打印。
- PGS 字体文件访问经过文件名白名单、`realpath` 与目录边界校验。
- 多阶段 Docker 构建、非 root 用户运行、内置健康检查、时区与日志轮转。
- Docker 镜像内置 `LICENSE`、`THIRD_PARTY_NOTICES.md` 与 `licenses/`。

### 文档

- 重写 `README.md`，补齐四步功能、环境变量、字体系统、PGS 限制与安全基线。
- 新增 `SECURITY.md`、`CONTRIBUTING.md`、`CHANGELOG.md` 与 `.env.example`。
- 修正 `fonts/README.md` 内置字体清单。
