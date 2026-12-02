// test/sold-history-business-rules-test.js — P1 干跑测试：成交判定与卡况修正业务规则
//
// 原则：
//  1) 复用 server.js 导出的生产函数（normalizeSaleGrade / isConfirmedSaleEvent / isSoldObservation /
//     applySoldHistoryResult / soldRecordDedupKey / appendSoldRecords 等），与生产同一套逻辑。
//  2) applySoldHistoryResult 是纯函数（不读写文件、不做网络请求），用 mock 原始行驱动判定/去重/上限逻辑。
//  3) 全程不触发 fetchAuthorizedSaleHistory（无真实采集、无网络请求）。
//  4) 测试前后对 data/*.json 做 SHA-256 校验，证明未污染生产数据。
//
// 覆盖：normalizeSaleGrade 移除 'a' 映射 / is_sold 只能生成 sold_observation /
//       成交记录主写 sold_records.json（不写 price_records.json）/ 去重占名额 bug 修复 / 批内去重 / 过滤规则。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  normalizeSaleGrade,
  isConfirmedSaleEvent,
  isSoldObservation,
  applySoldHistoryResult,
  soldRecordDedupKey,
  appendSoldRecords,
  readSoldRecords,
  readRecords,
  SOLD_RECORDS_FILE,
} = require(path.join(ROOT, 'server.js'));

const DATA = path.join(ROOT, 'data');
const TMP = path.join(__dirname, 'tmp-sold-history');
const FILES = ['cards.json', 'price_records.json', 'crawl_tasks.json', 'listings.json', 'sold_records.json'];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label); }
}

// 与 applySoldHistoryResult 输出一致的任务与原始行 mock（source_name / source_product_id / card_id 固定）。
function task(o = {}) {
  return Object.assign({
    id: 'task-1',
    card_id: 'op17-079-normal-jp',
    snkrdunk_product_id: '871055',
  }, o);
}
function saleRow(o = {}) {
  return Object.assign({
    id: 'tx-1',
    status: 'sold',
    price: 1000,
    currency: 'JPY',
    grade: 'nm',
    date: '2026-11-20T00:00:00.000Z',
  }, o);
}
// 构造一个「文件已存在」记录的 dedup key，供 existingKeys 使用。
function dedupKeyOf(sourceRecordId, condition = 'nm') {
  return soldRecordDedupKey({
    source_name: 'SNKRDUNK（平台报告数据）',
    source_product_id: '871055',
    source_record_id: sourceRecordId,
    card_id: 'op17-079-normal-jp',
    card_condition: condition,
  });
}

async function main() {
  const before = {};
  for (const f of FILES) before[f] = sha256(path.join(DATA, f));

  /* ================= 1. normalizeSaleGrade 移除 'a' 映射 ================= */
  console.log('\n[1] normalizeSaleGrade 移除中古ランク A+~D 映射');
  assert(normalizeSaleGrade('A') === null, "'A' 不再映射 nm");
  assert(normalizeSaleGrade('a') === null, "'a' 不再映射 nm");
  assert(normalizeSaleGrade('B') === null, "'B' 不映射 nm");
  assert(normalizeSaleGrade('C') === null, "'C' 不映射 nm");
  assert(normalizeSaleGrade('D') === null, "'D' 不映射 nm");
  assert(normalizeSaleGrade('raw') === 'nm', "'raw' → nm");
  assert(normalizeSaleGrade('nm') === 'nm', "'nm' → nm");
  assert(normalizeSaleGrade('NM') === 'nm', "'NM'（大小写）→ nm");
  assert(normalizeSaleGrade('ungraded') === 'nm', "'ungraded' → nm");
  assert(normalizeSaleGrade('ノーマル') === 'nm', "'ノーマル' → nm");
  assert(normalizeSaleGrade('psa9') === 'psa9', "'psa9' → psa9");
  assert(normalizeSaleGrade('psa10') === 'psa10', "'psa10' → psa10");
  assert(normalizeSaleGrade('') === null, "空串 → null");
  assert(normalizeSaleGrade(null) === null, "null → null");
  assert(normalizeSaleGrade(undefined) === null, "undefined → null");

  /* ================= 2. 成交事件 vs 观察 判定 ================= */
  console.log('\n[2] isConfirmedSaleEvent / isSoldObservation');
  assert(isConfirmedSaleEvent({ status: 'sold' }) === true, "status=sold → 成交事件");
  assert(isConfirmedSaleEvent({ status: 'completed' }) === true, "status=completed → 成交事件");
  assert(isConfirmedSaleEvent({ status: 'complete' }) === true, "status=complete → 成交事件");
  assert(isConfirmedSaleEvent({ status: '成交' }) === true, "status=成交 → 成交事件");
  assert(isConfirmedSaleEvent({ trade_status: '売買成立' }) === true, "trade_status=売買成立 → 成交事件");
  assert(isConfirmedSaleEvent({ record_type: '取引完了' }) === true, "record_type=取引完了 → 成交事件");
  assert(isConfirmedSaleEvent({ status: 'SOLD' }) === true, "status 大小写归一 → 成交事件");
  assert(isConfirmedSaleEvent({ is_sold: true }) === false, "仅 is_sold=true → 不是成交事件");
  assert(isConfirmedSaleEvent({ is_sold: true, status: 'sold' }) === true, "is_sold=true + 明确事件 → 成交事件");
  assert(isConfirmedSaleEvent({}) === false, "空对象 → 非成交事件");
  assert(isConfirmedSaleEvent(null) === false, "null → 非成交事件");

  assert(isSoldObservation({ is_sold: true }) === true, "仅 is_sold=true → 观察记录");
  assert(isSoldObservation({ is_sold: true, status: 'pending' }) === true, "is_sold=true + 非成交状态 → 观察记录");
  assert(isSoldObservation({ is_sold: true, status: 'sold' }) === false, "is_sold=true + 明确事件 → 不是观察记录");
  assert(isSoldObservation({ is_sold: false }) === false, "is_sold=false → 非观察");
  assert(isSoldObservation({}) === false, "空对象 → 非观察");
  assert(isSoldObservation(null) === false, "null → 非观察");

  /* ================= 3. price_type 判定 ================= */
  console.log('\n[3] applySoldHistoryResult price_type 判定');
  const rSold = applySoldHistoryResult(task(), [saleRow({ id: 's1', status: 'sold' })], { now: '2026-11-21T00:00:00.000Z' });
  assert(rSold.toAppend.length === 1 && rSold.toAppend[0].price_type === 'sold', "明确成交事件 → price_type 'sold'");

  const rObs = applySoldHistoryResult(task(), [saleRow({ id: 'o1', status: undefined, is_sold: true })], { now: '2026-11-21T00:00:00.000Z' });
  assert(rObs.toAppend.length === 1 && rObs.toAppend[0].price_type === 'sold_observation', "仅 is_sold=true → price_type 'sold_observation'");

  const rBoth = applySoldHistoryResult(task(), [saleRow({ id: 'b1', status: 'sold', is_sold: true })]);
  assert(rBoth.toAppend.length === 1 && rBoth.toAppend[0].price_type === 'sold', "is_sold + 明确事件 → 以 'sold' 为准");

  const rNone = applySoldHistoryResult(task(), [saleRow({ id: 'n1', status: undefined, is_sold: undefined })]);
  assert(rNone.toAppend.length === 0, "无成交/观察标记 → 跳过");

  const rCreatedAt = applySoldHistoryResult(task(), [saleRow({ id: 'c1' })], { now: 'FIXED-NOW' });
  assert(rCreatedAt.toAppend.length === 1 && rCreatedAt.toAppend[0].created_at === 'FIXED-NOW', "created_at 使用注入的 now");
  assert(typeof rCreatedAt.toAppend[0].sold_at === 'string' && rCreatedAt.toAppend[0].sold_at.length > 0, "sold_at 为真实成交日期（非采集时间）");

  /* ================= 4. 去重占名额 bug 修复 ================= */
  console.log('\n[4] 去重占名额 bug 修复（duplicate 不计数）');
  const existingKeys = ['old-1', 'old-2', 'old-3', 'old-4', 'old-5'].map(id => dedupKeyOf(id));
  const rows4 = [
    ...['old-1', 'old-2', 'old-3', 'old-4', 'old-5'].map((id, i) => saleRow({ id, date: '2026-11-2' + i + 'T00:00:00.000Z' })),
    saleRow({ id: 'new-1', date: '2026-11-15T00:00:00.000Z' }),
    saleRow({ id: 'new-2', date: '2026-11-14T00:00:00.000Z' }),
    saleRow({ id: 'new-3', date: '2026-11-13T00:00:00.000Z' }),
    saleRow({ id: 'new-4', date: '2026-11-12T00:00:00.000Z' }),
    saleRow({ id: 'new-5', date: '2026-11-11T00:00:00.000Z' }),
  ];
  const r4 = applySoldHistoryResult(task(), rows4, { existingKeys, maxPerGrade: 5 });
  assert(r4.toAppend.length === 5, '5 条 duplicate + 5 条新 → 仍保存 5 条新（duplicate 不占名额）');
  assert(r4.toAppend.every(r => String(r.source_record_id).startsWith('new-')), '保存的 5 条全部为新记录');
  assert(r4.counts.nm === 5, 'counts.nm 只计真实新记录（=5）');

  // 反例对照：如果 duplicate 计数，5 条新会全被跳过 → 这里 toAppend 应为 0。
  // 上面断言 toAppend.length===5 已经证明 bug 已修复。

  /* ================= 5. 批内去重 ================= */
  console.log('\n[5] 批内去重（同一 source_record_id 只保留 1 条）');
  const r5 = applySoldHistoryResult(task(), [saleRow({ id: 'dup' }), saleRow({ id: 'dup' })]);
  assert(r5.toAppend.length === 1, '两行同 id → 仅 1 条');

  /* ================= 6. 价格 / 币种 / 日期过滤 ================= */
  console.log('\n[6] 价格 / 币种 / 日期过滤');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p1', price: 0 })]).toAppend.length === 0, 'price=0 → 跳过');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p2', price: -5 })]).toAppend.length === 0, 'price<0 → 跳过');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p3', price: 'abc' })]).toAppend.length === 0, 'price 非数字 → 跳过');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p4', currency: 'XXX' })]).toAppend.length === 0, 'currency 非法 → 跳过');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p5', date: undefined, sold_at: undefined, completed_at: undefined })]).toAppend.length === 0, '无成交日期 → 跳过');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p6', date: 'not-a-date' })]).toAppend.length === 0, '成交日期无法解析 → 跳过（不用采集时间代替）');
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p7', grade: 'A' })]).toAppend.length === 0, "中古ランク A → 卡况无法确认 → 跳过");
  assert(applySoldHistoryResult(task(), [saleRow({ id: 'p8', grade: 'B' })]).toAppend.length === 0, "中古ランク B → 卡况无法确认 → 跳过");

  /* ================= 7. 保留上游原始卡况字段 ================= */
  console.log('\n[7] 保留上游原始卡况字段');
  const r7 = applySoldHistoryResult(task(), [saleRow({ id: 'r7', grade: 'psa10' })]);
  assert(r7.toAppend.length === 1 && r7.toAppend[0].card_condition === 'psa10', 'psa10 → 内部标准卡况 psa10');
  assert(r7.toAppend[0].source_condition_raw === 'psa10', 'source_condition_raw 保留上游原始值');
  const r7b = applySoldHistoryResult(task(), [saleRow({ id: 'r7b', grade: 'NM' })]);
  assert(r7b.toAppend[0].card_condition === 'nm' && r7b.toAppend[0].source_condition_raw === 'NM', 'NM → nm，且 raw 保留原始 "NM"');

  /* ================= 8. 数据完整性（纯函数不写文件 + 成交写 sold_records.json 不碰 price_records.json） ================= */
  console.log('\n[8] 数据完整性');
  // 纯函数执行后生产 JSON 不变。
  let clean = true;
  for (const f of FILES) {
    const after = sha256(path.join(DATA, f));
    if (after !== before[f]) clean = false;
  }
  assert(clean, 'applySoldHistoryResult 等纯函数不写任何 data/*.json');

  // appendSoldRecords 把成交记录写进指定 sold 文件；生产 price_records.json 保持不变。
  fs.mkdirSync(TMP, { recursive: true });
  try {
    const tmpSold = path.join(TMP, 'sold.json');
    const tmpRecordsBefore = sha256(path.join(DATA, 'price_records.json'));
    const { toAppend } = applySoldHistoryResult(task(), [saleRow({ id: 'w1', status: 'sold' })]);
    const res = await appendSoldRecords(toAppend, { file: tmpSold });
    assert(res.appended === 1, '成交记录追加成功');
    assert(readSoldRecords(tmpSold).length === 1, '写入目标 sold 文件新增 1 条');
    assert(readSoldRecords(tmpSold)[0].price_type === 'sold', '新增记录 price_type=sold');
    assert(sha256(path.join(DATA, 'price_records.json')) === tmpRecordsBefore, 'price_records.json 未被成交写入触碰');
    assert(readRecords().every(r => r.price_type === 'listing'), '生产 price_records.json 全部为挂牌记录（未混入成交）');
    assert(Array.isArray(readSoldRecords(SOLD_RECORDS_FILE)) && readSoldRecords(SOLD_RECORDS_FILE).length === 0, '生产 sold_records.json 仍空（测试用临时文件）');
  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  console.log('\n=== 汇总 ===');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + ' 项断言');
  if (fail > 0) { console.log('存在失败项！'); process.exit(1); }
  console.log('全部通过');
}

main();
