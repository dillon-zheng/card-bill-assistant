# 固定已审查的基础镜像；系统补丁仍从 Alpine 签名仓库更新。
ARG NODE_IMAGE=node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c

# ===== 阶段 1：构建前端 =====
FROM ${NODE_IMAGE} AS web-build
WORKDIR /build/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
COPY server/skins/modern/1.0.0/skin.json /build/server/skins/modern/1.0.0/skin.json
RUN npm run build

# ===== 阶段 2：服务端 + 前端产物 =====
FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production TZ=Asia/Shanghai WEB_DIST_DIR=/app/web/dist SKIN_STORAGE_DIR=/app/data/skins CHECKPOINT_DISABLE=1
RUN apk upgrade --no-cache

# 先装依赖（利用层缓存）
COPY server/package.json server/package-lock.json ./
# 按生产依赖安装；生成客户端后再移除仅构建使用的编译器。
RUN npm ci --omit=dev --omit=peer --no-audit --no-fund && npm cache clean --force

# 源码 + Prisma
COPY server/ ./
# generate 只需要格式有效的数据源配置，不会连接该构建期占位数据库
RUN DATABASE_URL=mysql://build:build@127.0.0.1:3306/build ./node_modules/.bin/prisma generate

# 前端产物
COPY --from=web-build /build/web/dist /app/web/dist

# 启动不需要全局包管理器或构建缓存，保留锁文件和运行所需依赖。
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
      /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg /root/.npm /root/.cache /root/.config /tmp/* \
      node_modules/typescript node_modules/@typescript node_modules/.bin/tsc node_modules/.bin/tsserver \
    && mkdir -p /app/data/skins && chown -R node:node /app/data

EXPOSE 3000
# 启动前自动执行数据库迁移
USER node
CMD ["sh", "-c", "./node_modules/.bin/prisma migrate deploy && ./node_modules/.bin/tsx src/index.ts"]
