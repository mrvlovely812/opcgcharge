// server.js — OPCGcharge 本地后端
// 使用 Node 原生 http 模块，零第三方依赖。
// 数据以 JSON 文件落盘（data/cards.json、data/price_records.json），
// 上传截图落盘到 data/uploads/。
//
// 启动：node server.js（或 npm start），默认端口 4173，可用 PORT 环境变量覆盖。

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = __dirname;

/* ------------------------- 加载 .env（零依赖） ------------------------- */
// 存在 .env 时把 KEY=VALUE 读入 process.env（已存在的环境变量优先，不覆盖）。
// 方便把 SNKRDUNK_HISTORY_ENDPOINT / API key 等配置写进文件，而非每次开 shell 都 export。
(function loadDotEnv() {
  const envFile = path.join(ROOT, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const eq = s.indexOf('=');
      if (eq <= 0) continue;
      const key = s.slice(0, eq).trim();
      let val = s.slice(eq + 1).trim();
      if (val.length >= 2 && ((val[0] === '"' && val[val.length - 1] === '"') || (val[0] === "'" && val[val.length - 1] === "'"))) {
        val = val.slice(1, -1);
      }
      if (key && process.env[key] === undefined) process.env[key] = val;
    }
  } catch (e) { /* .env 读取失败不阻断启动 */ }
})();

const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const IMG_CACHE_DIR = path.join(DATA_DIR, 'img-cache');
const CARDS_FILE = path.join(DATA_DIR, 'cards.json');
const RECORDS_FILE = path.join(DATA_DIR, 'price_records.json');
const RATES_FILE = path.join(DATA_DIR, 'exchange_rates.json');
const CRAWL_TASKS_FILE = path.join(DATA_DIR, 'crawl_tasks.json');
const LISTINGS_FILE = path.join(DATA_DIR, 'listings.json');
const SOLD_RECORDS_FILE = path.join(DATA_DIR, 'sold_records.json');

const PORT = Number(process.env.PORT) || 4173;
const MAX_BODY = 20 * 1024 * 1024; // 20MB（base64 上传限制）
const MAX_IMAGE = 15 * 1024 * 1024; // 15MB 单张图片上限（解码后字节）

/* ------------------------- 枚举（与 js/schema.js 保持同步） ------------------------- */
const VARIANTS = ['normal', 'parallel', 'special'];
const LANGUAGES = ['jp', 'cn', 'tc', 'en'];
const RARITIES = ['C', 'UC', 'R', 'SR', 'SEC', 'L', 'SP', 'PR', 'TR'];
// 第四阶段：价格类型升级为 listing/sold/market_reference/purchase（旧值 listed/personal 仅用于兼容读取）
const PRICE_TYPES = ['listing', 'sold', 'market_reference', 'purchase'];
const SOURCE_TYPES = ['store', 'platform', 'individual'];
const MARKETS = ['JP', 'CN'];
const CONDITIONS = ['nm', 'psa9', 'psa10', 'bgs9', 'bgs9.5', 'bgs10'];
const CURRENCIES = ['JPY', 'CNY', 'USD', 'TWD', 'HKD'];
// 旧枚举值 → 新枚举值（历史数据兼容，避免破坏已有记录）
const LEGACY_PRICE_TYPE = { listed: 'listing', personal: 'purchase' };
const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

/* ------------------------- 初始化数据文件 ------------------------- */
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(IMG_CACHE_DIR, { recursive: true });
if (!fs.existsSync(CARDS_FILE)) fs.writeFileSync(CARDS_FILE, '[]\n', 'utf8');
if (!fs.existsSync(RECORDS_FILE)) fs.writeFileSync(RECORDS_FILE, '[]\n', 'utf8');
if (!fs.existsSync(RATES_FILE)) fs.writeFileSync(RATES_FILE, '[]\n', 'utf8');
if (!fs.existsSync(CRAWL_TASKS_FILE)) fs.writeFileSync(CRAWL_TASKS_FILE, '[]\n', 'utf8');
if (!fs.existsSync(LISTINGS_FILE)) fs.writeFileSync(LISTINGS_FILE, '[]\n', 'utf8');
if (!fs.existsSync(SOLD_RECORDS_FILE)) fs.writeFileSync(SOLD_RECORDS_FILE, '[]\n', 'utf8');

/* ------------------------- JSON 读写（原子写：先写临时文件再 rename） ------------------------- */
function readJSON(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return [];
  }
}
function writeJSON(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

/* ------------------------- 卡牌唯一 id ------------------------- */
function cardId(number, variant, language) {
  return [number, variant, language]
    .map(s => String(s == null ? '' : s).trim().toLowerCase())
    .join('-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/* ------------------------- 校验 ------------------------- */
function bad(res, message, status) {
  sendJSON(res, status || 400, { message });
}

function validateCard(body) {
  if (!body || typeof body !== 'object') return '请求体格式错误';
  if (!String(body.name || '').trim()) return '卡牌名称不能为空';
  if (!String(body.number || '').trim()) return '卡号不能为空';
  if (!VARIANTS.includes(body.variant)) return '版本类型非法（normal/parallel/special）';
  if (!LANGUAGES.includes(body.language)) return '语言非法';
  if (body.rarity && !RARITIES.includes(body.rarity)) return '稀有度非法';
  return null;
}

function validatePriceRecord(body) {
  if (!body || typeof body !== 'object') return '请求体格式错误';
  if (!body.card_id) return '缺少 card_id';
  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0) return '价格必须为正数';
  if (!CURRENCIES.includes(body.currency)) return '币种非法';
  if (!PRICE_TYPES.includes(body.price_type)) return '价格类型非法（listing/sold/market_reference/purchase）';
  if (!SOURCE_TYPES.includes(body.source_type)) return '来源类型非法';
  if (!MARKETS.includes(body.market)) return '市场非法（JP/CN）';
  if (!CONDITIONS.includes(body.card_condition)) return '卡况非法';
  if (!String(body.source_name || '').trim()) return '来源卡店不能为空';
  return null;
}

function validateExchangeRate(body) {
  if (!body || typeof body !== 'object') return '请求体格式错误';
  const rate = Number(body.rate);
  if (!Number.isFinite(rate) || rate <= 0) return '汇率必须为正数';
  if (!String(body.date || '').trim()) return '汇率日期不能为空';
  return null;
}

// 兼容读取：旧枚举值映射为新值；缺失 market 按币种推断（仅对历史存量数据，新数据由校验强制带 market）
function normalizeRecord(r) {
  if (!r || typeof r !== 'object') return r;
  if (LEGACY_PRICE_TYPE[r.price_type]) r.price_type = LEGACY_PRICE_TYPE[r.price_type];
  if (!r.market) r.market = (r.currency === 'CNY') ? 'CN' : 'JP';
  return r;
}
function readRecords() {
  return readJSON(RECORDS_FILE).map(normalizeRecord);
}

// 当前挂牌（可变状态）：每张卡、每种卡况下，各店铺在售商品的最新快照。
// 与 price_records.json（append-only 历史快照）严格分离：这里可原地更新价格/状态，历史绝不改动。
function readListings() {
  return readJSON(LISTINGS_FILE);
}
function writeListings(listings) {
  writeJSON(LISTINGS_FILE, listings);
}

/* ------------------------- 成交数据存储基础设施（P0） ------------------------- */
// 成交记录与挂牌价历史（price_records.json）、当前挂牌（listings.json）严格分离：
// 唯一事实源为 data/sold_records.json，append-only，仅本文件相关代码写入。
//
// 与通用 readJSON/writeJSON 的关键区别（P0 安全规则）：
//   - readSoldRecords：文件不存在 → 视为初始空数组（合法）；读取 / JSON 解析 / 权限错误 → 抛错中止，
//     绝不把异常吞成空数组（否则会「用空数组覆盖损坏文件」）。
//   - writeSoldRecords：原子写（先写 .tmp 再 rename）；任一步失败即抛错并清理临时文件，原文件保持完整。
//   - 读取、去重、追加、原子写必须在同一把锁（withSoldLock）内串行完成。
//   - 该锁是「单 Node.js 进程」内的全局异步互斥，不保证多进程 / 多实例并发安全。
const SOLD_CONDITIONS = ['nm', 'psa9', 'psa10'];
const SOLD_PRICE_TYPES = ['sold', 'sold_observation'];

// 单进程全局异步写入锁：Promise 链互斥。fn 抛错不影响后续任务入锁（锁不会永久卡死）。
let soldRecordsLock = Promise.resolve();
function withSoldLock(fn) {
  const run = soldRecordsLock.then(fn, fn);
  soldRecordsLock = run.then(() => {}, () => {});
  return run;
}

// 安全读取：文件不存在 → 空数组（合法初始化）；其它任何错误 → 抛错（绝不吞成空数组）。
// file 参数仅用于测试注入临时路径，生产默认 data/sold_records.json。
function readSoldRecords(file = SOLD_RECORDS_FILE) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw new Error('读取 sold_records.json 失败：' + (e && e.message ? e.message : e));
  }
  try {
    const data = JSON.parse(text);
    if (!Array.isArray(data)) throw new TypeError('顶层必须是 JSON 数组');
    return data;
  } catch (e) {
    throw new Error('解析 sold_records.json 失败（文件可能已损坏，已中止写入）：' + (e && e.message ? e.message : e));
  }
}

// 原子写：先写 .tmp 再 rename；失败抛错并清理临时文件，原文件保持完整。
function writeSoldRecords(records, file = SOLD_RECORDS_FILE) {
  if (!Array.isArray(records)) throw new TypeError('writeSoldRecords：数据必须是数组');
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    throw new Error('写入 sold_records.json 失败：' + (e && e.message ? e.message : e));
  }
}

// 去重键：来源 + 商品 ID + 成交记录 ID + 卡牌 ID + 卡况（五者缺一不可）。
// 绝不使用未经验证的 listing_id 充当成交事件 ID。
function soldRecordDedupKey(rec) {
  return [
    String((rec && (rec.source_name || rec.source)) || ''),
    String((rec && rec.source_product_id) || ''),
    String((rec && rec.source_record_id) || ''),
    String((rec && rec.card_id) || ''),
    String((rec && rec.card_condition) || ''),
  ].join('|');
}

// 成交记录结构校验：返回 { ok, errors[] }（不抛错，便于调用方收集错误统一处理）。
function validateSoldRecord(rec) {
  const errors = [];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { ok: false, errors: ['记录必须是普通对象'] };
  }
  if (!SOLD_PRICE_TYPES.includes(rec.price_type)) errors.push('price_type 必须是 ' + SOLD_PRICE_TYPES.join('/'));
  if (typeof rec.card_id !== 'string' || !rec.card_id.trim()) errors.push('card_id 缺失或非字符串');
  if (!Number.isFinite(Number(rec.price)) || Number(rec.price) <= 0) errors.push('price 必须是大于 0 的有限数字');
  if (!CURRENCIES.includes(String(rec.currency || '').toUpperCase())) errors.push('currency 非法');
  if (!SOLD_CONDITIONS.includes(rec.card_condition)) errors.push('card_condition 必须是 nm/psa9/psa10');
  if (typeof rec.source_name !== 'string' || !rec.source_name.trim()) errors.push('source_name 缺失');
  if (typeof rec.source_product_id !== 'string' || !rec.source_product_id.trim()) errors.push('source_product_id 缺失');
  if (typeof rec.source_record_id !== 'string' || !rec.source_record_id.trim()) {
    if (typeof rec.listing_id === 'string' && rec.listing_id.trim()) {
      errors.push('不得将 listing_id 未经验证地当作成交事件 ID（缺少 source_record_id）');
    } else {
      errors.push('source_record_id 缺失');
    }
  }
  return { ok: errors.length === 0, errors };
}

// 在锁内「读 → 去重 → 追加 → 原子写」串行完成。
//   - 网络/IO 之外的耗时操作不得放入本函数；网络请求必须在进入锁之前完成（本函数内无任何 await）。
//   - 校验不过的记录跳过并计入 rejected（不写入）；重复记录计入 duplicates；有效记录追加并原子写。
function appendSoldRecords(newRecords, opts = {}) {
  const file = opts.file || SOLD_RECORDS_FILE;
  const keyOf = opts.dedupKey || soldRecordDedupKey;
  return withSoldLock(() => {
    const existing = readSoldRecords(file);   // 读（异常在此抛出，不进入写入）
    const seen = new Set(existing.map(keyOf));
    const appended = [];
    const rejected = [];
    const duplicates = [];
    for (const rec of newRecords || []) {
      const v = validateSoldRecord(rec);
      if (!v.ok) { rejected.push({ errors: v.errors }); continue; }
      const key = keyOf(rec);
      if (seen.has(key)) { duplicates.push(key); continue; }
      seen.add(key);
      appended.push(rec);
    }
    if (appended.length > 0) {
      existing.push(...appended);
      writeSoldRecords(existing, file);       // 原子写（异常在此抛出）
    }
    return { appended: appended.length, duplicates: duplicates.length, rejected: rejected.length };
  });
}

/* ------------------------- 成交统计接口（P3） ------------------------- */
// 正式成交统计口径（最终修订任务 §一/§二/§三/§六）：
//   只有「明确成交事件(price_type=sold) + 版本已验证(mapping_verified=true) +
//   有效成交价格(>0) + 真实成交日期(sold_at 可解析) + 明确卡况(nm/psa9/psa10)」才进入统计；
//   sold_observation 与无版本验证依据的记录一律不进入正式统计。
// 列表展示与统计分离：列表（GET /api/sold-records）返回 sold + sold_observation 供前端区分徽章；
// 统计（GET /api/sold-records/stats）只基于 confirmed 样本，且绝不跨卡况/版本/币种混算。
const SOLD_STATS_LIMIT_MAX = 5;

function isValidSoldDate(value) {
  const d = value ? new Date(value) : null;
  return !!d && Number.isFinite(d.getTime());
}

// limit 解析：默认 5、最大 5、最小 1；非法/<=0 回退默认 5。
function parseSoldLimit(raw) {
  const n = parseInt(String(raw == null ? '' : raw), 10);
  if (!Number.isFinite(n) || n < 1) return SOLD_STATS_LIMIT_MAX;
  return Math.min(n, SOLD_STATS_LIMIT_MAX);
}

// 按 sold_at 降序返回满足筛选条件、且具有有效成交时间的成交记录（含 sold_observation，供列表展示）。
// 筛选维度：card_id / condition（卡况）/ currency / price_type。缺成交时间的记录不进入「最近成交」。
function querySoldRecords(records, q = {}) {
  const cardIdValue = String(q.card_id || '').trim();
  const condition = String(q.condition || '').trim();
  const currency = String(q.currency || '').trim().toUpperCase();
  const priceType = String(q.price_type || '').trim();
  return (records || [])
    .filter(r => {
      if (!r || typeof r !== 'object') return false;
      if (cardIdValue && r.card_id !== cardIdValue) return false;
      if (condition && r.card_condition !== condition) return false;
      if (currency && String(r.currency || '').toUpperCase() !== currency) return false;
      if (priceType && r.price_type !== priceType) return false;
      return isValidSoldDate(r.sold_at);
    })
    .sort((a, b) => new Date(b.sold_at) - new Date(a.sold_at));
}

// 正式成交样本：在 querySoldRecords 基础上再要求「明确成交事件 + 版本已验证 + 价格有效 + 卡况明确」。
function selectConfirmedSaleSample(records, q = {}) {
  return querySoldRecords(records, Object.assign({}, q, { price_type: 'sold' }))
    .filter(r =>
      r.mapping_verified === true &&
      SOLD_CONDITIONS.includes(r.card_condition) &&
      Number.isFinite(Number(r.price)) && Number(r.price) > 0
    );
}

function averageOf(values) {
  if (!values || !values.length) return null;
  return Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
}
function medianOf(values) {
  if (!values || !values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const v = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(v * 100) / 100;
}

// 单组统计：某 (卡况, 币种) 组合下，基于「最近最多 5 笔」正式成交样本计算。
// 返回 { card_condition, currency, total_count, sample_count, latest_price, average_price, median_price }。
//   total_count  = 该组合下符合条件的正式成交总数；sample_count = 实际纳入计算的样本数（<=5）。
//   均价/中位数/最新价 只基于样本（最近最多 5 笔），绝不基于全量。
function computeSoldGroupStats(records, q = {}) {
  const condition = String(q.condition || '').trim();
  const currency = String(q.currency || '').trim().toUpperCase();
  const confirmed = selectConfirmedSaleSample(records, { card_id: q.card_id, condition, currency });
  const sample = confirmed.slice(0, SOLD_STATS_LIMIT_MAX);
  const prices = sample.map(r => Number(r.price));
  return {
    card_condition: condition || null,
    currency: currency || null,
    total_count: confirmed.length,
    sample_count: sample.length,
    latest_price: sample.length ? Number(sample[0].price) : null,
    average_price: averageOf(prices),
    median_price: medianOf(prices),
  };
}

// 汇总统计：按 (卡况, 币种) 分组，绝不跨卡况/币种/版本混算。
//   - condition 与 currency 均显式指定 → 返回该组合单组（即使为空，便于前端渲染空列）。
//   - 否则 → 仅返回有数据的组合，按卡况 nm→psa9→psa10、币种字母序稳定排序。
//   card_id 由调用方强制提供（版本由 card_id 编码，缺失则无法保证不混算）。
function computeSoldStats(records, q = {}) {
  const cardIdValue = String(q.card_id || '').trim();
  const conditionFilter = String(q.condition || '').trim();
  const currencyFilter = String(q.currency || '').trim().toUpperCase();
  if (conditionFilter && currencyFilter) {
    return {
      card_id: cardIdValue || null,
      groups: [computeSoldGroupStats(records, { card_id: cardIdValue, condition: conditionFilter, currency: currencyFilter })],
    };
  }
  const all = selectConfirmedSaleSample(records, { card_id: cardIdValue });
  const groups = new Map();
  for (const r of all) {
    const cond = r.card_condition;
    const cur = String(r.currency || '').toUpperCase();
    const key = cond + '|' + cur;
    if (!groups.has(key)) groups.set(key, { card_condition: cond, currency: cur });
  }
  const result = [];
  const condOrder = { nm: 0, psa9: 1, psa10: 2 };
  for (const g of groups.values()) {
    if (conditionFilter && g.card_condition !== conditionFilter) continue;
    if (currencyFilter && g.currency !== currencyFilter) continue;
    result.push(computeSoldGroupStats(records, { card_id: cardIdValue, condition: g.card_condition, currency: g.currency }));
  }
  result.sort((a, b) => {
    const oa = condOrder[a.card_condition] !== undefined ? condOrder[a.card_condition] : 9;
    const ob = condOrder[b.card_condition] !== undefined ? condOrder[b.card_condition] : 9;
    if (oa !== ob) return oa - ob;
    return String(a.currency).localeCompare(String(b.currency));
  });
  return { card_id: cardIdValue || null, groups: result };
}

/* ------------------------- SNKRDUNK 按需成交历史采集 ------------------------- */
// 仅在 POST /api/crawl/request 用户主动请求后运行。
// 数据源必须是获得授权/许可的 HTTPS JSON 适配接口；不抓取挂牌列表，不绕过登录或反爬。
const CRAWL_SOURCE = 'SNKRDUNK';
const CRAWL_MAX_PER_GRADE = 5;
const CRAWL_TIMEOUT_MS = 15000;
const CRAWL_TASK_RETENTION = 500;
const activeCrawlTasks = new Set();

/* ------------------------- カードラッシュ 自助挂牌价采集 ------------------------- */
// 目标：https://www.cardrush-op.jp（ワンピースカード専门店）
// 合法性依据（2026-11 核查）：robots.txt 仅 Disallow GPTBot/Bytespider/TikTokSpider/meta-externalagent，
// 未禁止普通爬虫访问 /product-list；商品列表为服务端渲染，无需登录/验证码/绕过反爬。
// 采集的是「挂牌价（販売価格・税込）」，绝不当作成交价。仅用户在页面上点击采集后运行。
const CARDRUSH_SOURCE = 'CARDRUSH';
const CARDRUSH_SOURCE_NAME = 'カードラッシュ';
const CARDRUSH_BASE = 'https://www.cardrush-op.jp';
const CARDRUSH_MAX_PAGES = 10;
// 按卡牌版本(普通/平行/特殊)匹配商品名；排除特典/密封/非日版/logo 异版。
// 版本判定基于名称特征：パラレル/【X/P】/漫画絵=平行，【SP】/【X/SP】/スペシャル=特殊，其余=普通。
// 卡店标签分三类：普通【X】、普通平行【X/P】、特殊版【SP】(独立) 或【X/SP】(漫画背景/漫画絵稀有版)。
// SP 卡以 variant='parallel'+rarity='SP' 存储；特殊版无论独立【SP】还是【X/SP】都属 SP，须与普通平行【X/P】区分。
function cardrushMatchesVariant(name, variant, rarity) {
  const n = String(name || '');
  if (/英語版|English|中国語|簡体|繁体|韓国語/i.test(n)) return false;               // 非日版
  if (/CS\d{2}|チャンピオン|シリアル|コレクター|未開封|開封済|アニメイラスト|プロモ|ロゴ/i.test(n)) return false; // 特典/密封/异画/logo 异版
  const isParallel = /パラレル|【[A-Z]+\/P】|漫画絵/i.test(n);
  const isSpecial = /【SP】|【[A-Z]+\/SP】|スペシャル|\/SP\//i.test(n); // 独立【SP】+ 漫画稀有【X/SP】
  if (rarity === 'SP') return isSpecial;                      // SP 卡：认【SP】/【X/SP】/スペシャル
  if (variant === 'parallel') return isParallel && !isSpecial; // 普通平行：认【X/P】/パラレル，排除【SP】与【X/SP】
  if (variant === 'special') return isSpecial && !isParallel;  // 库内无 special 版本卡，保留兼容
  return !isParallel && !isSpecial;                           // 普通：只要非平行/特殊即属普通（illust: 仅表烫金/全画师版本，不改普通归属）
}

// 数据库里平行卡用官方编号（如 EB01-001_p1）记录，但店铺按基础卡号（EB01-001）搜索。
// 这里去掉末尾 _pN 后缀，得到可用于店铺搜索的基础卡号。
function cardrushSearchNumber(number) {
  return String(number || '').trim().toUpperCase().replace(/_[pP]\d+$/, '');
}

// 解码 HTML 实体（从 HTML 属性值恢复真实字符，如分页链接 href 里的 &amp; → &）。
// 只覆盖カードラッシュ页面实际会出现的常见实体；未匹配的实体原样保留，不做宽松猜测。
function decodeHtmlEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeHtmlEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ').trim();
}

// 把商品名里的卡况前缀〔…〕映射为规范卡况；无法确认时返回 null（不猜测）。
function normalizeCardrushCondition(name) {
  const m = String(name || '').match(/〔([^〕]*)〕/);
  const label = m ? m[1].trim() : '';
  const s = label.toLowerCase().replace(/[\s._\-]/g, '');
  if (!s) return 'nm';                                   // 无评级前缀 = 新品/普通美品 A
  if (s.includes('状態難') || s.includes('傷')) return null;  // 状态差 → 跳过
  if (s.includes('psa10')) return 'psa10';
  if (s.includes('psa9')) return 'psa9';
  if (s.includes('ace') || s.includes('bgs') || s.includes('cgc')) return null; // 其它评级公司 → 跳过
  if (s === 'a' || s === 'a-' || s.includes('状態a')) return 'nm';              // A/A- 美品
  if (s === 'b' || s === 'c' || s.includes('状態b') || s.includes('状態c')) return null;
  return null;
}

// 从商品名提取 illust:画师名（原始检测 token，非权威；与卡牌 illustrator 权威字段分开保存）。
// 画师名可能含空格（如 "Akira Kano"），取到下一个 ) 】 （ 等分隔符为止。
function extractIllustratorToken(name) {
  const m = String(name || '').match(/illust\s*[:：]\s*([^()】【]+)/);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

// 从商品名提取版本特征 token（原始检测，非权威）：括号标签 + 已知背景/版本关键词。
function extractVariantToken(name) {
  const n = String(name || '');
  const tags = [];
  const brackets = n.match(/【([^】]*)】/g);
  if (brackets) for (const b of brackets) tags.push(b.replace(/[【】]/g, ''));
  for (const kw of ['パラレル', '漫画絵', '金背景', '銀背景', '手配書', 'スペシャル', '白文字', '赤文字', '和柄', '悪魔の実', 'パンダマン']) {
    if (n.includes(kw)) tags.push(kw);
  }
  return [...new Set(tags)].join(' ');
}

// 当前挂牌唯一标识：来源 + 商品 ID（+ 卡牌 + 卡况，防御不同卡/卡况撞同一商品 ID）。
// 价格不参与当前商品身份，只参与历史快照的区分。
function listingKey(cardIdValue, condition, source, productId) {
  return [source, productId, cardIdValue, condition].join('|');
}

// 判断某张卡的具体平行版本是否尚未人工确认（读时推导，不写回 cards.json，避免批量改动）。
function cardVariantUnresolved(card) {
  const isVariantCard = card.variant === 'parallel' || card.variant === 'special';
  if (!isVariantCard) return false;
  if (card.variant_unresolved != null) {
    return card.variant_unresolved === true || card.variant_unresolved === 'true';
  }
  const illustrator = String(card.illustrator || '').trim();
  const label = String(card.variant_label || '').trim();
  return !(illustrator || label); // 有画师或版本标识 = 已确认
}

// 解析搜索结果页 HTML，返回挂牌列表（卡号/名称/价格/库存/商品链接）。
function parseCardrushListings(html) {
  const rows = [];
  const parts = String(html || '').split(/<li class="list_item_cell/);
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const idM = seg.match(/data-product-id="(\d+)"/) || seg.match(/\/product\/(\d+)"/);
    const productId = idM ? idM[1] : '';
    let name = '';
    const nameM = seg.match(/class="goods_name">([\s\S]*?)<\/span>\s*<wbr/);
    if (nameM) name = stripTags(nameM[1]);
    if (!name) {
      const nameM2 = seg.match(/class="goods_name">([\s\S]*?)<\/span>/);
      if (nameM2) name = stripTags(nameM2[1]);
    }
    const priceM = seg.match(/class="figure">\s*([\d,]+)\s*円/);
    const price = priceM ? Number(priceM[1].replace(/[,\s]/g, '')) : NaN;
    const stockM = seg.match(/class="stock">\s*在庫数\s*(\d+)\s*枚/);
    const stock = stockM ? Number(stockM[1]) : null;
    rows.push({
      productId,
      name,
      number: ((name.match(/\{([^}]*)\}/) || [])[1] || '').trim().toUpperCase(),
      price,
      stock,
      url: productId ? (CARDRUSH_BASE + '/product/' + productId) : '',
    });
  }
  return rows;
}

// GET 一个 HTTPS 文本资源（自动解 gzip/br/deflate，带超时与 2MB 上限）。
function httpGetText(urlString) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(urlString);
      if (target.protocol !== 'https:') return reject(new Error('采集目标必须使用 HTTPS'));
    } catch (e) { return reject(new Error('采集目标 URL 非法：' + e.message)); }
    const headers = {
      'Accept': 'text/html,application/xhtml+xml,text/plain',
      'User-Agent': 'Mozilla/5.0 (compatible; OPCGcharge/1.0; personal card price tracker)',
      'Accept-Language': 'ja,en;q=0.8',
    };
    const req = https.get(target, { headers, timeout: CRAWL_TIMEOUT_MS }, res => {
      const status = res.statusCode;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return resolve(httpGetText(new URL(res.headers.location, target).href));
      }
      if (status !== 200) {
        res.resume();
        return reject(new Error('采集目标返回 HTTP ' + status));
      }
      const chunks = [];
      let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > 2 * 1024 * 1024) { req.destroy(new Error('采集页面超过 2MB 限制')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        let buf = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        try {
          if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
          else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
        } catch (e) { return reject(new Error('采集页面解压失败：' + e.message)); }
        resolve(buf.toString('utf8'));
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('采集请求超时')));
    req.on('error', reject);
  });
}

// 简化 robots.txt 判定：找出适用于通用爬虫（* 或本采集器）的组，看是否 Disallow 目标路径。
function robotsAllowPath(robotsText, pathname) {
  const groups = [];
  let cur = null;
  for (const raw of String(robotsText || '').split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    let m = line.match(/^user-agent\s*:\s*(.+)$/i);
    if (m) {
      if (cur && cur.rules.length) { groups.push(cur); cur = null; }
      cur = cur || { uas: [], rules: [] };
      cur.uas.push(m[1].trim().toLowerCase());
      continue;
    }
    m = line.match(/^disallow\s*:\s*(.*)$/i);
    if (m) {
      cur = cur || { uas: [], rules: [] };
      cur.rules.push(m[1].trim());
    }
  }
  if (cur) groups.push(cur);
  const applicable = groups.filter(g => g.uas.some(u => u === '*' || u === 'opcgcharge'));
  for (const g of applicable) {
    for (const d of g.rules) {
      if (d === '/' || (d && pathname.startsWith(d))) return false;
    }
  }
  return true;
}

// 校验カードラッシュ搜索结果页 HTML 结构完整性（fail-closed：宁可中止也不误判完整）。
// 返回 { ok, reason }：ok=false 表示页面结构异常/被截断/无法确认，采集必须中止或标记不完整。
// 三个必要条件：① 非空；② 有商品列表结构（list_item_cell）或明确的「无商品」提示；③ 文档正常闭合。
function validateCardrushPage(html) {
  const s = String(html || '');
  if (!s.trim()) return { ok: false, reason: '页面内容为空' };
  const hasList = /<li\s+class="list_item_cell"/.test(s);
  // 明确的「无商品」提示页（0 结果）也算合法结构；否则视为商品区域缺失/错误页。
  const hasNoResult = !hasList && /該当する商品|該当商品|見つかりません|検索条件に該当|0件/.test(s);
  if (!hasList && !hasNoResult) {
    return { ok: false, reason: '未找到商品列表结构（list_item_cell），也无明确的「无商品」提示，疑似页面结构异常或错误页' };
  }
  // 文档闭合完整性：静默截断的响应通常缺少末尾的 </html>，这是「没有 next 链接 ≠ 页面一定完整」的兜底。
  // 只认 </html>（不认 </body>），因为截断点可能正好落在 </body> 之后、</html> 之前——fail-closed。
  const tail = s.trimEnd();
  if (!/<\/html>\s*$/i.test(tail)) {
    return { ok: false, reason: 'HTML 文档未正常闭合（缺少末尾 </html>），可能被静默截断' };
  }
  return { ok: true, reason: '' };
}

// 解析搜索结果页的分页状态，返回 { hasNext, nextPage, reason }。
// 关键：有 next 链接但页码无法解析/未递增 → hasNext=true 且 reason 非空，调用方必须 fail-closed；
// 无 next 链接 → hasNext=false（须配合 validateCardrushPage 的文档闭合校验，才可视为「最后一页」）。
function detectCardrushPagination(html, currentPage) {
  const s = String(html || '');
  const m = s.match(/<link\s+rel="next"\s+href="([^"]+)"/i);
  if (!m) return { hasNext: false, nextPage: null, reason: '' };
  let nextPage = NaN;
  try {
    const u = new URL(decodeHtmlEntities(m[1]), CARDRUSH_BASE);
    const p = u.searchParams.get('page');
    nextPage = p == null ? NaN : Number(p);
  } catch (_) {}
  if (!Number.isFinite(nextPage) || nextPage <= 0) {
    return { hasNext: true, nextPage: null, reason: '存在 next 链接但页码无法解析' };
  }
  if (nextPage <= currentPage) {
    return { hasNext: true, nextPage: null, reason: 'next 页码（' + nextPage + '）未递增' };
  }
  return { hasNext: true, nextPage, reason: '' };
}

// 采集カードラッシュ某卡号的挂牌列表（含分页）。每次运行前先校验 robots.txt。
// transport 参数仅供测试注入（默认 httpGetText），保证真实网络逻辑与测试完全一致。
// 返回 { rows, complete, failure_reason }：
//   complete=false + failure_reason 非空 = 分页未完整/不确定，调用方必须 fail-closed（零写入）。
//   任何网络错误/页面结构硬失败 → 直接 throw（executeCardrushTask 捕获后零写入）。
async function fetchCardrushListingsFull(cardNumber, transport) {
  const fetch = transport || httpGetText;
  let robots = '';
  try { robots = await fetch(CARDRUSH_BASE + '/robots.txt'); } catch (_) { robots = ''; }
  if (!robots.trim()) throw new Error('无法读取 ' + CARDRUSH_BASE + '/robots.txt，无法确认是否允许自动采集；已中止。');
  if (!robotsAllowPath(robots, '/product-list')) {
    throw new Error('カードラッシュ 的 robots.txt 禁止访问产品列表，已按规则中止采集。');
  }
  const keyword = encodeURIComponent(String(cardNumber || '').trim());
  const rows = [];
  let page = 1;
  let complete = true;
  let failure_reason = '';
  while (page <= CARDRUSH_MAX_PAGES) {
    const url = CARDRUSH_BASE + '/product-list/0/0/normal?keyword=' + keyword + (page > 1 ? '&page=' + page : '');
    const html = await fetch(url);
    const v = validateCardrushPage(html);
    if (!v.ok) {
      throw new Error('カードラッシュ 第 ' + page + ' 页页面结构校验失败：' + v.reason);
    }
    rows.push(...parseCardrushListings(html));
    const pg = detectCardrushPagination(html, page);
    if (!pg.hasNext) {
      // 无 next 链接：validateCardrushPage 已确认文档闭合 + 结构完整，方可视为最后一页。
      break;
    }
    if (pg.reason) {
      // 有 next 链接但无法确定页码 → 不确定是否完整 → fail-closed。
      complete = false;
      failure_reason = '第 ' + page + ' 页：' + pg.reason;
      break;
    }
    if (pg.nextPage > CARDRUSH_MAX_PAGES) {
      complete = false;
      failure_reason = '分页超过上限 ' + CARDRUSH_MAX_PAGES + ' 页（仍有第 ' + pg.nextPage + ' 页未抓取）';
      break;
    }
    page = pg.nextPage;
  }
  return { rows, complete, failure_reason };
}

// 兼容旧调用（测试/验证脚本）：只返回 rows 数组。
async function fetchCardrushListings(cardNumber) {
  return (await fetchCardrushListingsFull(cardNumber)).rows;
}

function readCrawlTasks() {
  return readJSON(CRAWL_TASKS_FILE);
}
function writeCrawlTasks(tasks) {
  writeJSON(CRAWL_TASKS_FILE, tasks.slice(-CRAWL_TASK_RETENTION));
}
function updateCrawlTask(id, patch) {
  const tasks = readCrawlTasks();
  const index = tasks.findIndex(t => t.id === id);
  if (index < 0) return null;
  tasks[index] = { ...tasks[index], ...patch, updated_at: new Date().toISOString() };
  writeCrawlTasks(tasks);
  return tasks[index];
}
function normalizeSaleGrade(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase().replace(/[\s._-]/g, '');
  if (['psa10', '10', 'gemmint10'].includes(s)) return 'psa10';
  if (['psa9', '9', 'mint9'].includes(s)) return 'psa9';
  if (['raw', 'nm', 'ungraded', 'ノーマル', '未鑑定'].includes(s)) return 'nm';
  // SNKRDUNK 中古ランク A+~D（'a'/'b'/'c'/'d' 等）不得映射为 nm；无法确认卡况时返回 null，不进入正式成交统计。
  return null;
}

/* ------------------------- 成交判定（P1） ------------------------- */
// 明确成交历史事件状态集合。is_sold 标志不在此列——它只能生成「观察记录」，见 isSoldObservation。
const CONFIRMED_SALE_STATUS = ['sold', 'completed', 'complete', '成交', '売買成立', '取引完了'];
function saleRowStatus(row) {
  if (!row || typeof row !== 'object') return '';
  return String(row.status || row.trade_status || row.record_type || '').trim().toLowerCase();
}
// 明确成交历史事件 → 真实成交（sold）候选。is_sold 不能单独作为真实成交依据。
function isConfirmedSaleEvent(row) {
  return CONFIRMED_SALE_STATUS.includes(saleRowStatus(row));
}
// 仅有 is_sold=true、但无明确成交事件标记 → 观察（sold_observation）候选，绝不作为真实成交。
function isSoldObservation(row) {
  return !!row && typeof row === 'object' && row.is_sold === true && !isConfirmedSaleEvent(row);
}
function parseSaleDate(value) {
  const d = value ? new Date(value) : null;
  return d && Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
function saleFingerprint(row, cardIdValue, condition) {
  if (row.id != null || row.transaction_id != null) {
    return String(row.id != null ? row.id : row.transaction_id);
  }
  return crypto.createHash('sha256').update([
    cardIdValue, condition, Number(row.price), row.currency || 'JPY',
    parseSaleDate(row.date || row.sold_at || row.completed_at) || '',
    row.url || row.source_url || ''
  ].join('|')).digest('hex');
}
// 版本映射验证（P2）：验证「数据源商品 → 我方卡牌版本」映射，返回三态。
//   - verified   ：商品卡牌编号、版本、语言均与目标卡牌一致 → 可进入 confirmed（正式统计）。
//   - unverified ：无版本验证依据（数据源未提供商品元数据/编号/版本/语言）→ 记录可写，但不进入 confirmed。
//   - mismatch   ：映射明确错误（编号/版本/语言不符）→ 整批不得写入，任务失败。
// productMeta 为内部契约对象，由适配器从数据源响应提取；本阶段数据源未接入，恒为 null。
// 字段（均为可选）：{ card_number, variant, language }，分别对应我方 card 的 number/variant/language。
function verifyProductMapping(card, productMeta) {
  if (!productMeta || typeof productMeta !== 'object') {
    return { status: 'unverified', reason: '无版本验证依据（数据源未提供商品元数据）' };
  }
  const srcNumber = String(productMeta.card_number || '').trim().toUpperCase();
  if (!srcNumber) {
    return { status: 'unverified', reason: '无版本验证依据（商品元数据缺少卡牌编号）' };
  }
  const cardNumber = String(card.number || '').trim().toUpperCase();
  if (srcNumber !== cardNumber) {
    return { status: 'mismatch', reason: '商品卡牌编号 ' + srcNumber + ' 与目标卡牌 ' + cardNumber + ' 不匹配' };
  }
  const srcVariant = String(productMeta.variant || '').trim().toLowerCase();
  const cardVariant = String(card.variant || '').trim().toLowerCase();
  if (srcVariant && srcVariant !== cardVariant) {
    return { status: 'mismatch', reason: '商品版本 ' + srcVariant + ' 与目标 ' + cardVariant + ' 不匹配' };
  }
  const srcLang = String(productMeta.language || '').trim().toLowerCase();
  const cardLang = String(card.language || '').trim().toLowerCase();
  if (srcLang && srcLang !== cardLang) {
    return { status: 'mismatch', reason: '商品语言 ' + srcLang + ' 与目标 ' + cardLang + ' 不匹配' };
  }
  if (!srcVariant || !srcLang) {
    return { status: 'unverified', reason: '版本或语言验证依据缺失，无法进入 confirmed' };
  }
  return { status: 'verified', reason: '商品卡牌编号、版本、语言均与目标卡牌一致' };
}
// 纯函数：把成交历史原始行（rawRows）判定/规范化为待写入的成交记录，不读写文件、不做网络请求。
// executeCrawlTask 与干跑测试共用，保证生产逻辑与测试完全一致。
// 判定规则（P1）：
//   - isConfirmedSaleEvent → price_type 'sold'（真实成交）
//   - 否则 isSoldObservation → price_type 'sold_observation'（观察，待确认，绝不作为真实成交）
//   - 否则跳过；同时要求有效价格、合法币种、可解析的真实成交日期、可确认卡况。
// 去重：existingKeys 为「文件已有 + 本次已见」的 dedup 键集合；duplicate 跳过且不计入 counts（修复占名额 bug）。
// 返回 { toAppend, counts, received }。
function applySoldHistoryResult(task, rawRows, opts = {}) {
  const maxPerGrade = opts.maxPerGrade || CRAWL_MAX_PER_GRADE;
  const now = opts.now || new Date().toISOString();
  const mappingVerified = opts.mappingVerified === true;
  const seen = new Set();
  if (Array.isArray(opts.existingKeys)) for (const k of opts.existingKeys) seen.add(k);
  const toAppend = [];
  const counts = { nm: 0, psa10: 0, psa9: 0 };

  const candidates = rawRows.map(row => {
    const condition = normalizeSaleGrade(row.grade || row.condition || row.card_condition);
    let priceType = null;
    if (isConfirmedSaleEvent(row)) priceType = 'sold';
    else if (isSoldObservation(row)) priceType = 'sold_observation';
    return { row, condition, priceType };
  }).filter(x => x.priceType && x.condition &&
    Number.isFinite(Number(x.row.price)) && Number(x.row.price) > 0)
    .sort((a, b) => new Date(b.row.date || b.row.sold_at || b.row.completed_at || 0) - new Date(a.row.date || a.row.sold_at || a.row.completed_at || 0));

  for (const item of candidates) {
    const { row, condition, priceType } = item;
    if (counts[condition] >= maxPerGrade) continue;
    const currency = String(row.currency || 'JPY').toUpperCase();
    if (!CURRENCIES.includes(currency)) continue;
    const soldAt = parseSaleDate(row.date || row.sold_at || row.completed_at);
    if (!soldAt) continue;
    const sourceRecordId = saleFingerprint(row, task.card_id, condition);
    const rec = {
      id: crypto.randomUUID(),
      card_id: task.card_id,
      price: Number(row.price),
      currency,
      market: 'JP',
      source_name: 'SNKRDUNK（平台报告数据）',
      source_type: 'platform',
      price_type: priceType,
      card_condition: condition,
      mapping_verified: mappingVerified,
      sold_at: soldAt,
      screenshot_url: '',
      notes: priceType === 'sold_observation'
        ? 'SNKRDUNK 平台报告 is_sold=true，但无明确成交事件标记；仅作观察记录，未确认为真实成交。'
        : 'SNKRDUNK 売買履歴平台报告数据；不代表每笔交易均已独立核验。',
      created_at: now,
      platform_reported: true,
      record_quality: 'platform_reported',
      source_record_id: sourceRecordId,
      source_product_id: task.snkrdunk_product_id,
      source_condition_raw: String(row.grade || row.condition || row.card_condition || ''),
      source_url: String(row.url || row.source_url || ''),
      crawl_task_id: task.id
    };
    const key = soldRecordDedupKey(rec);
    if (seen.has(key)) continue; // duplicate：跳过且不计数（不占名额）
    seen.add(key);
    toAppend.push(rec);
    counts[condition]++;
  }
  return { toAppend, counts, received: rawRows.length };
}
function fetchAuthorizedSaleHistory(card, productId) {
  return new Promise((resolve, reject) => {
    const configured = process.env.SNKRDUNK_HISTORY_ENDPOINT;
    if (!configured) return reject(new Error(
      '尚未配置 SNKRDUNK_HISTORY_ENDPOINT。请先接入获准使用的交易历史 JSON 数据源；当前没有执行任何网站抓取。'
    ));
    let target;
    try {
      target = new URL(configured);
      if (target.protocol !== 'https:') throw new Error('数据源必须使用 HTTPS');
    } catch (e) {
      return reject(new Error('SNKRDUNK_HISTORY_ENDPOINT 配置无效：' + e.message));
    }
    target.searchParams.set('product_id', String(productId));
    target.searchParams.set('card_number', String(card.number || ''));
    target.searchParams.set('card_name', String(card.name || ''));
    const headers = { 'Accept': 'application/json', 'User-Agent': 'OPCGcharge/1.0' };
    if (process.env.SNKRDUNK_HISTORY_API_KEY) {
      headers.Authorization = 'Bearer ' + process.env.SNKRDUNK_HISTORY_API_KEY;
    }
    const request = https.get(target, { headers, timeout: CRAWL_TIMEOUT_MS }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          request.destroy(new Error('交易历史响应超过 2MB 限制'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          return reject(new Error('交易历史数据源返回 HTTP ' + response.statusCode));
        }
        try {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (!payload || !Array.isArray(payload.records)) {
            return reject(new Error('数据源格式错误：需要 { records: [...] }'));
          }
          resolve({ records: payload.records, product: payload.product || null });
        } catch (e) {
          reject(new Error('交易历史 JSON 解析失败：' + e.message));
        }
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('交易历史请求超时')));
    request.on('error', reject);
  });
}
function recoverInterruptedCrawlTasks() {
  const tasks = readCrawlTasks();
  let changed = false;
  for (const task of tasks) {
    if (task.status === 'pending' || task.status === 'running') {
      task.status = 'failed';
      task.completed_at = new Date().toISOString();
      task.updated_at = task.completed_at;
      task.error = '服务在采集任务完成前重启；请由用户重新发起采集。';
      changed = true;
    }
  }
  if (changed) writeCrawlTasks(tasks);
}
async function executeCrawlTask(taskId) {
  if (activeCrawlTasks.has(taskId)) return;
  activeCrawlTasks.add(taskId);
  try {
    const tasks = readCrawlTasks();
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    updateCrawlTask(taskId, { status: 'running', started_at: new Date().toISOString() });
    const card = readJSON(CARDS_FILE).find(c => c.id === task.card_id);
    if (!card) throw new Error('卡牌不存在或已删除');
    const { records: rawRows, product } = await fetchAuthorizedSaleHistory(card, task.snkrdunk_product_id);
    // 版本映射验证（P2）：先验证「商品 → 卡牌版本」；映射明确错误 → 整批不写，任务失败。
    const mapping = verifyProductMapping(card, product);
    if (mapping.status === 'mismatch') {
      throw new Error('版本映射验证失败：' + mapping.reason);
    }
    // 读现有成交记录（快照）用于去重计数；最终写入由 appendSoldRecords 在锁内重读+去重+原子写兜底。
    const existingKeys = readSoldRecords().map(soldRecordDedupKey);
    const { toAppend, counts } = applySoldHistoryResult(task, rawRows, {
      existingKeys,
      mappingVerified: mapping.status === 'verified'
    });
    let saved = 0;
    if (toAppend.length > 0) {
      saved = appendSoldRecords(toAppend).appended;
    }
    updateCrawlTask(taskId, {
      status: 'success',
      completed_at: new Date().toISOString(),
      summary: { received: rawRows.length, saved, by_grade: counts },
      record_ids: toAppend.map(r => r.id),
      warning: '平台报告数据：SNKRDUNK 官方说明交易历史可能包含外部平台记录及尚未实际完成的交易，确认后会移除。'
    });
  } catch (e) {
    updateCrawlTask(taskId, {
      status: 'failed',
      completed_at: new Date().toISOString(),
      error: e.message
    });
  } finally {
    activeCrawlTasks.delete(taskId);
  }
}

// 构造カードラッシュ历史快照（append-only，写进 price_records.json）。
// source_record_id = cardrush-{productId}-{price}：商品 ID + 价格，用于区分“同一商品的价格变化”。
function makeCardrushSnapshot(task, card, row, condition, crawlTime) {
  return {
    id: crypto.randomUUID(),
    card_id: card.id,
    price: row.price,
    currency: 'JPY',
    market: 'JP',
    source_name: CARDRUSH_SOURCE_NAME + '（挂牌价）',
    source_type: 'store',
    price_type: 'listing',
    card_condition: condition,
    recorded_at: crawlTime,
    screenshot_url: '',
    notes: 'カードラッシュ 当前在售挂牌价（税込）。商品：' + row.name + '。',
    created_at: new Date().toISOString(),
    record_quality: 'store_listing',
    source_record_id: 'cardrush-' + row.productId + '-' + row.price,
    source_product_id: row.productId,
    source_url: row.url,
    crawl_task_id: task.id,
  };
}

// 历史快照去重：同一商品 + 同一价格不重复记录；同一商品价格变化才追加新快照。
function snapshotExists(records, rec, sourceName) {
  return records.some(r =>
    r.source_name && String(r.source_name).startsWith(sourceName) &&
    r.source_record_id === rec.source_record_id &&
    r.card_id === rec.card_id &&
    r.card_condition === rec.card_condition
  );
}

// 纯函数：把一次カードラッシュ抓取结果应用到「当前挂牌 + 历史快照」内存态，返回变更统计。
// 不读写文件、不做网络请求——executeCardrushTask 与干跑测试共用，保证生产逻辑与测试完全一致。
// fail-closed：complete 非显式 true 时零写入（不新增/更新/追加/下架），返回 skipped=true + mutated=false。
function applyCardrushCrawlResult(card, raw, state, opts) {
  opts = opts || {};
  const records = state.records;
  const listings = state.listings;
  const crawlTime = opts.crawlTime || new Date().toISOString();
  const complete = opts.complete === true; // 必须显式 true 才视为完整（缺省 fail-closed）
  const failureReason = String(opts.failure_reason || '');
  const task = opts.task || { id: 'dry-run' };
  const wantNumber = cardrushSearchNumber(card.number);

  const empty = {
    matched: 0, added: [], counts: { nm: 0, psa10: 0, psa9: 0 },
    newListingCount: 0, updatedCount: 0, delistedCount: 0,
    complete, skipped: !complete, mutated: false, failure_reason: failureReason,
  };
  if (!complete) return empty; // 不完整/不确定 → 零写入（fail-closed）

  // 卡牌权威版本元数据（仅人工确认；未确认平行卡一律 unresolved，绝不自动填充画师/版本）。
  const cardIllustrator = String(card.illustrator || '').trim();
  const cardVariantLabel = String(card.variant_label || '').trim();
  const variantUnresolved = cardVariantUnresolved(card);
  // 卡况过滤：opts.condition 指定只收某一种卡况（如手动获取指定 nm/psa9/psa10 只收该卡况）；空/缺省 = 全部。
  // 关闭自动下架：opts.disableDelist=true（round-1 必须关闭）。
  const conditionFilter = String(opts.condition || '').trim();
  const disableDelist = opts.disableDelist === true;

  const candidates = raw
    .filter(r => {
      if (!r.productId) return false;
      if (!Number.isFinite(r.price) || r.price <= 0) return false;
      if (r.price >= 9999999) return false;                       // 999,999 等占位价
      if (r.stock === 0) return false;                            // 无库存
      if (!r.number.startsWith(wantNumber)) return false;              // 卡号必须匹配（[OPxx] 后缀仍算同一卡）
      if (!cardrushMatchesVariant(r.name, card.variant, card.rarity)) return false; // 按版本+稀有度匹配，排除特典/密封/异画/logo/非日版
      return true;
    })
    .map(r => ({ row: r, condition: normalizeCardrushCondition(r.name) }))
    .filter(x => x.condition && (!conditionFilter || x.condition === conditionFilter))
    .sort((a, b) => a.row.price - b.row.price);                   // 低价优先

  const added = [];
  const counts = { nm: 0, psa10: 0, psa9: 0 };
  let newListingCount = 0;
  let updatedCount = 0;
  let delistedCount = 0;
  let mutated = false;
  const seenThisRun = new Set();

  for (const { row, condition } of candidates) {
    const illustratorToken = extractIllustratorToken(row.name);
    const variantToken = extractVariantToken(row.name);
    const key = listingKey(card.id, condition, CARDRUSH_SOURCE, row.productId);
    seenThisRun.add(key);

    const existing = listings.find(l =>
      listingKey(l.card_id, l.card_condition, l.source, l.product_id) === key
    );

    if (existing) {
      if (existing.price !== row.price) {
        // 同一商品价格变化：原地更新当前挂牌 + 追加历史快照。
        existing.price = row.price;
        existing.last_seen_at = crawlTime;
        existing.name = row.name;
        existing.illustrator_token = illustratorToken;
        existing.variant_token = variantToken;
        existing.variant_unresolved = variantUnresolved;
        existing.source_url = row.url;
        if (existing.status !== 'available') existing.status = 'available';
        updatedCount++;
        mutated = true;
        const rec = makeCardrushSnapshot(task, card, row, condition, crawlTime);
        if (!snapshotExists(records, rec, CARDRUSH_SOURCE_NAME)) {
          records.push(rec); added.push(rec); counts[condition]++;
        }
      } else {
        // 同一商品复采价格未变：不新增商品记录、不追加快照，仅刷新最近见到时间与原始 token。
        existing.last_seen_at = crawlTime;
        existing.name = row.name;
        existing.illustrator_token = illustratorToken;
        existing.variant_token = variantToken;
        if (existing.status !== 'available') { existing.status = 'available'; updatedCount++; }
        mutated = true;
      }
    } else {
      // 新商品：新增当前挂牌 + 追加历史快照。
      listings.push({
        card_id: card.id,
        card_condition: condition,
        source: CARDRUSH_SOURCE,
        source_name: CARDRUSH_SOURCE_NAME,
        product_id: row.productId,
        name: row.name,
        illustrator_token: illustratorToken,
        variant_token: variantToken,
        variant_unresolved: variantUnresolved,
        card_illustrator: cardIllustrator,
        card_variant_label: cardVariantLabel,
        price: row.price,
        currency: 'JPY',
        market: 'JP',
        source_url: row.url,
        status: 'available',
        first_seen_at: crawlTime,
        last_seen_at: crawlTime,
      });
      newListingCount++;
      mutated = true;
      const rec = makeCardrushSnapshot(task, card, row, condition, crawlTime);
      if (!snapshotExists(records, rec, CARDRUSH_SOURCE_NAME)) {
        records.push(rec); added.push(rec); counts[condition]++;
      }
    }
  }

  // 下架判定：仅当完整采集成功后才执行（此处 complete 恒为 true），且可在 round-1 关闭。
  if (!disableDelist) {
    for (const l of listings) {
      if (l.card_id !== card.id || l.status !== 'available') continue;
      if (l.source === CARDRUSH_SOURCE &&
          !seenThisRun.has(listingKey(l.card_id, l.card_condition, l.source, l.product_id))) {
        l.status = 'unavailable';
        delistedCount++;
        mutated = true;
      }
    }
  }

  return {
    matched: candidates.length, added, counts,
    newListingCount, updatedCount, delistedCount,
    complete, skipped: false, mutated, failure_reason: '',
  };
}

// ---------- 手动获取价格（全卡牌 + nm/psa9/psa10） ----------
// 校验卡牌存在与卡况合法性。后端强制，不依赖前端隐藏按钮。
// 卡况仅限 nm/psa9/psa10：这是カードラッシュ商品名能可靠解析出的三种评级（bgs/cgc/ace 无法确认，跳过）。
const FETCH_CONDITIONS = ['nm', 'psa9', 'psa10'];
function validateManualFetch(card, condition) {
  if (!card) return { ok: false, status: 404, message: '卡牌不存在，请先录入卡牌' };
  if (!FETCH_CONDITIONS.includes(condition)) return { ok: false, status: 400, message: '卡况必须是 nm / psa9 / psa10' };
  return { ok: true, status: 200, message: '' };
}

// 构造一个单卡单卡况的カードラッシュ手动获取任务（关闭自动下架）。
function makeManualFetchTask(card, condition, now) {
  return {
    id: crypto.randomUUID(),
    source: CARDRUSH_SOURCE,
    source_label: 'カードラッシュ 挂牌价（手动获取）',
    card_id: card.id,
    card_number: card.number,
    condition,
    disable_delist: true,
    requested_at: now,
    updated_at: now,
    status: 'pending',
  };
}

// 同一张卡同一卡况去重：存在 pending/running 的 CARDRUSH 任务则复用，防止并发重复采集。
function findActiveManualFetchTask(tasks, cardIdValue, condition) {
  return tasks.find(t =>
    t.card_id === cardIdValue && t.source === CARDRUSH_SOURCE &&
    t.condition === condition && ['pending', 'running'].includes(t.status)
  ) || null;
}

// 执行カードラッシュ自助挂牌价采集任务。
// 第三阶段升级：当前挂牌（data/listings.json）与历史快照（data/price_records.json）分离；
// 同一商品复采不新增商品记录，价格变化原地更新挂牌并追加快照；下架仅在完整采集成功后执行。
async function executeCardrushTask(taskId) {
  if (activeCrawlTasks.has(taskId)) return;
  activeCrawlTasks.add(taskId);
  try {
    const tasks = readCrawlTasks();
    const task = tasks.find(t => t.id === taskId);
    if (!task) return;
    updateCrawlTask(taskId, { status: 'running', started_at: new Date().toISOString() });
    const card = readJSON(CARDS_FILE).find(c => c.id === task.card_id);
    if (!card) throw new Error('卡牌不存在或已删除');
    const searchNumber = cardrushSearchNumber(card.number);
    const { rows: raw, complete, failure_reason } = await fetchCardrushListingsFull(searchNumber);
    const records = readRecords();
    const listings = readListings();
    const crawlTime = new Date().toISOString();
    // 卡况过滤 + 下架开关：优先读任务字段（手动获取任务带 condition/disable_delist），
    // 其次读环境变量（round-1 全局开关），缺省为「全卡况 + 允许下架」。
    const taskCondition = String(task.condition || '').trim();
    const condition = taskCondition || (process.env.CARDRUSH_ONLY_NM === '1' ? 'nm' : '');
    const disableDelist = task.disable_delist === true || process.env.CARDRUSH_DISABLE_DELIST === '1';

    const result = applyCardrushCrawlResult(card, raw, { records, listings }, { complete, failure_reason, crawlTime, task, condition, disableDelist });
    const variantUnresolved = cardVariantUnresolved(card);

    // 仅当本次产生了实际写入（mutated）才落盘；fail-closed（不完整）或零变更时不触碰任何 JSON。
    if (result.mutated) {
      writeJSON(RECORDS_FILE, records);
      writeJSON(LISTINGS_FILE, listings);
    }
    updateCrawlTask(taskId, {
      status: 'success',
      completed_at: new Date().toISOString(),
      summary: {
        received: raw.length, matched: result.matched, saved: result.added.length, by_grade: result.counts,
        complete: result.complete,
        listings_new: result.newListingCount, listings_updated: result.updatedCount, listings_delisted: result.delistedCount,
      },
      record_ids: result.added.map(r => r.id),
      warning: '挂牌价（非成交价）：来自カードラッシュ公开在售列表（税込）。按卡牌版本匹配，已排除异画/特典/非日版；卡况仅保留 A / PSA9 / PSA10。' +
        (result.complete ? '' : (result.failure_reason || '本次采集不完整，已按 fail-closed 跳过全部写入（不新增/更新/追加/下架）。')) +
        (variantUnresolved ? '该卡平行版本尚未人工确认，检测到的画师/版本 token 已单独保存，不并入具体版本的均价。' : '')
    });
  } catch (e) {
    // 任何异常都不写 listings、不标记下架，仅把任务标失败。
    updateCrawlTask(taskId, { status: 'failed', completed_at: new Date().toISOString(), error: e.message });
  } finally {
    activeCrawlTasks.delete(taskId);
  }
}

/* ------------------------- HTTP 工具 ------------------------- */
function sendJSON(res, status, obj) {
  const data = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// 服务重启时，将未完成任务显式标记失败，避免前端永久显示处理中。
recoverInterruptedCrawlTasks();

/* ------------------------- 图片魔数校验 ------------------------- */
// 校验解码后的字节是否与声明的 MIME 相符，防止伪装文件。
function isValidImage(buf, mime) {
  if (!buf || buf.length < 8) return false;
  if (mime === 'image/jpeg') return buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
  if (mime === 'image/png') return buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47;
  if (mime === 'image/webp') return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

/* ------------------------- OCR 组件懒加载 ------------------------- */
// 懒加载：OCR 组件损坏/未安装时不影响服务器启动与其它功能，仅 /api/ocr 返回明确错误。
function loadOcr() {
  try {
    return {
      ocr: require('./lib/ocr'),
      cloudRecognize: require('./lib/cloud-ocr').cloudRecognize,
    };
  } catch (e) {
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/* ------------------------- 卡图代理 ------------------------- */
// 官方图源对图片返回 Cross-Origin-Resource-Policy: same-site，
// 浏览器跨站加载会被拦（curl 不受限）。这里做一层本地代理：前端同源请求，绕开防盗链。
// 同时落盘缓存到 data/img-cache/，避免每次刷新都去官方站拉取。
const IMG_HOSTS = new Set(['www.onepiece-cardgame.com', 'en.onepiece-cardgame.com']);
const IMG_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function proxyImage(rawUrl, res) {
  let target;
  try { target = new URL(rawUrl); } catch (e) { return bad(res, '非法图片地址', 400); }
  if (!IMG_HOSTS.has(target.hostname)) return bad(res, '仅允许代理官方卡图地址', 400);

  const ext = path.extname(target.pathname).toLowerCase();
  const mime = IMG_MIME[ext] || 'image/png';
  const key = crypto.createHash('md5').update(target.href).digest('hex');
  const cacheFile = path.join(IMG_CACHE_DIR, key + (ext || '.png'));

  // 命中缓存：直接返回
  if (fs.existsSync(cacheFile)) {
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
    fs.createReadStream(cacheFile).on('error', () => bad(res, '缓存读取失败', 500)).pipe(res);
    return;
  }

  // 未命中：请求官方图源，流式转发并写缓存
  https.get(target, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (up) => {
    if (up.statusCode !== 200) {
      up.resume();
      return bad(res, '图片获取失败（HTTP ' + up.statusCode + '）', 502);
    }
    const tmp = cacheFile + '.tmp';
    const ws = fs.createWriteStream(tmp);
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=86400' });
    up.pipe(res);
    up.pipe(ws);
    ws.on('finish', () => { try { fs.renameSync(tmp, cacheFile); } catch (e) {} });
    ws.on('error', () => { try { fs.unlinkSync(tmp); } catch (e) {} });
  }).on('error', (e) => bad(res, '图片代理失败：' + e.message, 502));
}

/* ------------------------- 静态文件服务 ------------------------- */
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.normalize(path.join(ROOT, rel));
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

/* ------------------------- 路由处理 ------------------------- */
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method;

  try {
    if (pathname === '/healthz' && method === 'GET') {
      return sendJSON(res, 200, { ok: true, uptime: Math.round(process.uptime()) });
    }

    if (pathname === '/api/crawl/status' && method === 'GET') {
      const snkrdunkConfigured = Boolean(process.env.SNKRDUNK_HISTORY_ENDPOINT);
      return sendJSON(res, 200, {
        source: 'SNKRDUNK',
        configured: snkrdunkConfigured, // 兼容旧前端
        snkrdunk: {
          configured: snkrdunkConfigured,
          api_key_configured: Boolean(process.env.SNKRDUNK_HISTORY_API_KEY),
          data_quality: 'platform_reported',
          note: '只接收显式标记为 sold/completed 的交易历史；不接收挂牌价。'
        },
        cardrush: {
          available: true,
          target: CARDRUSH_BASE,
          data_type: 'listing',
          robot_allowed: true,
          grades: ['nm', 'psa10', 'psa9'],
          note: '自主采集カードラッシュ公开挂牌价（税込，非成交价）；robots.txt 未禁止本采集器。'
        },
        trigger: 'user_request_only',
        max_records_per_grade: CRAWL_MAX_PER_GRADE,
        grades: ['nm', 'psa10', 'psa9'],
      });
    }

    // 按需采集：只有用户明确 POST 申请才会创建并执行任务。
    // 支持两种来源：CARDRUSH（自助挂牌价采集）与 SNKRDUNK（授权接入成交历史，默认向后兼容）。
    if (pathname === '/api/crawl/request' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const cardIdValue = String(body.card_id || '').trim();
      const source = String(body.source || '').trim().toUpperCase();
      if (!cardIdValue) return bad(res, '必须提供 card_id');
      const card = readJSON(CARDS_FILE).find(c => c.id === cardIdValue);
      if (!card) return bad(res, '卡牌不存在，请先录入卡牌', 404);

      if (source === CARDRUSH_SOURCE) {
        const tasks = readCrawlTasks();
        const existing = tasks.find(t => t.card_id === cardIdValue &&
          t.source === CARDRUSH_SOURCE && ['pending', 'running'].includes(t.status));
        if (existing) return sendJSON(res, 200, { task: existing, reused: true });
        const task = {
          id: crypto.randomUUID(),
          source: CARDRUSH_SOURCE,
          source_label: 'カードラッシュ 挂牌价',
          card_id: cardIdValue,
          card_number: card.number,
          requested_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          status: 'pending'
        };
        tasks.push(task);
        writeCrawlTasks(tasks);
        setImmediate(() => executeCardrushTask(task.id));
        return sendJSON(res, 202, { task, message: '已创建カードラッシュ挂牌价采集任务；任务只在本次用户请求后运行。' });
      }

      // SNKRDUNK（默认）
      const productId = String(body.snkrdunk_product_id || '').trim();
      if (!productId) return bad(res, 'SNKRDUNK 采集需提供 snkrdunk_product_id');
      if (!/^[a-zA-Z0-9_-]{1,40}$/.test(productId)) return bad(res, 'SNKRDUNK 商品 ID 格式非法');
      const tasks = readCrawlTasks();
      const existing = tasks.find(t => t.card_id === cardIdValue &&
        t.snkrdunk_product_id === productId && ['pending', 'running'].includes(t.status));
      if (existing) return sendJSON(res, 200, { task: existing, reused: true });
      const task = {
        id: crypto.randomUUID(),
        source: CRAWL_SOURCE,
        source_label: 'SNKRDUNK 売買履歴（平台报告数据）',
        card_id: cardIdValue,
        card_number: card.number,
        snkrdunk_product_id: productId,
        requested_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        status: 'pending'
      };
      tasks.push(task);
      writeCrawlTasks(tasks);
      setImmediate(() => executeCrawlTask(task.id));
      return sendJSON(res, 202, { task, message: '已创建按需采集任务；任务只在本次用户请求后运行。' });
    }

    // 手动获取价格：单卡 + 单一卡况（nm/psa9/psa10），后端强制校验，防止批量。
    // 复用 executeCardrushTask 采集管线，不重复开发爬虫；每次只创建一条单卡任务。
    if (pathname === '/api/price/fetch' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const cardIdValue = String(body.card_id || '').trim();
      const condition = String(body.condition || '').trim().toLowerCase();
      if (!cardIdValue) return bad(res, '必须提供 card_id');
      if (!condition) return bad(res, '必须提供 condition（nm/psa9/psa10）');

      const card = readJSON(CARDS_FILE).find(c => c.id === cardIdValue);
      const check = validateManualFetch(card, condition);
      if (!check.ok) return bad(res, check.message, check.status);

      const tasks = readCrawlTasks();
      const existing = findActiveManualFetchTask(tasks, cardIdValue, condition);
      if (existing) {
        return sendJSON(res, 200, { task: existing, reused: true, message: '该卡该卡况已有进行中的采集任务，已复用，不会重复并发采集。' });
      }

      const task = makeManualFetchTask(card, condition, new Date().toISOString());
      tasks.push(task);
      writeCrawlTasks(tasks);
      setImmediate(() => executeCardrushTask(task.id));
      return sendJSON(res, 202, { task, message: '已创建单卡挂牌价采集任务；任务只在本次用户请求后运行。' });
    }

    const taskMatch = pathname.match(/^\/api\/crawl\/tasks\/([a-f0-9-]+)$/i);
    if (taskMatch && method === 'GET') {
      const task = readCrawlTasks().find(t => t.id === taskMatch[1]);
      if (!task) return bad(res, '采集任务不存在', 404);
      return sendJSON(res, 200, { task });
    }

    const resultMatch = pathname.match(/^\/api\/crawl\/results\/([a-f0-9-]+)$/i);
    if (resultMatch && method === 'GET') {
      const task = readCrawlTasks().find(t => t.id === resultMatch[1]);
      if (!task) return bad(res, '采集任务不存在', 404);
      const records = readRecords().filter(r => r.crawl_task_id === task.id);
      return sendJSON(res, 200, { task_id: task.id, status: task.status, records });
    }

    if (pathname === '/api/crawl/history' && method === 'GET') {
      const cardIdValue = url.searchParams.get('card_id');
      let tasks = readCrawlTasks();
      if (cardIdValue) tasks = tasks.filter(t => t.card_id === cardIdValue);
      tasks.sort((a, b) => new Date(b.requested_at) - new Date(a.requested_at));
      return sendJSON(res, 200, { tasks: tasks.slice(0, 100) });
    }

    // API
    if (pathname === '/api/health') {
      return sendJSON(res, 200, { ok: true, cards: readJSON(CARDS_FILE).length, records: readJSON(RECORDS_FILE).length });
    }

    if (pathname === '/api/cards' && method === 'GET') {
      const cards = readJSON(CARDS_FILE);
      // 简单排序：系列 -> 卡号
      cards.sort((a, b) => (a.set + a.number).localeCompare(b.set + b.number));
      return sendJSON(res, 200, { cards });
    }

    if (pathname === '/api/cards' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const err = validateCard(body);
      if (err) return bad(res, err);

      const cards = readJSON(CARDS_FILE);
      const id = cardId(body.number, body.variant, body.language);
      if (cards.some(c => c.id === id)) {
        return bad(res, '该卡牌（卡号+版本+语言）已存在，同一卡的不同版本请作为独立记录，但不可重复', 409);
      }
      // 版本识别（可选字段，人工确认后填写；绝不自动猜测/批量填充）。
      const illustrator = String(body.illustrator || '').trim();
      const variantLabel = String(body.variant_label || '').trim();
      // 未确认平行/特殊卡默认 true；勾选「尚未确认」为强制 true；填了画师或版本标识即视为已确认(false)。
      const isVariantCard = body.variant === 'parallel' || body.variant === 'special';
      const variantUnresolved = (body.variant_unresolved === true || body.variant_unresolved === 'true') ||
        (isVariantCard && !(illustrator || variantLabel));
      const card = {
        id,
        name: String(body.name).trim(),
        number: String(body.number).trim(),
        language: body.language,
        set: String(body.set || '').trim(),
        rarity: body.rarity || '',
        variant: body.variant,
        image: String(body.image || '').trim(),
        notes: String(body.notes || '').trim(),
        illustrator,
        variant_label: variantLabel,
        variant_unresolved: variantUnresolved,
        created_at: body.created_at || new Date().toISOString(),
      };
      cards.push(card);
      writeJSON(CARDS_FILE, cards);
      return sendJSON(res, 201, { card });
    }

    if (pathname === '/api/price-records' && method === 'GET') {
      let records = readRecords();
      const q = url.searchParams;
      const card_id = q.get('card_id');
      const condition = q.get('condition');
      const price_type = q.get('price_type');
      const currency = q.get('currency');
      const market = q.get('market');
      const from = q.get('from');
      const to = q.get('to');

      if (card_id) records = records.filter(r => r.card_id === card_id);
      if (condition) records = records.filter(r => r.card_condition === condition);
      if (price_type) records = records.filter(r => r.price_type === price_type);
      if (currency) records = records.filter(r => r.currency === currency);
      if (market) records = records.filter(r => r.market === market);
      if (from) records = records.filter(r => r.recorded_at >= from);
      if (to) records = records.filter(r => r.recorded_at <= to);

      records.sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));
      return sendJSON(res, 200, { records });
    }

    if (pathname === '/api/price-records' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const err = validatePriceRecord(body);
      if (err) return bad(res, err);

      const cards = readJSON(CARDS_FILE);
      if (!cards.some(c => c.id === body.card_id)) {
        return bad(res, 'card_id 不存在，请先在卡牌数据库中录入该卡', 400);
      }

      // append-only：每次上传/录入都产生一条新记录，绝不覆盖历史价格。
      const records = readRecords();
      const rec = {
        id: crypto.randomUUID(),
        card_id: body.card_id,
        price: Number(body.price),
        currency: body.currency,
        market: body.market,
        source_name: String(body.source_name || '').trim(),
        source_type: body.source_type,
        price_type: body.price_type,
        card_condition: body.card_condition,
        recorded_at: body.recorded_at || new Date().toISOString(),
        screenshot_url: String(body.screenshot_url || '').trim(),
        notes: String(body.notes || '').trim(),
        created_at: new Date().toISOString(),
      };
      records.push(rec);
      writeJSON(RECORDS_FILE, records);
      return sendJSON(res, 201, { record: rec });
    }

    // 成交记录列表（P3）：按 sold_at 降序；limit 默认 5、最大 5；返回 total_count / sample_count。
    // 列表含 sold + sold_observation 两类，供前端用徽章区分；统计（/stats）才只认 confirmed。
    if (pathname === '/api/sold-records' && method === 'GET') {
      const q = url.searchParams;
      const limit = parseSoldLimit(q.get('limit'));
      const matched = querySoldRecords(readSoldRecords(), {
        card_id: q.get('card_id'),
        condition: q.get('condition'),
        currency: q.get('currency'),
        price_type: q.get('price_type'),
      });
      const total = matched.length;
      const sample = matched.slice(0, limit);
      return sendJSON(res, 200, {
        records: sample,
        total_count: total,
        sample_count: sample.length,
        limit,
      });
    }

    // 成交统计（P3）：均价/中位数/最新价只基于最近最多 5 笔正式成交样本；
    // 不同卡况/版本/币种绝不混算（必须指定 card_id，版本由 card_id 编码）。
    if (pathname === '/api/sold-records/stats' && method === 'GET') {
      const q = url.searchParams;
      const cardIdValue = String(q.get('card_id') || '').trim();
      if (!cardIdValue) return bad(res, '统计接口必须指定 card_id，避免跨版本/跨卡混算');
      return sendJSON(res, 200, computeSoldStats(readSoldRecords(), {
        card_id: cardIdValue,
        condition: q.get('condition'),
        currency: q.get('currency'),
      }));
    }

    // 当前挂牌（可变状态，与历史快照分离）：默认按价格升序返回全部；前端负责“默认展示最低价 5 个”。
    if (pathname === '/api/listings' && method === 'GET') {
      let listings = readListings();
      const q = url.searchParams;
      const card_id = q.get('card_id');
      const condition = q.get('condition');
      const status = q.get('status');
      const source = q.get('source');
      if (card_id) listings = listings.filter(l => l.card_id === card_id);
      if (condition) listings = listings.filter(l => l.card_condition === condition);
      if (status) listings = listings.filter(l => l.status === status);
      if (source) listings = listings.filter(l => l.source === source);
      listings.sort((a, b) => a.price - b.price);
      return sendJSON(res, 200, { listings });
    }

    if (pathname === '/api/exchange-rates' && method === 'GET') {
      const rates = readJSON(RATES_FILE);
      // 按汇率日期降序（同日期按入库时间降序），前端取 rates[0] 作为当前汇率
      rates.sort((a, b) =>
        (b.date === a.date)
          ? new Date(b.created_at) - new Date(a.created_at)
          : b.date.localeCompare(a.date));
      return sendJSON(res, 200, { rates });
    }

    if (pathname === '/api/exchange-rates' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const err = validateExchangeRate(body);
      if (err) return bad(res, err);

      // append-only：汇率也追加保存，保留历史，方便追溯某天用的汇率
      const rates = readJSON(RATES_FILE);
      const rate = {
        id: crypto.randomUUID(),
        pair: 'CNY/JPY', // 语义：1 CNY = rate JPY（1 人民币兑换多少日元）
        rate: Number(body.rate),
        date: String(body.date).trim(),
        source: String(body.source || '').trim(),
        note: String(body.note || '').trim(),
        created_at: new Date().toISOString(),
      };
      rates.push(rate);
      writeJSON(RATES_FILE, rates);
      return sendJSON(res, 201, { rate });
    }

    if (pathname === '/api/upload' && method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const mime = body.mime;
      const ext = MIME_EXT[mime];
      if (!ext) return bad(res, '仅支持 JPG / PNG / WebP');
      if (!body.data) return bad(res, '缺少图片数据');

      const buf = Buffer.from(body.data, 'base64');
      if (buf.length === 0) return bad(res, '图片数据为空');
      if (buf.length > MAX_IMAGE) return bad(res, '图片过大（最大 15MB）', 413);
      if (!isValidImage(buf, mime)) return bad(res, '图片内容与声明格式不符');
      const filename = crypto.randomUUID() + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), buf);
      return sendJSON(res, 201, { url: '/uploads/' + filename, filename, mime, bytes: buf.length });
    }

    if (pathname === '/api/img' && method === 'GET') {
      return proxyImage(url.searchParams.get('u') || '', res);
    }

    if (pathname === '/api/ocr' && method === 'POST') {
      const mods = loadOcr();
      if (!mods) return bad(res, 'OCR 组件不可用（请先执行 npm install），或改用手动录入', 503);

      const body = JSON.parse((await readBody(req)).toString() || '{}');
      const mime = body.mime;
      const ext = MIME_EXT[mime];
      if (!ext) return bad(res, '仅支持 JPG / PNG / WebP');
      if (!body.data) return bad(res, '缺少图片数据');

      const buf = Buffer.from(body.data, 'base64');
      if (buf.length === 0) return bad(res, '图片数据为空');
      if (buf.length > MAX_IMAGE) return bad(res, '图片过大（最大 15MB）', 413);
      if (!isValidImage(buf, mime)) return bad(res, '图片内容与声明格式不符');

      const cards = readJSON(CARDS_FILE);
      const provider = String(body.provider || 'local');
      try {
        if (provider === 'cloud') {
          const { raw_text, provider: p } = await mods.cloudRecognize(buf, mime, body.langs);
          return sendJSON(res, 200, mods.ocr.analyze(raw_text, cards, 'cloud', p, 0.85));
        }
        const result = await mods.ocr.recognize(buf, mime, body.langs, cards);
        return sendJSON(res, 200, result);
      } catch (e) {
        // OCR 失败不伪造结果：返回明确错误，前端回退到手动录入。
        return bad(res, '识别失败：' + e.message, 502);
      }
    }

    if (pathname.startsWith('/uploads/') && method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    // 其它 GET → 静态文件
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    bad(res, 'Not Found', 404);
  } catch (e) {
    if (e.message === '请求体过大') return bad(res, '请求体过大', 413);
    bad(res, '服务器错误：' + e.message, 500);
  }
}

/* ------------------------- 启动 / 模块导出 ------------------------- */
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => {
    try { bad(res, '服务器错误：' + e.message, 500); } catch (_) {}
  });
});

// 仅直接运行（node server.js）时监听端口；被 require 时（测试/验证脚本）不启动服务。
if (require.main === module) {
  server.listen(PORT, () => {
    console.log('OPCGcharge 本地服务已启动：');
    console.log('  首页      http://localhost:' + PORT + '/');
    console.log('  卡牌数据库 http://localhost:' + PORT + '/cards.html');
    console.log('  价格导入  http://localhost:' + PORT + '/import.html');
    console.log('  价格历史  http://localhost:' + PORT + '/history.html');
    console.log('  市场对比  http://localhost:' + PORT + '/compare.html');
    // 打印 round-1 采集开关实际生效状态，便于执行前核对（读取的是进程环境变量，非 .env 原始值）。
    console.log('  采集开关  CARDRUSH_ONLY_NM=' + (process.env.CARDRUSH_ONLY_NM === '1' ? '1（生效：仅 nm）' : (process.env.CARDRUSH_ONLY_NM ? process.env.CARDRUSH_ONLY_NM + '（未按1生效）' : '未设置')));
    console.log('  采集开关  CARDRUSH_DISABLE_DELIST=' + (process.env.CARDRUSH_DISABLE_DELIST === '1' ? '1（生效：关闭自动下架）' : (process.env.CARDRUSH_DISABLE_DELIST ? process.env.CARDRUSH_DISABLE_DELIST + '（未按1生效）' : '未设置')));
  });
}

// 导出采集器纯函数，供验证/测试脚本复用，保证与生产逻辑完全一致。
module.exports = {
  cardId,
  stripTags,
  cardrushSearchNumber,
  cardrushMatchesVariant,
  normalizeCardrushCondition,
  parseCardrushListings,
  robotsAllowPath,
  validateCardrushPage,
  detectCardrushPagination,
  fetchCardrushListings,
  fetchCardrushListingsFull,
  readCards: () => readJSON(CARDS_FILE),
  readRecords: () => readRecords(),
  readListings: () => readListings(),
  extractIllustratorToken,
  extractVariantToken,
  cardVariantUnresolved,
  listingKey,
  makeCardrushSnapshot,
  snapshotExists,
  applyCardrushCrawlResult,
  validateManualFetch,
  makeManualFetchTask,
  findActiveManualFetchTask,
  CARDRUSH_BASE,
  CARDRUSH_SOURCE,
  CARDRUSH_SOURCE_NAME,
  CARDRUSH_MAX_PAGES,
  CRAWL_MAX_PER_GRADE,
  normalizeSaleGrade,
  parseSaleDate,
  saleFingerprint,
  isConfirmedSaleEvent,
  isSoldObservation,
  applySoldHistoryResult,
  verifyProductMapping,
  SOLD_RECORDS_FILE,
  withSoldLock,
  readSoldRecords,
  writeSoldRecords,
  soldRecordDedupKey,
  validateSoldRecord,
  appendSoldRecords,
  querySoldRecords,
  selectConfirmedSaleSample,
  computeSoldGroupStats,
  computeSoldStats,
  parseSoldLimit,
  SOLD_STATS_LIMIT_MAX,
};
