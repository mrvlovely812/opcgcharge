// test/cardrush-listing-model-test.js — 第三阶段 干跑测试：卡牌版本识别 + 挂牌数据模型 + 完整性/网络失败保护
//
// 原则：
//  1) 复用 server.js 导出的生产纯函数 applyCardrushCrawlResult / fetchCardrushListingsFull 等，
//     与 executeCardrushTask 同一套逻辑。
//  2) 全程内存态（records/listings 数组），绝不写 data/price_records.json 或 data/listings.json。
//  3) 网络失败场景通过注入 transport（mock httpGetText）驱动真实的 fetchCardrushListingsFull 控制流，
//     不发起任何真实网络请求。
//  4) 测试前后对 data/*.json 做 SHA-256 校验，证明未污染。
//
// 覆盖：普通卡 / 平行卡(单画师) / 平行卡(多画师未确认) / SP 卡 / PSA9 / PSA10 /
//       重复采集 / 价格变化 / 下架 / 部分采集失败(complete=false 零写入) /
//       页面完整性校验 / 分页状态解析 / 网络失败(超时·403·500·空HTML·异常HTML·中途失败·分页不完整·静默截断)。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  applyCardrushCrawlResult,
  cardVariantUnresolved,
  extractIllustratorToken,
  extractVariantToken,
  readCards,
  readRecords,
  readListings,
  validateCardrushPage,
  detectCardrushPagination,
  fetchCardrushListingsFull,
  validateManualFetch,
  makeManualFetchTask,
  findActiveManualFetchTask,
  CARDRUSH_SOURCE,
  CARDRUSH_MAX_PAGES,
} = require(path.join(ROOT, 'server.js'));

const DATA = path.join(ROOT, 'data');
const FILES = ['cards.json', 'price_records.json', 'crawl_tasks.json', 'listings.json'];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

// 构造一条与 parseCardrushListings 输出同构的挂牌行（卡号从名称 {…} 提取）。
function row(productId, name, price, stock) {
  const number = ((String(name).match(/\{([^}]*)\}/) || [])[1] || '').trim().toUpperCase();
  return {
    productId: String(productId),
    name,
    number,
    price,
    stock: stock == null ? 1 : stock,
    url: 'https://www.cardrush-op.jp/product/' + productId,
  };
}

// 把 row 数组渲染成合法的搜索结果页 HTML（可选带 rel=next 分页链接）。
function renderPage(rows, nextPage) {
  const items = (rows || []).map(r =>
    '<li class="list_item_cell" data-product-id="' + r.productId + '">' +
    '<span class="goods_name">' + r.name + '</span><wbr>' +
    '<span class="figure">' + r.price + '円</span>' +
    '<p class="stock">在庫数 ' + (r.stock == null ? 1 : r.stock) + '枚</p>' +
    '</li>'
  ).join('');
  const next = nextPage
    ? '<link rel="next" href="/product-list/0/0/normal?keyword=OP02-099&page=' + nextPage + '">'
    : '';
  return '<!DOCTYPE html><html><head><title>検索結果</title>' + next + '</head><body>' + items + '</body></html>';
}

// 与 renderPage 相同，但分页链接的 & 转义为 &amp;（复刻カードラッシュ真实 HTML 属性值的写法）。
function renderPageAmp(rows, nextPage) {
  return renderPage(rows, nextPage).replace('&page=', '&amp;page=');
}

// robots.txt 允许 /product-list（只 Disallow /admin；GPTBot 组不影响通用爬虫）。
const ROBOTS_ALLOW = 'User-agent: *\nDisallow: /admin\n\nUser-agent: GPTBot\nDisallow: /\n';

// 注入式 transport：返回 robots.txt，逐次返回 pageResponses（字符串返回 / Error 抛出）。
function makeTransport(robots, pageResponses) {
  let pageIdx = 0;
  return async (url) => {
    if (String(url).endsWith('/robots.txt')) return robots;
    const resp = pageResponses[Math.min(pageIdx, pageResponses.length - 1)];
    pageIdx++;
    if (resp instanceof Error) throw resp;
    return resp;
  };
}

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label); }
}

// 断言 async promise 会 reject（网络/页面硬失败应抛错 → executeCardrushTask 捕获后零写入）。
async function rejects(promise, label) {
  let threw = false;
  try { await promise; } catch (_) { threw = true; }
  assert(threw, label);
}

async function main() {
  const before = {};
  for (const f of FILES) before[f] = sha256(path.join(DATA, f));

  /* ================= 1. 普通卡：首采 / 重复 / 改价 / 下架 / 部分失败 ================= */
  console.log('\n[1] 普通卡（OP02-099 SR）完整生命周期');
  const normalCard = { id: 'op02-099-normal-jp', number: 'OP02-099', name: 'サカズキ', rarity: 'SR', variant: 'normal' };
  const normalRows = [
    row(1404, '〔状態A〕サカズキ【SR】{ OP02-099 }', 70, 1),
    row(448,  'サカズキ【SR】{ OP02-099 }', 80, 2),
    row(5001, '〔PSA10鑑定済〕サカズキ【SR】{ OP02-099 }', 5000, 1),
    row(5002, '〔PSA9鑑定済〕サカズキ【SR】{ OP02-099 }', 3000, 1),
    row(9999, '〔状態A〕サカズキ【SR/P】{ OP02-099 }', 100, 1), // 平行污染，应被排除
  ];
  const st = { records: [], listings: [] };

  const r1 = applyCardrushCrawlResult(normalCard, normalRows, st, { complete: true, crawlTime: '2026-11-21T10:00:00.000Z' });
  assert(r1.matched === 4, '首采：匹配 4 条（平行污染 1 条被排除）');
  assert(st.listings.length === 4, '首采：新增 4 个当前挂牌');
  assert(r1.added.length === 4, '首采：追加 4 条历史快照');
  assert(r1.counts.nm === 2 && r1.counts.psa10 === 1 && r1.counts.psa9 === 1, '首采：卡况 nm=2 / psa10=1 / psa9=1');
  assert(st.listings.every(l => l.status === 'available' && l.variant_unresolved === false), '普通卡：variant_unresolved=false，全部 available');
  assert(st.records.every(r => r.price_type === 'listing'), '快照一律 listing（绝不写 sold）');
  assert(st.records.every(r => /^cardrush-\d+-\d+$/.test(r.source_record_id)), '快照 source_record_id = cardrush-{商品}-{价格}');

  const r2 = applyCardrushCrawlResult(normalCard, normalRows, st, { complete: true, crawlTime: '2026-11-21T10:05:00.000Z' });
  assert(r2.added.length === 0, '重复采集：同价不追加快照');
  assert(r2.newListingCount === 0, '重复采集：不新增商品记录');
  assert(st.listings.length === 4, '重复采集：当前挂牌仍 4 个');

  const rowsPriceChange = normalRows.map(r => r.productId === '1404' ? { ...r, price: 90 } : r);
  const r3 = applyCardrushCrawlResult(normalCard, rowsPriceChange, st, { complete: true, crawlTime: '2026-11-21T10:10:00.000Z' });
  assert(r3.added.length === 1, '价格变化：追加 1 条快照');
  assert(r3.updatedCount === 1, '价格变化：更新 1 个当前挂牌');
  assert(st.listings.length === 4, '价格变化：商品数不变（原地更新，价格不入商品身份）');
  const l1404 = st.listings.find(l => l.product_id === '1404');
  assert(l1404 && l1404.price === 90, '价格变化：product 1404 挂牌价更新为 90');
  assert(st.records.some(r => r.source_record_id === 'cardrush-1404-90'), '价格变化：新增快照 cardrush-1404-90');

  const rowsDelist = rowsPriceChange.filter(r => r.productId !== '5002'); // PSA9 商品下架
  const r4 = applyCardrushCrawlResult(normalCard, rowsDelist, st, { complete: true, crawlTime: '2026-11-21T10:15:00.000Z' });
  assert(r4.delistedCount === 1, '下架：1 个商品标记 unavailable');
  assert(st.listings.find(l => l.product_id === '5002').status === 'unavailable', '下架：product 5002 → unavailable');
  assert(r4.added.length === 0, '下架：不产生历史快照（下架 ≠ 成交）');
  assert(st.listings.some(l => l.product_id === '5002' && l.status === 'unavailable'), '下架：商品记录保留（未删除）');

  // 部分采集失败：complete=false，即便本次结果缺少某商品，也零写入（不新增/不更新/不追加/不下架）。
  st.listings.find(l => l.product_id === '5002').status = 'available'; // 复位
  const recsBefore = st.records.length, listsBefore = st.listings.length;
  const r5 = applyCardrushCrawlResult(normalCard, rowsDelist, st, { complete: false, crawlTime: '2026-11-21T10:20:00.000Z', failure_reason: '分页不完整' });
  assert(r5.complete === false && r5.skipped === true, '部分采集失败：complete=false + skipped=true');
  assert(r5.mutated === false, '部分采集失败：mutated=false（零写入）');
  assert(r5.delistedCount === 0 && r5.newListingCount === 0 && r5.updatedCount === 0, '部分采集失败：零下架/零新增/零更新');
  assert(st.listings.find(l => l.product_id === '5002').status === 'available', '部分采集失败：旧挂牌保持 available');
  assert(st.listings.length === listsBefore && st.records.length === recsBefore, '部分采集失败：挂牌/历史快照数量均不变');

  /* ================= 2. 平行卡（未确认，单画师） ================= */
  console.log('\n[2] 平行卡（EB01-001 未确认，单画师 Hokuyuu）');
  const parUnresolved = { id: 'eb01-001-p1-parallel-jp', number: 'EB01-001_p1', name: '光月おでん', rarity: 'L', variant: 'parallel' };
  assert(cardVariantUnresolved(parUnresolved) === true, '未确认平行卡：cardVariantUnresolved=true');
  const parRows = [
    row(3079, '〔状態A-〕光月おでん(パラレル/illust:Hokuyuu)【L/P】{ EB01-001 }', 880, 1),
    row(2965, '光月おでん(パラレル/illust:Hokuyuu)【L/P】{ EB01-001 }', 1280, 1),
    row(3879, '〔PSA10鑑定済〕光月おでん(パラレル/illust:Hokuyuu)【L/P】{ EB01-001 }', 9480, 1),
  ];
  const stP = { records: [], listings: [] };
  const rp = applyCardrushCrawlResult(parUnresolved, parRows, stP, { complete: true, crawlTime: '2026-11-21T11:00:00.000Z' });
  assert(rp.matched === 3 && stP.listings.length === 3, '未确认平行卡：匹配并新增 3 个挂牌');
  assert(stP.listings.every(l => l.variant_unresolved === true), '未确认平行卡：每个挂牌 variant_unresolved=true');
  assert(stP.listings.every(l => l.illustrator_token === 'Hokuyuu'), '未确认平行卡：检测 illust token=Hokuyuu');
  assert(stP.listings.every(l => (l.card_illustrator || '') === ''), '未确认平行卡：不自动填充权威画师');
  assert(stP.listings.every(l => /パラレル/.test(l.variant_token) && /L\/P/.test(l.variant_token)), '未确认平行卡：检测 variant token 含 L/P + パラレル');

  /* ================= 3. 平行卡（已确认，画师人工填写） ================= */
  console.log('\n[3] 平行卡（EB01-001 已确认画师）');
  const parResolved = { ...parUnresolved, illustrator: 'Hokuyuu', variant_label: '漫画背景' };
  assert(cardVariantUnresolved(parResolved) === false, '已确认平行卡：cardVariantUnresolved=false');
  const stPR = { records: [], listings: [] };
  const rpr = applyCardrushCrawlResult(parResolved, parRows, stPR, { complete: true, crawlTime: '2026-11-21T11:10:00.000Z' });
  assert(stPR.listings.every(l => l.variant_unresolved === false), '已确认平行卡：variant_unresolved=false');
  assert(stPR.listings.every(l => l.card_illustrator === 'Hokuyuu' && l.card_variant_label === '漫画背景'), '已确认平行卡：权威画师/版本透传到挂牌');

  /* ================= 4. 平行卡（多画师，未确认 → 不混合） ================= */
  console.log('\n[4] 多画师平行卡（OP06-021 未确认）');
  const multiCard = { id: 'op06-021-p1-parallel-jp', number: 'OP06-021_p1', name: 'X', rarity: 'R', variant: 'parallel' };
  const multiRows = [
    row(100, '〔状態A〕X(パラレル/illust:Tatsuya)【R/P】{ OP06-021 }', 100, 1),
    row(101, '〔状態A〕X(パラレル/illust:Yoshihiro)【R/P】{ OP06-021 }', 150, 1),
  ];
  const stM = { records: [], listings: [] };
  const rm = applyCardrushCrawlResult(multiCard, multiRows, stM, { complete: true, crawlTime: '2026-11-21T11:20:00.000Z' });
  const toks = [...new Set(stM.listings.map(l => l.illustrator_token))];
  assert(toks.length === 2 && toks.includes('Tatsuya') && toks.includes('Yoshihiro'), '多画师平行：两个 illust token 分别保存（不混合）');
  assert(stM.listings.every(l => l.variant_unresolved === true), '多画师平行(未确认)：不并入具体版本均价');
  assert(rm.added.length === 2, '多画师平行：2 条快照');

  /* ================= 5. SP 卡（rarity=SP → 认【X/SP】与【SP】，排除【X/P】） ================= */
  console.log('\n[5] SP 卡（OP14-119 漫画稀有）');
  const spCard = { id: 'op14-119-p1-parallel-jp', number: 'OP14-119_p1', name: 'ミホーク', rarity: 'SP', variant: 'parallel' };
  const spRows = [
    row(200, '〔状態A〕ミホーク【SEC/SP】{ OP14-119 }', 80000, 1),  // 漫画稀有 → 命中
    row(201, '〔状態A〕ミホーク【SEC/P】{ OP14-119 }', 5000, 1),   // 普通平行 → 排除
    row(202, '〔状態A〕ミホーク【SP】{ OP14-119 }', 90000, 1),     // 独立 SP → 命中
  ];
  const stSP = { records: [], listings: [] };
  const rsp = applyCardrushCrawlResult(spCard, spRows, stSP, { complete: true, crawlTime: '2026-11-21T11:30:00.000Z' });
  assert(rsp.matched === 2, 'SP 卡：匹配 【SEC/SP】+【SP】共 2 条');
  assert(stSP.listings.every(l => l.price === 80000 || l.price === 90000), 'SP 卡：普通平行【SEC/P】未混入');

  /* ================= 6. token 提取器 ================= */
  console.log('\n[6] 原始检测 token 提取器');
  assert(extractIllustratorToken('光月おでん(パラレル/illust:Hokuyuu)【L/P】') === 'Hokuyuu', 'extractIllustratorToken: illust:Hokuyuu');
  assert(extractIllustratorToken('光月おでん(パラレル/illust：Akira Kano)') === 'Akira Kano', 'extractIllustratorToken: 全角冒号 illust：Akira Kano');
  assert(extractIllustratorToken('サカズキ【SR】') === '', 'extractIllustratorToken: 无 illust → 空串');
  assert(extractVariantToken('【SR/P】パラレル') === 'SR/P パラレル', 'extractVariantToken: 括号标签 + パラレル');
  assert(extractVariantToken('【SP】') === 'SP', 'extractVariantToken: 独立 SP');

  /* ================= 7. 页面完整性校验 validateCardrushPage ================= */
  console.log('\n[7] 页面完整性校验 validateCardrushPage');
  assert(validateCardrushPage('').ok === false, '空字符串 → 不完整（页面内容为空）');
  assert(validateCardrushPage('hello world').ok === false, '无结构文本 → 不完整');
  assert(validateCardrushPage('<html><body>404 Not Found</body></html>').ok === false, '错误页（有闭合但无列表/无「无商品」提示）→ 不完整');
  assert(validateCardrushPage(renderPage([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)])).ok === true, '合法列表页 → 完整');
  const truncatedPage = renderPage([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)]);
  assert(validateCardrushPage(truncatedPage.slice(0, truncatedPage.lastIndexOf('</html>'))).ok === false, '静默截断（缺 </html>）→ 不完整');
  assert(validateCardrushPage('<html><head></head><body>該当する商品がありません</body></html>').ok === true, '「无商品」提示页 → 完整（0 结果）');

  /* ================= 8. 分页状态解析 detectCardrushPagination ================= */
  console.log('\n[8] 分页状态解析 detectCardrushPagination');
  assert(detectCardrushPagination(renderPage([], undefined), 1).hasNext === false, '无 next 链接 → 无下一页');
  assert(detectCardrushPagination(renderPage([], 2), 1).hasNext === true && detectCardrushPagination(renderPage([], 2), 1).nextPage === 2, 'next=2 → 下一页 2');
  const ampHref = '<link rel="next" href="/product-list/0/0/normal?keyword=OP02-099&amp;page=2">';
  const ampPg = detectCardrushPagination(ampHref, 1);
  assert(ampPg.hasNext === true && ampPg.nextPage === 2 && ampPg.reason === '', '&amp; 分页：next 正确解析为第 2 页');
  const noPageParam = '<link rel="next" href="/product-list/0/0/normal?keyword=X"></link>';
  assert(detectCardrushPagination(noPageParam, 1).hasNext === true && detectCardrushPagination(noPageParam, 1).reason !== '', 'next 链接无页码 → hasNext=true 且 reason 非空（fail-closed）');
  const nonIncreasing = '<link rel="next" href="/product-list/0/0/normal?keyword=X&page=1"></link>';
  assert(detectCardrushPagination(nonIncreasing, 1).reason !== '', 'next 页码未递增 → reason 非空（fail-closed）');

  /* ================= 9. 网络失败保护 fetchCardrushListingsFull（注入 transport） ================= */
  console.log('\n[9] 网络失败保护（真实 fetchCardrushListingsFull 控制流 + 注入 transport）');
  const goodPage = renderPage([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)]);

  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [new Error('采集请求超时')])), '请求超时 → 抛错中止');
  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [new Error('采集目标返回 HTTP 403')])), 'HTTP 403 → 抛错中止');
  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [new Error('采集目标返回 HTTP 500')])), 'HTTP 500 → 抛错中止');
  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [''])), '空 HTML → 抛错中止');
  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, ['<html><body>404 Not Found</body></html>'])), '异常 HTML → 抛错中止');
  await rejects(fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [goodPage.replace('</html>', '')])), '静默截断（有列表但缺闭合）→ 抛错中止');
  // 中途失败：第 1 页正常（有 next=2），第 2 页抛错。
  await rejects(
    fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [renderPage([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)], 2), new Error('采集目标返回 HTTP 500')])),
    '抓取过程中途失败（第 2 页 500）→ 抛错中止'
  );

  // 真实カードラッシュ分页链接用 &amp; 转义：修复后应能跨页并返回 complete=true。
  const ampFull = await fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [
    renderPageAmp([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)], 2),
    renderPage([row(448, 'サカズキ【SR】{ OP02-099 }', 80, 1)]), // 第 2 页无 next → 最后一页
  ]));
  assert(ampFull.complete === true, '&amp; 分页：跨页采集 complete=true');
  assert(ampFull.rows.length === 2, '&amp; 分页：抓到 2 页共 2 条挂牌');
  assert(ampFull.failure_reason === '', '&amp; 分页：failure_reason 为空');

  // 分页不完整（next 页码超过上限）：不抛错，返回 complete=false + failure_reason。
  const overLimit = await fetchCardrushListingsFull('OP02-099', makeTransport(ROBOTS_ALLOW, [renderPage([row(1404, 'サカズキ【SR】{ OP02-099 }', 70, 1)], CARDRUSH_MAX_PAGES + 1)]));
  assert(overLimit.complete === false, '分页超上限：complete=false');
  assert(typeof overLimit.failure_reason === 'string' && overLimit.failure_reason.length > 0, '分页超上限：failure_reason 非空');
  assert(overLimit.rows.length === 1, '分页超上限：已抓到第 1 页 rows（但不会被写入）');

  // 分页超上限的 rows 应用到已有挂牌状态 → 零写入（不新增/不更新/不追加/不下架）。
  const stInc = {
    records: [{ id: 'r0', card_id: normalCard.id, source_name: 'カードラッシュ（挂牌价）', source_record_id: 'cardrush-999-50', card_condition: 'nm', price: 50 }],
    listings: [{ card_id: normalCard.id, card_condition: 'nm', source: 'CARDRUSH', product_id: '999', price: 50, status: 'available' }],
  };
  const rInc = applyCardrushCrawlResult(normalCard, overLimit.rows, stInc, { complete: overLimit.complete, failure_reason: overLimit.failure_reason });
  assert(rInc.skipped === true && rInc.mutated === false, '分页不完整 → apply 零写入（skipped + mutated=false）');
  assert(stInc.listings.length === 1 && stInc.records.length === 1, '分页不完整 → 不新增/不修改挂牌，不追加历史');
  assert(stInc.listings[0].status === 'available', '分页不完整 → 不执行 unavailable 标记');

  /* ================= 9.5. 手动获取价格（全卡牌 + nm/psa9/psa10） ================= */
  console.log('\n[9.5] 手动获取价格（validateManualFetch / makeManualFetchTask / findActiveManualFetchTask / condition+disableDelist）');

  // 校验：所有卡牌（普通/平行/特殊）+ nm/psa9/psa10 均通过；未知卡 404；非法卡况 400（后端强制）。
  const normalFetch = { id: 'op02-099-normal-jp', variant: 'normal', number: 'OP02-099' };
  const parFetch = { id: 'eb01-001-p1-parallel-jp', variant: 'parallel', number: 'EB01-001_p1' };
  const spFetch = { id: 'op14-119-p1-parallel-jp', variant: 'special', number: 'OP14-119_p1' };
  assert(validateManualFetch(normalFetch, 'nm').ok === true, '普通版 + nm → 校验通过');
  assert(validateManualFetch(parFetch, 'nm').ok === true, '平行版 + nm → 校验通过（全解锁）');
  assert(validateManualFetch(spFetch, 'nm').ok === true, '特殊版 + nm → 校验通过（全解锁）');
  assert(validateManualFetch(normalFetch, 'psa9').ok === true, '普通版 + PSA9 → 校验通过（全解锁）');
  assert(validateManualFetch(normalFetch, 'psa10').ok === true, '普通版 + PSA10 → 校验通过（全解锁）');
  assert(validateManualFetch(null, 'nm').status === 404, '未知卡牌 → 404');
  assert(validateManualFetch(normalFetch, 'bgs9').status === 400, 'BGS9 → 400（非法卡况）');

  // 任务构造：单卡单卡况、关闭自动下架、来源 CARDRUSH。
  const mTask = makeManualFetchTask(normalFetch, 'nm', '2026-11-21T12:00:00.000Z');
  assert(mTask && typeof mTask.id === 'string' && mTask.card_id === normalFetch.id, '任务：单卡，card_id 正确');
  assert(mTask.condition === 'nm' && mTask.source === CARDRUSH_SOURCE, '任务：condition=nm + source=CARDRUSH');
  assert(mTask.disable_delist === true && mTask.status === 'pending', '任务：disable_delist=true + status=pending');
  assert(!Array.isArray(mTask), '任务：返回单个对象（不存在批量任务结构）');

  // 去重：同一卡同一卡况 pending/running → 复用；终态/不同卡况/不同卡 → 不复用。
  const baseTask = { id: 't1', card_id: normalFetch.id, source: CARDRUSH_SOURCE, condition: 'nm', status: 'pending' };
  assert(findActiveManualFetchTask([baseTask], normalFetch.id, 'nm') === baseTask, '去重：pending → 命中复用');
  assert(findActiveManualFetchTask([{ ...baseTask, status: 'running' }], normalFetch.id, 'nm') !== null, '去重：running → 命中复用');
  assert(findActiveManualFetchTask([{ ...baseTask, status: 'success' }], normalFetch.id, 'nm') === null, '去重：success（终态）→ 不命中');
  assert(findActiveManualFetchTask([{ ...baseTask, status: 'failed' }], normalFetch.id, 'nm') === null, '去重：failed（终态）→ 不命中');
  assert(findActiveManualFetchTask([{ ...baseTask, condition: 'psa9' }], normalFetch.id, 'nm') === null, '去重：不同卡况 → 不命中');
  assert(findActiveManualFetchTask([baseTask], 'other-card', 'nm') === null, '去重：不同卡 → 不命中');

  // condition 过滤：只收 nm，跳过 psa9/psa10。
  const stCond = { records: [], listings: [] };
  const rCond = applyCardrushCrawlResult(normalCard, normalRows, stCond, { complete: true, condition: 'nm', crawlTime: '2026-11-21T12:00:00.000Z' });
  assert(rCond.matched === 2, 'condition=nm：只匹配 2 条 nm（PSA9/PSA10 被过滤）');
  assert(rCond.counts.nm === 2 && rCond.counts.psa9 === 0 && rCond.counts.psa10 === 0, 'condition=nm：counts nm=2 / psa9=0 / psa10=0');
  assert(stCond.listings.every(l => l.card_condition === 'nm'), 'condition=nm：挂牌全部为 nm');

  // disableDelist：即便 complete=true 且某挂牌本次未出现，也不下架。
  const stDelist = {
    records: [],
    listings: [{
      card_id: normalCard.id, card_condition: 'nm', source: CARDRUSH_SOURCE, product_id: '9999',
      name: '旧挂牌', price: 60, currency: 'JPY', market: 'JP', status: 'available', first_seen_at: 'x', last_seen_at: 'x',
    }],
  };
  const rDelist = applyCardrushCrawlResult(normalCard, normalRows, stDelist, { complete: true, condition: 'nm', disableDelist: true, crawlTime: '2026-11-21T12:05:00.000Z' });
  assert(rDelist.delistedCount === 0, 'disableDelist=true：下架计数为 0');
  assert(stDelist.listings.find(l => l.product_id === '9999').status === 'available', 'disableDelist=true：旧挂牌保持 available（自动下架关闭）');

  /* ================= 9.6. 前端任务状态判断 classifyFetchCompletion ================= */
  console.log('\n[9.6] 前端任务状态判断 classifyFetchCompletion（eval js/schema.js）');
  const window = {};
  eval(fs.readFileSync(path.join(ROOT, 'js', 'schema.js'), 'utf8'));
  const classify = window.OPCG && window.OPCG.classifyFetchCompletion;
  assert(typeof classify === 'function', 'classifyFetchCompletion 已从 schema.js 加载');
  assert(classify({ complete: true }) === 'complete', 'complete=true → complete（正常采集完成）');
  assert(classify({ complete: false }) === 'incomplete', 'complete=false → incomplete（不完整，绝不显示成「未发现挂牌」）');
  assert(classify({}) === 'unknown', 'summary 无 complete 字段 → unknown（待确认，绝不显示成「成功无挂牌」）');
  assert(classify(undefined) === 'unknown', 'summary 缺失 → unknown');
  assert(classify(null) === 'unknown', 'summary 为 null → unknown');
  assert(classify({ complete: 'true' }) === 'unknown', 'complete 为字符串（非布尔）→ unknown（不宽松认定）');

  /* ================= 10. 数据未污染校验 ================= */
  console.log('\n[10] 数据文件未污染校验（SHA-256）');
  let clean = true;
  for (const f of FILES) {
    const after = sha256(path.join(DATA, f));
    const ok = after === before[f];
    if (!ok) clean = false;
    console.log('  ' + f + (ok ? '  ✓ 未改动' : '  ✗ 已改动！'));
  }
  assert(clean, '全部 data/*.json 未改动（0 污染）');

  const cards = readCards();
  const recs = readRecords();
  const lists = readListings();
  assert(Array.isArray(cards) && cards.length >= 3000, 'readCards() 正常（cards.json ' + cards.length + ' 张，未批量改动）');
  assert(Array.isArray(recs) && recs.every(r => r.price_type === 'listing'), 'readRecords() 正常（price_records.json 全为挂牌记录，未混入成交）');
  assert(Array.isArray(lists), 'readListings() 正常（listings.json 可读为数组）');

  console.log('\n=== 汇总 ===');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + ' 项断言');
  if (fail > 0) { console.log('存在失败项！'); process.exit(1); }
  console.log('全部通过');
}

main().catch(e => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
