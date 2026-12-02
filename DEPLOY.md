# OPCGcharge 部署指南

OPCGcharge 是**有状态的 Node 服务**（Node `http` + JSON 文件落盘），需要「常驻进程 + 持久磁盘」，
**不能**部署到静态托管（Vercel / Netlify / Cloudflare Pages）。本指南覆盖 Railway / Render / 自有 VPS。

## 架构要点

- 入口：`node server.js`（`npm start`），端口由 `PORT` 决定（默认 4173）。
- 数据目录：容器内 `/app/data`，含 `cards.json`（种子库，首次启动自动播种）、
  `price_records.json`、`listings.json`、`sold_records.json`、`crawl_tasks.json`、`exchange_rates.json`、
  `uploads/`、`img-cache/`、`tessdata/`（OCR 语言包，首次使用自动下载）。
- **关键**：必须把 `/app/data` 挂到持久卷，否则重启丢数据。
- 健康检查：`GET /healthz` → `200 {"ok":true}`。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `PORT` | 否 | 监听端口，默认 4173 |
| `SNKRDUNK_HISTORY_ENDPOINT` | 否 | SNKRDUNK 成交历史授权适配服务（可选） |
| `SNKRDUNK_HISTORY_API_KEY` | 否 | 对应密钥（可选；服务端密钥，勿暴露前端） |

## 方式 A：Railway（推荐，免费额度 + 免费持久卷）

1. 把本仓库推送到 GitHub（本仓库已按私有仓库建好）。
2. [railway.app](https://railway.app) 用 GitHub 登录 → New Project → Deploy from GitHub repo → 选 `opcgcharge`。
3. 构建方式选 **Dockerfile**（服务 Settings → Builder → Dockerfile）。
4. 挂持久卷：Settings → Volumes → Add Volume → Mount Path 填 `/app/data`。
5. 环境变量：Variables 里按需加 `PORT`、SNKRDUNK 两项。
6. Deploy。完成后 Railway 分配一个域名可直接访问，也可绑定自定义域名。

## 方式 B：Render

用仓库根目录的 `render.yaml`（Blueprint）一键建：Render → New → Blueprint → 选仓库，
自动创建 Web Service + 持久 Disk（挂到 `/app/data`）。
注意：Render 的 Disk 是付费项（约 $0.25/月起）；免费 Web Service 无持久磁盘，需加 Disk 否则重启丢数据。

## 方式 C：自有 VPS（Docker）

```bash
git clone <repo>
cd opcgcharge
docker compose up -d --build
```

`docker-compose.yml` 已内置 `opcgcharge-data` 命名卷挂到 `/app/data`，数据在宿主机持久化。
改端口：编辑 `docker-compose.yml` 的 `PORT` 与 `ports` 映射。

## 首次启动说明

- 容器首次启动自动把镜像内种子卡牌库（3066 张）播种到持久卷 `cards.json`。
- OCR 语言包（chi_sim / chi_tra / eng）在第一次调用 `/api/ocr` 时下载到持久卷，之后不再重复下载。
- 「获取价格」「采集」等按需任务只在用户点击时触发，不自动批量采集。

## 密钥安全

`.env` 已在 `.gitignore` 排除，绝不上传。SNKRDUNK 密钥请在平台环境变量中配置，不要写进仓库。
