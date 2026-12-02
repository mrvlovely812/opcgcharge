// test/sold-stats-interface-test.js — P3 干跑测试：成交统计接口（列表 + 统计）
//
// 原则：
//  1) 复用 server.js 导出的生产纯函数（parseSoldLimit / querySoldRecords /
//     selectConfirmedSaleSample / computeSoldGroupStats / computeSoldStats），与生产同一套逻辑。
//  2) 全程用内存 mock 记录驱动，不读不写生产 sold_records.json、不触发网络、不触碰采集 API。
//  3) 测试前后对 data/*.json 做 SHA-256 校验，证明未污染生产数据。
//
// 覆盖：limit 解析 / 列表排序与筛选 / 正式成交样本口径（sold+已验证+有效日期价格卡况）/
//       单组统计（total_count vs sample_count、均价/中位数/最新价只基于最近≤5笔）/
//       汇总分组不混算（卡况/版本/币种）/ 单组合显式查询。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  parseSoldLimit,
  querySoldRecords,
  selectConfirmedSaleSample,
  computeSoldGroupStats,
  computeSoldStats,
  SOLD_STATS_LIMIT_MAX,
  readSoldRecords,
  SOLD_RECORDS_FILE,
} = require(path.join(ROOT, 'server.js'));

const DATA = path.join(ROOT, 'data');
const FILES = ['cards.json', 'price_records.json', 'crawl_tasks.json', 'listings.json', 'sold_records.json'];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label); }
}

let seq = 0;
// 一条「正式成交样本」记录（默认即可进入统计）。
function sold(o = {}) {
  seq++;
  return Object.assign({
    id: 'r' + seq,
    card_id: 'op17-079-normal-jp',
    price_type: 'sold',
    price: 1000,
    currency: 'JPY',
    card_condition: 'nm',
    mapping_verified: true,
    sold_at: '2026-11-20T00:00:00.000Z',
    source_name: 'SNKRDUNK（平台报告数据）',
    source_type: 'platform',
    source_product_id: '871055',
    source_record_id: 'sale-' + seq,
  }, o);
}
// 指定「最近第 i 笔」的日期（i 越小越新），以固定基准日 2026-11-30 回推，避免依赖运行日期。
function dateDaysAgo(days) {
  const d = 30 - days;
  return '2026-11-' + (d < 10 ? '0' + d : d) + 'T00:00:00.000Z';
}

function main() {
  const before = {};
  for (const f of FILES) before[f] = sha256(path.join(DATA, f));

  /* ================= 1. limit 解析 ================= */
  console.log('\n[1] parseSoldLimit');
  assert(parseSoldLimit(undefined) === 5, 'undefined → 5');
  assert(parseSoldLimit(null) === 5, 'null → 5');
  assert(parseSoldLimit('') === 5, '空串 → 5');
  assert(parseSoldLimit('abc') === 5, '非数字 → 5');
  assert(parseSoldLimit('3') === 3, "'3' → 3");
  assert(parseSoldLimit('5') === 5, "'5' → 5");
  assert(parseSoldLimit('10') === 5, "'10' → 上限 5");
  assert(parseSoldLimit('100') === 5, "'100' → 上限 5");
  assert(parseSoldLimit('1') === 1, "'1' → 1");
  assert(parseSoldLimit('0') === 5, "'0'（非法）→ 5");
  assert(parseSoldLimit('-2') === 5, "'-2'（非法）→ 5");
  assert(SOLD_STATS_LIMIT_MAX === 5, 'SOLD_STATS_LIMIT_MAX === 5');

  /* ================= 2. 列表：排序与筛选 ================= */
  console.log('\n[2] querySoldRecords 排序与筛选');
  const rows = [
    sold({ id: 'a', sold_at: dateDaysAgo(3), price: 300 }),   // 最旧
    sold({ id: 'b', sold_at: dateDaysAgo(0), price: 100 }),   // 最新
    sold({ id: 'c', sold_at: dateDaysAgo(1), price: 200 }),
    sold({ id: 'd', sold_at: undefined, price: 400 }),        // 无成交日期 → 排除
    sold({ id: 'e', sold_at: 'not-a-date', price: 500 }),     // 非法日期 → 排除
    sold({ id: 'f', sold_at: dateDaysAgo(2), price: 600, price_type: 'sold_observation' }), // 观察记录，列表应包含
  ];
  const q = querySoldRecords(rows, { card_id: 'op17-079-normal-jp' });
  assert(q.length === 4, '排除 2 条无/非法成交日期，剩 4 条');
  assert(q[0].id === 'b', '按 sold_at 降序：最新在前');
  assert(q[q.length - 1].id === 'a', '最旧在末');
  assert(querySoldRecords(rows, { card_id: 'op17-079-normal-jp', price_type: 'sold_observation' }).length === 1, 'price_type 筛选 → 仅观察记录');
  assert(querySoldRecords(rows, { card_id: 'other-card' }).length === 0, 'card_id 不匹配 → 空');
  assert(querySoldRecords(rows, { card_id: 'op17-079-normal-jp', condition: 'psa10' }).length === 0, 'condition 不匹配 → 空');
  assert(querySoldRecords(rows, { card_id: 'op17-079-normal-jp', currency: 'CNY' }).length === 0, 'currency 不匹配 → 空');
  assert(querySoldRecords(rows, { card_id: 'op17-079-normal-jp', currency: 'jpy' }).length === 4, 'currency 大小写归一 → 匹配');

  /* ================= 3. 正式成交样本口径 ================= */
  console.log('\n[3] selectConfirmedSaleSample 正式成交口径');
  const mix = [
    sold({ id: 's1', price: 900 }),
    sold({ id: 's2', price: 800, mapping_verified: false }),              // 未验证 → 排除
    sold({ id: 's3', price: 700, price_type: 'sold_observation' }),        // 观察 → 排除
    sold({ id: 's4', price: 0 }),                                          // 价格非法 → 排除
    sold({ id: 's5', price: -3 }),                                         // 负价 → 排除
    sold({ id: 's6', price: 600, card_condition: 'bgs9' }),                // 卡况非法 → 排除
    sold({ id: 's7', price: 500, sold_at: undefined }),                    // 无日期 → 排除
    sold({ id: 's8', price: 400 }),                                        // 合法 → 保留
  ];
  const confirmed = selectConfirmedSaleSample(mix, { card_id: 'op17-079-normal-jp' });
  assert(confirmed.length === 2, '仅保留 2 条合法正式成交（s1 + s8）');
  assert(confirmed.every(r => r.price_type === 'sold' && r.mapping_verified === true), '保留的均为 sold + 已验证');
  assert(!confirmed.some(r => r.price_type === 'sold_observation'), '观察记录一律排除');

  /* ================= 4. 单组统计 ================= */
  console.log('\n[4] computeSoldGroupStats 单组统计');
  // 8 条同组合（nm/JPY），价格从新到旧 [1000,900,800,700,600,500,400,300]
  const eight = Array.from({ length: 8 }, (_, i) =>
    sold({ id: 'g' + i, sold_at: dateDaysAgo(i), price: 1000 - i * 100 })
  );
  const g = computeSoldGroupStats(eight, { card_id: 'op17-079-normal-jp', condition: 'nm', currency: 'JPY' });
  assert(g.total_count === 8, 'total_count = 8（全量）');
  assert(g.sample_count === 5, 'sample_count = 5（最近最多 5 笔）');
  assert(g.latest_price === 1000, 'latest_price = 最新一笔价格 1000');
  assert(g.average_price === 800, 'average_price = 样本均价 800');
  assert(g.median_price === 800, 'median_price = 样本中位数 800');

  // 偶数样本中位数（4 条，偏态价格）
  const four = [1000, 100, 50, 30].map((p, i) =>
    sold({ id: 'h' + i, sold_at: dateDaysAgo(i), price: p })
  );
  const g4 = computeSoldGroupStats(four, { card_id: 'op17-079-normal-jp', condition: 'nm', currency: 'JPY' });
  assert(g4.sample_count === 4, '4 条样本 → sample_count 4');
  assert(g4.median_price === 75, '偶数样本中位数 = (50+100)/2 = 75');
  assert(g4.average_price === 295, '偶数样本均价 = 1180/4 = 295');

  // 空组合
  const empty = computeSoldGroupStats([], { card_id: 'op17-079-normal-jp', condition: 'psa9', currency: 'JPY' });
  assert(empty.total_count === 0 && empty.sample_count === 0, '空组合 → 计数为 0');
  assert(empty.latest_price === null && empty.average_price === null && empty.median_price === null, '空组合 → 价格为 null');

  /* ================= 5. 汇总分组不混算 ================= */
  console.log('\n[5] computeSoldStats 分组不混算');
  const mixed = [
    sold({ id: 'm1', card_condition: 'nm', currency: 'JPY', price: 500, sold_at: dateDaysAgo(0) }),
    sold({ id: 'm2', card_condition: 'nm', currency: 'JPY', price: 400, sold_at: dateDaysAgo(1) }),
    sold({ id: 'm3', card_condition: 'psa10', currency: 'JPY', price: 900, sold_at: dateDaysAgo(2) }),
    sold({ id: 'm4', card_condition: 'psa10', currency: 'JPY', price: 800, sold_at: dateDaysAgo(3) }),
    sold({ id: 'm5', card_condition: 'nm', currency: 'CNY', price: 300, sold_at: dateDaysAgo(4) }),
    sold({ id: 'm6', card_condition: 'nm', currency: 'JPY', price: 999, sold_at: dateDaysAgo(5), price_type: 'sold_observation' }),
    sold({ id: 'm7', card_id: 'op17-079-parallel-jp', card_condition: 'nm', currency: 'JPY', price: 777, sold_at: dateDaysAgo(6) }),
  ];
  const stats = computeSoldStats(mixed, { card_id: 'op17-079-normal-jp' });
  assert(stats.card_id === 'op17-079-normal-jp', '返回 card_id');
  assert(stats.groups.length === 3, '3 个组合：(nm,JPY)(psa10,JPY)(nm,CNY)');
  const nmJpy = stats.groups.find(x => x.card_condition === 'nm' && x.currency === 'JPY');
  const psaJpy = stats.groups.find(x => x.card_condition === 'psa10' && x.currency === 'JPY');
  const nmCny = stats.groups.find(x => x.card_condition === 'nm' && x.currency === 'CNY');
  assert(nmJpy && nmJpy.total_count === 2, '(nm,JPY) total=2（观察记录不计）');
  assert(psaJpy && psaJpy.total_count === 2, '(psa10,JPY) total=2');
  assert(nmCny && nmCny.total_count === 1, '(nm,CNY) total=1');
  assert(nmJpy.latest_price === 500, '(nm,JPY) latest=500（不含观察记录 999）');
  assert(!stats.groups.some(x => x.total_count === 3), '平行版记录不混入普通版（无 total=3 组）');
  assert(stats.groups[0].card_condition === 'nm', '稳定排序：nm 组在前');
  assert(stats.groups[stats.groups.length - 1].card_condition === 'psa10', '稳定排序：psa10 组在后');

  // 显式单组合查询（即使无数据也返回单组空列）。
  const single = computeSoldStats(mixed, { card_id: 'op17-079-normal-jp', condition: 'psa9', currency: 'JPY' });
  assert(single.groups.length === 1 && single.groups[0].card_condition === 'psa9', '显式 (psa9,JPY) → 返回单组');
  assert(single.groups[0].total_count === 0, '无 psa9 数据 → total_count 0');

  // 仅 condition 过滤。
  const onlyNm = computeSoldStats(mixed, { card_id: 'op17-079-normal-jp', condition: 'nm' });
  assert(onlyNm.groups.length === 2 && onlyNm.groups.every(x => x.card_condition === 'nm'), 'condition=nm → 只返回 nm 两组（JPY+CNY）');

  /* ================= 6. 数据完整性 ================= */
  console.log('\n[6] 数据完整性（纯函数不写文件）');
  let clean = true;
  for (const f of FILES) {
    const after = sha256(path.join(DATA, f));
    if (after !== before[f]) clean = false;
  }
  assert(clean, '全部 data/*.json 未改动（0 污染）');
  assert(Array.isArray(readSoldRecords(SOLD_RECORDS_FILE)) && readSoldRecords(SOLD_RECORDS_FILE).length === 0, '生产 sold_records.json 保持空数组');

  console.log('\n=== 汇总 ===');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + ' 项断言');
  if (fail > 0) { console.log('存在失败项！'); process.exit(1); }
  console.log('全部通过');
}

main();
