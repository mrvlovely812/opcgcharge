// js/api.js — 后端 API 客户端（fetch 封装）
window.API = (function () {
  function qs(params) {
    const s = new URLSearchParams();
    for (const k in params) {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '') s.append(k, v);
    }
    const str = s.toString();
    return str ? '?' + str : '';
  }

  async function req(method, url, body) {
    const opt = { method, headers: {} };
    if (body !== undefined) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    const res = await fetch(url, opt);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.message || ('请求失败 (' + res.status + ')'));
    }
    return data;
  }

  function readAsDataURL(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result);
      fr.onerror = () => reject(new Error('读取文件失败'));
      fr.readAsDataURL(file);
    });
  }

  return {
    getCards: () => req('GET', '/api/cards'),
    createCard: (card) => req('POST', '/api/cards', card),

    getPriceRecords: (params) => req('GET', '/api/price-records' + qs(params)),
    createPriceRecord: (rec) => req('POST', '/api/price-records', rec),

    // 成交记录（唯一事实源 sold_records.json）：列表 + 统计（P4 前端展示用）
    getSoldRecords: (params) => req('GET', '/api/sold-records' + qs(params)),
    getSoldStats: (params) => req('GET', '/api/sold-records/stats' + qs(params)),

    getExchangeRates: () => req('GET', '/api/exchange-rates'),
    createExchangeRate: (rate) => req('POST', '/api/exchange-rates', rate),

    // SNKRDUNK 売買履歴：仅由用户点击后触发
    getCrawlStatus: () => req('GET', '/api/crawl/status'),
    requestCrawl: (payload) => req('POST', '/api/crawl/request', payload),
    getCrawlTask: (taskId) => req('GET', '/api/crawl/tasks/' + encodeURIComponent(taskId)),
    getCrawlResults: (taskId) => req('GET', '/api/crawl/results/' + encodeURIComponent(taskId)),
    getCrawlHistory: (params) => req('GET', '/api/crawl/history' + qs(params)),

    // 当前挂牌（可变状态，与历史快照分离）
    getListings: (params) => req('GET', '/api/listings' + qs(params)),
    // 手动获取价格（全卡牌 + nm/psa9/psa10，后端校验）
    fetchPrice: (payload) => req('POST', '/api/price/fetch', payload),

    // 上传图片（前端读取为 base64，后端落盘到 data/uploads/）
    uploadImage: async (file) => {
      const dataUrl = await readAsDataURL(file);
      const m = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
      if (!m) throw new Error('无法解析图片数据');
      return req('POST', '/api/upload', {
        filename: file.name,
        mime: m[1],
        data: m[2],
      });
    },
  };
})();
