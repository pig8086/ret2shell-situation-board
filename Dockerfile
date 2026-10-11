# ─────────────────────────────────────────────────────────────
#  situation-board 赛事态势大屏 —— 容器镜像
#
#  构建：docker build -t situation-board:latest .
#  运行：docker run -d -p 8802:8802 --env-file .env situation-board:latest
#
#  产物是一个进程同时提供 BFF、WebSocket 与前端静态资源，不需要 nginx。
#  配置一律走环境变量（见 .env.example）：.env 已被 .dockerignore 挡在构建
#  上下文外，平台账号与 Grafana 令牌不会进镜像，只在运行时注入。
# ─────────────────────────────────────────────────────────────

# ── 公共基底：装 pnpm ───────────────────────────────────────
# 国内网络直连 npm 官方源常卡在单个包上，默认换成镜像。锁文件里只有 integrity
# 哈希、没有 tarball 地址，任何完整镜像都提供同样的字节，因此换源不动锁文件。
# 想走官方源：--build-arg NPM_REGISTRY=https://registry.npmjs.org
FROM node:22-alpine AS toolchain

ARG NPM_REGISTRY=https://registry.npmmirror.com
# 必须与 pnpm-lock.yaml 的 lockfileVersion 对齐：这份锁文件是 6.0（pnpm 8 的产物），
# 用 pnpm 9/10 配 --frozen-lockfile 会因格式不兼容直接失败。
ARG PNPM_VERSION=8.4.0

# npm_config_* 是 npm 与 pnpm 共用的配置通道，一条 ENV 就能同时管住两者。
ENV npm_config_registry=${NPM_REGISTRY}

RUN npm install --global "pnpm@${PNPM_VERSION}"

# 包存储放到固定路径，好让下面两个阶段挂同一个 cache。到这里才设，免得 npm
# 抱怨一个它不认识的 store-dir 配置。
ENV npm_config_store_dir=/pnpm/store

# ── 依赖：只装运行时真正用到的 ──────────────────────────────
# BFF 的运行时依赖只有 express 与 ws。前端那一大票（vite / typescript / tailwind
# 及其原生二进制）全在 devDependencies，产物已经打进 dist，用 --prod 跳过它们之后
# node_modules 从 169MB 降到 71MB。
# 剩下的 71MB 里大头是 echarts：它按 package.json 属于 dependencies，但实际只在
# 前端打包时被引用，运行时一个字节都用不到。想再瘦一圈就把它挪进 devDependencies。
FROM toolchain AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

# ── 构建：产出 dist/ ────────────────────────────────────────
# 缓存挂在同一个 id 上，两个阶段的包存储共享，第二次 install 基本不走网络。
FROM toolchain AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile

COPY tsconfig.json vite.config.mts index.html ./
COPY public ./public
COPY src ./src
RUN pnpm build

# ── 运行 ────────────────────────────────────────────────────
FROM node:22-alpine AS runtime

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8802

WORKDIR /app

# 以非 root 运行：进程只读 dist 与 server，不需要写盘。
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node server ./server
# 运维探针（node scripts/probe.mjs），排查配置时不必另起一个容器。
COPY --chown=node:node scripts ./scripts
COPY --from=build --chown=node:node /app/dist ./dist

USER node

EXPOSE 8802

# 探针打的是 /api/ping（进程还活着），刻意不用 /api/board/health：后者在数据源
# 不可达时返回 503，而大屏的降级设计正是要求那种情况下继续展播，拿它做探针会让
# 容器在 Grafana 抖动时被反复判死重启。数据源健康度归 /api/board/health 管。
# start-period 给得宽：启动时会先拉一轮历史数据，数据源慢的话要十几秒才 listen。
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["node", "scripts/healthcheck.mjs"]

CMD ["node", "server/index.mjs"]
