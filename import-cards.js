// import-cards.js — 从社区卡表库抓取 OPCG 卡牌，写入 data/cards.json
//
// 数据来源：Punk Records（GitHub 静态 JSON，无需鉴权）
//   https://github.com/buhbbl/punk-records
// 范围：OP01–OP17 补充包 + EB01–EB05 补充包
// 语言：日文（jp）为主；EB-05 日文源缺失，用英文（en）补齐
// 卡图：引用官方图源固定 URL（仅记录 URL，不下载图片文件）
//   https://www.onepiece-cardgame.com/images/cardlist/card/{卡号}.png （日文）
//   https://en.onepiece-cardgame.com/images/cardlist/card/{卡号}.png （英文）
//
// 用法：node import-cards.js
// 幂等：按「卡号+版本+语言」生成的 id 去重；范围内已有记录会被正确数据覆盖。

'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const RAW = 'https://raw.githubusercontent.com/buhbbl/punk-records/main';
const CARDS_FILE = path.join(__dirname, 'data', 'cards.json');

/* ---------- 目标系列前缀（OP01..OP17, EB01..EB05） ---------- */
const TARGET_PREFIXES = [];
for (let i = 1; i <= 17; i++) TARGET_PREFIXES.push('OP' + String(i).padStart(2, '0'));
for (let i = 1; i <= 5; i++) TARGET_PREFIXES.push('EB' + String(i).padStart(2, '0'));

/* ---------- 需要抓取的 pack 数据文件 ---------- */
// 日文源：OP01–OP17（550101..550117）+ EB01–EB04（550201..550204）
const JP_PACKS = [];
for (let i = 101; i <= 117; i++) JP_PACKS.push('550' + i);
JP_PACKS.push('550201', '550202', '550203', '550204');
// 英文源：仅 EB-05（日文源缺失）
const EN_PACKS = ['569205'];

/* ---------- 工具 ---------- */
function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'opcgcharge-import/1.0' } }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode + ' ' + url));
      }
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return []; }
}
function writeJSON(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

// 与 server.js 的 cardId 保持一致
function cardId(number, variant, language) {
  return [number, variant, language]
    .map(s => String(s == null ? '' : s).trim().toLowerCase())
    .join('-')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/* ---------- 字段映射 ---------- */
const RARITY_MAP = {
  Leader: 'L', Common: 'C', Uncommon: 'UC', Rare: 'R',
  SuperRare: 'SR', SecretRare: 'SEC', Special: 'SP', TreasureRare: 'TR',
  Promo: 'PR', Promotion: 'PR',
};

function setOf(cardIdStr) {
  const m = cardIdStr.match(/^(OP|EB)(\d{2})/);
  return m ? (m[1] + '-' + m[2]) : cardIdStr.split('-')[0];
}

function mapCard(c, lang) {
  const id = String(c.id || '');
  if (!id) return null;
  // 跳过重印版本（_rN）：与本体同卡，不单独建档
  if (/_(r\d+)$/.test(id)) return null;
  const isParallel = /_(p\d+)$/.test(id);
  const variant = isParallel ? 'parallel' : 'normal';
  // number 保留 _pN 后缀，用于区分同一卡号的多个平行版（p1/p2/…）
  const number = id;
  const image = String(c.img_full_url || '').split('?')[0]; // 去掉缓存参数 → 固定 URL
  return {
    id: cardId(number, variant, lang),
    name: String(c.name || '').trim(),
    number,
    language: lang,
    set: setOf(id),
    rarity: RARITY_MAP[c.rarity] || '',
    variant,
    image,
    notes: '',
    created_at: new Date().toISOString(),
  };
}

/* ---------- 主流程 ---------- */
(async function main() {
  const rawCards = [];      // {card, lang}
  const seenRarities = new Set();

  const jobs = [
    ...JP_PACKS.map(pid => ({ pid, lang: 'jp' })),
    ...EN_PACKS.map(pid => ({ pid, lang: 'en' })),
  ];

  for (const { pid, lang } of jobs) {
    const url = RAW + '/' + (lang === 'jp' ? 'japanese' : 'english') + '/data/' + pid + '.json';
    let arr;
    try {
      arr = JSON.parse(await get(url));
    } catch (e) {
      console.log('  跳过 ' + pid + '（' + lang + '）：' + e.message);
      continue;
    }
    for (const c of arr) {
      seenRarities.add(c.rarity);
      rawCards.push({ card: c, lang });
    }
    console.log('  ' + lang + ' ' + pid + '：' + arr.length + ' 张');
  }

  // 去重（按 来源卡号+语言），再映射 + 过滤到目标系列
  const seen = new Set();
  const imported = [];
  for (const { card, lang } of rawCards) {
    const key = lang + ':' + card.id;
    if (seen.has(key)) continue;
    seen.add(key);
    const id = String(card.id || '');
    const prefix = id.split('-')[0];
    if (!TARGET_PREFIXES.includes(prefix)) continue; // 只保留目标系列
    const mapped = mapCard(card, lang);
    if (mapped) imported.push(mapped);
  }

  // 合并：范围内已有记录用正确数据覆盖，范围外（如 ST21 示例）保留
  const existing = readJSON(CARDS_FILE);
  const importedById = new Map(imported.map(c => [c.id, c]));
  const kept = existing.filter(c => !importedById.has(c.id));
  const replaced = existing.filter(c => importedById.has(c.id));
  const final = [...kept, ...imported];
  final.sort((a, b) => (a.set + a.number).localeCompare(b.set + b.number));

  writeJSON(CARDS_FILE, final);

  // 汇总
  const bySet = {};
  for (const c of imported) bySet[c.set] = (bySet[c.set] || 0) + 1;
  const byLang = {};
  for (const c of imported) byLang[c.language] = (byLang[c.language] || 0) + 1;
  const missingImg = imported.filter(c => !c.image).length;
  const missingName = imported.filter(c => !c.name).length;

  console.log('\n=== 导入完成 ===');
  console.log('新增/覆盖卡牌：' + imported.length + ' 张');
  console.log('保留范围外现有卡：' + kept.length + ' 张');
  console.log('被覆盖的示例卡：' + replaced.length + ' 张（' + replaced.map(c => c.number).join('、') + '）');
  console.log('语言分布：' + Object.entries(byLang).map(([k, v]) => k + '=' + v).join('，'));
  console.log('缺图卡：' + missingImg + ' 张；缺名卡：' + missingName + ' 张');
  console.log('稀有度原文值：' + [...seenRarities].join('，'));
  console.log('\n各系列数量：');
  for (const s of Object.keys(bySet).sort()) console.log('  ' + s + '：' + bySet[s] + ' 张');
  console.log('\n总计 cards.json 记录：' + final.length + ' 条');
})().catch(e => { console.error('导入失败：', e); process.exit(1); });
