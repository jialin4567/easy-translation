# Security Policy

## 报告安全漏洞

请**不要**通过公开 Issue 披露未修复的安全问题。

推荐通过仓库托管平台提供的私密渠道报告：

- GitHub 仓库的 **Private vulnerability reporting / Security Advisory** 功能；
- 若仓库未开启该功能，请通过仓库维护者公开资料中的联系方式私下联系。

报告中请尽量包含：

- 受影响版本或提交；
- 复现步骤与最小化输入；
- 影响范围（例如 SSRF、路径穿越、拒绝服务、敏感信息泄露）；
- 可行的修复建议（如有）。

我们会在确认问题后尽快评估并回复。请在修复发布前避免公开细节。

## 支持范围

当前维护版本为 `0.1.x`。更早的本地实验版本不保证获得安全更新。

## 安全基线

### `/api/llm-proxy`

- 仅接受 `POST`，目标路径必须以 `/chat/completions` 或 `/responses` 结尾。
- 公网目标强制 HTTPS，并受 `ALLOWED_PUBLIC_LLM_HOSTS` 白名单约束；默认仅放行内置官方服务商域名。
- 通过 DNS 解析后固定 IP 建连，配合 `redirect: 'error'`，降低 DNS Rebinding 风险。
- 默认拒绝私网、回环、链路本地、组播、云元数据等受限网段。
- 本地 / 内网 LLM 必须通过 `ALLOWED_LOCAL_LLM_HOSTS` 精确声明 `host:port` 后才允许 HTTP。
- 请求体大小与上游超时分别由 `LLM_PROXY_MAX_BODY_BYTES`、`LLM_PROXY_TIMEOUT_MS` 限制。
- 代理层不打印 `Authorization` 请求头，也不记录请求体内容。

### LLM API Key

- API Key 仅保存在用户浏览器的 `localStorage` 中，不写入服务端磁盘或容器。
- 代理请求仅在内存中转发 Key，不落盘、不写日志。
- 共用电脑使用后，请在页面中点击「清除配置」。

### ASS → PGS

- 服务端日志对任务 ID 进行字符白名单过滤与截断，对错误详情做脱敏与长度限制。
- 每个渲染任务使用独立临时目录；产物按 TTL 自动清理，终态元数据按保留策略淘汰。
- 任务队列、并发、单份 ASS 大小、超时均可通过 `PGS_*` 环境变量限制。
- 字体文件访问经过文件名白名单、`realpath` 与目录边界校验，阻止路径穿越和符号链接逃逸。

### 部署建议

- 若通过反向代理暴露到公网，请在反代层启用访问控制（Basic Auth、Authelia、IP 白名单等）。
- 避免将 `ALLOWED_PUBLIC_LLM_HOSTS` 设为 `*`。
- 不要将真实 API Key、`.env`、真实剧集字幕或商业字体提交到仓库。
- 定期更新基础镜像与依赖，并关注第三方组件（如 `mkvtool`）的安全公告。

## 第三方组件

第三方工具与字体的许可证及来源见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
