# OPCGcharge — 海贼王卡牌价格追踪
# Node http 服务 + JSON 文件落盘；数据目录 /app/data 需挂持久卷（重启不丢数据）。

FROM node:24-slim

ENV NODE_ENV=production \
    PORT=4173

WORKDIR /app

# 先复制依赖清单，利用 Docker 层缓存
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# 应用代码
COPY server.js ./
COPY lib/ ./lib/
COPY js/ ./js/
COPY css/ ./css/
COPY *.html ./

# 种子卡牌库（首次启动由 CMD 播种到 /app/data/cards.json）
COPY data/cards.json ./seed/cards.json

# 数据目录（持久卷挂载点）
VOLUME /app/data

EXPOSE 4173

# 健康检查：/healthz 返回 200
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "const http=require('http');const p=process.env.PORT||4173;http.get('http://127.0.0.1:'+p+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

# 首次启动播种 cards.json（若持久卷为空），再启动服务
CMD ["sh", "-c", "mkdir -p /app/data && if [ ! -s /app/data/cards.json ]; then cp /app/seed/cards.json /app/data/cards.json; fi; exec node server.js"]
