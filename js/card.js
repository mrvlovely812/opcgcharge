// js/card.js — 卡牌详情页：手动获取价格（全卡牌 + A/PSA9/PSA10）
(function () {
  const { escapeHtml, renderNav, emptyState, toast, yen, fmtDate, variantBadge, rarityBadge, priceTypeBadge } = UI;

  const cardId = new URLSearchParams(location.search).get('id') || '';
  let card = null;
  let listings = [];
  let soldGroups = [];
  let soldRecords = [];
  let showAll = false;
  let fetching = false;
  let lastCrawlAt = '';

  // 卡况不再固定 nm：跟随「获取价格」区块的卡况下拉，支持 A / PSA 9 / PSA 10。
  function currentCondition() {
    const sel = document.getElementById('fCondition');
    return sel && sel.value ? sel.value : 'nm';
  }

  /* ---------- 状态机：按钮 + 提示 ---------- */
  function setStatus(message, kind) {
    const el = document.getElementById('fetchStatus');
    el.textContent = message;
    el.style.color = kind === 'err' ? 'var(--down)' : kind === 'ok' ? 'var(--up)' : 'var(--muted)';
  }

  function setFetchState(state) {
    const btn = document.getElementById('btnFetch');
    const map = {
      idle:   { text: '获取价格',      disabled: false },
      busy:   { text: '正在获取…',     disabled: true  },
      ok:     { text: '获取完成',      disabled: false },
      empty:  { text: '暂无可用挂牌',  disabled: false },
      fail:   { text: '获取失败，可重试', disabled: false },
    };
    const s = map[state] || map.idle;
    btn.textContent = s.text;
    btn.disabled = s.disabled || !isFetchable();
  }

  function isFetchable() {
    return !!card; // 全卡牌（普通/平行/特殊）均可获取价格
  }

  function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

  /* ---------- 采集结果轮询 ---------- */
  async function watchTask(taskId) {
    for (let i = 0; i < 40; i++) {
      await wait(1000);
      const res = await API.getCrawlTask(taskId);
      const task = res.task;
      if (task.status === 'success') {
        const kind = OPCG.classifyFetchCompletion(task.summary);
        if (kind === 'incomplete') {
          setStatus('采集不完整，已中止且未写入任何数据。', 'err');
          setFetchState('fail');
          return;
        }
        if (kind === 'unknown') {
          setStatus('采集结果待确认：任务成功但完整性状态未知，请稍后刷新页面查看。', 'err');
          setFetchState('fail');
          return;
        }
        const summary = task.summary || {};
        await loadListings();
        const avail = listings.filter(l => l.status === 'available' && l.card_condition === currentCondition());
        if (avail.length === 0) {
          setStatus('获取完成：本次未发现可用挂牌（来源：カードラッシュ，税込，非成交价）。', 'ok');
          setFetchState('empty');
        } else {
          setStatus('获取完成：匹配 ' + (summary.matched != null ? summary.matched : 0) +
            ' 条，新增保存 ' + (summary.saved || 0) + ' 条挂牌快照。来源：カードラッシュ（税込，非成交价）。', 'ok');
          setFetchState('ok');
        }
        return;
      }
      if (task.status === 'failed') {
        setStatus('获取失败：' + (task.error || '未知错误') + '。未修改任何挂牌。', 'err');
        setFetchState('fail');
        return;
      }
      setStatus('正在获取… 状态：' + task.status + '（仅本次用户请求触发）');
    }
    setStatus('任务仍在处理中，可稍后刷新页面查看。');
    setFetchState('fail');
  }

  /* ---------- 渲染 ---------- */
  function renderHead() {
    if (!card) {
      document.getElementById('head').innerHTML = emptyState('卡牌不存在', '未找到 id=' + escapeHtml(cardId) + ' 的卡牌，请返回卡牌数据库选择');
      document.getElementById('btnFetch').disabled = true;
      return;
    }
    const img = card.image
      ? '<img src="/api/img?u=' + encodeURIComponent(card.image) + '" alt="' + escapeHtml(card.name) + '">'
      : UI.cardIcon(72, 58);
    document.getElementById('head').innerHTML =
      '<div class="head-card">' +
        '<div class="img">' + img + '</div>' +
        '<div class="meta">' +
          '<div class="num">' + escapeHtml(card.number) + ' · ' + escapeHtml(card.set || '—') + '</div>' +
          '<h1>' + escapeHtml(card.name) + '</h1>' +
          '<div class="tags">' + variantBadge(card.variant) +
            (card.rarity ? rarityBadge(card.rarity) : '') +
            '<span class="badge dim">' + escapeHtml(OPCG.label('language', card.language)) + '</span>' +
          '</div>' +
        '</div>' +
      '</div>';
  }

  function renderStats() {
    const box = document.getElementById('fStats');
    const avail = listings.filter(l => l.status === 'available' && l.card_condition === currentCondition());
    const prices = avail.map(l => Number(l.price)).filter(Number.isFinite);
    const lowest = prices.length ? Math.min.apply(null, prices) : null;
    const lastCrawl = card ? lastCrawlTime() : '';
    const cell = (label, value, hint) =>
      '<div class="stat"><div class="label">' + label + '</div><div class="value">' + value + '</div>' +
      (hint ? '<div class="hint">' + hint + '</div>' : '') + '</div>';
    box.innerHTML =
      cell('当前最低挂牌价', lowest == null ? '—' : yen(lowest, 'JPY'), 'カードラッシュ 税込') +
      cell('当前挂牌数量', String(avail.length), '在售商品数') +
      cell('最近采集时间', lastCrawl ? fmtDate(lastCrawl) : '—', 'カードラッシュ 来源') +
      cell('卡况', OPCG.label('condition', currentCondition()), '当前所选卡况');
  }

  function lastCrawlTime() {
    // 由最后一次成功完成的 CARDRUSH 任务时间决定；无任务则回退到挂牌 last_seen_at。
    if (lastCrawlAt) return lastCrawlAt;
    const times = listings.filter(l => l.last_seen_at).map(l => l.last_seen_at).sort();
    return times.length ? times[times.length - 1] : '';
  }

  function renderListings() {
    const box = document.getElementById('fListings');
    const avail = listings.filter(l => l.status === 'available' && l.card_condition === currentCondition())
      .sort((a, b) => a.price - b.price);
    if (!avail.length) {
      box.innerHTML = emptyState('暂无可用挂牌', '点击「获取价格」采集カードラッシュ当前在售挂牌价');
      return;
    }
    const shown = showAll ? avail : avail.slice(0, 5);
    const rows = shown.map(l =>
      '<tr>' +
        '<td class="num"><b>' + yen(l.price, l.currency || 'JPY') + '</b></td>' +
        '<td>' + escapeHtml(l.name) + '</td>' +
        '<td class="num">' + fmtDate(l.last_seen_at) + '</td>' +
        '<td>' + (l.source_url ? '<a href="' + escapeHtml(l.source_url) + '" target="_blank" rel="noopener noreferrer" class="chip">来源</a>' : '—') + '</td>' +
      '</tr>'
    ).join('');
    const toggle = avail.length > 5
      ? '<div style="margin-top:10px;"><button class="btn" id="btnToggleAll" type="button">' +
        (showAll ? '收起' : '查看全部 ' + avail.length + ' 个挂牌') + '</button></div>'
      : '';
    box.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr><th>价格</th><th>商品</th><th>最近见到</th><th>来源</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>' + toggle;
    const t = document.getElementById('btnToggleAll');
    if (t) t.addEventListener('click', () => { showAll = !showAll; renderListings(); });
  }

  /* ---------- 成交价格（P4）：三列统计 + 最近 ≤5 笔列表 ---------- */
  function pickGroup(condition) {
    const groups = (soldGroups || []).filter(g => g.card_condition === condition);
    if (!groups.length) return null;
    const jpy = groups.find(g => g.currency === 'JPY');
    return jpy || groups.slice().sort((a, b) => (b.total_count || 0) - (a.total_count || 0))[0];
  }

  function renderSoldStats() {
    const box = document.getElementById('fSoldStats');
    const conditions = ['nm', 'psa9', 'psa10'];
    box.innerHTML = conditions.map(cond => {
      const g = pickGroup(cond);
      const label = OPCG.label('condition', cond);
      if (!g || !g.total_count) {
        return '<div class="stat"><div class="label">' + label + '</div>' +
          '<div class="value">—</div><div class="hint">暂无正式成交</div></div>';
      }
      return '<div class="stat">' +
        '<div class="label">' + label + ' · ' + escapeHtml(g.currency) + '</div>' +
        '<div class="value">' + yen(g.latest_price, g.currency) + '</div>' +
        '<div class="hint">均价 ' + yen(g.average_price, g.currency) +
          ' · 中位数 ' + yen(g.median_price, g.currency) + '</div>' +
        '<div class="hint">样本 ' + g.sample_count + ' / 共 ' + g.total_count + ' 笔</div>' +
        '</div>';
    }).join('');
  }

  function renderSoldList() {
    const box = document.getElementById('fSoldList');
    const list = soldRecords || [];
    if (!list.length) {
      box.innerHTML = emptyState('暂无成交记录', '接入获准使用的成交历史数据源后，将在此展示最近最多 5 笔');
      return;
    }
    const rows = list.map(r =>
      '<tr>' +
        '<td class="num">' + fmtDate(r.sold_at) + '</td>' +
        '<td class="num"><b>' + yen(r.price, r.currency) + '</b></td>' +
        '<td>' + escapeHtml(OPCG.label('condition', r.card_condition)) + '</td>' +
        '<td>' + priceTypeBadge(r) +
          (r.platform_reported ? ' <span class="badge need-review">平台报告</span>' : '') +
        '</td>' +
        '<td>' + escapeHtml(r.source_name) +
          (r.source_url ? ' <a href="' + escapeHtml(r.source_url) + '" target="_blank" rel="noopener noreferrer" class="chip">来源</a>' : '') +
        '</td>' +
      '</tr>'
    ).join('');
    box.innerHTML = '<div class="table-wrap"><table class="data">' +
      '<thead><tr><th>成交时间</th><th>价格</th><th>卡况</th><th>类型</th><th>来源</th></tr></thead>' +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  async function loadSold() {
    if (!card) { soldGroups = []; soldRecords = []; renderSoldStats(); renderSoldList(); return; }
    try {
      const [statsRes, listRes] = await Promise.all([
        API.getSoldStats({ card_id: cardId }),
        API.getSoldRecords({ card_id: cardId }),
      ]);
      soldGroups = (statsRes && statsRes.groups) || [];
      soldRecords = (listRes && listRes.records) || [];
    } catch (e) {
      soldGroups = [];
      soldRecords = [];
    }
    renderSoldStats();
    renderSoldList();
  }

  /* ---------- 加载 ---------- */
  async function loadCard() {
    const res = await API.getCards();
    card = (res.cards || []).find(c => c.id === cardId) || null;
    renderHead();
    setFetchState('idle');
    document.getElementById('linkHistory').setAttribute('href', 'history.html?card_id=' + encodeURIComponent(cardId));
  }

  async function loadListings() {
    const [listRes, histRes] = await Promise.all([
      API.getListings({ card_id: cardId, condition: currentCondition() }),
      API.getCrawlHistory({ card_id: cardId }),
    ]);
    listings = listRes.listings || [];
    const tasks = histRes.tasks || [];
    const done = tasks.find(t => t.source === 'CARDRUSH' && t.status === 'success');
    lastCrawlAt = done ? done.completed_at : '';
    renderStats();
    renderListings();
  }

  /* ---------- 事件 ---------- */
  document.getElementById('btnFetch').addEventListener('click', async () => {
    if (fetching) return;
    if (!card) return toast('请先选择卡牌', 'err');
    fetching = true;
    setFetchState('busy');
    setStatus('正在创建采集任务…');
    try {
      const created = await API.fetchPrice({ card_id: cardId, condition: currentCondition() });
      const task = created.task;
      setStatus('采集任务已提交（' + task.id + '），正在等待结果…');
      // 复用已有任务时可能已完成，先判断一次再轮询；否则等待终态。
      if (task.status === 'success') {
        await loadListings();
        const avail = listings.filter(l => l.status === 'available' && l.card_condition === currentCondition());
        setStatus('获取完成（复用已有任务）。', 'ok');
        setFetchState(avail.length ? 'ok' : 'empty');
      } else if (task.status === 'failed') {
        setStatus('获取失败：' + (task.error || '未知错误') + '。', 'err');
        setFetchState('fail');
      } else {
        await watchTask(task.id);
      }
    } catch (e) {
      setStatus('无法启动获取：' + e.message, 'err');
      setFetchState('fail');
    } finally {
      fetching = false;
    }
  });

  // 卡况下拉切换：重新加载该卡况下的挂牌，并复位按钮状态。
  document.getElementById('fCondition').addEventListener('change', async () => {
    await loadListings();
    setFetchState('idle');
  });

  /* ---------- 启动 ---------- */
  (async function init() {
    renderNav('cards');
    try {
      await loadCard();
      await loadListings();
      await loadSold();
    } catch (e) {
      document.getElementById('head').innerHTML = emptyState('加载失败', e.message);
      setStatus('加载失败：' + e.message, 'err');
    }
  })();
})();
