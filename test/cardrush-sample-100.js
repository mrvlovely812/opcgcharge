// test/cardrush-sample-100.js — 第二阶段 100 卡分层抽样生成器（种子固定，可复现）
//
// 目标：从 data/cards.json 抽 100 张日文卡，覆盖：
//   全部 21 个系列（OP-01..17 + EB-01..04）、C/UC/R/SR/SEC/L/SP 全部稀有度、
//   普通版 + 平行版 + 不同画师平行版（同一基础卡号的多个 _pN 变体成对入选）、
//   OP-16 / OP-17 新系列加权。
//
// 只读 cards.json，不写任何数据文件。输出 test/cardrush-sample-100.json（卡 id 列表）
// 与人类可读的覆盖统计，供人工核查后再交给验证脚本。

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const cards = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'cards.json'), 'utf8'));
const jp = cards.filter(c => c.language === 'jp');

const SEED = 20261121;

// mulberry32 种子化 PRNG（与第一阶段验证同思路，保证可复现）
function mulberry32(seed) {
  return function () {
    seed |= 0; seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(SEED);

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function pick(arr, k) { return shuffle(arr).slice(0, k); }

const chosen = new Map();
function add(c) { if (c && !chosen.has(c.id)) chosen.set(c.id, c); }

const sets = [...new Set(jp.map(c => c.set))].sort();
const RAR = ['L', 'SR', 'SEC', 'R', 'UC', 'C']; // 普通卡稀有度轮转（SP 只存在于平行版）

// A. 每系列 1 张普通卡，稀有度轮转尽量分散（覆盖全部 21 系列）
sets.forEach((s, i) => {
  const r = RAR[i % RAR.length];
  let pool = jp.filter(c => c.set === s && c.variant === 'normal' && c.rarity === r);
  if (!pool.length) pool = jp.filter(c => c.set === s && c.variant === 'normal');
  add(pick(pool, 1)[0]);
});

// B. 每系列 1 张平行卡（覆盖平行 + 各系列）
sets.forEach(s => {
  const pool = jp.filter(c => c.set === s && c.variant === 'parallel' && !chosen.has(c.id));
  if (pool.length) add(pick(pool, 1)[0]);
});

// C. SP 卡额外 6 张（覆盖 SP 稀有度，分散系列）
add(...pick(jp.filter(c => c.rarity === 'SP' && !chosen.has(c.id)), 6));

// D. 多画师平行：同一基础卡号有 >=2 个 _pN 变体，成组加入（覆盖不同画师平行）
const baseGroups = {};
for (const c of jp) {
  if (c.variant !== 'parallel') continue;
  const base = c.number.replace(/_[pP]\d+$/, '');
  (baseGroups[base] = baseGroups[base] || []).push(c);
}
const multiBases = Object.keys(baseGroups).filter(b => baseGroups[b].length >= 2);
for (const b of pick(multiBases, 4)) {
  for (const c of baseGroups[b]) add(c);
}

// E. OP-16 / OP-17 加权（每系列补足到至少 6 张）
for (const s of ['OP-16', 'OP-17']) {
  const have = [...chosen.values()].filter(c => c.set === s).length;
  const need = Math.max(0, 6 - have);
  if (need) add(...pick(jp.filter(c => c.set === s && !chosen.has(c.id)), need));
}

// F. 随机补足到 100
while (chosen.size < 100) {
  const pool = jp.filter(c => !chosen.has(c.id));
  if (!pool.length) break;
  add(pick(pool, 1)[0]);
}

// 稳定排序输出（按系列 + 卡号）
const sample = [...chosen.values()].sort((a, b) => (a.set + a.number).localeCompare(b.set + b.number));

// —— 覆盖统计 ——
const bySet = {}, byRar = {}, byVar = {};
for (const c of sample) {
  bySet[c.set] = (bySet[c.set] || 0) + 1;
  byRar[c.rarity] = (byRar[c.rarity] || 0) + 1;
  byVar[c.variant] = (byVar[c.variant] || 0) + 1;
}
const par = sample.filter(c => c.variant === 'parallel');
const baseSet = new Set(par.map(c => c.number.replace(/_[pP]\d+$/, '')));
const multiArtistBases = [...baseSet].filter(b =>
  par.filter(c => c.number.replace(/_[pP]\d+$/, '') === b).length >= 2
);

console.log('=== 100 卡抽样覆盖统计（种子 ' + SEED + '）===');
console.log('总卡数:', sample.length);
console.log('系列覆盖:', Object.keys(bySet).length, '/21',
  Object.entries(bySet).sort().map(([k, v]) => k + ':' + v).join('  '));
console.log('稀有度覆盖:', JSON.stringify(byRar));
console.log('版本覆盖:', JSON.stringify(byVar));
console.log('多画师平行（同基础卡号>=2变体同时入选）的组数:', multiArtistBases.length,
  ' ->', multiArtistBases.join(', '));
console.log('OP-16:', bySet['OP-16'] || 0, ' OP-17:', bySet['OP-17'] || 0);

console.log('\n=== 逐张列表 ===');
sample.forEach((c, i) => {
  const art = c.variant === 'parallel' ? c.number.replace(/_[pP]\d+$/, '') : '';
  console.log(String(i + 1).padStart(3) + '. ' + c.id.padEnd(32) + ' ' +
    c.set.padEnd(6) + c.rarity.padEnd(4) + c.variant.padEnd(9) + c.number + '  ' + c.name);
});

fs.writeFileSync(
  path.join(__dirname, 'cardrush-sample-100.json'),
  JSON.stringify(sample.map(c => c.id), null, 2) + '\n',
  'utf8'
);
console.log('\n已写入 test/cardrush-sample-100.json（' + sample.length + ' 个卡 id）');
