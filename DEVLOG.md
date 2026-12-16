# DEVLOG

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
