# Contributing

感谢参与 Subtitle Pipeline。提交变更前请先阅读本指南。

## 开发环境

- **Node.js 22+**（与 Dockerfile 的 `node:22-alpine` 保持一致）
- npm（使用仓库内 `package-lock.json`）
- 可选：Docker / Docker Compose，用于验证镜像构建与部署

## 本地开发

```bash
npm ci
npm run dev
```

默认访问 <http://localhost:3000>，会自动跳转到 `/clean`。

如需局域网访问开发服务器，可设置：

```bash
DEV_ALLOWED_ORIGINS=192.0.2.10 npm run dev
```

`192.0.2.10` 为 RFC 5737 文档示例地址，请替换为实际开发机地址。

## 提交前验证

```bash
npm test            # 合成样本单元测试
npx tsc --noEmit    # TypeScript 类型检查
npm run lint        # ESLint
```

可选：

```bash
docker compose build
```

说明：

- `npm test` 使用 `vitest.config.ts`，仅运行 `tests/**/*.test.ts`。
- `tests/fixtures-local/` 仅用于本地临时样本，已被 `.gitignore` 与 `.dockerignore` 忽略。

## 代码约定

- 保持现有目录结构与命名风格：页面在 `src/app/`，业务模块在 `src/modules/`，共享库在 `src/lib/`。
- 核心逻辑优先写成纯函数，并补充对应单元测试。
- 新增环境变量时，同步更新 `.env.example`、`README.md` 与相关配置解析代码。
- 涉及 LLM 代理、字体文件访问、PGS 任务管理时，请保持现有安全边界，不要放宽 SSRF、路径穿越或资源限制校验。

## 提交内容限制

**严禁提交以下内容：**

- 真实 API Key、`.env`、私钥或任何凭据；
- 受版权保护的真实电影 / 剧集字幕样本；
- 微软雅黑、微软黑体等闭源商业字体；
- 含有真实局域网 IP、个人绝对路径或内网服务地址的日志与截图；
- `tests/fixtures-local/` 等本地临时样本、`fonts/` 下未授权的自定义字体，以及本地调试资料。

允许提交：

- 自制合成字幕样本（放在 `tests/fixtures/`）；
- 具有明确开源许可证的字体与第三方组件，并同步更新 `THIRD_PARTY_NOTICES.md` 与 `licenses/`。
- 对 `fonts-builtin/` 的变更必须同时更新 `fonts-builtin/LICENSES.md`。

## 提交流程

1. Fork 仓库并从默认分支创建功能分支。
2. 完成修改并补充测试。
3. 运行 `npm test`、`npx tsc --noEmit`、`npm run lint`，确保全部通过。
4. 提交 Pull Request，说明变更内容、测试方式与影响范围。
5. 如涉及安全敏感问题，请遵循 [`SECURITY.md`](./SECURITY.md)，不要公开披露细节。

## 许可证

提交代码即表示同意以本项目的 MIT 许可证发布。第三方组件与字体的许可证见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
