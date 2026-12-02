// lib/ocr.js — 本地 OCR 引擎（Tesseract.js）+ 字段候选提取 + 卡牌匹配
//
// 定位：只做「提取文字 + 候选信息」。卡号、版本、评级等**绝不**凭模糊文字自动确定，
// 全部交给前端人工确认。识别失败时抛错，由上层提示用户改用手动录入，绝不伪造结果。
'use strict';

const path = require('path');
const fs = require('fs');
const { createWorker, OEM, setLogging } = require('tesseract.js');
const sharp = require('sharp');

setLogging(false);

// 语言包（traineddata）统一存放目录，避免散落到项目根目录
const TESSDATA_DIR = path.join(__dirname, '..', 'data', 'tessdata');
fs.mkdirSync(TESSDATA_DIR, { recursive: true });

/* ------------------------- 语言映射 ------------------------- */
// 前端传入的键（如 "jpn,eng"）→ tesseract 语言串（"jpn+eng"）
const LANG_MAP = {
  jpn: 'jpn',
  chi_sim: 'chi_sim',
  chi_tra: 'chi_tra',
  eng: 'eng',
};

function tesseractLangs(langs) {
  const keys = String(langs || 'jpn,eng').split(',').map(s => s.trim()).filter(Boolean);
  return keys.map(k => LANG_MAP[k] || k).join('+');
}

/* ------------------------- 已知卡店（用于来源辅助匹配） ------------------------- */
const KNOWN_STORES = [
  '晴れる屋', '駿河屋', '遊々亭', 'カードラッシュ', 'カードキングダム', 'ビッグマジック',
  'トレカの洞窟', 'マジックスター', 'ホビーステーション', 'カードラボ', 'フルコンプ',
  '集换社', '卡淘', '闲鱼', '淘宝', '京东', '转转',
  'TCGplayer', 'eBay', 'Cardmarket', 'CardMarket', 'メルカリ', 'ヤフオク', '楽天', 'ラクマ',
];

/* ------------------------- 图片预处理 ------------------------- */
// 任意格式（JPG/PNG/WebP）→ PNG；小图适当放大、大图适当缩小以提升识别精度
async function toPng(buffer) {
  let img = sharp(buffer, { failOn: 'error' }).rotate();
  const meta = await img.metadata();
  const w = meta.width || 0;
  if (w && w < 600) img = img.resize({ width: Math.min(w * 2, 1200) });
  else if (w && w > 2200) img = img.resize({ width: 2200 });
  return img.png().toBuffer();
}

/* ------------------------- 单一 worker + 串行队列 ------------------------- */
// 串行执行：避免并发创建多个 tesseract 实例导致内存/CPU 峰值。
let worker = null;
let workerLangs = '';

async function getWorker(langs) {
  if (worker && workerLangs === langs) return worker;
  if (worker) { try { await worker.terminate(); } catch (_) { /* ignore */ } worker = null; }
  worker = await createWorker(langs, OEM.LSTM_ONLY, { cachePath: TESSDATA_DIR });
  workerLangs = langs;
  return worker;
}

let busy = false;
const queue = [];
function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const job = queue.shift();
  job.task()
    .then(job.resolve, job.reject)
    .finally(() => { busy = false; pump(); });
}
function enqueue(task) {
  return new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    pump();
  });
}

/* ------------------------- 卡号归一化 ------------------------- */
// 用于与 cards.json 的 number 比较：大写、去空格/连接符；数字部分容忍 O↔0、I↔1 混淆。
function normalizeNumber(s) {
  s = String(s || '').toUpperCase().replace(/\s+/g, '');
  const parts = s.split(/[-–—‐‐·・:：]/);
  const prefix = (parts[0] || '').replace(/[^A-Z0-9]/g, '');
  const suffix = (parts[1] || '').replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0').replace(/I/g, '1').replace(/L/g, '1');
  return prefix + '-' + suffix;
}

/* ------------------------- 字段候选提取 ------------------------- */
function extractCardNumbers(text) {
  // OPCG 卡号：字母集码 + 数字，如 ST21-001、OP01-001、EB01-001、P-001、PRB01-001
  const re = /\b([A-Za-z]{1,6}\s?\d{0,4})[-–—‐‐·・](\d{2,4})\b/g;
  const found = [];
  let m;
  while ((m = re.exec(text))) {
    found.push((m[1] + '-' + m[2]).toUpperCase().replace(/\s+/g, ''));
  }
  return [...new Set(found)];
}

function extractPrices(text) {
  const candidates = [];
  const add = (value, currency, confidence) => {
    const num = Number(String(value).replace(/[^\d.]/g, ''));
    if (!num || !Number.isFinite(num) || num <= 0) return;
    candidates.push({ value: Math.round(num), currency, confidence });
  };

  // 后缀：円 / 元 / ISO 币种（最可靠）
  const suffixRe = /([\d][\d,]*(?:\.\d+)?)\s*(円|元|RMB|JPY|CNY|USD|TWD|HKD)/gi;
  let m;
  while ((m = suffixRe.exec(text))) {
    const u = m[2].toUpperCase();
    let cur = 'JPY';
    if (u === '元' || u === 'RMB' || u === 'CNY') cur = 'CNY';
    else if (u === 'USD') cur = 'USD';
    else if (u === 'TWD') cur = 'TWD';
    else if (u === 'HKD') cur = 'HKD';
    add(m[1], cur, 0.95);
  }

  // 符号前缀：￥(全角)→CNY，¥→JPY，$→USD，NT$→TWD，HK$→HKD
  const symRe = /(NT\$|HK\$|[￥¥$])\s*([\d][\d,]*(?:\.\d+)?)/g;
  while ((m = symRe.exec(text))) {
    const sym = m[1];
    let cur = 'JPY';
    if (sym === '￥') cur = 'CNY';
    else if (sym === '$') cur = 'USD';
    else if (sym === 'NT$') cur = 'TWD';
    else if (sym === 'HK$') cur = 'HKD';
    add(m[2], cur, 0.7);
  }

  // 去重（同 value+currency 合并，保留高置信）
  const seen = new Set();
  const out = [];
  for (const c of candidates.sort((a, b) => b.confidence - a.confidence)) {
    const k = c.value + '|' + c.currency;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(c);
  }
  return out;
}

function extractVariant(text) {
  if (/平行|パラレル|パラ|parallel/i.test(text)) return 'parallel';
  if (/特殊|スペシャル|プレミアム|プロモ|記念|promo|special/i.test(text)) return 'special';
  return null;
}

function extractRarity(text) {
  if (/シークレット|隐藏|秘藏|SECRET/i.test(text)) return 'SEC';
  if (/スーパーレア|超稀有|超レア/i.test(text)) return 'SR';
  if (/リーダー|队长|LEADER/i.test(text)) return 'L';
  if (/アンコモン|非普通/i.test(text)) return 'UC';
  if (/コモン|普通/i.test(text)) return 'C';
  return null;
}

function extractCondition(text) {
  const s = text.toUpperCase().replace(/\s+/g, '');
  if (/PSA10|PSA-10/.test(s)) return 'psa10';
  if (/PSA9|PSA-9/.test(s)) return 'psa9';
  if (/BGS9\.5|BGS9-5/.test(s)) return 'bgs9.5';
  if (/BGS10|BGS-10/.test(s)) return 'bgs10';
  if (/BGS9|BGS-9/.test(s)) return 'bgs9';
  if (/裸|未鑑定|未鉴定|NM|ミント/i.test(s)) return 'nm';
  return null;
}

function extractSource(text) {
  const t = text.replace(/\s+/g, '');
  for (const s of KNOWN_STORES) {
    if (t.includes(s.replace(/\s+/g, ''))) return s;
  }
  return null;
}

/* ------------------------- 汇总字段 ------------------------- */
function extractFields(text) {
  const prices = extractPrices(text);
  const numbers = extractCardNumbers(text);
  const condition = extractCondition(text);
  const source = extractSource(text);
  const variant = extractVariant(text);
  const rarity = extractRarity(text);

  const price = prices.length ? prices[0].value : null;
  const currency = prices.length ? prices[0].currency : null;

  // needsReview：字段是否需人工确认（卡号/版本/稀有度永远需确认）
  const review = {
    card_number: true,
    price: prices.length !== 1,
    currency: prices.length === 0 || prices[0].confidence < 0.9,
    variant: true,
    rarity: true,
    condition: condition == null, // 显式 PSA/BGS 也仅作参考，仍标需确认
    source_name: source == null,
  };

  return {
    raw_text: text,
    card_number: numbers.length ? numbers[0] : null,
    card_number_candidates: numbers,
    price,
    price_candidates: prices,
    currency,
    variant,
    rarity,
    condition,
    source_name: source,
    review,
  };
}

/* ------------------------- 卡牌匹配 ------------------------- */
function matchCards(fields, cards) {
  const out = [];
  const seen = new Set();
  const push = (card, reason, score) => {
    if (seen.has(card.id)) return;
    seen.add(card.id);
    out.push({ card, reason, score });
  };

  // 1) 优先按卡号匹配（同卡号不同版本/语言 → 全部列出，绝不合并）
  for (const num of fields.card_number_candidates) {
    const key = normalizeNumber(num);
    for (const card of cards) {
      if (normalizeNumber(card.number) === key) push(card, 'card_number', 1);
    }
  }

  // 2) 无卡号匹配时，按名称辅助匹配
  if (!out.length) {
    const t = String(fields.raw_text || '').replace(/\s+/g, '');
    for (const card of cards) {
      const nm = String(card.name || '').replace(/\s+/g, '');
      if (nm && t.includes(nm)) push(card, 'card_name', 0.7);
    }
  }

  return out;
}

/* ------------------------- 组装最终结果 ------------------------- */
function analyze(text, cards, engine, provider, baseConfidence) {
  const fields = extractFields(text);
  const matches = matchCards(fields, cards);
  const r = fields.review;
  const needsReview = r.card_number || r.price || r.currency || r.variant || r.rarity || r.condition || r.source_name;
  return {
    engine,
    provider: provider || null,
    raw_text: fields.raw_text,
    card_number: fields.card_number,
    card_number_candidates: fields.card_number_candidates,
    price: fields.price,
    price_candidates: fields.price_candidates,
    currency: fields.currency,
    variant: fields.variant,
    rarity: fields.rarity,
    condition: fields.condition,
    source_name: fields.source_name,
    confidence: baseConfidence,
    review: r,
    needsReview,
    matches,
  };
}

/* ------------------------- 本地识别（完整流程） ------------------------- */
async function recognize(buffer, mime, langs, cards) {
  const tLangs = tesseractLangs(langs);
  const png = await toPng(buffer);
  const { text, confidence } = await enqueue(async () => {
    const w = await getWorker(tLangs);
    const { data } = await w.recognize(png);
    return { text: data.text || '', confidence: (data.confidence || 0) / 100 };
  });
  return analyze(text, cards, 'tesseract', null, confidence);
}

module.exports = { recognize, analyze, extractFields, matchCards, tesseractLangs, normalizeNumber };
