// js/schema.js — 前后端共享数据契约（枚举、字段定义、校验、标签映射）
// 注意：server.js 内维护了一份相同的枚举用于后端校验，修改时需同步。
(function () {
  const OPGC = window.OPCG = window.OPCG || {};

  OPGC.ENUMS = {
    variant: [
      { value: 'normal',   label: '普通版' },
      { value: 'parallel', label: '平行版' },
      { value: 'special',  label: '特殊版' },
    ],
    language: [
      { value: 'jp', label: '日语' },
      { value: 'cn', label: '简体中文' },
      { value: 'tc', label: '繁体中文' },
      { value: 'en', label: '英语' },
    ],
    rarity: ['C', 'UC', 'R', 'SR', 'SEC', 'L', 'SP', 'PR', 'TR'],
    price_type: [
      { value: 'listing',         label: '挂牌价' },
      { value: 'sold',            label: '实际成交价' },
      { value: 'sold_observation', label: '售出挂牌观察' },
      { value: 'market_reference', label: '平台参考价' },
      { value: 'purchase',        label: '个人买入价' },
    ],
    source_type: [
      { value: 'store',      label: '店铺' },
      { value: 'platform',   label: '平台' },
      { value: 'individual', label: '个人' },
    ],
    market: [
      { value: 'JP', label: '日本市场' },
      { value: 'CN', label: '中国市场' },
    ],
    // 四种数据来源（市场 + 来源类型的组合说明，供导入页参考；UI 用 market + source_type 两个独立下拉）
    source_preset: [
      { value: 'jp_store',    label: '日本卡店',     market: 'JP', source_type: 'store' },
      { value: 'jp_platform', label: '日本交易平台', market: 'JP', source_type: 'platform' },
      { value: 'cn_platform', label: '中国卡牌平台', market: 'CN', source_type: 'platform' },
      { value: 'personal',    label: '个人成交记录', market: 'CN', source_type: 'individual' },
    ],
    condition: [
      { value: 'nm',     label: 'A（普通美品）' },
      { value: 'psa9',   label: 'PSA 9' },
      { value: 'psa10',  label: 'PSA 10' },
      { value: 'bgs9',   label: 'BGS 9' },
      { value: 'bgs9.5', label: 'BGS 9.5' },
      { value: 'bgs10',  label: 'BGS 10' },
    ],
    currency: ['JPY', 'CNY', 'USD', 'TWD', 'HKD'],
  };

  // 枚举值列表（把 {value,label} 或 字符串数组 统一成值数组）
  OPGC.enumOf = function (name) {
    const e = OPGC.ENUMS[name] || [];
    return Array.isArray(e) && e.length && typeof e[0] === 'object'
      ? e.map(x => x.value)
      : e.slice();
  };

  // 取枚举显示标签
  OPGC.label = function (name, value) {
    const e = OPGC.ENUMS[name];
    if (!e) return value == null ? '' : String(value);
    const f = e.find(x => (typeof x === 'object' ? x.value === value : x === value));
    return f ? (f.label || f) : (value == null ? '' : String(value));
  };

  // 卡牌唯一 id = 卡号 + 版本类型 + 语言
  // 同一卡号的不同版本/语言是不同的卡牌记录，绝不混用。
  OPGC.cardId = function (number, variant, language) {
    return [number, variant, language]
      .map(s => String(s == null ? '' : s).trim().toLowerCase())
      .join('-')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  };

  // 卡牌简短描述
  OPGC.cardSummary = function (card) {
    return card.name + ' · ' + card.number + ' · ' +
      OPGC.label('variant', card.variant) + ' · ' + OPGC.label('language', card.language);
  };

  // 判断某张卡的具体平行版本是否尚未人工确认（读时推导，与 server.js 的 cardVariantUnresolved 一致）。
  // 兼容旧卡：旧平行卡没有显式 variant_unresolved 字段时，用画师/版本标识是否为空推导。
  OPGC.cardVariantUnresolved = function (card) {
    const isVariantCard = card.variant === 'parallel' || card.variant === 'special';
    if (!isVariantCard) return false;                       // 普通卡永不显示未确认徽章
    if (card.variant_unresolved != null) {
      return card.variant_unresolved === true || card.variant_unresolved === 'true';
    }
    const illustrator = String(card.illustrator || '').trim();
    const label = String(card.variant_label || '').trim();
    return !(illustrator || label);                         // 有画师或版本标识 = 已确认
  };

  // 采集结果完成度分类：区分「采集完成 / 不完整 / 待确认」。
  // 用于前端避免把「任务成功但采集不完整」误显示成「未发现挂牌」。
  // 返回 'complete'（complete===true）/ 'incomplete'（complete===false）/ 'unknown'（summary 缺失或字段无法确认）。
  OPGC.classifyFetchCompletion = function (summary) {
    if (summary && summary.complete === true) return 'complete';
    if (summary && summary.complete === false) return 'incomplete';
    return 'unknown';
  };

  // 卡牌字段定义（新增卡牌时的默认空结构）
  OPGC.Card = {
    id: null,          // 由 number+variant+language 生成，服务端填充
    name: '',          // 卡牌名称
    number: '',        // 卡号，如 ST21-001
    language: 'jp',    // 语言
    set: '',           // 系列，如 ST-21
    rarity: '',        // 稀有度
    variant: 'normal', // 版本类型：normal/parallel/special
    image: '',         // 卡牌图片 URL
    notes: '',         // 备注
    illustrator: '',           // 画师名称（人工确认；未知为空）
    variant_label: '',         // 版本特征（人工确认；未知为空，如 漫画背景/金背景/手配書）
    variant_unresolved: false, // 平行版本是否尚未确认（普通卡默认 false；未确认平行卡默认 true）
  };

  // 价格记录字段定义
  OPGC.PriceRecord = {
    id: null,             // 服务端生成
    card_id: null,        // 关联卡牌 id
    price: 0,             // 价格（数字，对应 currency）
    currency: 'JPY',      // 币种：JPY / CNY / USD / TWD / HKD
    market: 'JP',         // 市场：JP / CN
    source_name: '',      // 来源卡店/平台名
    source_type: 'store', // store/platform/individual
    price_type: 'listing', // listing/sold/market_reference/purchase（挂牌价/成交价/平台参考价/个人买入价）
    card_condition: 'nm', // nm/psa9/psa10/...（裸卡/评级）
    recorded_at: null,    // 采集时间 ISO
    screenshot_url: '',   // 截图 URL
    notes: '',            // 备注
  };
})();
