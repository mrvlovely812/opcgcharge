// js/history.js — 价格历史页逻辑（真实数据曲线，空状态不造假）
(function () {
  const { escapeHtml, renderNav, emptyState, toast, yen, fmtDate, marketBadge, priceTypeBadge } = UI;

  const RANGES = [7, 30, 90, 180, 365];
  const RANGE_LABEL = { 7: '7天', 30: '30天', 90: '90天', 180: '180天', 365: '1年' };

  let cards = [];
  const state = { cardId: '', condition: 'nm', priceType: 'listing', market: '', currency: 'JPY', rangeDays: 90 };
  let crawlBusy = false;
  let cardrushBusy = false;

  function optionsHTML(enumName, selected) {
    const opts = OPCG.ENUMS[enumName] || [];
    const list = Array.isArray(opts) && opts.length && typeof opts[0] === 'object'
      ? opts : opts.map(v => ({ value: v, label: v }));
    return list.map(o => '<option value="' + o.value + '"' + (o.value === selected ? ' selected' : '') + '>' + (o.label || o.value) + '</option>').join('');
  }

  /* ---------- 初始化 ---------- */
  function initControls() {
    const cardSel = document.getElementById('hCard');
    cardSel.innerHTML = '<option value="">请选择卡牌…</option>' +
      cards.map(c => '<option value="' + c.id + '">' + escapeHtml(OPCG.cardSummary(c)) + '</option>').join('');
    if (cards.length) {
      state.cardId = cards[0].id;
      cardSel.value = state.cardId;
    }

    document.getElementById('hCondition').innerHTML = optionsHTML('condition', state.condition);
    document.getElementById('hPriceType').innerHTML = optionsHTML('price_type', state.priceType);
    document.getElementById('hMarket').innerHTML = '<option value="">全部市场</option>' + optionsHTML('market', state.market);
    document.getElementById('hCurrency').innerHTML = optionsHTML('currency', state.currency);

    const range = document.getElementById('hRange');
    range.innerHTML = RANGES.map(d =>
      '<button class="range-btn" data-days="' + d + '">' + RANGE_LABEL[d] + '</button>').join('');
    updateRangeActive();
  }

  function updateRangeActive() {
    document.querySelectorAll('#hRange .range-btn').forEach(r => {
      r.classList.toggle('active', Number(r.dataset.days) === state.rangeDays);
    });
  }

  /* ---------- 统计 ---------- */
  function renderStats(records) {
    const box = document.getElementById('hStats');
    if (!records.length) {
      const dash = '<div class="stat"><div class="label">暂无数据</div><div class="value">—</div><div class="hint">该筛选下无记录</div></div>';
      box.innerHTML = dash + dash + dash + dash;
      return;
    }
    const prices = records.map(r => Number(r.price));
    const max = Math.max.apply(null, prices);
    const min = Math.min.apply(null, prices);
    const avg = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
    const latest = prices[prices.length - 1];

    const card = (s, h) => '<div class="stat"><div class="label">' + s + '</div><div class="value">' + yen(h, state.currency) + '</div></div>';
    box.innerHTML = card('最高价', max) + card('最低价', min) + card('平均价', avg) + card('最新价格', latest);
  }

  /* ---------- 走势图（真实数据） ---------- */
  function renderChart(records) {
    const box = document.getElementById('hChart');
    if (!records.length) {
      box.innerHTML = emptyState('暂无价格记录', '该筛选条件下没有真实数据，曲线不会用模拟价格填充');
      return;
    }

    const W = 820, H = 300, padL = 8, padR = 10, padT = 28, padB = 26;
    const now = Date.now();
    const from = now - state.rangeDays * 86400000;

    const prices = records.map(r => Number(r.price));
    let lo = Math.min.apply(null, prices);
    let hi = Math.max.apply(null, prices);
    if (hi === lo) { lo = lo * 0.9; hi = hi * 1.1 || 1; }
    else { const pad = (hi - lo) * 0.1; lo -= pad; hi += pad; }

    const x = t => padL + (W - padL - padR) * Math.min(1, Math.max(0, (t - from) / (now - from)));
    const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));

    const pts = records.map(r => ({ x: x(new Date(r.recorded_at).getTime()), y: y(Number(r.price)) }));
    const line = pts.map((p, i) => (i ? ' L ' : 'M ') + p.x.toFixed(2) + ' ' + p.y.toFixed(2)).join('');
    const area = line + ' L ' + pts[pts.length - 1].x.toFixed(2) + ' ' + (H - padB) +
      ' L ' + pts[0].x.toFixed(2) + ' ' + (H - padB) + ' Z';

    let grid = '';
    [0, 0.5, 1].forEach(t => {
      const gy = padT + (H - padT - padB) * t;
      grid += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy +
        '" stroke="#201D1A" stroke-opacity="0.12" stroke-width="1.5" stroke-dasharray="4 6"/>';
    });

    const dots = pts.map(p =>
      '<circle cx="' + p.x.toFixed(2) + '" cy="' + p.y.toFixed(2) + '" r="4" fill="#E8F52B" stroke="#201D1A" stroke-width="2"/>').join('');

    const last = pts[pts.length - 1];
    const lastDot = '<circle cx="' + last.x.toFixed(2) + '" cy="' + last.y.toFixed(2) + '" r="7" fill="#E8F52B" stroke="#201D1A" stroke-width="3"/>';

    box.innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="价格走势图">' +
        grid +
        '<path d="' + area + '" fill="#E8F52B" fill-opacity="0.28"/>' +
        '<path d="' + line + '" fill="none" stroke="#201D1A" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>' +
        dots + lastDot +
        '<text x="' + padL + '" y="' + (padT - 10) + '" font-size="12" font-weight="800" fill="#201D1A" font-family="Archivo,sans-serif">' + yen(Math.round(hi), state.currency) + '</text>' +
        '<text x="' + padL + '" y="' + (H - 8) + '" font-size="12" font-weight="800" fill="#7A7268" font-family="Archivo,sans-serif">' + yen(Math.round(lo), state.currency) + '</text>' +
      '</svg>';
  }

  /* ---------- 历史记录表格 ---------- */
  function renderTable(records) {
    const box = document.getElementById('hTable');
    if (!records.length) {
      box.innerHTML = emptyState('暂无历史记录', '通过「截图上传」或「手动录入」添加价格后，将在此展示');
      return;
    }
    const rows = records.slice().reverse().map(r => {
      const shot = r.screenshot_url
        ? '<a href="' + escapeHtml(r.screenshot_url) + '" target="_blank" class="chip">查看截图</a>'
        : '—';
      return '<tr>' +
        '<td class="num">' + fmtDate(r.recorded_at) + '</td>' +
        '<td class="num"><b>' + yen(r.price, r.currency) + '</b></td>' +
        '<td>' + escapeHtml(r.currency) + '</td>' +
        '<td>' + marketBadge(r.market) + '</td>' +
        '<td>' + escapeHtml(OPCG.label('condition', r.card_condition)) + '</td>' +
        '<td>' + priceTypeBadge(r) + '</td>' +
        '<td>' + escapeHtml(r.source_name) +
          (r.record_quality === 'platform_reported' ? ' <span class="badge need-review">平台报告</span>' : '') +
          (r.source_url ? ' <a href="' + escapeHtml(r.source_url) + '" target="_blank" rel="noopener noreferrer" class="chip">来源</a>' : '') +
        '</td>' +
        '<td>' + shot + '</td>' +
      '</tr>';
    }).join('');

    box.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr><th>时间</th><th>价格</th><th>币种</th><th>市场</th><th>卡况</th><th>价格类型</th><th>来源</th><th>截图</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  /* ---------- 加载与渲染 ---------- */
  async function load() {
    if (!state.cardId) {
      renderStats([]); renderChart([]); renderTable([]);
      return;
    }
    const from = new Date(Date.now() - state.rangeDays * 86400000).toISOString();
    try {
      const isSold = state.priceType === 'sold' || state.priceType === 'sold_observation';
      let records;
      if (isSold) {
        // 成交（sold / sold_observation）改读 sold_records.json；字段归一（sold_at → recorded_at）并升序。
        const res = await API.getSoldRecords({
          card_id: state.cardId,
          condition: state.condition,
          price_type: state.priceType,
          currency: state.currency,
        });
        records = (res.records || [])
          .map(r => Object.assign({}, r, { recorded_at: r.sold_at }))
          .sort((a, b) => new Date(a.sold_at) - new Date(b.sold_at));
        if (from) records = records.filter(r => r.sold_at >= from);
      } else {
        const res = await API.getPriceRecords({
          card_id: state.cardId,
          condition: state.condition,
          price_type: state.priceType,
          market: state.market,
          currency: state.currency,
          from,
        });
        records = res.records || [];
      }
      renderStats(records);
      renderChart(records);
      renderTable(records);
    } catch (e) {
      toast(e.message, 'err');
    }
  }

  /* ---------- SNKRDUNK 按需采集 ---------- */
  function setCrawlMessage(message, kind) {
    const el = document.getElementById('crawlStatus');
    if (!el) return;
    el.textContent = message;
    el.style.color = kind === 'err' ? 'var(--down)' : kind === 'ok' ? 'var(--up)' : 'var(--muted)';
  }

  async function refreshCrawlStatus() {
    try {
      const status = await API.getCrawlStatus();
      const parts = [];
      parts.push('カードラッシュ挂牌价：' + (status.cardrush && status.cardrush.available ? '可用（点击后采集当前在售挂牌价）' : '不可用'));
      parts.push('SNKRDUNK 成交历史：' + (status.snkrdunk && status.snkrdunk.configured ? '已配置授权数据源' : '未配置（需 SNKRDUNK_HISTORY_ENDPOINT）'));
      setCrawlMessage(parts.join('；'), '');
    } catch (e) {
      setCrawlMessage('无法读取采集服务状态：' + e.message, 'err');
    }
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  async function watchCrawlTask(taskId) {
    for (let i = 0; i < 40; i++) {
      await wait(1000);
      const res = await API.getCrawlTask(taskId);
      const task = res.task;
      if (task.status === 'success') {
        const summary = task.summary || {};
        const isCardrush = task.source === 'CARDRUSH';
        const nature = isCardrush ? '挂牌价（税込，非成交价）' : '平台报告数据';
        setCrawlMessage(
          '采集完成：收到 ' + (summary.received || 0) + ' 条，匹配 ' + (summary.matched != null ? summary.matched : (summary.received || 0)) +
          ' 条，新增保存 ' + (summary.saved || 0) + ' 条。A ' + ((summary.by_grade || {}).nm || 0) +
          ' / PSA10 ' + ((summary.by_grade || {}).psa10 || 0) +
          ' / PSA9 ' + ((summary.by_grade || {}).psa9 || 0) +
          '。数据性质：' + nature + '。',
          'ok'
        );
        state.priceType = isCardrush ? 'listing' : 'sold';
        state.market = 'JP';
        state.currency = 'JPY';
        document.getElementById('hPriceType').value = state.priceType;
        document.getElementById('hMarket').value = 'JP';
        document.getElementById('hCurrency').value = 'JPY';
        await load();
        return;
      }
      if (task.status === 'failed') {
        setCrawlMessage('采集失败：' + (task.error || '未知错误') + '。未生成虚假价格记录。', 'err');
        return;
      }
      setCrawlMessage('采集任务处理中… 状态：' + task.status + '（仅本次用户请求触发）');
    }
    setCrawlMessage('任务仍在处理中。可稍后刷新页面，并在采集历史中查看任务状态。');
  }

  document.getElementById('btnCrawl').addEventListener('click', async () => {
    if (crawlBusy) return;
    const productId = document.getElementById('crawlProductId').value.trim();
    if (!state.cardId) return toast('请先选择一张卡牌', 'err');
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(productId)) {
      return toast('请输入有效的 SNKRDUNK 商品 ID', 'err');
    }
    crawlBusy = true;
    const button = document.getElementById('btnCrawl');
    button.disabled = true;
    try {
      setCrawlMessage('正在创建采集任务…');
      const created = await API.requestCrawl({
        card_id: state.cardId,
        snkrdunk_product_id: productId
      });
      const taskId = created.task.id;
      setCrawlMessage('采集任务已提交，任务编号：' + taskId + '。正在等待结果…');
      await watchCrawlTask(taskId);
    } catch (e) {
      setCrawlMessage('无法启动采集：' + e.message, 'err');
    } finally {
      crawlBusy = false;
      button.disabled = false;
    }
  });

  document.getElementById('btnCrawlCardrush').addEventListener('click', async () => {
    if (crawlBusy || cardrushBusy) return;
    if (!state.cardId) return toast('请先选择一张卡牌', 'err');
    cardrushBusy = true;
    const button = document.getElementById('btnCrawlCardrush');
    button.disabled = true;
    try {
      setCrawlMessage('正在创建カードラッシュ挂牌价采集任务…');
      const created = await API.requestCrawl({ card_id: state.cardId, source: 'cardrush' });
      setCrawlMessage('采集任务已提交，任务编号：' + created.task.id + '。正在等待结果…');
      await watchCrawlTask(created.task.id);
    } catch (e) {
      setCrawlMessage('无法启动采集：' + e.message, 'err');
    } finally {
      cardrushBusy = false;
      button.disabled = false;
    }
  });

  /* ---------- 事件绑定 ---------- */
  document.getElementById('hCard').addEventListener('change', e => { state.cardId = e.target.value; load(); });
  document.getElementById('hCondition').addEventListener('change', e => { state.condition = e.target.value; load(); });
  document.getElementById('hPriceType').addEventListener('change', e => { state.priceType = e.target.value; load(); });
  document.getElementById('hMarket').addEventListener('change', e => { state.market = e.target.value; load(); });
  document.getElementById('hCurrency').addEventListener('change', e => { state.currency = e.target.value; load(); });
  document.getElementById('hRange').addEventListener('click', e => {
    const b = e.target.closest('.range-btn');
    if (!b) return;
    state.rangeDays = Number(b.dataset.days);
    updateRangeActive();
    load();
  });

  /* ---------- 启动 ---------- */
  (async function init() {
    renderNav('history');
    refreshCrawlStatus();
    try {
      const res = await API.getCards();
      cards = res.cards || [];
      initControls();
      // 支持 ?card_id= 深链（从卡牌详情页「查看历史价格」进入时自动选中）
      const urlCardId = new URLSearchParams(location.search).get('card_id');
      if (urlCardId && cards.some(c => c.id === urlCardId)) {
        state.cardId = urlCardId;
        document.getElementById('hCard').value = urlCardId;
      }
      await load();
    } catch (err) {
      document.getElementById('hStats').innerHTML = emptyState('加载失败', err.message);
    }
  })();
})();
