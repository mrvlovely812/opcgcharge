# OPCGcharge — 海贼王卡牌价格追踪

复古潮流杂志风格的 One Piece Card Game 卡牌价格与评级信息平台。

技术栈：**原生 HTML/CSS/JS + Node `http` 后端 + JSON 文件落盘**。OCR 采用**本地 Tesseract.js**（免费、图片不出本机），云端为可选备选（见下文「OCR 识别系统」）。

---

## 启动方式

```bash
cd OPCGcharge
npm install           # 首次：安装 OCR 依赖（tesseract.js + sharp）
node server.js        # 或 npm start
```

浏览器打开（默认端口 4173，可用 `PORT` 环境变量覆盖）：

- 首页：<http://localhost:4173/>
- 卡牌数据库：<http://localhost:4173/cards.html>
- 价格导入：<http://localhost:4173/import.html>
- 价格历史：<http://localhost:4173/history.html>
- 市场对比：<http://localhost:4173/compare.html>

> 首次运行 OCR 会联网下载语言包（日/中/英，约 40–80MB），之后缓存、可离线识别。
> 若暂不装 OCR（只想用「手动录入」），可跳过 `npm install`：服务器仍能启动，仅 `/api/ocr` 不可用。Node ≥ 14 即可。

---

## 目录结构

```
OPCGcharge/
├── index.html          # 首页（静态展示，保留第一阶段视觉）
├── cards.html          # 卡牌数据库页
├── import.html         # 价格导入页（截图上传 + OCR 确认 + 手动录入）
├── history.html        # 价格历史页
├── compare.html        # 市场对比页（中日价格对比 + 汇率换算 + 价格曲线）
├── server.js           # Node 后端：静态服务 + REST API + 图片上传 + OCR 路由
├── lib/
│   ├── ocr.js          # 本地 OCR（Tesseract.js）+ 字段候选提取 + 卡牌匹配
│   └── cloud-ocr.js    # 云端 OCR 适配器（可选，默认未配置）
├── css/styles.css      # 全站设计系统（含首页视觉）
├── js/
│   ├── schema.js       # 前后端共享数据契约（枚举/字段/校验/标签）
│   ├── api.js          # API 客户端（fetch 封装）
│   ├── ui.js           # 共享 UI（导航/格式化/空状态/toast）
│   ├── ocr.js          # OCR 识别客户端（调用 /api/ocr）
│   ├── cards.js        # 卡牌页逻辑
│   ├── import.js       # 导入页逻辑（分栏确认/候选卡牌/灯箱）
│   ├── history.js      # 历史页逻辑
│   └── compare.js      # 市场对比页逻辑（曲线/价差/汇率换算）
├── data/
│   ├── cards.json          # 卡牌库
│   ├── price_records.json  # 价格记录（append-only）
│   ├── exchange_rates.json # 汇率记录（append-only，数值/日期/来源）
│   └── uploads/            # 上传的截图（二进制文件）
└── package.json
```

---

## 数据库结构

### Card（卡牌）— `data/cards.json`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 唯一主键，由 `number + variant + language` 生成（如 `st21-001-parallel-jp`） |
| `name` | string | 卡牌名称 |
| `number` | string | 卡号，如 `ST21-001` |
| `language` | string | 语言：`jp`/`cn`/`tc`/`en` |
| `set` | string | 系列，如 `ST-21`、`OP-01` |
| `rarity` | string | 稀有度：`C`/`UC`/`R`/`SR`/`SEC`/`L`/`SP`/`PR` |
| `variant` | string | 版本类型：`normal`（普通版）/`parallel`（平行版）/`special`（特殊版） |
| `image` | string | 卡牌图片 URL |
| `notes` | string | 备注 |
| `created_at` | string | 创建时间 ISO |

> **关键规则**：同一卡号的「普通版」「平行版」「特殊版」以及不同语言，都是**不同的 Card 记录**，
> 通过 `id = number + variant + language` 严格区分，绝不混用。例如 `ST21-001` 普通版与平行版是两个记录。

### PriceRecord（价格记录）— `data/price_records.json`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 唯一主键（服务端 `crypto.randomUUID()`） |
| `card_id` | string | 关联 Card 的 `id` |
| `price` | number | 价格（数值） |
| `currency` | string | 币种：`JPY`/`CNY`/`USD`/`TWD`/`HKD` |
| `market` | string | 所属市场：`JP`（日本）/`CN`（中国） |
| `source_name` | string | 来源卡店/平台名 |
| `source_type` | string | 来源类型：`store`（店铺）/`platform`（平台）/`individual`（个人） |
| `price_type` | string | 价格类型：`listing`（挂牌价）/`sold`（实际成交价）/`market_reference`（平台参考价）/`purchase`（个人买入价） |
| `card_condition` | string | 卡况：`nm`（裸卡）/`psa9`/`psa10`/`bgs9`/`bgs9.5`/`bgs10` |
| `recorded_at` | string | 采集时间 ISO |
| `screenshot_url` | string | 截图 URL（指向 `/uploads/…`） |
| `notes` | string | 备注 |
| `created_at` | string | 入库时间 ISO |

**核心约束**：

1. **append-only**：每次上传/录入都产生一条新记录，绝不覆盖历史价格（无更新/删除价格接口）。
2. **不混算**：价格历史曲线只读取「同一卡牌（含版本与语言） + 同一卡况 + 同一价格类型 + 同一市场 + 同一币种」的记录，
   不同版本/语言/评级/价格类型/市场/币种严格分开。Card Rush 的挂牌价与集换社的参考价属于不同曲线，绝不合并。

### ExchangeRate（汇率）— `data/exchange_rates.json`

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 唯一主键 |
| `pair` | string | 货币对 `CNY/JPY`，语义：**1 CNY = `rate` JPY** |
| `rate` | number | 汇率数值（1 人民币兑换多少日元） |
| `date` | string | 汇率日期（`YYYY-MM-DD`） |
| `source` | string | 汇率来源（如「谷歌」「银行牌价」） |
| `note` | string | 备注 |
| `created_at` | string | 入库时间 ISO |

- append-only：每次录入追加一条，保留历史；「当前汇率」取日期最新的一条。
- 未配置汇率时，市场对比页**不做任何换算与价差计算**，仅按原币种展示，避免虚假数据。

---

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查，返回卡牌/记录数量 |
| GET | `/api/cards` | 卡牌列表 |
| POST | `/api/cards` | 新增卡牌（重复 `id` 返回 409） |
| GET | `/api/price-records` | 价格记录，支持 `card_id`/`condition`/`price_type`/`market`/`currency`/`from`/`to` 过滤 |
| POST | `/api/price-records` | 新增价格记录（校验 `card_id` 存在、价格为正、含 `market`） |
| GET | `/api/exchange-rates` | 汇率列表（按日期降序，`rates[0]` 为当前汇率） |
| POST | `/api/exchange-rates` | 新增汇率（校验汇率 > 0、日期必填） |
| POST | `/api/upload` | 上传图片（JSON 内 base64，返回 `{ url }`），仅 JPG/PNG/WebP，含魔数+大小校验 |
| POST | `/api/ocr` | OCR 识别（JSON 内 base64），`provider=local`（默认）/`cloud`，`langs` 见语言键；返回候选字段 + 匹配卡牌 |
| GET | `/uploads/*` | 访问已上传截图 |

---

## OCR 识别系统（第三阶段）

### 技术方案

**本地优先（默认）+ 云端可选**，统一由 `/api/ocr` 提供。

- **本地 OCR**：Tesseract.js（免费、无需账号、图片不离开本机），支持日文 / 简体中文 / 繁体中文 / 英文。
- **云端 OCR（可选）**：百度「通用文字识别」。未配置时调用会明确报错（绝不伪造结果），不影响本地 OCR 与手动录入。

选择理由：个人使用成本为 0、价格截图属隐私数据，且本阶段 OCR 只做「提取文字 + 候选信息」，
最终由人工确认兜底，本地中等准确率已足够。

### 成本

- 本地 OCR：**0 元**，无任何第三方服务费用。
- 云端 OCR：仅在自行申请百度智能云密钥并配置后才产生用量（有免费额度），默认不启用。

### 识别流程

1. 上传截图（JPG/PNG/WebP，可多张）→ 选识别语言与引擎 → 识别。
2. 后端返回「文字 + 候选字段」：卡号、价格、币种、版本、稀有度、卡况、卡店名等。
3. 前端**左右分栏人工确认**：左原图（可放大），右候选卡牌（按卡号匹配、同卡不同版本分别列出）+ 可编辑字段，低置信字段标「需确认」。
4. 确认后走**追加（append-only）**价格 API 入库；识别失败或服务不可用时可随时**手动录入**。

### 关键约束（延续第二阶段）

- OCR **只做候选提取**，绝不自动确定卡号/版本/评级，绝不自动覆盖历史价格。
- 同卡不同版本/语言在匹配时**分别列出**，绝不合并。
- 识别失败**不伪造结果**，前端提示改用手动录入。

### 云端 OCR 配置（可选）

```powershell
# Windows PowerShell（需自行到 ai.baidu.com 申请 API Key / Secret Key）
$env:OPCGC_OCR_PROVIDER = "baidu"
$env:OPCGC_BAIDU_API_KEY = "你的 API Key"
$env:OPCGC_BAIDU_SECRET_KEY = "你的 Secret Key"
node server.js
```

在导入页把「识别引擎」切到「云端 OCR」即可。未配置时后端返回明确错误，前端可回退手动录入。
（百度适配器见 `lib/cloud-ocr.js`，未内置密钥实机验证，接入前请核对百度文档。）

---

## 市场对比与汇率（第四阶段）

- 新增 `market`（JP/CN）与价格类型升级为 `listing`/`sold`/`market_reference`/`purchase`（旧值 `listed`/`personal` 读取时自动映射）。
- 「市场对比」页（`compare.html`）：选中卡牌（含版本/语言/评级）后展示日本/中国最新价、中日价格差与百分比、七种价格曲线（日本挂牌/成交、中国参考/挂牌/成交、中日对比、中日价差）、价格分析（最新/前次/变化/涨跌%/最高/最低/平均）。
- **汇率换算**：默认统一为人民币，可切换为日元。汇率通过页面录入（数值 + 日期 + 来源），append-only 存储；未配置汇率时**不进行任何换算与价差计算**，仅按原币种展示。
- 数据来源仍全部来自用户上传截图（OCR + 人工确认），不接入任何爬虫/第三方行情 API。

---

## 说明与注意

- `data/cards.json` 预置了若干**示例卡牌**（结构正确、无价格），正式使用前请按实际卡面核对并修正/删除。
- `data/price_records.json` 初始为空，价格历史页在无真实数据时显示空状态，**不会用模拟价格冒充真实行情**。
- 首页（`index.html`）仍为第一阶段视觉原型，其中「今日概览/涨跌榜/走势图」为静态展示，
  真实数据请以「卡牌数据库 / 价格导入 / 价格历史」三个页面为准。


---

## SNKRDUNK 売買履歴按需采集（新增）

价格行情页新增「SNKRDUNK 成交历史采集」区域。先选择卡牌、填写 SNKRDUNK 商品 ID，再点击「申请采集成交历史」。不会定时自动采集。

### 数据分类与质量标记

- 普通未评级 / A：沿用数据库卡况值 `nm`
- PSA 10：`psa10`
- PSA 9：`psa9`
- 每种卡况最多纳入最近 5 笔
- 只接收明确标记为 `is_sold: true` 或 `status: sold/completed` 的成交记录
- 不采集挂牌价；无法识别卡况、价格、币种或成交日期的记录会被跳过
- 新记录标记 `platform_reported: true` 和 `record_quality: "platform_reported"`，并保留来源记录 ID、来源 URL、商品 ID 和任务 ID
- SNKRDUNK 売買履歴 属于平台报告数据，不代表每笔都经过独立核验

### 配置授权数据适配服务

本项目不假设 SNKRDUNK 存在公开且可直接使用的成交历史 API。需配置你有权访问的 HTTPS JSON 适配服务：

```bash
SNKRDUNK_HISTORY_ENDPOINT=https://your-authorized-adapter.example/api/sales-history
SNKRDUNK_HISTORY_API_KEY=your_optional_server_side_key
```

PowerShell 示例：

```powershell
$env:SNKRDUNK_HISTORY_ENDPOINT = "https://your-authorized-adapter.example/api/sales-history"
$env:SNKRDUNK_HISTORY_API_KEY = "your_optional_server_side_key"
npm start
```

适配服务接收 GET 参数 `product_id`、`card_number`、`card_name`，返回：

```json
{
  "records": [
    {
      "id": "source-transaction-id",
      "is_sold": true,
      "price": 12500,
      "currency": "JPY",
      "grade": "PSA 10",
      "date": "2026-11-20T10:30:00+09:00",
      "url": "https://source.example/transaction/source-transaction-id"
    }
  ]
}
```

`grade` 支持 A/raw/ungraded/nm、PSA 10、PSA 9。其他评级跳过。`date` 必须为成交日期；`price` 必须为成交价，不能是当前挂牌价。

### 新增 API

- `GET /api/crawl/status`：采集源配置状态
- `POST /api/crawl/request`：用户主动发起采集，参数 `card_id`、`snkrdunk_product_id`
- `GET /api/crawl/tasks/{taskId}`：查询任务状态
- `GET /api/crawl/results/{taskId}`：查询任务结果
- `GET /api/crawl/history?card_id={cardId}`：查询采集任务历史

首次使用先确认 `/api/crawl/status` 返回 `configured: true`。如果没有配置数据源，任务会明确失败，不会生成模拟价格。


### SNKRDUNK 商品页核对备注

- 商品 ID `871055` 对应 OP17-079 蒙奇·D·路飞 L-SP（コミパラ）。商品页 URL：`https://snkrdunk.com/apparels/871055`。
- 当前公开商品页能看到各卡况挂牌参考价；单条 `/used/{listingId}` 页面是商品/卖家条目详情。不能仅凭这些挂牌信息推断为某日已成交的历史价格。
- SNKRDUNK 官方帮助说明：売買履歴可能包含外部服务交易，也可能因数据整合而短暂包含实际未成交的记录，确认后才会移除。详见：https://docs.channel.io/snkrdunk-faq/ja/articles/出品商品のガイドライン-0e4b443c
- 因此本项目只在授权适配器提供明确成交记录及日期时，才写入 `price_type: sold`。公开挂牌数据不会被混作成交历史。
