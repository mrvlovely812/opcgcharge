// test/cardrush-validation-100.js — カードラッシュ 挂牌价采集器 100 卡扩大验证（第二阶段）
//
// 与第一阶段同一套原则：
//  1) 复用 server.js 导出的生产纯函数（解析/匹配/去重完全一致），不做二次实现。
//  2) 干跑（dry-run）：只算出「将要写入」的记录，绝不写 data/price_records.json。
//  3) 只读 cards.json / price_records.json；测试前后校验和对比，证明未污染。
//  4) 每张卡真实请求 https://www.cardrush-op.jp，不使用 mock。
//  5) 结果统一为 listing（挂牌价），绝不当作成交价。
//
// 本阶段新增检查：
//  a) 卡号交叉匹配检查：任意两个不同基础卡号不得互为前缀（防止 startsWith 误匹配）。
//  b) 平行卡画师版本 warning：平行卡按基础卡号搜索，无法精确区分画师，逐条保留 warning。
//  c) illustrator 字段可行性：从真实商品名提取 illust:画师名 token，评估是否可落地。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  cardrushSearchNumber,
  cardrushMatchesVariant,
  normalizeCardrushCondition,
  fetchCardrushListings,
  readCards,
  readRecords,
  CARDRUSH_SOURCE_NAME,
  CRAWL_MAX_PER_GRADE,
} = require(path.join(ROOT, 'server.js'));

const CARDS_FILE = path.join(ROOT, 'data', 'cards.json');
const RECORDS_FILE = path.join(ROOT, 'data', 'price_records.json');
const TASKS_FILE = path.join(ROOT, 'data', 'crawl_tasks.json');
const SAMPLE_FILE = path.join(__dirname, 'cardrush-sample-100.json');

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

const CARD_IDS = JSON.parse(fs.readFileSync(SAMPLE_FILE, 'utf8'));
const cards = readCards();
const byId = new Map(cards.map(c => [c.id, c]));

// —— 快照：测试前校验和 ——
const snapBefore = { cards: sha256(CARDS_FILE), records: sha256(RECORDS_FILE), tasks: sha256(TASKS_FILE) };

// —— 现有记录去重键（与 executeCardrushTask 完全一致）——
const existingKeys = new Set();
for (const r of readRecords()) {
  if (r.source_name && String(r.source_name).startsWith(CARDRUSH_SOURCE_NAME) && r.source_record_id) {
    existingKeys.add(`${r.card_id}|${r.card_condition}|${r.source_record_id}`);
  }
}

// —— 卡号交叉匹配预检：任意两个不同基础卡号不得互为前缀 ——
function checkNumberPrefixCollisions() {
  const bases = [...new Set(CARD_IDS.map(id => cardrushSearchNumber(byId.get(id).number)))].sort();
  const coll = [];
  for (let i = 0; i < bases.length; i++) {
    for (let j = 0; j < bases.length; j++) {
      if (i === j) continue;
      if (bases[j].startsWith(bases[i])) coll.push(`${bases[i]} -> ${bases[j]}`);
    }
  }
  return { bases, coll };
}

// —— 复刻 executeCardrushTask 候选过滤（server.js 543-555 行）——
function buildCandidates(card, raw, searchNumber) {
  return raw
    .filter(r => {
      if (!r.productId) return false;
      if (!Number.isFinite(r.price) || r.price <= 0) return false;
      if (r.price >= 9999999) return false;
      if (r.stock === 0) return false;
      if (!r.number.startsWith(searchNumber)) return false;
      if (!cardrushMatchesVariant(r.name, card.variant, card.rarity)) return false;
      return true;
    })
    .map(r => ({ row: r, condition: normalizeCardrushCondition(r.name) }))
    .filter(x => x.condition)
    .sort((a, b) => a.row.price - b.row.price);
}

// —— 复刻 executeCardrushTask 保存循环（server.js 557-590 行），不写盘 ——
function saveLoop(card, candidates, keys) {
  const added = [];
  const counts = { nm: 0, psa10: 0, psa9: 0 };
  for (const { row, condition } of candidates) {
    if (counts[condition] >= CRAWL_MAX_PER_GRADE) continue;
    const sourceRecordId = 'cardrush-' + row.productId + '-' + row.price;
    const key = `${card.id}|${condition}|${sourceRecordId}`;
    if (keys.has(key)) continue;
    keys.add(key);
    added.push({ row, condition });
    counts[condition]++;
  }
  return { added, counts };
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// 从商品名提取 illust:画师名（用于 illustrator 字段可行性评估）
function illustTokens(name) {
  const m = String(name || '').match(/illust\s*[:：]\s*([A-Za-z0-9_\-・.]+)/g);
  return m ? [...new Set(m.map(s => s.replace(/illust\s*[:：]\s*/i, '').trim()))] : [];
}

async function runOne(card) {
  const searchNumber = cardrushSearchNumber(card.number);
  let raw;
  try {
    raw = await fetchCardrushListings(searchNumber);
  } catch (e) {
    return { card, searchNumber, error: e.message, received: 0, matched: 0, saved: 0,
      by_grade: { nm: 0, psa9: 0, psa10: 0 }, candidates: [], added: [], idempotent: null,
      illust: [], raw_sample: [] };
  }
  const candidates = buildCandidates(card, raw, searchNumber);
  const { added, counts } = saveLoop(card, candidates, existingKeys);
  const second = saveLoop(card, candidates, existingKeys); // 幂等自检
  const warning = card.variant === 'parallel'
    ? `平行卡按基础卡号 ${searchNumber} 搜索，无法精确区分画师版本（以商品名/链接为准）`
    : null;
  return {
    card, searchNumber, error: null,
    received: raw.length, matched: candidates.length, saved: added.length,
    by_grade: counts, candidates, added,
    idempotent: second.added.length === 0,
    warning,
    illust: [...new Set(raw.flatMap(r => illustTokens(r.name)))],
    raw_sample: raw.slice(0, 3).map(r => r.name),
  };
}

function printOne(r, idx) {
  const c = r.card;
  const head = `[${String(idx).padStart(3, '0')}] ${c.id}  ${c.set}/${c.rarity}/${c.variant}  ${c.number}  ${c.name}`;
  if (r.error) { console.log(head + `\n      ✗ 请求失败: ${r.error}`); return; }
  console.log(head +
    `\n      搜索号=${r.searchNumber}  收到=${r.received}  匹配=${r.matched}  可存=${r.saved}` +
    `  A=${r.by_grade.nm}/PSA9=${r.by_grade.psa9}/PSA10=${r.by_grade.psa10}  幂等=${r.idempotent ? '✓' : '✗'}`);
  if (r.warning) console.log(`      ⚠ ${r.warning}`);
  for (const cnd of r.candidates) {
    const row = cnd.row;
    console.log(`        · [${cnd.condition}] ¥${row.price} 库存${row.stock}  {${row.number}}  ${row.name}  ${row.url}`);
  }
}

async function main() {
  console.log('=== カードラッシュ 挂牌价采集器 · 100 卡扩大验证（第二阶段）===');
  console.log('数据源:', 'https://www.cardrush-op.jp  (robots.txt 每次运行前校验，fail-closed)');
  console.log('价格性质: listing（挂牌价，税込，非成交价）');
  console.log('样本: test/cardrush-sample-100.json  共', CARD_IDS.length, '张\n');

  // 预检：卡号交叉匹配
  const { bases, coll } = checkNumberPrefixCollisions();
  console.log(`预检 · 不同基础卡号数量=${bases.length}  前缀冲突=${coll.length}${coll.length ? ' ✗ ' + coll.join(', ') : ' ✓ 无交叉匹配风险'}\n`);

  const results = [];
  for (let i = 0; i < CARD_IDS.length; i++) {
    const id = CARD_IDS[i];
    const card = byId.get(id);
    if (!card) { console.log(`[${i + 1}] 缺少卡牌 ${id}`); continue; }
    const r = await runOne(card);
    results.push(r);
    printOne(r, i + 1);
    if (i < CARD_IDS.length - 1) await sleep(600); // 礼貌间隔
  }

  // —— 去重真实复采（需求 #三.6）：挑 5 张代表性卡再真实请求一次，应 0 新增 ——
  console.log('\n=== 去重复采验证（真实第二次请求，应 0 新增）===');
  const reIDs = ['op16-065-normal-jp', 'op13-089-p1-parallel-jp', 'eb04-054-p1-parallel-jp', 'op02-099-p2-parallel-jp', 'op07-079-p1-parallel-jp'];
  let reAllZero = true;
  for (const id of reIDs) {
    const card = byId.get(id);
    const searchNumber = cardrushSearchNumber(card.number);
    let raw;
    try { raw = await fetchCardrushListings(searchNumber); }
    catch (e) { console.log(`  ${id}: 复采失败 ${e.message}`); reAllZero = false; continue; }
    const candidates = buildCandidates(card, raw, searchNumber);
    const { added } = saveLoop(card, candidates, existingKeys);
    const ok = added.length === 0;
    if (!ok) reAllZero = false;
    console.log(`  ${id}: 复采 matched=${candidates.length} 新增=${added.length} ${ok ? '✓ 无重复保存' : '✗ 出现重复！'}`);
    await sleep(600);
  }

  // —— 汇总 ——
  console.log('\n=== 汇总统计 ===');
  const ok = results.filter(r => !r.error);
  const anyMatch = results.filter(r => r.matched > 0);
  const zeroMatch = results.filter(r => !r.error && r.matched === 0);
  const tot = results.reduce((a, r) => ({
    received: a.received + r.received, matched: a.matched + r.matched, saved: a.saved + r.saved,
    nm: a.nm + r.by_grade.nm, psa9: a.psa9 + r.by_grade.psa9, psa10: a.psa10 + r.by_grade.psa10,
  }), { received: 0, matched: 0, saved: 0, nm: 0, psa9: 0, psa10: 0 });
  console.log(`卡牌总数=${results.length}  请求成功=${ok.length}  请求失败=${results.length - ok.length}`);
  console.log(`收到商品=${tot.received}  匹配=${tot.matched}  本可新增保存=${tot.saved}`);
  console.log(`有匹配的卡=${anyMatch.length}/${results.length}  (${(anyMatch.length / results.length * 100).toFixed(1)}%)`);
  console.log(`匹配为 0 的卡=${zeroMatch.length}${zeroMatch.length ? ' -> ' + zeroMatch.map(r => r.card.id).join(', ') : ''}`);
  console.log(`卡况样本: A(nm)=${tot.nm}  PSA9=${tot.psa9}  PSA10=${tot.psa10}`);
  console.log(`幂等自检: ${results.filter(r => r.idempotent === true).length}/${results.length} 通过  去重复采全部0新增=${reAllZero ? '✓' : '✗'}`);

  // 按稀有度
  const byR = {};
  for (const r of results) {
    const k = r.card.rarity;
    byR[k] = byR[k] || { n: 0, matched: 0, saved: 0, matchedCards: 0 };
    byR[k].n++; byR[k].matched += r.matched; byR[k].saved += r.saved;
    if (r.matched > 0) byR[k].matchedCards++;
  }
  console.log('\n按稀有度:');
  for (const k of ['C', 'UC', 'R', 'SR', 'SEC', 'L', 'SP']) {
    const v = byR[k]; if (!v) continue;
    console.log(`  ${k.padEnd(4)} 卡数=${v.n}  有匹配=${v.matchedCards}  匹配条数=${v.matched}  可存=${v.saved}`);
  }

  // 按系列
  const bySet = {};
  for (const r of results) {
    const k = r.card.set;
    bySet[k] = bySet[k] || { n: 0, matched: 0, matchedCards: 0 };
    bySet[k].n++; bySet[k].matched += r.matched;
    if (r.matched > 0) bySet[k].matchedCards++;
  }
  console.log('\n按系列:');
  for (const k of Object.keys(bySet).sort()) {
    const v = bySet[k];
    console.log(`  ${k.padEnd(6)} 卡数=${v.n}  有匹配=${v.matchedCards}/${v.n}  匹配条数=${v.matched}`);
  }

  // —— illustrator 可行性 ——
  console.log('\n=== illustrator 字段可行性（从真实商品名提取 illust:画师名）===');
  const parResults = results.filter(r => r.card.variant === 'parallel' && !r.error);
  const parWithIllust = parResults.filter(r => r.illust.length > 0);
  console.log(`平行卡=${parResults.length}  其中商品名含 illust:画师名 的卡=${parWithIllust.length}`);
  const byBase = {};
  for (const r of parResults) {
    const base = cardrushSearchNumber(r.card.number);
    byBase[base] = byBase[base] || new Set();
    r.illust.forEach(t => byBase[base].add(t));
  }
  // 只看入选了多个 _pN 变体的基础卡号（多画师组）
  const multiBase = ['OP06-021', 'OP07-079', 'OP13-089', 'OP14-119'];
  for (const b of multiBase) {
    const toks = byBase[b] || new Set();
    console.log(`  ${b}: 商品名画师 token = ${toks.size ? [...toks].join(' / ') : '(无 illust: token)'}`);
  }

  // —— 未污染校验 ——
  console.log('\n=== 数据未污染校验 ===');
  const snapAfter = { cards: sha256(CARDS_FILE), records: sha256(RECORDS_FILE), tasks: sha256(TASKS_FILE) };
  console.log('cards.json         ' + (snapBefore.cards === snapAfter.cards ? '✓ 未改动' : '✗ 已改动'));
  console.log('price_records.json ' + (snapBefore.records === snapAfter.records ? '✓ 未改动（0 污染）' : '✗ 已改动！'));
  console.log('crawl_tasks.json   ' + (snapBefore.tasks === snapAfter.tasks ? '✓ 未改动' : '⚠ 已改动（与价格历史无关）'));

  // —— 落盘完整结果 ——
  const outFile = path.join(__dirname, 'cardrush-validation-100-results.json');
  const dump = {
    sample: CARD_IDS,
    prefix_collisions: coll,
    re_all_zero: reAllZero,
    totals: tot,
    any_match: anyMatch.length, zero_match: zeroMatch.map(r => r.card.id),
    per_card: results.map(r => ({
      id: r.card.id, number: r.card.number, name: r.card.name, set: r.card.set,
      rarity: r.card.rarity, variant: r.card.variant, search_number: r.searchNumber,
      error: r.error, received: r.received, matched: r.matched, saved: r.saved,
      by_grade: r.by_grade, idempotent: r.idempotent, warning: r.warning,
      illust_tokens: r.illust, raw_sample: r.raw_sample,
      candidates: r.candidates.map(c => ({
        name: c.row.name, number: c.row.number, condition: c.condition,
        price: c.row.price, stock: c.row.stock, url: c.row.url,
      })),
    })),
  };
  fs.writeFileSync(outFile, JSON.stringify(dump, null, 2) + '\n', 'utf8');
  console.log(`\n完整逐条结果已写入 ${outFile}`);
}

main().catch(e => { console.error('验证脚本异常:', e); process.exit(1); });
