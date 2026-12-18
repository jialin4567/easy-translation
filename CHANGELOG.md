# Changelog

本项目遵循语义化版本。当前发布版本为 `1.0.0`。

## [Unreleased]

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

### 后续规划

- **（低优先级 / 可选优化）LLM 可选流式接收（`stream: true`）开关**：为慢思考推理模型或易触发 60–100s 网关超时的中转站提供 SSE 流式保活接收；收齐分片后仍按完整 JSON 解析。
- 继续完善 PGS 渲染引擎兼容性与错误提示，补充更多可复现的合成测试样本与文档示例。
- 完成 Windows / macOS 实机回归并正式发布 `v1.0.1`。

## [1.0.0] - 2026-12-03

正式发布 1.0.0。

### 桌面端正式发布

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
