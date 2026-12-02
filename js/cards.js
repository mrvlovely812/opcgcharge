// js/cards.js — 卡牌数据库页逻辑
(function () {
  const { escapeHtml, renderNav, cardIcon, emptyState, toast, variantBadge, rarityBadge } = UI;

  let allCards = [];
  const filters = { search: '', set: '', rarity: '', variant: '', language: '' };

  /* ---------- 初始化下拉 ---------- */
  function fillSelect(id, list, placeholder) {
    const el = document.getElementById(id);
    const values = Array.isArray(list) && list.length && typeof list[0] === 'object'
      ? list : list.map(v => ({ value: v, label: v }));
    el.innerHTML = '<option value="">' + placeholder + '</option>' +
      values.map(o => '<option value="' + o.value + '">' + (o.label || o.value) + '</option>').join('');
  }

  function initFilters() {
    fillSelect('cLanguage', OPCG.ENUMS.language, '语言');
    fillSelect('cRarity', OPCG.ENUMS.rarity, '稀有度');
    fillSelect('cVariant', OPCG.ENUMS.variant, '版本类型');

    fillSelect('fLanguage', OPCG.ENUMS.language, '全部语言');
    fillSelect('fRarity', OPCG.ENUMS.rarity, '全部稀有度');
    fillSelect('fVariant', OPCG.ENUMS.variant, '全部版本');
  }

  function rebuildSetFilter() {
    const sets = [...new Set(allCards.map(c => c.set).filter(Boolean))].sort();
    const el = document.getElementById('fSet');
    el.innerHTML = '<option value="">全部系列</option>' +
      sets.map(s => '<option value="' + escapeHtml(s) + '">' + escapeHtml(s) + '</option>').join('');
    el.value = filters.set;
  }

  /* ---------- 渲染卡牌网格 ---------- */
  function matches(card) {
    const q = filters.search.trim().toLowerCase();
    if (q) {
      const hay = (card.name + ' ' + card.number + ' ' + card.set + ' ' + card.rarity).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filters.set && card.set !== filters.set) return false;
    if (filters.rarity && card.rarity !== filters.rarity) return false;
    if (filters.variant && card.variant !== filters.variant) return false;
    if (filters.language && card.language !== filters.language) return false;
    return true;
  }

  // 官方图源带 Cross-Origin-Resource-Policy: same-site，浏览器跨站加载会被拦；
  // 统一走本地 /api/img 代理（同源），绕开防盗链。
  function imgSrc(url) {
    return url ? '/api/img?u=' + encodeURIComponent(url) : '';
  }

  function cardItem(card) {
    const img = card.image
      ? '<img src="' + escapeHtml(imgSrc(card.image)) + '" alt="' + escapeHtml(card.name) + '" loading="lazy">'
      : cardIcon(72, 58);
    const illustrator = card.illustrator
      ? '<span class="badge dim">illust:' + escapeHtml(card.illustrator) + '</span>' : '';
    const variantLabel = card.variant_label
      ? '<span class="badge dim">' + escapeHtml(card.variant_label) + '</span>' : '';
    const unresolved = OPCG.cardVariantUnresolved(card)
      ? '<span class="badge need-review">版本未确认</span>' : '';
    const fetchAction = card.variant === 'normal'
      ? '<a class="btn btn-primary btn-sm" href="card.html?id=' + encodeURIComponent(card.id) + '">获取价格</a>'
      : '<span class="badge dim">手动获取暂未开放</span>';
    return '' +
      '<div class="card-item">' +
        '<div class="img">' + img + '</div>' +
        '<div class="body">' +
          '<div class="num">' + escapeHtml(card.number) + ' · ' + escapeHtml(card.set || '—') + '</div>' +
          '<div class="name">' + escapeHtml(card.name) + '</div>' +
          '<div class="tags">' + variantBadge(card.variant) +
            (card.rarity ? rarityBadge(card.rarity) : '') +
            '<span class="badge dim">' + escapeHtml(OPCG.label('language', card.language)) + '</span>' +
            illustrator + variantLabel + unresolved +
          '</div>' +
          (card.notes ? '<div class="notes">' + escapeHtml(card.notes) + '</div>' : '') +
        '</div>' +
        '<div class="actions">' + fetchAction + '</div>' +
      '</div>';
  }

  function render() {
    const grid = document.getElementById('cardGrid');
    const list = allCards.filter(matches);
    if (!list.length) {
      grid.innerHTML = emptyState(
        allCards.length ? '没有匹配的卡牌' : '卡牌数据库为空',
        allCards.length ? '试试调整筛选条件' : '点击「新增卡牌」录入第一张卡'
      );
      return;
    }
    grid.innerHTML = list.map(cardItem).join('');
  }

  /* ---------- 加载 ---------- */
  async function load() {
    try {
      const res = await API.getCards();
      allCards = res.cards || [];
      rebuildSetFilter();
      render();
    } catch (e) {
      document.getElementById('cardGrid').innerHTML = emptyState('加载失败', e.message);
    }
  }

  /* ---------- 弹窗 ---------- */
  const modal = document.getElementById('modal');
  function openModal() { modal.style.display = 'flex'; }
  function closeModal() { modal.style.display = 'none'; document.getElementById('cardForm').reset(); }

  document.getElementById('btnAdd').addEventListener('click', openModal);
  document.getElementById('modalClose').addEventListener('click', closeModal);
  document.getElementById('modalCancel').addEventListener('click', closeModal);
  modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });

  document.getElementById('cardForm').addEventListener('submit', async e => {
    e.preventDefault();
    const name = document.getElementById('cName').value.trim();
    const number = document.getElementById('cNumber').value.trim();
    if (!name) return toast('请填写卡牌名称', 'err');
    if (!number) return toast('请填写卡号', 'err');

    const submit = document.getElementById('cSubmit');
    submit.disabled = true;
    try {
      let image = '';
      const file = document.getElementById('cImage').files[0];
      if (file) {
        const up = await API.uploadImage(file);
        image = up.url;
      }
      await API.createCard({
        name,
        number,
        language: document.getElementById('cLanguage').value || 'jp',
        set: document.getElementById('cSet').value.trim(),
        rarity: document.getElementById('cRarity').value,
        variant: document.getElementById('cVariant').value || 'normal',
        image,
        notes: document.getElementById('cNotes').value.trim(),
        illustrator: document.getElementById('cIllustrator').value.trim(),
        variant_label: document.getElementById('cVariantLabel').value.trim(),
        variant_unresolved: document.getElementById('cVariantUnresolved').checked,
      });
      toast('卡牌已保存');
      closeModal();
      await load();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      submit.disabled = false;
    }
  });

  /* ---------- 筛选绑定 ---------- */
  document.getElementById('fSearch').addEventListener('input', e => { filters.search = e.target.value; render(); });
  document.getElementById('fSet').addEventListener('change', e => { filters.set = e.target.value; render(); });
  document.getElementById('fRarity').addEventListener('change', e => { filters.rarity = e.target.value; render(); });
  document.getElementById('fVariant').addEventListener('change', e => { filters.variant = e.target.value; render(); });
  document.getElementById('fLanguage').addEventListener('change', e => { filters.language = e.target.value; render(); });

  /* ---------- 启动 ---------- */
  renderNav('cards');
  initFilters();
  load();
})();
