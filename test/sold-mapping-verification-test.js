// test/sold-mapping-verification-test.js — P2 干跑测试：版本映射验证 + mapping_verified
//
// 原则：
//  1) 复用 server.js 导出的生产函数（verifyProductMapping / applySoldHistoryResult），与生产同一套逻辑。
//  2) verifyProductMapping 与 applySoldHistoryResult 均为纯函数（不读写文件、不做网络请求），用 mock 驱动。
//  3) 全程不触发 fetchAuthorizedSaleHistory（无真实采集、无网络请求）。
//  4) 测试前后对 data/*.json 做 SHA-256 校验，证明未污染生产数据。
//
// 覆盖：三态判定（verified/unverified/mismatch）/ 大小写与空白归一 /
//       mapping_verified 字段（true/false/缺省）/ 纯函数不写文件。

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const {
  verifyProductMapping,
  applySoldHistoryResult,
} = require(path.join(ROOT, 'server.js'));

const DATA = path.join(ROOT, 'data');
const FILES = ['cards.json', 'price_records.json', 'crawl_tasks.json', 'listings.json', 'sold_records.json'];

function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

let pass = 0, fail = 0;
function assert(cond, label) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label); }
}

function card(o = {}) {
  return Object.assign({
    id: 'op17-079-normal-jp',
    name: 'モンキー・D・ルフィ',
    number: 'OP17-079',
    variant: 'normal',
    language: 'jp',
  }, o);
}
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

function main() {
  const before = {};
  for (const f of FILES) before[f] = sha256(path.join(DATA, f));

  /* ================= 1. verifyProductMapping 三态判定 ================= */
  console.log('\n[1] verifyProductMapping 三态（verified / unverified / mismatch）');
  const c = card();

  // unverified：无验证依据
  assert(verifyProductMapping(c, null).status === 'unverified', 'productMeta=null → unverified');
  assert(verifyProductMapping(c, undefined).status === 'unverified', 'productMeta=undefined → unverified');
  assert(verifyProductMapping(c, {}).status === 'unverified', 'productMeta={} → unverified');
  assert(verifyProductMapping(c, { variant: 'normal', language: 'jp' }).status === 'unverified', '缺 card_number → unverified');
  assert(verifyProductMapping(c, { card_number: 'OP17-079', variant: 'normal' }).status === 'unverified', '缺 language → unverified');
  assert(verifyProductMapping(c, { card_number: 'OP17-079', language: 'jp' }).status === 'unverified', '缺 variant → unverified');

  // mismatch：映射明确错误
  assert(verifyProductMapping(c, { card_number: 'OP01-001', variant: 'normal', language: 'jp' }).status === 'mismatch', '卡牌编号不符 → mismatch');
  assert(verifyProductMapping(c, { card_number: 'OP17-079', variant: 'parallel', language: 'jp' }).status === 'mismatch', '版本不符 → mismatch');
  assert(verifyProductMapping(c, { card_number: 'OP17-079', variant: 'normal', language: 'cn' }).status === 'mismatch', '语言不符 → mismatch');

  // verified：编号 + 版本 + 语言全匹配
  assert(verifyProductMapping(c, { card_number: 'OP17-079', variant: 'normal', language: 'jp' }).status === 'verified', '编号/版本/语言全匹配 → verified');
  assert(verifyProductMapping(c, { card_number: 'op17-079', variant: 'NORMAL', language: 'JP' }).status === 'verified', '大小写归一 → verified');
  assert(verifyProductMapping(c, { card_number: ' OP17-079 ', variant: ' normal ', language: ' jp ' }).status === 'verified', '空白归一 → verified');

  /* ================= 2. applySoldHistoryResult 的 mapping_verified 字段 ================= */
  console.log('\n[2] mapping_verified 字段');
  const row = saleRow();
  const rTrue = applySoldHistoryResult(task(), [row], { mappingVerified: true });
  assert(rTrue.toAppend.length === 1 && rTrue.toAppend[0].mapping_verified === true, 'mappingVerified=true → mapping_verified=true');

  const rFalse = applySoldHistoryResult(task(), [row], { mappingVerified: false });
  assert(rFalse.toAppend.length === 1 && rFalse.toAppend[0].mapping_verified === false, 'mappingVerified=false → mapping_verified=false');

  const rDefault = applySoldHistoryResult(task(), [row]);
  assert(rDefault.toAppend.length === 1 && rDefault.toAppend[0].mapping_verified === false, '缺省（未传 mappingVerified）→ mapping_verified=false');

  /* ================= 3. 数据完整性（纯函数不写文件） ================= */
  console.log('\n[3] 数据完整性（纯函数不写文件）');
  let clean = true;
  for (const f of FILES) {
    const after = sha256(path.join(DATA, f));
    if (after !== before[f]) clean = false;
  }
  assert(clean, 'verifyProductMapping / applySoldHistoryResult 不写任何 data/*.json');

  console.log('\n=== 汇总 ===');
  console.log('通过 ' + pass + ' / ' + (pass + fail) + ' 项断言');
  if (fail > 0) { console.log('存在失败项！'); process.exit(1); }
  console.log('全部通过');
}

main();
