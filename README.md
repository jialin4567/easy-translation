# Subtitle Pipeline（字幕一站式处理工作台）

面向自建 NAS / VPS 的四步式暗黑字幕处理 Web 工作台，基于 **Next.js App Router + TypeScript + Tailwind CSS**。

前 3 步围绕 `.srt` 工作，第 4 步接收 `.ass` 并产出 Blu-ray PGS `.sup`：

| 步骤 | 路由 | 能力 |
| :--- | :--- | :--- |
| ① 清理与审阅 | `/clean` | SDH 杂项清理、AI 审阅、字幕分离、查找替换、大小写修复、歌词后置、QA 检查 |
| ② LLM 批量翻译 | `/translate` | OpenAI 兼容协议、多文件排队、断点续传、术语表与风格提示词 |
| ③ SRT 转 ASS | `/srt-to-ass` | 双语上中下样式、独立歌词样式、16:9 实时预览、字体加载、BOM + CRLF 导出 |
| ④ ASS 转 PGS | `/ass-to-pgs` | 将 `.ass` 渲染为 Blu-ray PGS `.sup`，支持字体检查、任务队列与产物保留 |

> 输入格式：第 1–3 步支持 `.srt`（自动兼容 UTF-8 / UTF-8 BOM / GBK 与 CRLF / LF）；第 4 步接收 `.ass`，输出 `.sup`。

## 界面预览

| ① 清理与审阅 | ② LLM 批量翻译 |
| :---: | :---: |
| ![清理与审阅](docs/screenshots/clean.png) | ![LLM 批量翻译](docs/screenshots/translate.png) |

| ③ SRT 转 ASS | ④ ASS 转 PGS |
| :---: | :---: |
| ![SRT 转 ASS](docs/screenshots/srt-to-ass.png) | ![ASS 转 PGS](docs/screenshots/ass-to-pgs.png) |

## 部署方式选择

| 场景 | 推荐方式 | 关键设置 |
| :--- | :--- | :--- |
| 公网 VPS / 通用服务器 | Docker Compose + 反向代理 | 保持 `BIND_HOST=127.0.0.1`，由反代提供认证后转发 |
| NAS / 局域网 | Docker Compose | 设 `BIND_HOST=0.0.0.0`，按需修改 `PORT` |
| Windows 本机直跑 | `start-windows.bat` | 安装 Node.js 20+ LTS，自行下载 `mkvtool` 放入 `bin\` |

---

## 功能概览

### ① `/clean` 清理与审阅

- **SDH / 听障字幕清理**：括号音效、说话人标签、全大写行、空块、粘连对白/歌词混排块等规则，内置预设并支持自定义规则组。
- **AI 审阅**：调用 OpenAI 兼容模型检查拼写、语法、标点、大小写与专有名词；建议逐条预览、可手动编辑、按不可变 `cueId` 应用。
- **手动修改覆盖层**：独立于 AI 审阅与歌词后置，随时清空恢复。
- **查找替换**：单条与批量规则、字面量 / 正则、大小写策略、行内 Diff 预览。
- **字幕分离**：把对白与歌词混排块拆分为独立子条目，保留父子关系与 QA 分组。
- **歌词后置**：识别音乐符号并将歌词块移动到合适位置。
- **QA 错误列表**：时间轴重叠、时长、CPS 等检查，支持定位跳转与原地编辑。
- **导出 / 送入下一步**：导出当前结果，或把文件送入第 2 / 3 步中转槽位。

### ② `/translate` LLM 批量翻译

- 统一 **OpenAI 兼容协议**，可配置多套模型方案、影视风格提示词与术语表。
- 多文件排队、每批条数、并发数可调；多文件与文件内批次共享同一并发预算。
- **IndexedDB 断点续传**：每批进度落盘，续翻不重复计费。
- 编号、占位符与样式标签保护；协议错误重试、HTTP 413 折半拆分、HTTP 504 独立超时重试。
- 逐条校对、错误标记、批量导出。

### ③ `/srt-to-ass` SRT 转 ASS

- 双语上中下样式、独立歌词样式（Lyric）与多套样式预设。
- 16:9 实时预览、设备画布切换、字幕越界提示。
- 服务端字体池（内置 + 自定义）按需加载；字体缺失时提示回退。
- 导出 UTF-8 BOM + CRLF 的 `.ass`，支持单文件或批量 ZIP。
- 一键把 ASS 送入第 4 步。

### ④ `/ass-to-pgs` ASS 转 PGS

- 将 `.ass` 渲染为 Blu-ray PGS `.sup`。
- 引擎：内置 `mkvtool`，可选 `ass2bdnxml`（需自行编译进镜像）。
- 支持分辨率 `1920x1080` / `3840x2160` / `1280x720`，帧率 `23.976` / `24` / `25` / `29.97` / `30` / `50` / `59.94` / `60`。
- 字体检查、缺失字体回退策略与用户确认。
- 任务队列、并发控制、超时、产物 TTL、终态元数据保留与 `[pgs]` 结构化日志。
- v1 一次渲染一个 ASS 文件。

---

## 快速开始

### Docker Compose（推荐）

要求：Docker 与 Docker Compose v2。

#### 快速启动

```bash
docker compose up -d
docker compose ps
docker compose logs -f
```

访问：`http://127.0.0.1:3080`（默认仅监听本机；`PORT` 控制宿主机映射端口，容器内固定 `3000`）。

> 首次使用 GHCR 预构建镜像时可先 `docker compose pull` 再 `docker compose up -d`；若本地缺少镜像且未先 pull，Compose 会按 `build:` 段自行构建。

#### 升级

```bash
docker compose pull && docker compose up -d
```

#### 开发者：本地构建

```bash
docker compose up -d --build
```

- 端口由 `BIND_HOST` / `PORT` 控制，默认 `127.0.0.1:3080:3000`。
- 公网 VPS 上**不要**把 `BIND_HOST` 设为 `0.0.0.0`（除非反向代理层已提供认证 / 访问控制）；NAS / 局域网直连时才改为 `0.0.0.0`。
- 镜像名默认 `ghcr.io/your-username/subtitle-pipeline:latest`，发布前请替换为你自己的 GitHub 用户名 / 仓库名（必须全小写）；首次由 Workflow 推送镜像后，请到 GitHub Packages 将包可见性设为 **Public**，否则其他机器 `docker compose pull` 会因未登录而失败。
- 健康检查：镜像内置 `HEALTHCHECK`，每 30 秒请求容器内 `GET /api/health`。
- 时区默认 `Asia/Shanghai`，日志使用 `json-file` 轮转（10 MB × 3）。
- 非 root 用户运行（uid `1001`）。
- 停止：`docker compose down`。

> `docker-compose.yml` 目前只显式注入 `TZ` 与 `NODE_ENV`。需要配置 LLM / PGS 变量时，请在 `environment` 下追加同名条目；若使用 `docker run`，可直接加 `--env-file .env`。

### Windows 本机直跑

没有 Docker 的 Windows 电脑可直接在本机运行全部四步。

1. 安装 [Node.js 20+ LTS](https://nodejs.org/)（安装包默认会加入 `PATH`）。
2. 双击项目根目录的 `start-windows.bat`。脚本会自动读取 `.env` 中的 `PORT`（无则默认 `3000`）与 `BIND_HOST`（无则默认 `127.0.0.1`）；首次运行执行 `npm install` 与 `npm run build`，随后把 `.next/static`、`public` 同步到 standalone 目录，再以 `node .next/standalone/server.js` 启动，服务就绪后自动打开浏览器。
3. 第 4 步 ASS → PGS 需要手动放置引擎：
   - 从 [MkvAutoSubset v5.6.4 Releases](https://github.com/MkvAutoSubset/MkvAutoSubset/releases/tag/v5.6.4) 下载 `mkvtool-windows-amd64.exe`；
   - 推荐放到项目 `bin\` 目录（`bin\mkvtool-windows-amd64.exe` 或 `bin\mkvtool.exe`）；也可直接放在项目根目录，脚本与服务端均会自动识别；
   - 回到页面点击「重新检测」。
   - 未放置时第 1–3 步仍可正常使用，脚本不会阻断启动。

> `mkvtool` 为 **GPL-3.0** 第三方二进制，不随仓库打包；源码与许可证信息见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`licenses/GPL-3.0.txt`](./licenses/GPL-3.0.txt)。

### 自定义字体

`docker-compose.yml` 已把宿主机 `./fonts` 只读挂载到 `/app/fonts/custom`：

```yaml
volumes:
  - ./fonts:/app/fonts/custom:ro
```

- 支持 `.ttf` / `.otf` / `.woff2` / `.woff`，单文件上限 50MB。
- 宿主机文件需对容器内 uid `1001` 可读，例如 `chmod 644 fonts/*.ttf`。
- 在「SRT 转 ASS」页面点击「刷新字体」即可看到自定义字体。
- 可在 `fonts/manifest.json` 中补充展示名与语言分组。

### 容器内访问本地模型（Ollama / LM Studio）

`docker-compose.yml` 已注入：

```yaml
extra_hosts:
  - "host.docker.internal:host-gateway"
```

在 `environment` 中声明精确的 `host:port`：

```yaml
environment:
  - ALLOWED_LOCAL_LLM_HOSTS=host.docker.internal:11434,host.docker.internal:1234
  - LLM_PROXY_TIMEOUT_MS=300000
```

页面中的模型接口地址填写 `http://host.docker.internal:11434/v1/chat/completions`（Ollama）或 `http://host.docker.internal:1234/v1/chat/completions`（LM Studio）。

> 只有 `ALLOWED_LOCAL_LLM_HOSTS` 精确命中的 `host:port` 才允许 HTTP 与私网地址；其余目标必须 HTTPS 且通过公网白名单与 SSRF 校验。

### Node.js 22+ 本地开发

```bash
npm ci
npm run dev
```

默认访问 <http://localhost:3000>，自动跳转到 `/clean`。

常用命令：

```bash
npm run dev         # 开发服务器
npm run build       # Next.js 生产构建（standalone）
npm test            # 合成样本单元测试
npm run lint        # ESLint
npx tsc --noEmit    # TypeScript 类型检查
```

> `next start`（即 `npm run start`）与 `output: "standalone"` 不兼容，会提示改用 standalone server。生产构建启动前先同步静态资源，再直接运行：
>
> ```bash
> cp -r .next/static .next/standalone/.next/static
> cp -r public .next/standalone/public
> PORT=3000 HOSTNAME=127.0.0.1 node .next/standalone/server.js
> ```
>
> Windows 用户直接双击 `start-windows.bat` 即可，脚本已内置上述同步与启动。

局域网访问开发服务器时可设置：

```bash
DEV_ALLOWED_ORIGINS=192.0.2.10 npm run dev
```

`192.0.2.10` 为 RFC 5737 文档示例地址，请替换为实际开发机地址。

---

## 环境变量

完整示例见 [`.env.example`](./.env.example)。

### 通用运行时

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `TZ` | Compose 中 `Asia/Shanghai` | 容器时区 |
| `BIND_HOST` | `127.0.0.1` | Compose 宿主机监听地址；NAS / 局域网直连改为 `0.0.0.0` |
| `PORT` | Compose `3080`；镜像内 `3000` | Compose 宿主机映射端口；容器内监听端口固定 `3000`（Windows 本机直跑时 standalone `server.js` 读取该值） |
| `HOSTNAME` | 镜像内 `0.0.0.0` | Next.js standalone 监听地址 |
| `NODE_ENV` | 镜像内 `production` | 运行模式 |
| `NEXT_TELEMETRY_DISABLED` | 镜像内 `1` | 关闭 Next.js 匿名遥测 |

### 字体目录

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `BUILTIN_FONTS_DIR` | 本地 `<cwd>/fonts-builtin`；镜像 `/app/fonts/builtin` | 内置字体目录 |
| `CUSTOM_FONTS_DIR` | 本地 `<cwd>/fonts`；镜像 `/app/fonts/custom` | 自定义字体目录 |

### LLM 代理

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `ALLOWED_PUBLIC_LLM_HOSTS` | 内置官方服务商域名 | 逗号分隔追加自定义公网中转站；设为 `*` 放行所有通过 SSRF 校验的公网 HTTPS 域名（不推荐） |
| `ALLOWED_LOCAL_LLM_HOSTS` | 空 | 精确匹配 `host:port`，逗号分隔；仅命中项允许 HTTP 与内网地址 |
| `LLM_PROXY_MAX_BODY_BYTES` | `2097152`（2MB） | 单次代理请求体上限；有效范围 1024–52428800 |
| `LLM_PROXY_TIMEOUT_MS` | `120000`（120s） | 上游非流式总超时；有效范围 1000–600000 |

内置公网服务商域名：`api.deepseek.com`、`openrouter.ai`、`generativelanguage.googleapis.com`、`api.openai.com`、`api.siliconflow.cn`、`api.groq.com`、`api.moonshot.cn`、`dashscope.aliyuncs.com`、`ark.cn-beijing.volces.com`、`api.x.ai`。

### PGS 渲染

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PGS_ENABLED_ENGINES` | 空（自动探测全部） | 逗号分隔：`mkvtool,ass2bdnxml` |
| `PGS_DEFAULT_ENGINE` | 空（按探测结果） | `mkvtool` 或 `ass2bdnxml` |
| `PGS_MKVTOOL_BIN` | 空（自动查 `bin/` 与 `PATH`）；镜像 `/usr/local/bin/mkvtool` | mkvtool 路径；Windows 本机可指向 `bin\mkvtool.exe` |
| `PGS_ASS2BDNXML_BIN` | `ass2bdnxml` | ass2bdnxml 路径（备引擎） |
| `PGS_FONT_DIR` | 空 | 额外字体目录，多个路径用系统分隔符（Linux/macOS `:`，Windows `;`） |
| `PGS_MAX_ASS_BYTES` | `10485760`（10MB） | 单份 ASS 大小上限；范围 1024–536870912 |
| `PGS_MAX_QUEUE` | `5` | 排队上限；范围 0–100 |
| `PGS_MAX_CONCURRENCY` | `1` | 并发渲染数；范围 1–8 |
| `PGS_JOB_TIMEOUT_MS` | `600000`（10 分钟） | 单任务超时；范围 1000–3600000 |
| `PGS_JOB_TTL_MS` | `3600000`（60 分钟） | `.sup` 产物保留时长；范围 1000–86400000 |
| `PGS_JOB_METADATA_TTL_MS` | `86400000`（24 小时） | 终态任务元数据保留时长；范围 1000–2592000000 |
| `PGS_MAX_TERMINAL_JOBS` | `50` | 终态任务记录条数上限；范围 1–500 |

### 本地开发

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DEV_ALLOWED_ORIGINS` | 空 | 仅 `next dev` 使用，逗号分隔允许访问开发服务器的来源 |

---

## 字体系统

### 内置字体

镜像内置于 `/app/fonts/builtin/`：

| 字体 | 文件 | 许可证 |
| :--- | :--- | :--- |
| Noto Sans SC（思源黑体 SC） | `NotoSansSC-Medium.ttf` | SIL OFL 1.1 |
| Noto Sans JP | `NotoSansJP-Medium.ttf` | SIL OFL 1.1 |
| Pretendard | `Pretendard-Medium.otf` | SIL OFL 1.1 |
| Roboto | `Roboto-Medium.ttf` | Apache-2.0 |
| Roboto Condensed | `RobotoCondensed-Regular.ttf` | Apache-2.0 |

界面标题另使用自托管的 `src/app/fonts/NotoSerifSC-700-subset.woff2`（SIL OFL 1.1），构建期不请求外部 CDN。

### 自定义字体

- 放入 `./fonts/`，Compose 只读挂载到 `/app/fonts/custom`。
- 支持 `.ttf` / `.otf` / `.woff2` / `.woff`，单文件上限 50MB。
- 隐藏文件、符号链接与非普通文件会被忽略。
- 可选 `fonts/manifest.json` 补充展示名与 `langGroup`。
- 请只使用 OFL / Apache-2.0 / MIT 等可自由再分发的字体；不要放入商业闭源字体。

完整说明见 [`fonts/README.md`](./fonts/README.md)、[`fonts-builtin/LICENSES.md`](./fonts-builtin/LICENSES.md) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## ASS → PGS 使用说明

1. 在第 3 步点击「送入第 4 步」，或直接在 `/ass-to-pgs` 上传 `.ass`。
2. 选择可用引擎（默认自动）、分辨率与帧率。
3. 检查字体：缺失字体可选择回退字体，或确认忽略并使用播放器默认字体。
4. 提交渲染任务，等待队列与渲染完成。
5. 下载 `.sup`；产物超过 `PGS_JOB_TTL_MS` 后会被自动清理。

默认限制：

- 单份 ASS 最大 **10MB**；
- 队列上限 **5**，并发 **1**；
- 单任务超时 **10 分钟**；
- `.sup` 产物保留 **60 分钟**；
- 终态任务元数据保留 **24 小时**，最多 **50** 条。

排障：

```bash
docker compose logs -f subtitle-pipeline | grep '\[pgs\]'
```

日志包含 `job created`、`job done`、`job failed`、`job cancelled`、`artifact_expired`、`metadata_evicted` 等事件；任务 ID 与错误详情会脱敏并截断。

---

## 安全基线

- `/api/llm-proxy` 仅接受 `POST`，目标路径必须以 `/chat/completions` 或 `/responses` 结尾。
- 公网目标强制 HTTPS，受 `ALLOWED_PUBLIC_LLM_HOSTS` 白名单约束；DNS 解析后固定 IP 建连并设置 `redirect: 'error'`，降低 DNS Rebinding 风险。
- 默认拦截私网、回环、链路本地、组播与云元数据网段；本地模型必须通过 `ALLOWED_LOCAL_LLM_HOSTS` 精确声明。
- API Key 仅保存在浏览器 `localStorage`，代理层不落盘、不打印 `Authorization` 或请求体；共用电脑使用后请点击「清除配置」。
- PGS 任务日志对 ID 与错误详情脱敏；每个任务使用独立临时目录，产物与元数据按 TTL 淘汰。
- 字体文件访问经过文件名白名单、`realpath` 与目录边界校验，阻止路径穿越与符号链接逃逸。
- 若经反向代理暴露到公网，请在反代层启用访问控制，并避免把 `ALLOWED_PUBLIC_LLM_HOSTS` 设为 `*`。

更多信息见 [`SECURITY.md`](./SECURITY.md)。

---

## 目录结构

```text
src/
  app/                    Next.js 页面与 API 路由
    clean/                /clean
    translate/            /translate
    srt-to-ass/           /srt-to-ass
    ass-to-pgs/           /ass-to-pgs
    api/                  health / llm-proxy / fonts / pgs
  modules/
    cleaner/              清理、AI 审阅、替换、拆分、歌词、QA
    translator/           LLM 批量翻译、批处理、断点续传
    ass-converter/        SRT → ASS、样式、预览、字体加载
    ass-to-pgs/           PGS 工作区与任务 UI
  lib/
    llm/                  LLM 客户端、配置存储、SSRF 防护
    pgs/                  PGS 配置、引擎、字体、任务管理
    serverFonts.ts        服务端字体扫描与安全读取
fonts-builtin/            5 款内置开源字体
fonts/                    自定义字体挂载目录（仅 README 入库）
bin/                      Windows 本机 mkvtool 放置目录（二进制不入库）
docs/screenshots/         README 界面预览截图
.github/workflows/        GHCR 多架构镜像发布
start-windows.bat         Windows 本机一键启动脚本
licenses/                 GPL-3.0 / OFL-1.1 / Apache-2.0 全文
tests/                    合成样本测试
```

### API 路由

| 路由 | 说明 |
| :--- | :--- |
| `GET /api/health` | 健康检查 |
| `POST /api/llm-proxy` | OpenAI 兼容 LLM 代理（SSRF 防护） |
| `GET /api/fonts` | 服务端字体列表 |
| `GET /api/fonts/file` | 受控字体文件读取 |
| `GET /api/pgs/capabilities` | PGS 引擎能力探测 |
| `POST /api/pgs/check-fonts` | ASS 字体检查 |
| `POST /api/pgs/jobs` | 创建渲染任务 |
| `GET/DELETE /api/pgs/jobs/[id]` | 查询 / 取消任务 |
| `GET /api/pgs/jobs/[id]/download` | 下载 `.sup` 产物 |

---

## 测试与质量门禁

```bash
npm test            # 合成样本单元测试
npx tsc --noEmit    # 类型检查
npm run lint        # ESLint
```

- `npm test` 使用 `vitest.config.ts`，仅运行 `tests/**/*.test.ts`。
- `tests/fixtures/` 为可入库的自制合成样本。
- `tests/fixtures-local/` 由 `.gitignore` 与 `.dockerignore` 忽略，供本地临时样本使用。

---

## 已知事项 / 后续计划

- PGS v1 一次渲染一个 ASS；`ass2bdnxml` 为可选备引擎，需自行编译进镜像。
- 内置 `mkvtool` 为 GPL-3.0 第三方二进制，镜像分发时请保留 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`licenses/GPL-3.0.txt`](./licenses/GPL-3.0.txt)。
- 应用本身不内置账号体系；公网部署请依赖反向代理认证或访问控制。
- 后续将继续补充 PGS 引擎兼容性、错误提示与更多合成测试样本。

---

## 开源许可证与第三方声明

- 本项目源码采用 **MIT License**，见 [`LICENSE`](./LICENSE)。
- 第三方工具、字体及完整许可证文本见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
- Docker 镜像内置 `mkvtool`（`MkvAutoSubset/MkvAutoSubset` v5.6.4，**GPL-3.0**）；对应源码与许可证信息见第三方声明。
- 内置字体采用 **SIL OFL 1.1** 或 **Apache-2.0**；全文见 `licenses/OFL-1.1.txt` 与 `licenses/APACHE-2.0.txt`。

---

## 致谢

- 批量翻译工作流设计参考 [`rockbenben/subtitle-translator`](https://github.com/rockbenben/subtitle-translator) 的交互与流程思路；
- AI 审阅交互参考 Subtitle Edit；
- PGS 渲染使用 [`MkvAutoSubset/MkvAutoSubset`](https://github.com/MkvAutoSubset/MkvAutoSubset) 提供的 `mkvtool`；
- 内置字体来自 Google Noto / Roboto、Adobe Source Han 与 Pretendard 开源项目。

本项目代码从零独立编写（Clean-room），遵循 MIT 协议开源。
