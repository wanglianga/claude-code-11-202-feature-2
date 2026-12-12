# 两阶段构建：Node 构建 React/Vite 产物（构建期用 Python 标准库生成公开数据），
# 运行阶段只保留 Python 静态/发布 API 服务器与 dist、materials、scripts。
FROM node:22-bookworm-slim AS build

# build_data.py 仅依赖 Python 3 标准库。
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# 先拷贝依赖清单以利用层缓存；本机/CI 已配置 npm 镜像时可去掉下面的 registry 设置。
COPY package.json package-lock.json ./
RUN npm config set registry https://registry.npmmirror.com \
  && npm ci --no-audit --no-fund || npm install --no-audit --no-fund

COPY . .
RUN npm run build

FROM python:3.12-slim AS runtime
WORKDIR /app

COPY --from=build /app/dist ./dist
COPY server.py ./server.py
COPY scripts ./scripts
COPY materials ./materials

# 容器内监听 0.0.0.0:8080；发布 API 会改写 dist/data/current.json（容器层，重启即回到构建默认 open）。
EXPOSE 8080
CMD ["python3", "server.py", "--host", "0.0.0.0", "--port", "8080", "--root", "dist"]
