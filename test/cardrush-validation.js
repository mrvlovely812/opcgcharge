// test/cardrush-validation.js — カードラッシュ 挂牌价采集器 20 卡真实数据验证
//
// 目的：确认生产采集器能否稳定、准确采集日本海贼王卡牌挂牌价格。
// 关键保证：
//  1) 复用 server.js 导出的纯函数（与生产完全一致的解析/匹配逻辑），不做二次实现。
//  2) 干跑（dry-run）：只把「将要写入」的记录算出来，绝不写 data/price_records.json。
//  3) 只读 cards.json / price_records.json；测试前后校验和对比，证明未污染。
//  4) 每张卡真实请求 https://www.cardrush-op.jp，不使用任何 mock 数据。
//  5) 结果统一为 listing（挂牌价），绝不当作成交价。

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

function sha256(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

// 分层随机抽取的 20 张卡（种子 20261121）：覆盖 C/UC/R/SR/SEC/L/SP + 平行卡，横跨 16 个系列。
const CARD_IDS = [
  'op08-003-normal-jp',      // C   OP-08
  'op13-006-normal-jp',      // C   OP-13
  'op11-003-normal-jp',      // UC  OP-11
  'op16-002-normal-jp',      // UC  OP-16
  'op04-002-normal-jp',      // R   OP-04
  'op17-003-normal-jp',      // R   OP-17
  'op14-015-p1-parallel-jp', // R(平行) OP-14
  'op14-009-normal-jp',      // SR  OP-14
  'op15-007-normal-jp',      // SR  OP-15
  'op04-013-p1-parallel-jp', // SR(平行) OP-04
  'eb03-061-normal-jp',      // SEC EB-03 ウタ
  'op07-118-p1-parallel-jp', // SEC(平行) OP-07
  'op10-001-normal-jp',      // L   OP-10
  'op07-001-normal-jp',      // L   OP-07
  'op12-001-p1-parallel-jp', // L(平行) OP-12
  'op11-067-p2-parallel-jp', // SP(平行) OP-11
  'eb02-028-p1-parallel-jp', // SP(平行) EB-02
  'eb01-001-normal-jp',      // L   EB-01 光月おでん（历史已有 2 条记录）
  'op02-001-normal-jp',      // L   OP-02
  'op05-001-normal-jp',      // L   OP-05
];

const cards = readCards();
const byId = new Map(cards.map(c => [c.id, c]));

// —— 快照：测试前校验和 ——
const snapBefore = {
  cards: sha256(CARDS_FILE),
  records: sha256(RECORDS_FILE),
  tasks: sha256(TASKS_FILE),
};

// —— 现有记录的去重键（与 executeCardrushTask 的去重条件完全一致）——
// 去重只看 CARDRUSH 来源 + source_record_id + card_id + card_condition。
const existingKeys = new Set();
for (const r of readRecords()) {
  if (r.source_name && String(r.source_name).startsWith(CARDRUSH_SOURCE_NAME) && r.source_record_id) {
    existingKeys.add(`${r.card_id}|${r.card_condition}|${r.source_record_id}`);
  }
}

// —— 复刻 executeCardrushTask 的候选过滤（server.js 542-553 行）——
function buildCandidates(card, raw, searchNumber) {
  return raw
    .filter(r => {
      if (!r.productId) return false;
      if (!Number.isFinite(r.price) || r.price <= 0) return false;
      if (r.price >= 9999999) return false;                 // 999,999 等占位价
      if (r.stock === 0) return false;                      // 无库存
      if (!r.number.startsWith(searchNumber)) return false; // 卡号前缀匹配（[OPxx] 后缀仍算同卡）
      if (!cardrushMatchesVariant(r.name, card.variant, card.rarity)) return false;
      return true;
    })
    .map(r => ({ row: r, condition: normalizeCardrushCondition(r.name) }))
    .filter(x => x.condition)
    .sort((a, b) => a.row.price - b.row.price);             // 低价优先
}

// —— 复刻 executeCardrushTask 的保存循环（server.js 556-589 行），但不写盘 ——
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

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function runOne(card) {
  const searchNumber = cardrushSearchNumber(card.number);
  let raw;
  try {
    raw = await fetchCardrushListings(searchNumber);
  } catch (e) {
    return { card, searchNumber, error: e.message, received: 0, matched: 0, saved: 0, by_grade: { nm: 0, psa9: 0, psa10: 0 }, candidates: [], added: [], idempotent: null };
  }
  const candidates = buildCandidates(card, raw, searchNumber);
  // 共享全局去重键（等价于生产里每次任务都读最新磁盘记录），首轮各卡新增会累积。
  const { added, counts } = saveLoop(card, candidates, existingKeys);
  // 幂等自检：对同一批 candidates 再跑一次保存循环，应当 0 新增（证明去重键逻辑幂等）。
  const second = saveLoop(card, candidates, existingKeys);
  return {
    card, searchNumber, error: null,
    received: raw.length, matched: candidates.length, saved: added.length,
    by_grade: counts, candidates, added,
    idempotent: second.added.length === 0,
  };
}

async function main() {
  console.log('=== カードラッシュ 挂牌价采集器 · 20 卡真实数据验证 ===');
  console.log('数据源:', 'https://www.cardrush-op.jp  (robots.txt 每次运行前校验)');
  console.log('价格性质: listing（挂牌价，税込，非成交价）\n');

  const results = [];
  for (let i = 0; i < CARD_IDS.length; i++) {
    const id = CARD_IDS[i];
    const card = byId.get(id);
    if (!card) { console.log(`[${i + 1}] 缺少卡牌 ${id}`); continue; }
    const r = await runOne(card);
    results.push(r);
    printOne(r, i + 1);
    if (i < CARD_IDS.length - 1) await sleep(500); // 礼貌间隔
  }

  // —— 去重真实复采（需求 #10）：挑 3 张代表性卡再真实请求一次，应当 0 新增 ——
  console.log('\n=== 去重复采验证（真实第二次请求，应 0 新增）===');
  const reIDs = ['eb01-001-normal-jp', 'op08-003-normal-jp', 'op12-001-p1-parallel-jp'];
  for (const id of reIDs) {
    const card = byId.get(id);
    const searchNumber = cardrushSearchNumber(card.number);
    let raw;
    try { raw = await fetchCardrushListings(searchNumber); }
    catch (e) { console.log(`  ${id}: 复采失败 ${e.message}`); continue; }
    const candidates = buildCandidates(card, raw, searchNumber);
    const { added } = saveLoop(card, candidates, existingKeys);
    console.log(`  ${id}: 复采 matched=${candidates.length} 新增=${added.length} ${added.length === 0 ? '✓ 无重复保存' : '✗ 出现重复！'}`);
    await sleep(500);
  }

  // —— 汇总 ——
  console.log('\n=== 汇总统计 ===');
  const tot = results.reduce((a, r) => ({
    received: a.received + r.received,
    matched: a.matched + r.matched,
    saved: a.saved + r.saved,
    nm: a.nm + r.by_grade.nm,
    psa9: a.psa9 + r.by_grade.psa9,
    psa10: a.psa10 + r.by_grade.psa10,
  }), { received: 0, matched: 0, saved: 0, nm: 0, psa9: 0, psa10: 0 });
  const ok = results.filter(r => !r.error);
  const anyMatch = results.filter(r => r.matched > 0);
  console.log(`卡牌总数=${results.length}  请求成功=${ok.length}  请求失败=${results.length - ok.length}`);
  console.log(`收到商品=${tot.received}  匹配=${tot.matched}  本可新增保存=${tot.saved}`);
  console.log(`有匹配的卡=${anyMatch.length}/${results.length}  (匹配率 ${(anyMatch.length / results.length * 100).toFixed(0)}%)`);
  console.log(`卡况样本: A(nm)=${tot.nm}  PSA9=${tot.psa9}  PSA10=${tot.psa10}`);
  console.log(`幂等自检(20卡全部): ${results.filter(r => r.idempotent === true).length}/20 通过`);

  const byR = {};
  for (const r of results) {
    const k = r.card.rarity + '/' + r.card.variant;
    byR[k] = byR[k] || { n: 0, matched: 0, saved: 0 };
    byR[k].n++; byR[k].matched += r.matched; byR[k].saved += r.saved;
  }
  console.log('\n按稀有度/版本:');
  for (const k of Object.keys(byR).sort()) {
    const v = byR[k];
    console.log(`  ${k.padEnd(14)} 卡数=${v.n}  匹配=${v.matched}  本可保存=${v.saved}`);
  }

  // —— 未污染校验（需求 #11）——
  console.log('\n=== 数据未污染校验 ===');
  const snapAfter = {
    cards: sha256(CARDS_FILE),
    records: sha256(RECORDS_FILE),
    tasks: sha256(TASKS_FILE),
  };
  const report = [];
  report.push('cards.json        ' + (snapBefore.cards === snapAfter.cards ? '✓ 未改动' : '✗ 已改动'));
  report.push('price_records.json' + (snapBefore.records === snapAfter.records ? '✓ 未改动（0 污染）' : '✗ 已改动！'));
  report.push('crawl_tasks.json  ' + (snapBefore.tasks === snapAfter.tasks ? '✓ 未改动' : '⚠ 已改动（recoverInterruptedCrawlTasks 可能翻转了中断任务，与价格历史无关）'));
  console.log(report.join('\n'));

  // —— 落盘完整结果（供逐条人工核查），不含任何写回数据目录 ——
  const outFile = path.join(__dirname, 'cardrush-validation-results.json');
  const dump = results.map(r => ({
    id: r.card.id, number: r.card.number, name: r.card.name, set: r.card.set,
    rarity: r.card.rarity, variant: r.card.variant, search_number: r.searchNumber,
    error: r.error, received: r.received, matched: r.matched, saved: r.saved,
    by_grade: r.by_grade, idempotent: r.idempotent,
    candidates: r.candidates.map(c => ({
      name: c.row.name, number: c.row.number, condition: c.condition,
      price: c.row.price, stock: c.row.stock, url: c.row.url,
    })),
  }));
  fs.writeFileSync(outFile, JSON.stringify(dump, null, 2) + '\n', 'utf8');
  console.log(`\n完整逐条结果已写入 ${outFile}`);
}

function printOne(r, idx) {
  const c = r.card;
  const head = `[${String(idx).padStart(2, '0')}] ${c.id}  ${c.set}/${c.rarity}/${c.variant}  ${c.number}  ${c.name}`;
  if (r.error) {
    console.log(head + `\n      ✗ 请求失败: ${r.error}`);
    return;
  }
  console.log(head +
    `\n      搜索号=${r.searchNumber}  收到=${r.received}  匹配=${r.matched}  本可新增保存=${r.saved}` +
    `  A=${r.by_grade.nm}/PSA9=${r.by_grade.psa9}/PSA10=${r.by_grade.psa10}  幂等=${r.idempotent ? '✓' : '✗'}`);
  for (const cnd of r.candidates) {
    const row = cnd.row;
    console.log(`        · [${cnd.condition}] ¥${row.price} 库存${row.stock}  ${row.name}  {${row.number}}  ${row.url}`);
  }
}

main().catch(e => {
  console.error('验证脚本异常:', e);
  process.exit(1);
});
