// test/sold-records-storage-test.js — P0 干跑测试：成交数据存储基础设施（sold_records.json）
//
// 原则：
//  1) 复用 server.js 导出的生产函数（withSoldLock / readSoldRecords / writeSoldRecords /
//     soldRecordDedupKey / validateSoldRecord / appendSoldRecords），与生产同一套逻辑。
//  2) 全程使用 test/tmp-sold-records/ 临时目录，绝不写 data/sold_records.json（生产文件保持 []）。
//  3) 网络请求不涉及（P0 无数据源）；「读/写失败」通过注入 fs 异常 + 真实损坏文件驱动，不发起任何真实采集。
//  4) 测试前后对 data/*.json 做 SHA-256 校验，证明未污染。
//
// 覆盖：文件不存在初始化 / 正常读写 / JSON 损坏拒绝写入 / 读取失败拒绝写入 /
//       写入失败原文件完整 / 并发不覆盖 / 并发去重 / 锁内异常后锁恢复。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  SOLD_RECORDS_FILE,
  withSoldLock,
  readSoldRecords,
  writeSoldRecords,
  soldRecordDedupKey,
  validateSoldRecord,
  appendSoldRecords,
  readCards,
  readRecords,
  readListings,
} = require(path.join(ROOT, 'server.js'));

const DATA = path.join(ROOT, 'data');
const TMP = path.join(__dirname, 'tmp-sold-records');
// 生产数据文件完整性：不含 exchange_rates.json（require 时已按其现有内容保持），sold_records.json 单独校验为 []。
const FILES = ['cards.json', 'price_records.json', 'crawl_tasks.json', 'listings.json', 'sold_records.json'];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label); }
}
function assertThrows(fn, label) {
  let threw = false;
  try { fn(); } catch (_) { threw = true; }
  assert(threw, label);
}
async function rejects(promise, label) {
  let threw = false;
  try { await promise; } catch (_) { threw = true; }
  assert(threw, label);
}

// 一条结构合法的成交记录。
function validRec(o = {}) {
  return Object.assign({
    id: 'r1',
    card_id: 'op17-079-normal-jp',
    price_type: 'sold',
    price: 1000,
    currency: 'JPY',
    market: 'JP',
    card_condition: 'nm',
    source_name: 'SNKRDUNK（平台报告数据）',
    source_type: 'platform',
    source_product_id: '871055',
    source_record_id: 'sale-0001',
    sold_at: '2026-11-20T00:00:00.000Z',
    created_at: '2026-11-21T00:00:00.000Z',
    platform_reported: true,
    record_quality: 'platform_reported',
  }, o);
}

function tmp(name) { return path.join(TMP, name); }

async function main() {
  const before = {};
  for (const f of FILES) before[f] = sha256(path.join(DATA, f));

  fs.mkdirSync(TMP, { recursive: true });
  try {

    /* ================= 1. 文件不存在时可初始化 ================= */
    console.log('\n[1] 文件不存在时可初始化');
    assert(Array.isArray(readSoldRecords(tmp('not-exists.json'))), '不存在 → 返回数组');
    assert(readSoldRecords(tmp('not-exists.json')).length === 0, '不存在 → 返回空数组');
    writeSoldRecords([], tmp('fresh.json'));
    assert(Array.isArray(readSoldRecords(tmp('fresh.json'))) && readSoldRecords(tmp('fresh.json')).length === 0, '写空数组 → 创建文件并读回空数组');

    /* ================= 2. 正常读取和写入 ================= */
    console.log('\n[2] 正常读取和写入');
    const f2 = tmp('normal.json');
    writeSoldRecords([{ id: 'a' }, { id: 'b' }], f2);
    const back = readSoldRecords(f2);
    assert(back.length === 2 && back[0].id === 'a' && back[1].id === 'b', '写入 2 条 → 读回一致');
    assertThrows(() => writeSoldRecords({ not: 'array' }, f2), '写入非数组 → 抛 TypeError');

    /* ================= 3. JSON 损坏时拒绝写入，原文件保持不变 ================= */
    console.log('\n[3] JSON 损坏时拒绝写入，原文件保持不变');
    const f3 = tmp('corrupt.json');
    fs.writeFileSync(f3, '{ not valid json', 'utf8');
    assertThrows(() => readSoldRecords(f3), '损坏 JSON → 读取抛错');
    await rejects(appendSoldRecords([validRec()], { file: f3 }), '损坏 JSON → append 拒绝写入（抛错）');
    assert(fs.readFileSync(f3, 'utf8') === '{ not valid json', '损坏文件原样保留（未被空数组覆盖）');

    /* ================= 4. 读取权限/文件系统错误时拒绝写入 ================= */
    console.log('\n[4] 读取权限/文件系统错误时拒绝写入');
    // 4a. 真实文件系统错误：把目录当作文件读取（EISDIR 等），非 ENOENT，必须抛错。
    const dirPath = tmp('fake-file-dir');
    fs.mkdirSync(dirPath, { recursive: true });
    assertThrows(() => readSoldRecords(dirPath), '目录当作文件读取 → 抛错（非 ENOENT）');
    await rejects(appendSoldRecords([validRec()], { file: dirPath }), '目录当作文件 → append 拒绝写入');
    // 4b. 注入读异常（权限错误），验证不吞异常、不写文件。
    const realRead = fs.readFileSync;
    fs.readFileSync = () => { const e = new Error('EACCES: permission denied, read'); e.code = 'EACCES'; throw e; };
    try {
      assertThrows(() => readSoldRecords(tmp('perm.json')), '注入 EACCES → 读取抛错');
      await rejects(appendSoldRecords([validRec()], { file: tmp('perm2.json') }), '注入 EACCES → append 拒绝写入');
    } finally {
      fs.readFileSync = realRead;
    }

    /* ================= 5. 写入失败时原文件保持完整 ================= */
    console.log('\n[5] 写入失败时原文件保持完整');
    const f5 = tmp('keep-intact.json');
    writeSoldRecords([{ id: 'original' }], f5);
    const realRename = fs.renameSync;
    fs.renameSync = () => { throw new Error('模拟 rename 失败'); };
    try {
      assertThrows(() => writeSoldRecords([{ id: 'new' }], f5), '注入 rename 失败 → 写入抛错');
    } finally {
      fs.renameSync = realRename;
    }
    assert(readSoldRecords(f5).length === 1 && readSoldRecords(f5)[0].id === 'original', '写入失败后原文件内容保持完整');
    assert(fs.existsSync(f5 + '.tmp') === false, '写入失败后无残留 .tmp 文件');

    /* ================= 6. 多个并发写入任务不会互相覆盖 ================= */
    console.log('\n[6] 多个并发写入任务不会互相覆盖');
    const f6 = tmp('concurrent-append.json');
    writeSoldRecords([], f6);
    const N = 50;
    const results6 = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        appendSoldRecords([validRec({ id: 'r' + i, source_record_id: 'sale-' + i })], { file: f6 }))
    );
    const after6 = readSoldRecords(f6);
    assert(after6.length === N, '并发 50 次追加 → 最终 50 条（互不覆盖）');
    assert(results6.every(r => r.appended === 1), '每次并发追加都成功写入 1 条');

    /* ================= 7. 并发写入不会产生重复记录 ================= */
    console.log('\n[7] 并发写入不会产生重复记录');
    const f7 = tmp('concurrent-dedup.json');
    writeSoldRecords([], f7);
    const results7 = await Promise.all(
      Array.from({ length: N }, () => appendSoldRecords([validRec()], { file: f7 }))
    );
    const after7 = readSoldRecords(f7);
    assert(after7.length === 1, '并发 50 次写同一记录 → 最终仅 1 条（去重）');
    assert(results7.filter(r => r.appended === 1).length === 1, '50 次中仅 1 次真正追加');
    assert(results7.filter(r => r.duplicates === 1).length === N - 1, '其余 ' + (N - 1) + ' 次均判为重复');

    /* ================= 8. 锁内任务异常后，后续任务仍能正常执行 ================= */
    console.log('\n[8] 锁内任务异常后，后续任务仍能正常执行');
    await rejects(withSoldLock(() => { throw new Error('boom'); }), '锁内抛错 → 返回 promise reject');
    assert(await withSoldLock(() => 42) === 42, '异常后锁恢复，后续任务正常返回');
    // 追加路径：损坏文件导致的失败，不影响随后对干净文件的操作。
    await rejects(appendSoldRecords([validRec()], { file: f3 }), '损坏文件 append 失败');
    const f8 = tmp('after-lock-error.json');
    const r8 = await appendSoldRecords([validRec()], { file: f8 });
    assert(r8.appended === 1 && readSoldRecords(f8).length === 1, '锁恢复后对干净文件正常追加');

    /* ================= 9. 去重键与结构校验 ================= */
    console.log('\n[9] 去重键与结构校验');
    const parts = soldRecordDedupKey(validRec()).split('|');
    assert(parts.length === 5, '去重键恰好 5 段（来源|商品ID|成交记录ID|卡牌ID|卡况）');
    assert(parts[0] === 'SNKRDUNK（平台报告数据）', '去重键段0=来源');
    assert(parts[1] === '871055', '去重键段1=商品 ID');
    assert(parts[2] === 'sale-0001', '去重键段2=成交记录 ID');
    assert(parts[3] === 'op17-079-normal-jp', '去重键段3=卡牌 ID');
    assert(parts[4] === 'nm', '去重键段4=卡况');
    assert(soldRecordDedupKey(validRec()) !== soldRecordDedupKey(validRec({ card_condition: 'psa10' })), '卡况不同 → 去重键不同');
    assert(soldRecordDedupKey(validRec()) !== soldRecordDedupKey(validRec({ source_record_id: 'sale-0002' })), '成交记录 ID 不同 → 去重键不同');

    assert(validateSoldRecord(validRec()).ok === true, '合法成交记录 → ok');
    assert(validateSoldRecord(null).ok === false, 'null → 不合法');
    assert(validateSoldRecord([]).ok === false, '数组 → 不合法');
    assert(validateSoldRecord(validRec({ price: -5 })).ok === false, '负数价格 → 不合法');
    assert(validateSoldRecord(validRec({ price_type: 'listing' })).ok === false, 'listing 类型 → 不合法');
    const noSaleId = validRec({ source_record_id: undefined, listing_id: 'L123' });
    const noSaleIdV = validateSoldRecord(noSaleId);
    assert(noSaleIdV.ok === false && noSaleIdV.errors.some(e => /listing_id/.test(e)), '仅 listing_id 无成交记录 ID → 拒绝');

  } finally {
    fs.rmSync(TMP, { recursive: true, force: true });
  }

  /* ================= 10. 生产数据未污染校验（SHA-256） ================= */
  console.log('\n[10] 生产数据文件未污染校验（SHA-256）');
  let clean = true;
  for (const f of FILES) {
    const after = sha256(path.join(DATA, f));
    const ok = after === before[f];
    if (!ok) clean = false;
    console.log('  ' + f + (ok ? '  ✓ 未改动' : '  ✗ 已改动！'));
  }
  assert(clean, '全部 data/*.json 未改动（0 污染）');

  // 生产 sold_records.json 必须仍是空数组；挂牌/历史未受影响。
  assert(Array.isArray(readSoldRecords(SOLD_RECORDS_FILE)) && readSoldRecords(SOLD_RECORDS_FILE).length === 0, '生产 sold_records.json 保持空数组');
  assert(Array.isArray(readCards()) && readCards().length >= 3000, 'readCards() 正常（cards.json 未改动）');
  assert(Array.isArray(readRecords()) && readRecords().every(r => r.price_type === 'listing'), 'readRecords() 正常（price_records.json 全为挂牌记录，未混入成交）');
  assert(Array.isArray(readListings()), 'readListings() 正常（listings.json 可读为数组）');

  console.log('\n=== 汇总 ===');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + ' 项断言');
  if (fail > 0) { console.log('存在失败项！'); process.exit(1); }
  console.log('全部通过');
}

main().catch(e => {
  console.error('测试脚本异常：', e);
  process.exit(1);
});
