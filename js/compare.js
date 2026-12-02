// js/compare.js — 市场对比页（中日价格对比 / 价格曲线 / 汇率换算 / 价格分析）
//
// 核心原则：
// - 汇率必须手动录入（数值/日期/来源），未配置汇率时不做任何虚假换算。
// - 曲线只读取真实记录；不同价格类型/市场/卡况严格分开，绝不混算。
// - Card Rush 挂牌价与集换社参考价属于不同曲线，绝不合并成同一条平均价。
(function () {
  const { escapeHtml, renderNav, emptyState, toast, fmtDate, marketBadge } = UI;

  const RANGES = [7, 30, 90, 180, 365];
  const RANGE_LABEL = { 7: '7天', 30: '30天', 90: '90天', 180: '180天', 365: '1年' };

  // 六种曲线类型；compare 为「中日市场对比」叠合（日本挂牌 vs 中国参考）
  const CURVES = [
    { key: 'jp_listing',   label: '日本挂牌价',   market: 'JP', price_type: 'listing',         color: '#201D1A' },
    { key: 'jp_sold',      label: '日本成交价',   market: 'JP', price_type: 'sold',            color: '#201D1A' },
    { key: 'cn_reference', label: '中国参考价',   market: 'CN', price_type: 'market_reference', color: '#E8F52B' },
    { key: 'cn_listing',   label: '中国挂牌价',   market: 'CN', price_type: 'listing',         color: '#E8F52B' },
    { key: 'cn_sold',      label: '中国成交价',   market: 'CN', price_type: 'sold',            color: '#E8F52B' },
    { key: 'compare',      label: '中日市场对比', market: null, price_type: null },
    { key: 'diff',         label: '中日价差',     market: null, price_type: null },
  ];

  let cards = [];
  let rates = [];
  let records = [];
  const state = { cardId: '', condition: 'nm', display: 'CNY', curve: 'compare', rangeDays: 90 };

  function optionsHTML(enumName, selected) {
    const opts = OPCG.ENUMS[enumName] || [];
    const list = Array.isArray(opts) && opts.length && typeof opts[0] === 'object'
      ? opts : opts.map(v => ({ value: v, label: v }));
    return list.map(o => '<option value="' + o.value + '"' + (o.value === selected ? ' selected' : '') + '>' + (o.label || o.value) + '</option>').join('');
  }

  function fmtMoney(n, currency) {
    if (n == null || !Number.isFinite(n)) return '—';
    return Number(n).toLocaleString('ja-JP', { maximumFractionDigits: 0 }) + ' ' + (currency || '');
  }
  function fmtDelta(n, pct) {
    if (n == null) return '—';
    const sign = n > 0 ? '+' : '';
    const cls = n > 0 ? 'up' : (n < 0 ? 'down' : '');
    const p = (pct != null && Number.isFinite(pct)) ? '（' + (pct > 0 ? '+' : '') + pct.toFixed(1) + '%）' : '';
    return '<span class="diff ' + cls + '">' + sign + Number(n).toLocaleString('ja-JP', { maximumFractionDigits: 0 }) + ' ' + state.display + p + '</span>';
  }

  /* ---------- 汇率 ---------- */
  function currentRate() { return rates.length ? rates[0] : null; }
  function hasRate() { return !!currentRate(); }

  // rate 语义：1 CNY = rate JPY（见 data/exchange_rates.json 的 pair 字段）
  function convert(amount, from, to) {
    if (amount == null) return null;
    if (from === to) return amount;
    const r = currentRate();
    if (!r) return null;
    if (from === 'JPY' && to === 'CNY') return amount / r.rate;
    if (from === 'CNY' && to === 'JPY') return amount * r.rate;
    return null;
  }

  function renderRate() {
    const box = document.getElementById('rateCurrent');
    const r = currentRate();
    if (!r) {
      box.innerHTML = '<div class="rate-empty"><b>未配置汇率</b><span>请录入汇率后才能进行中日价格换算与价差计算；未配置时不做虚假换算。</span></div>';
    } else {
      box.innerHTML = '<div class="rate-item"><b>1 人民币 = ' + Number(r.rate).toLocaleString('ja-JP', { maximumFractionDigits: 4 }) + ' 日元</b>' +
        '<span class="rate-meta">' + escapeHtml(r.date) + (r.source ? ' · 来源：' + escapeHtml(r.source) : '') + '</span></div>';
    }
    document.getElementById('rateDate').value = today();
  }

  function today() {
    const d = new Date();
    const p = x => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* ---------- 控制区 ---------- */
  function initControls() {
    const cardSel = document.getElementById('cpCard');
    cardSel.innerHTML = '<option value="">请选择卡牌…</option>' +
      cards.map(c => '<option value="' + c.id + '">' + escapeHtml(OPCG.cardSummary(c)) + '</option>').join('');
    if (cards.length && !state.cardId) state.cardId = cards[0].id;
    cardSel.value = state.cardId;

    document.getElementById('cpCondition').innerHTML = optionsHTML('condition', state.condition);

    document.getElementById('cpCurrency').innerHTML =
      ['CNY', 'JPY'].map(c => '<button class="chip cur-btn' + (state.display === c ? ' active' : '') + '" data-cur="' + c + '">' + c + '</button>').join('');

    document.getElementById('cpRange').innerHTML = RANGES.map(d =>
      '<button class="range-btn" data-days="' + d + '">' + RANGE_LABEL[d] + '</button>').join('');
    updateRangeActive();

    document.getElementById('cpCurve').innerHTML = CURVES.map(c =>
      '<button class="chip curve-btn' + (state.curve === c.key ? ' active' : '') + '" data-curve="' + c.key + '">' + c.label + '</button>').join('');
  }

  function updateRangeActive() {
    document.querySelectorAll('#cpRange .range-btn').forEach(r => {
      r.classList.toggle('active', Number(r.dataset.days) === state.rangeDays);
    });
  }

  /* ---------- 数据筛选 ---------- */
  function inRange(r) {
    const t = new Date(r.recorded_at).getTime();
    return t >= Date.now() - state.rangeDays * 86400000;
  }

  function latestByType(market, priceType) {
    const list = records.filter(r => r.market === market && r.price_type === priceType)
      .sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at));
    return list[0] || null;
  }

  function seriesFor(def) {
    const list = records.filter(r => r.market === def.market && r.price_type === def.price_type && inRange(r))
      .sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));
    let needsRate = false;
    const points = [];
    for (const r of list) {
      const v = convert(Number(r.price), r.currency, state.display);
      if (v == null) { needsRate = true; continue; }
      points.push({ t: new Date(r.recorded_at).getTime(), v });
    }
    return { label: def.label, points, needsRate, color: def.color, outline: def.color === '#E8F52B' };
  }

  function computeStats(points) {
    if (!points.length) return null;
    const vs = points.map(p => p.v);
    const latest = vs[vs.length - 1];
    const prev = vs.length > 1 ? vs[vs.length - 2] : null;
    const change = prev != null ? latest - prev : null;
    const pct = (prev != null && prev !== 0) ? (change / prev) * 100 : null;
    const high = Math.max.apply(null, vs);
    const low = Math.min.apply(null, vs);
    const avg = vs.reduce((a, b) => a + b, 0) / vs.length;
    return { latest, prev, change, pct, high, low, avg, count: vs.length };
  }

  /* ---------- 中日价差曲线（中国参考价 − 日本挂牌价，随时间的价差） ---------- */
  function diffSeries() {
    const jp = records.filter(r => r.market === 'JP' && r.price_type === 'listing' && inRange(r))
      .sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));
    const cn = records.filter(r => r.market === 'CN' && r.price_type === 'market_reference' && inRange(r))
      .sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));

    let needsRate = false;
    const toPts = list => {
      const out = [];
      for (const r of list) {
        const v = convert(Number(r.price), r.currency, state.display);
        if (v == null) { needsRate = true; continue; }
        out.push({ t: new Date(r.recorded_at).getTime(), v });
      }
      return out;
    };
    const jpPts = toPts(jp);
    const cnPts = toPts(cn);

    // 时间轴按「最后一次已知价」前向填充：某一时刻两侧都有过报价才算价差，绝不猜测缺失一侧。
    const times = Array.from(new Set([...jpPts.map(p => p.t), ...cnPts.map(p => p.t)])).sort((a, b) => a - b);
    const points = [];
    let i = 0, j = 0, jpV = null, cnV = null;
    for (const t of times) {
      while (i < jpPts.length && jpPts[i].t <= t) { jpV = jpPts[i].v; i++; }
      while (j < cnPts.length && cnPts[j].t <= t) { cnV = cnPts[j].v; j++; }
      if (jpV == null || cnV == null) continue;
      points.push({ t, v: cnV - jpV });
    }
    return { label: '中日价差（中国 − 日本）', points, needsRate, color: '#201D1A', outline: false, dash: true, zeroLine: true };
  }

  // 当前选中曲线对应的（一条或多条）序列；compare 叠合两条，diff 为价差曲线
  function seriesList() {
    if (state.curve === 'compare') return [seriesFor(CURVES[0]), seriesFor(CURVES[2])];
    if (state.curve === 'diff') return [diffSeries()];
    return [seriesFor(CURVES.find(c => c.key === state.curve))];
  }

  /* ---------- 中日价格差（headline） ---------- */
  function renderDiff() {
    const box = document.getElementById('cpDiff');
    if (!state.cardId) { box.innerHTML = ''; return; }

    const jp = latestByType('JP', 'listing');           // 日本挂牌价（JPY）
    const cn = latestByType('CN', 'market_reference');  // 中国参考价（CNY）

    const needRate = hasRate() ? false : ((jp && jp.currency !== state.display) || (cn && cn.currency !== state.display));

    const jpV = jp ? convert(Number(jp.price), jp.currency, state.display) : null;
    const cnV = cn ? convert(Number(cn.price), cn.currency, state.display) : null;
    const diff = (jpV != null && cnV != null) ? cnV - jpV : null;
    const pct = (diff != null && jpV) ? (diff / jpV) * 100 : null;

    // 价差趋势：区间起点 → 当前 的价差变化（正=价差扩大/中国相对更贵，负=收窄）
    const dPts = diffSeries().points;
    const trend = dPts.length >= 2 ? dPts[dPts.length - 1].v - dPts[0].v : null;
    const trendPct = (trend != null && dPts[0].v !== 0) ? (trend / Math.abs(dPts[0].v)) * 100 : null;

    const cell = (title, valueHtml, hint) =>
      '<div class="stat"><div class="label">' + title + '</div><div class="value">' + valueHtml + '</div><div class="hint">' + hint + '</div></div>';

    const jpHint = jp ? (jp.currency !== state.display ? (needRate ? '未换算（原币种）' : '≈ ' + fmtMoney(jpV, state.display)) : fmtDate(jp.recorded_at)) : '暂无日本挂牌价';
    const cnHint = cn ? (cn.currency !== state.display ? (needRate ? '未换算（原币种）' : '≈ ' + fmtMoney(cnV, state.display)) : fmtDate(cn.recorded_at)) : '暂无中国参考价';

    const trendCls = trend > 0 ? 'up' : (trend < 0 ? 'down' : '');
    const trendArrow = trend > 0 ? '↑' : (trend < 0 ? '↓' : '→');
    const trendValue = trend == null ? '—' :
      '<span class="diff ' + trendCls + '">' + trendArrow + ' ' + Number(Math.abs(trend)).toLocaleString('ja-JP', { maximumFractionDigits: 0 }) + '</span>';
    let trendHint;
    if (trend == null) trendHint = needRate ? '需先配置汇率' : '暂无足够价差数据';
    else {
      const dir = trend > 0 ? '价差扩大' : (trend < 0 ? '价差收窄' : '价差持平');
      trendHint = '区间内' + dir + (trendPct != null ? '（' + (trendPct > 0 ? '+' : '') + trendPct.toFixed(1) + '%）' : '');
    }

    box.innerHTML =
      cell('日本最新挂牌价', jp ? fmtMoney(jp.price, jp.currency) : '—', jpHint) +
      cell('中国最新参考价', cn ? fmtMoney(cn.price, cn.currency) : '—', cnHint) +
      cell('中日价格差', diff != null ? fmtDelta(diff, pct) : '—', needRate ? '需先配置汇率' : '价差 = 中国 − 日本') +
      cell('价格差百分比', diff != null && jpV ? (pct > 0 ? '+' : '') + pct.toFixed(1) + '%' : '—', needRate ? '需先配置汇率' : '以日本价为基准') +
      cell('价差趋势', trendValue, trendHint);
  }

  /* ---------- 价格分析（最新/前次/变化/涨跌%/最高/最低/平均） ---------- */
  function renderAnalysis() {
    const box = document.getElementById('cpAnalysis');
    if (!state.cardId) { box.innerHTML = emptyState('请先选择卡牌', ''); return; }

    const list = seriesList();
    const needRate = list.some(s => s.needsRate);
    const rows = list.map(s => ({ label: s.label, st: computeStats(s.points) })).filter(x => x.st);

    if (!rows.length) {
      let msg;
      if (needRate) msg = emptyState('需要汇率', '当前显示币种为 ' + state.display + '，跨币种数据未配置汇率，无法进行价格分析');
      else if (state.curve === 'diff') msg = emptyState('暂无价差数据', '需要同时有日本挂牌价与中国参考价记录，才能进行价差分析');
      else msg = emptyState('暂无价格记录', '该曲线类型下没有真实数据');
      box.innerHTML = msg;
      return;
    }

    const cell = v => '<td class="num">' + (v == null ? '—' : fmtMoney(v, state.display)) + '</td>';
    const body = rows.map(x => {
      const st = x.st;
      return '<tr><td>' + escapeHtml(x.label) + '</td>' +
        cell(st.latest) +
        cell(st.prev) +
        '<td class="num">' + (st.change == null ? '—' : fmtDelta(st.change, st.pct)) + '</td>' +
        cell(st.high) + cell(st.low) + cell(Math.round(st.avg)) + '</tr>';
    }).join('');

    box.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr><th>曲线</th><th>最新价格</th><th>前一次价格</th><th>变化</th><th>期间最高</th><th>期间最低</th><th>期间平均</th></tr></thead>' +
      '<tbody>' + body + '</tbody></table></div>' +
      (needRate ? '<div class="hint" style="margin-top:10px;">⚠ 未配置汇率，跨币种曲线未纳入换算。</div>' : '');
  }

  /* ---------- 价格曲线 ---------- */
  function drawChart(seriesList) {
    const W = 820, H = 300, padL = 8, padR = 10, padT = 28, padB = 26;
    const now = Date.now();
    const from = now - state.rangeDays * 86400000;

    const hasZero = seriesList.some(s => s.zeroLine);
    const allV = seriesList.flatMap(s => s.points.map(p => p.v));
    let lo = Math.min.apply(null, allV);
    let hi = Math.max.apply(null, allV);
    if (hasZero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
    if (hi === lo) { lo = lo * 0.9; hi = hi * 1.1 || 1; }
    else { const pad = (hi - lo) * 0.1; lo -= pad; hi += pad; }

    const x = t => padL + (W - padL - padR) * Math.min(1, Math.max(0, (t - from) / (now - from)));
    const y = v => padT + (H - padT - padB) * (1 - (v - lo) / (hi - lo));

    let grid = '';
    [0, 0.5, 1].forEach(t => {
      const gy = padT + (H - padT - padB) * t;
      grid += '<line x1="' + padL + '" y1="' + gy + '" x2="' + (W - padR) + '" y2="' + gy +
        '" stroke="#201D1A" stroke-opacity="0.12" stroke-width="1.5" stroke-dasharray="4 6"/>';
    });

    let paths = '', dots = '', legend = '', zero = '', hover = '';
    if (hasZero) {
      const zy = y(0);
      zero = '<line x1="' + padL + '" y1="' + zy.toFixed(2) + '" x2="' + (W - padR) + '" y2="' + zy.toFixed(2) +
        '" stroke="#201D1A" stroke-opacity="0.35" stroke-width="1.5" stroke-dasharray="5 5"/>';
    }
    seriesList.forEach(s => {
      if (!s.points.length) return;
      const pts = s.points.map(p => ({ x: x(p.t), y: y(p.v) }));
      const line = pts.map((p, i) => (i ? ' L ' : 'M ') + p.x.toFixed(2) + ' ' + p.y.toFixed(2)).join('');
      if (s.outline) {
        paths += '<path d="' + line + '" fill="none" stroke="#201D1A" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>';
      }
      const dash = s.dash ? ' stroke-dasharray="7 6"' : '';
      paths += '<path d="' + line + '" fill="none" stroke="' + s.color + '" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"' + dash + '/>';
      const last = pts[pts.length - 1];
      dots += '<circle cx="' + last.x.toFixed(2) + '" cy="' + last.y.toFixed(2) + '" r="6" fill="' + s.color + '" stroke="#201D1A" stroke-width="2"/>';
      legend += '<span class="legend-item"><i style="background:' + s.color + '"></i>' + escapeHtml(s.label) + '</span>';
      // 透明大圆作为悬停目标（fill=transparent 可命中，fill=none 不可命中）
      s.points.forEach(p => {
        hover += '<circle class="hover-dot" cx="' + x(p.t).toFixed(2) + '" cy="' + y(p.v).toFixed(2) + '" r="9" fill="transparent" data-v="' + p.v + '" data-t="' + p.t + '" data-label="' + escapeHtml(s.label) + '"/>';
      });
    });

    return '<div class="legend">' + legend + '</div>' +
      '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="价格曲线">' +
        grid + zero + paths + dots + hover +
        '<text x="' + padL + '" y="' + (padT - 10) + '" font-size="12" font-weight="800" fill="#201D1A" font-family="Archivo,sans-serif">' + fmtMoney(Math.round(hi), state.display) + '</text>' +
        '<text x="' + padL + '" y="' + (H - 8) + '" font-size="12" font-weight="800" fill="#7A7268" font-family="Archivo,sans-serif">' + fmtMoney(Math.round(lo), state.display) + '</text>' +
      '</svg>' +
      '<div class="chart-tip" id="chartTip"></div>';
  }

  function renderChart() {
    const box = document.getElementById('cpChart');
    if (!state.cardId) { box.innerHTML = emptyState('请先选择卡牌', ''); return; }

    const list = seriesList();
    const needRate = list.some(s => s.needsRate);
    const visible = list.filter(s => s.points.length);

    if (!visible.length) {
      let msg;
      if (needRate) msg = emptyState('需要汇率', '当前显示币种为 ' + state.display + '，跨币种数据未配置汇率，无法绘制曲线');
      else if (state.curve === 'diff') msg = emptyState('暂无价差数据', '需要同时有日本挂牌价与中国参考价记录（同一时间范围内），才能绘制中日价差曲线');
      else msg = emptyState('暂无价格记录', '该曲线类型下没有真实数据，曲线不会用模拟价格填充');
      box.innerHTML = msg;
      return;
    }

    const note = needRate ? '<div class="hint" style="margin-bottom:10px;">⚠ 未配置汇率，跨币种曲线未纳入显示。</div>' : '';
    const diffNote = state.curve === 'diff' ? '<div class="hint" style="margin-bottom:10px;">价差 = 中国参考价 − 日本挂牌价（按当前汇率换算，虚线为 0 基准，正值=中国更贵）。</div>' : '';
    box.innerHTML = note + diffNote + drawChart(visible);
  }

  /* ---------- 最近挂牌/成交/参考价 ---------- */
  function renderRecent() {
    const box = document.getElementById('cpRecent');
    if (!state.cardId) { box.innerHTML = emptyState('请先选择卡牌', ''); return; }

    const cell = (m, pt) => {
      const r = latestByType(m, pt);
      if (!r) return '<span class="hint">—</span>';
      let s = '<b>' + fmtMoney(r.price, r.currency) + '</b>';
      const conv = convert(Number(r.price), r.currency, state.display);
      if (conv != null && r.currency !== state.display) s += '<span class="hint"> ≈ ' + fmtMoney(conv, state.display) + '</span>';
      s += '<span class="hint">' + fmtDate(r.recorded_at) + '</span>';
      return s;
    };

    box.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr><th>市场</th><th>最近挂牌价</th><th>最近成交价</th><th>最近参考价</th></tr></thead>' +
      '<tbody>' +
      [['JP', '日本市场'], ['CN', '中国市场']].map(([m, label]) =>
        '<tr><td>' + marketBadge(m) + ' ' + label + '</td>' +
        '<td>' + cell(m, 'listing') + '</td>' +
        '<td>' + cell(m, 'sold') + '</td>' +
        '<td>' + cell(m, 'market_reference') + '</td></tr>').join('') +
      '</tbody></table></div>';
  }

  /* ---------- 加载 ---------- */
  async function load() {
    if (!state.cardId) {
      renderDiff(); renderAnalysis(); renderChart(); renderRecent();
      return;
    }
    try {
      const res = await API.getPriceRecords({ card_id: state.cardId, condition: state.condition });
      records = res.records || [];
    } catch (e) {
      toast(e.message, 'err');
      records = [];
    }
    renderDiff();
    renderAnalysis();
    renderChart();
    renderRecent();
  }

  async function loadRates() {
    try {
      const res = await API.getExchangeRates();
      rates = res.rates || [];
    } catch (e) {
      toast(e.message, 'err');
      rates = [];
    }
    renderRate();
  }

  /* ---------- 事件绑定 ---------- */
  document.getElementById('cpCard').addEventListener('change', e => { state.cardId = e.target.value; load(); });
  document.getElementById('cpCondition').addEventListener('change', e => { state.condition = e.target.value; load(); });

  document.getElementById('cpCurrency').addEventListener('click', e => {
    const b = e.target.closest('.cur-btn');
    if (!b) return;
    state.display = b.dataset.cur;
    initControls();
    load();
  });

  document.getElementById('cpRange').addEventListener('click', e => {
    const b = e.target.closest('.range-btn');
    if (!b) return;
    state.rangeDays = Number(b.dataset.days);
    updateRangeActive();
    load();
  });

  document.getElementById('cpCurve').addEventListener('click', e => {
    const b = e.target.closest('.curve-btn');
    if (!b) return;
    state.curve = b.dataset.curve;
    initControls();
    load();
  });

  document.getElementById('rateSave').addEventListener('click', async () => {
    const rate = document.getElementById('rateValue').value;
    const date = document.getElementById('rateDate').value;
    const source = document.getElementById('rateSource').value.trim();
    if (!rate || Number(rate) <= 0) return toast('请填写正确的汇率（大于 0）', 'err');
    if (!date) return toast('请选择汇率日期', 'err');
    const btn = document.getElementById('rateSave');
    btn.disabled = true;
    try {
      await API.createExchangeRate({ rate: Number(rate), date, source });
      toast('汇率已保存');
      document.getElementById('rateValue').value = '';
      document.getElementById('rateSource').value = '';
      await loadRates();
      load();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------- 曲线悬停数值提示 ---------- */
  function showTip(el) {
    const tip = document.getElementById('chartTip');
    if (!tip) return;
    tip.innerHTML =
      '<div class="chart-tip-label">' + escapeHtml(el.dataset.label || '') + '</div>' +
      '<div class="chart-tip-val">' + fmtMoney(Number(el.dataset.v), state.display) + '</div>' +
      '<div class="chart-tip-date">' + fmtDate(Number(el.dataset.t)) + '</div>';
    const box = document.getElementById('cpChart');
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    tip.style.left = (er.left - br.left + er.width / 2) + 'px';
    tip.style.top = (er.top - br.top - 8) + 'px';
    tip.classList.add('show');
  }
  function hideTip() {
    const tip = document.getElementById('chartTip');
    if (tip) tip.classList.remove('show');
  }
  document.getElementById('cpChart').addEventListener('mousemove', e => {
    const d = e.target.closest('.hover-dot');
    if (d) showTip(d); else hideTip();
  });
  document.getElementById('cpChart').addEventListener('mouseleave', hideTip);

  /* ---------- 启动 ---------- */
  (async function init() {
    renderNav('compare');
    try {
      const res = await API.getCards();
      cards = res.cards || [];
    } catch (err) {
      cards = [];
      document.getElementById('cpDiff').innerHTML = emptyState('加载失败', err.message);
    }
    initControls();
    await loadRates();
    await load();
  })();
})();
