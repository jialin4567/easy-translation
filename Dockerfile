# syntax=docker/dockerfile:1

# ---------- 阶段 1：安装依赖 ----------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---------- 阶段 2：构建产物 ----------
FROM node:22-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# ---------- 阶段 3：静态 PGS 渲染引擎 ----------
# mkvtool（MkvAutoSubset v5.6.4）是静态链接的 Go 二进制，运行期不需要 libass/fontconfig，
# 因此只按目标架构挑一个 Release 资产拷进最终镜像，不引入任何额外 apk 包。
FROM node:22-alpine AS pgs-engine
ARG TARGETARCH=amd64
ARG HTTP_PROXY
ARG HTTPS_PROXY
# BusyBox wget 不支持 HTTPS 代理 CONNECT（构建期常报 502），改用 curl；
# 仅构建阶段安装，不进入最终 runner 镜像。代理走 ARG -> 环境变量，构建期有效。
ENV HTTP_PROXY=${HTTP_PROXY} \
    HTTPS_PROXY=${HTTPS_PROXY} \
    http_proxy=${HTTP_PROXY} \
    https_proxy=${HTTPS_PROXY}
# 升级 mkvtool 版本时，务必同步更新下面的下载 URL 与两个架构的 SHA256。
RUN set -eux; \
    apk add --no-cache curl ca-certificates; \
    case "${TARGETARCH}" in \
      amd64) asset="mkvtool-linux-amd64"; sha256="cb36ec3d2168b5392709f08052c150c33548c6004de7d439f967fb8b1f716038" ;; \
      arm64) asset="mkvtool-linux-arm64"; sha256="af4047a4083a5e8547cab92d63530ea5476a2fca4c37d9753799742dac9d14d1" ;; \
      *) echo "unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    mkdir -p /out; \
    curl -fsSL --retry 3 --connect-timeout 30 -o /out/mkvtool \
      "https://github.com/MkvAutoSubset/MkvAutoSubset/releases/download/v5.6.4/${asset}"; \
    echo "${sha256}  /out/mkvtool" | sha256sum -c -; \
    chmod 755 /out/mkvtool; \
    /out/mkvtool version >/dev/null

# ---------- 阶段 4：精简运行镜像 ----------
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"
ENV BUILTIN_FONTS_DIR=/app/fonts/builtin
ENV CUSTOM_FONTS_DIR=/app/fonts/custom
# PGS 渲染引擎：静态二进制，镜像内固定路径；也可用环境变量覆盖为自定义构建。
ENV PGS_MKVTOOL_BIN=/usr/local/bin/mkvtool

# Alpine 默认不含时区数据，安装 tzdata 保证 TZ=Asia/Shanghai 真实生效；
# fontconfig 用于 fc-cache，为后续服务端 PGS 渲染准备系统字体索引。
RUN apk add --no-cache tzdata fontconfig

# PGS 渲染引擎只占一个静态二进制（约 12 MB），不新增任何 apk 依赖。
COPY --from=pgs-engine /out/mkvtool /usr/local/bin/mkvtool

RUN addgroup --system --gid 1001 nodejs \
 && adduser --system --uid 1001 --ingroup nodejs nextjs

# 镜像内置字体：仓库内 fonts-builtin/ 下 5 款 OFL / Apache-2.0 字体，
# 浏览器可直接 FontFace 加载，PGS 引擎同样可读；构建期不再下载系统字体包。
COPY --chown=nextjs:nodejs fonts-builtin/ /app/fonts/builtin/

# 自定义字体目录由 docker-compose 只读挂载覆盖；内置目录与挂载目录必须对 uid 1001 可读。
RUN mkdir -p /app/fonts/custom \
 && chown nextjs:nodejs /app/fonts /app/fonts/custom \
 && chmod 755 /app/fonts /app/fonts/builtin /app/fonts/custom \
 && find /app/fonts/builtin -type f -exec chmod 644 {} +

RUN mkdir -p /etc/fonts/conf.d

RUN cat > /etc/fonts/conf.d/99-subtitle-fonts.conf <<'EOF'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/app/fonts/builtin</dir>
  <dir>/app/fonts/custom</dir>
  <cachedir>/var/cache/fontconfig</cachedir>
</fontconfig>
EOF

RUN fc-cache -f

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static

# 合规声明随镜像分发：项目 MIT 许可证、第三方声明与完整许可证文本
COPY --chown=nextjs:nodejs LICENSE THIRD_PARTY_NOTICES.md ./
COPY --chown=nextjs:nodejs licenses ./licenses

USER nextjs
EXPOSE 3000

# 非 200 响应时 busybox wget 返回非 0 退出码；清空代理变量避免代理干扰本地回环探测
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD env -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY wget -qO- "http://127.0.0.1:${PORT:-3000}/api/health" >/dev/null 2>&1 || exit 1

CMD ["node", "server.js"]
