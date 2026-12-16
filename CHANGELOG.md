# Changelog

本项目遵循语义化版本。当前发布版本为 `1.0.0`。

## [Unreleased]

### 计划 / 优化方向

- 桌面窗口标题栏动态显示版本号（`字幕大师 vX.Y.Z`）。
- 修复 `mkvtool` 热检测：`pgs_capabilities` 与渲染执行动态重扫 `exe_dir` 与 `bin/`，免重启生效；同步补全 macOS / Linux 文件名指引。
- 新增本机 MCP 检查接口（stdio 或仅监听 `127.0.0.1` 的可选服务），暴露版本/便携路径、字体池、PGS 引擎能力、ASS 字体预检、任务状态等诊断工具。
- 更新 `README.md` / `docker-compose.yml` 过时的 GHCR Docker 自动发布说明，补充桌面版（安装版与 Windows 绿色便携版）使用说明。
- **桌面端重构 LLM 连接模式并新增全局统一网络代理（审阅 + 翻译共用）**：
  - 移除/替换桌面端遗留的旧 Web 概念与误导文案：去掉「服务端安全代理 / 浏览器直连」二选一，以及 `src/lib/llm/configStore.ts:120` 中过时的 `ALLOWED_PUBLIC_LLM_HOSTS` 环境变量提示（可同步清理未被引用的旧服务端文件 `src/lib/llm/ssrfGuard.ts`）；
  - 桌面端统一走 Rust 本地 HTTP 客户端（免 CORS），新增**全局共享的网络代理设置**，同时套用到「清理与审阅（`AiReviewModal.tsx`）」与「大模型翻译（`TranslatorSettingsModal.tsx` / `TranslatorWorkspace.tsx`）」两处，支持三种清晰模式：
    1. **直连**（不经代理，Rust 侧 `no_proxy()`）
    2. **跟随系统代理**（自动沿用 Windows/macOS 系统代理）
    3. **自定义代理**（支持填写 `http://` / `https://` / `socks5://` 代理地址，如 `http://127.0.0.1:7890`）
  - 涉及文件：`src-tauri/crates/subtitle-core/src/llm.rs`（增加代理模式与自定义代理 URL 支持，含 HTTP/SOCKS5）、`src/lib/llm/configStore.ts`、`src/lib/llm/llmClient.ts`、`src/lib/configExportImport.ts`、`src/modules/translator/TranslatorSettingsModal.tsx`、`src/modules/translator/TranslatorWorkspace.tsx`、`src/modules/cleaner/AiReviewModal.tsx`。
- **（低优先级 / 可选优化）LLM 可选流式接收（`stream: true`）开关**：为慢思考推理模型或易触发 60–100s 网关超时的中转站提供 SSE 流式保活接收；收齐分片后仍按完整 JSON 解析。
- 继续完善 PGS 渲染引擎兼容性与错误提示。
- 补充更多可复现的合成测试样本与文档示例。

## [1.0.0] - 2026-12-03

正式发布 1.0.0。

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
