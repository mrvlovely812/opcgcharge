// js/import.js — 价格导入页逻辑（截图上传 + OCR 识别 + 左右分栏人工确认 + 手动录入）
//
// 核心原则：
// - OCR 只返回「文字 + 候选信息」，卡号/版本/评级由人工确认，绝不自动提交。
// - 每张截图独立识别、独立确认、独立保存，一张失败不影响其它。
// - 识别失败或 OCR 不可用时，始终允许手动录入。
(function () {
  const { escapeHtml, renderNav, emptyState, toast, field } = UI;

  let cards = [];
  const uploads = []; // { id, file, name, size, dataUrl, status, result, error }

  /* ---------- 下拉构建 ---------- */
  function optionsHTML(enumName, selected, exclude) {
    const opts = OPCG.ENUMS[enumName] || [];
    const list = Array.isArray(opts) && opts.length && typeof opts[0] === 'object'
      ? opts : opts.map(v => ({ value: v, label: v }));
    const ex = exclude || [];
    return list.filter(o => ex.indexOf(o.value) === -1)
      .map(o => '<option value="' + o.value + '"' + (o.value === selected ? ' selected' : '') + '>' + (o.label || o.value) + '</option>').join('');
  }
  function selectHTML(enumName, cls, selected, exclude) {
    return '<select class="select ' + cls + '">' + optionsHTML(enumName, selected, exclude) + '</select>';
  }
  function raritySelect(cls, selected) {
    return '<select class="select ' + cls + '"><option value="">未定</option>' + optionsHTML('rarity', selected) + '</select>';
  }
  function cardOptions(selected) {
    return '<option value="">请选择卡牌…</option>' +
      cards.map(c => '<option value="' + c.id + '"' + (c.id === selected ? ' selected' : '') + '>' +
        escapeHtml(OPCG.cardSummary(c)) + '</option>').join('');
  }

  function today() {
    const d = new Date();
    const p = x => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function isoFromDate(s) {
    if (!s) return new Date().toISOString();
    return new Date(s + 'T12:00:00').toISOString();
  }
  function formatBytes(b) {
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1024 / 1024).toFixed(1) + ' MB';
  }

  // 由 OCR 结果推断所属市场（仅作默认值，用户可改，绝不自动提交）
  function marketFromOcr(r) {
    if (r && r.currency === 'CNY') return 'CN';
    if (r && r.currency === 'JPY') return 'JP';
    const s = String((r && r.source_name) || '');
    const cnStores = ['集换社', '卡淘', '闲鱼', '淘宝', '京东', '转转'];
    if (cnStores.some(k => s.includes(k))) return 'CN';
    return 'JP';
  }
  function priceTypeFromMarket(market) {
    return market === 'CN' ? 'market_reference' : 'listing';
  }
  function sourceTypeFromMarket(market) {
    return market === 'CN' ? 'platform' : 'store';
  }

  /* ---------- 置信度/字段徽章 ---------- */
  function confBadge(needsReview) {
    if (needsReview == null) return '';
    return needsReview
      ? '<span class="badge need-review" title="OCR 结果不确定，请人工确认">需确认</span>'
      : '<span class="badge ok" title="OCR 识别置信度较高">高置信</span>';
  }
  function f(label, inputHtml, opts, needsReview) {
    opts = opts || {};
    const req = opts.required ? '<span class="req">*</span>' : '';
    const cls = 'field' + (opts.full ? ' full' : '');
    return '<div class="' + cls + '"><label>' + label + ' ' + req + ' ' + confBadge(needsReview) + '</label>' + inputHtml + '</div>';
  }

  /* ---------- 上传区 ---------- */
  const zone = document.getElementById('uploadZone');
  const fileInput = document.getElementById('fileInput');

  zone.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => addFiles(fileInput.files));

  ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, e => {
    e.preventDefault(); zone.classList.add('drag');
  }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, e => {
    e.preventDefault(); zone.classList.remove('drag');
  }));
  zone.addEventListener('drop', e => addFiles(e.dataTransfer.files));

  function addFiles(files) {
    const ok = [];
    const allowed = ['image/jpeg', 'image/png', 'image/webp'];
    for (const f of files) {
      if (!allowed.includes(f.type)) { toast('跳过不支持的文件：' + f.name, 'err'); continue; }
      if (f.size > 15 * 1024 * 1024) { toast('跳过超大文件（>15MB）：' + f.name, 'err'); continue; }
      ok.push(f);
    }
    ok.forEach(readAndPush);
    if (ok.length) fileInput.value = '';
  }

  function readAndPush(file) {
    const fr = new FileReader();
    fr.onload = () => {
      uploads.push({
        id: 'u' + Date.now() + Math.random().toString(36).slice(2, 6),
        file, name: file.name, size: file.size,
        dataUrl: fr.result, status: 'pending', result: null, error: null,
      });
      renderUploads();
    };
    fr.readAsDataURL(file);
  }

  /* ---------- 渲染 ---------- */
  function renderUploads() {
    const box = document.getElementById('uploadList');
    if (!uploads.length) {
      box.innerHTML = emptyState('尚未上传截图', '拖拽或点击上方区域上传价格截图');
      return;
    }
    box.innerHTML = uploads.map(itemHTML).join('');
  }

  function findUpload(id) { return uploads.find(u => u.id === id); }

  function itemTopHTML(it) {
    let actions = '';
    if (it.status === 'pending') {
      actions = '<button class="btn btn-primary rec-run" data-id="' + it.id + '">开始识别</button>';
    } else if (it.status === 'recognizing') {
      actions = '<button class="btn" disabled>识别中…</button>';
    } else if (it.status === 'saving') {
      actions = '<button class="btn" disabled>保存中…</button>';
    } else if (it.status === 'saved') {
      actions = '<span class="badge ok">已入库</span>';
    } else if (it.status === 'recognized') {
      actions = '<button class="btn rec-rerun" data-id="' + it.id + '">重新识别</button>' +
        '<button class="btn rec-cancel" data-id="' + it.id + '">取消导入</button>';
    } else if (it.status === 'error') {
      actions = '<span class="badge err">识别失败</span>';
    }
    return '<div class="top">' +
      '<div class="thumb"><img src="' + it.dataUrl + '" alt="' + escapeHtml(it.name) + '"></div>' +
      '<div class="meta"><b>' + escapeHtml(it.name) + '</b><span>' + formatBytes(it.size) + '</span></div>' +
      '<div class="top-actions">' + actions + '</div>' +
    '</div>';
  }

  // 预选卡牌：优先选中与 OCR 识别到的 variant 一致的匹配
  function preselectCard(r) {
    const matches = r.matches || [];
    if (!matches.length) return null;
    const pre = matches.findIndex(m => m.card.variant === r.variant);
    return matches[pre >= 0 ? pre : 0].card.id;
  }

  function addCardFormHTML(id, r) {
    return '<div class="add-card-form" data-id="' + id + '" hidden>' +
      '<div class="form-grid">' +
        f('卡牌名称', '<input class="input ac-name" placeholder="例：ロロノア・ゾロ">', { required: true }) +
        f('卡号', '<input class="input ac-number" placeholder="例：ST21-001" value="' + escapeHtml((r.card_number_candidates || [])[0] || '') + '">', { required: true }) +
        field('版本', selectHTML('variant', 'ac-variant', r.variant || 'normal')) +
        field('语言', selectHTML('language', 'ac-language', 'jp')) +
        field('系列', '<input class="input ac-set" placeholder="例：ST-21">') +
        field('稀有度', raritySelect('ac-rarity', r.rarity || '')) +
        '<div class="field full" style="flex-direction:row;gap:10px;">' +
          '<button class="btn btn-primary ac-save" data-id="' + id + '">保存卡牌并选中</button>' +
          '<button class="btn ac-cancel" data-id="' + id + '">取消</button>' +
        '</div>' +
      '</div></div>';
  }

  function candidateListHTML(it) {
    const r = it.result || {};
    const matches = r.matches || [];
    const selIdx = (function () {
      const p = preselectCard(r);
      const i = matches.findIndex(m => m.card.id === p);
      return i >= 0 ? i : 0;
    })();

    const opts = matches.map((m, i) => {
      const c = m.card;
      return '<label class="cand' + (i === selIdx ? ' selected' : '') + '">' +
        '<input type="radio" name="card-' + it.id + '" value="' + c.id + '"' + (i === selIdx ? ' checked' : '') + '>' +
        '<span class="cand-body"><b>' + escapeHtml(c.name) + '</b>' +
          '<span class="cand-sub">' + escapeHtml(c.number) + ' · ' + escapeHtml(OPCG.label('variant', c.variant)) + ' · ' + escapeHtml(OPCG.label('language', c.language)) + '</span></span>' +
        '<span class="badge">' + (m.reason === 'card_name' ? '名称匹配' : (m.reason === 'new_card' ? '新增' : '卡号匹配')) + '</span>' +
      '</label>';
    }).join('');

    if (!matches.length) {
      return '<div class="cand-empty"><b>未匹配到卡牌</b><span>按卡号/名称均未命中，请新增卡牌或改用手动录入</span>' +
        '<button class="btn add-card-btn" data-id="' + it.id + '">新增卡牌</button></div>' +
        addCardFormHTML(it.id, r);
    }
    return '<div class="cand-list">' + opts + '</div>' +
      '<div class="cand-add-row"><button class="btn add-card-btn" data-id="' + it.id + '">没有我的卡？新增卡牌</button></div>' +
      addCardFormHTML(it.id, r);
  }

  function rightHTML(it) {
    const r = it.result || {};
    const rev = r.review || {};
    const psel = preselectCard(r);
    const selCard = psel ? cards.find(c => c.id === psel) : null;
    const market = marketFromOcr(r);
    const conf = Math.round((r.confidence || 0) * 100);
    const engineLabel = r.engine === 'cloud' ? '云端 OCR' : '本地 OCR';
    const numChips = (r.card_number_candidates || []).map(n => '<span class="chip">' + escapeHtml(n) + '</span>').join('');
    const priceHint = (r.price_candidates && r.price_candidates.length > 1)
      ? '<div class="hint">识别到多个价格候选：' + r.price_candidates.map(p => escapeHtml(p.value + ' ' + p.currency)).join(' / ') + '，请确认</div>' : '';

    return '<div class="conf-summary">' +
        '<span class="badge ' + (r.needsReview ? 'need-review' : 'ok') + '">' + engineLabel + '</span>' +
        '<span>整体置信度 ' + conf + '%</span>' +
        (r.needsReview ? '<span class="hint">含需人工确认字段，请核对后保存</span>' : '') +
      '</div>' +

      '<div class="field full"><label>卡牌匹配结果 <span class="req">*</span> <span class="badge need-review">需确认</span></label>' +
        candidateListHTML(it) +
        (numChips ? '<div class="hint">识别到卡号：' + numChips + '</div>' : '') +
      '</div>' +

      '<div class="form-grid">' +
        f('卡号', '<input class="input rec-number" readonly value="' + escapeHtml(selCard ? selCard.number : (r.card_number || '')) + '">') +
        f('版本', '<input class="input rec-variant" readonly value="' + escapeHtml(selCard ? OPCG.label('variant', selCard.variant) : (r.variant ? OPCG.label('variant', r.variant) : '')) + '">') +
        f('语言', '<input class="input rec-language" readonly value="' + escapeHtml(selCard ? OPCG.label('language', selCard.language) : '') + '">') +
        f('稀有度', '<input class="input rec-rarity" readonly value="' + escapeHtml(selCard ? selCard.rarity : '') + '">') +
        f('价格', '<input class="input rec-price" type="number" min="1" step="1" value="' + escapeHtml(r.price || '') + '" placeholder="人工填写">' + priceHint, { required: true }, rev.price) +
        f('币种', selectHTML('currency', 'rec-currency', r.currency || (market === 'CN' ? 'CNY' : 'JPY')), null, rev.currency) +
        field('市场', selectHTML('market', 'rec-market', market)) +
        field('价格类型', selectHTML('price_type', 'rec-price-type', priceTypeFromMarket(market), ['sold_observation'])) +
        f('卡况', selectHTML('condition', 'rec-condition', r.condition || 'nm'), null, rev.condition) +
        f('来源卡店', '<input class="input rec-source" type="text" value="' + escapeHtml(r.source_name || '') + '" placeholder="例：晴れる屋 / 集换社">', { required: true }, rev.source_name) +
        field('来源类型', selectHTML('source_type', 'rec-source-type', sourceTypeFromMarket(market))) +
        field('采集日期', '<input class="input rec-date" type="date" value="' + today() + '">') +
        field('备注', '<input class="input rec-notes" type="text" placeholder="选填">') +
      '</div>' +

      '<details class="raw-text"><summary>查看识别原文</summary><pre>' + escapeHtml(r.raw_text || '') + '</pre></details>' +

      '<div class="actions-row">' +
        '<button class="btn btn-primary rec-save" data-id="' + it.id + '">确认保存</button>' +
        '<button class="btn rec-manual" data-id="' + it.id + '">手动录入</button>' +
      '</div>';
  }

  function errorBodyHTML(it) {
    return '<div class="err-box"><b>识别失败</b><span>' + escapeHtml(it.error || '未知错误') + '</span>' +
      '<div class="actions-row">' +
        '<button class="btn rec-rerun" data-id="' + it.id + '">重试</button>' +
        '<button class="btn rec-manual" data-id="' + it.id + '">手动录入</button>' +
        '<button class="btn rec-cancel" data-id="' + it.id + '">移除</button>' +
      '</div></div>';
  }

  function itemHTML(it) {
    let body = '';
    if (it.status === 'recognized') {
      body = '<div class="split">' +
        '<div class="split-left">' +
          '<div class="split-img"><img src="' + it.dataUrl + '" data-zoom="' + it.id + '" alt="' + escapeHtml(it.name) + '"></div>' +
          '<div class="split-filename">' + escapeHtml(it.name) + ' · ' + formatBytes(it.size) + '</div>' +
          '<button class="btn zoom-btn" data-zoom="' + it.id + '">放大查看</button>' +
        '</div>' +
        '<div class="split-right">' + rightHTML(it) + '</div>' +
      '</div>';
    } else if (it.status === 'error') {
      body = errorBodyHTML(it);
    }
    return '<div class="import-item" data-id="' + it.id + '">' + itemTopHTML(it) + body + '</div>';
  }

  /* ---------- OCR / 状态流转 ---------- */
  function currentLangs() { return document.getElementById('ocrLangs').value; }
  function currentProvider() { return document.getElementById('ocrProvider').value; }

  async function runOcr(it) {
    if (!it) return;
    it.status = 'recognizing';
    it.error = null;
    renderUploads();
    try {
      it.result = await OCR.recognizeImage(it.file, { langs: currentLangs(), provider: currentProvider() });
      it.status = 'recognized';
    } catch (err) {
      it.error = err.message;
      it.status = 'error';
    }
    renderUploads();
  }

  async function runAll() {
    const targets = uploads.filter(u => u.status === 'pending' || u.status === 'error');
    for (const it of targets) {
      await runOcr(it); // 串行：一张失败不影响后续（runOcr 内部已 catch）
    }
    if (!targets.length) toast('没有待识别的截图');
  }

  function removeUpload(id) {
    const i = uploads.findIndex(u => u.id === id);
    if (i >= 0) uploads.splice(i, 1);
    renderUploads();
  }

  function syncCardFields(item, card) {
    item.querySelector('.rec-number').value = card.number;
    item.querySelector('.rec-variant').value = OPCG.label('variant', card.variant);
    item.querySelector('.rec-language').value = OPCG.label('language', card.language);
    item.querySelector('.rec-rarity').value = card.rarity || '';
  }

  function toggleAddCard(id, show) {
    const box = document.querySelector('.import-item[data-id="' + id + '"] .add-card-form');
    if (box) box.hidden = !show;
  }

  async function saveNewCard(id) {
    const box = document.querySelector('.import-item[data-id="' + id + '"]');
    const name = box.querySelector('.ac-name').value.trim();
    const number = box.querySelector('.ac-number').value.trim();
    const variant = box.querySelector('.ac-variant').value;
    const language = box.querySelector('.ac-language').value;
    const set = box.querySelector('.ac-set').value.trim();
    const rarity = box.querySelector('.ac-rarity').value;
    if (!name) return toast('请填写卡牌名称', 'err');
    if (!number) return toast('请填写卡号', 'err');
    try {
      const card = (await API.createCard({ name, number, variant, language, set, rarity, image: '', notes: '' })).card;
      cards.push(card);
      const it = findUpload(id);
      it.result.matches = [{ card, reason: 'new_card', score: 1 }];
      it.result.card_number = number;
      renderUploads();
      toast('卡牌已新增并选中');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  async function saveUpload(it) {
    const item = document.querySelector('.import-item[data-id="' + it.id + '"]');
    const radio = item.querySelector('input[name="card-' + it.id + '"]:checked');
    const cardId = radio ? radio.value : '';
    const price = item.querySelector('.rec-price').value;
    const source = item.querySelector('.rec-source').value.trim();
    if (!cardId) return toast('请选择卡牌（或新增卡牌）', 'err');
    if (!price || Number(price) <= 0) return toast('请填写正确的价格', 'err');
    if (!source) return toast('请填写来源卡店', 'err');

    it.status = 'saving';
    renderUploads();
    try {
      const up = await API.uploadImage(it.file);
      await API.createPriceRecord({
        card_id: cardId,
        price: Number(price),
        currency: item.querySelector('.rec-currency').value,
        market: item.querySelector('.rec-market').value,
        price_type: item.querySelector('.rec-price-type').value,
        card_condition: item.querySelector('.rec-condition').value,
        source_name: source,
        source_type: item.querySelector('.rec-source-type').value,
        recorded_at: isoFromDate(item.querySelector('.rec-date').value),
        screenshot_url: up.url,
        notes: item.querySelector('.rec-notes').value.trim(),
      });
      it.status = 'saved';
      renderUploads();
      toast('价格记录已入库');
    } catch (err) {
      toast(err.message, 'err');
      it.status = 'recognized';
      renderUploads();
    }
  }

  function toManual(it) {
    const r = it.result || {};
    document.getElementById('mCard').value = preselectCard(r) || '';
    document.getElementById('mPrice').value = r.price || '';
    document.getElementById('mCurrency').value = r.currency || 'JPY';
    document.getElementById('mCondition').value = r.condition || 'nm';
    document.getElementById('mSourceName').value = r.source_name || '';
    switchTab('manual');
    toast('已切换手动录入并预填识别结果');
  }

  /* ---------- 灯箱 ---------- */
  function openLightbox(it) {
    document.getElementById('lightboxImg').src = it.dataUrl;
    document.getElementById('lightbox').classList.add('open');
  }
  document.getElementById('lightbox').addEventListener('click', e => {
    if (e.target.id === 'lightbox' || e.target.id === 'lightboxClose') {
      document.getElementById('lightbox').classList.remove('open');
    }
  });

  /* ---------- 事件委托 ---------- */
  document.getElementById('uploadList').addEventListener('click', async e => {
    const t = e.target;
    const run = t.closest('.rec-run');
    const rerun = t.closest('.rec-rerun');
    const save = t.closest('.rec-save');
    const cancel = t.closest('.rec-cancel');
    const manual = t.closest('.rec-manual');
    const addCard = t.closest('.add-card-btn');
    const acSave = t.closest('.ac-save');
    const acCancel = t.closest('.ac-cancel');
    const zoom = t.closest('[data-zoom]');

    if (run) return runOcr(findUpload(run.dataset.id));
    if (rerun) return runOcr(findUpload(rerun.dataset.id));
    if (cancel) return removeUpload(cancel.dataset.id);
    if (manual) return toManual(findUpload(manual.dataset.id));
    if (save) return saveUpload(findUpload(save.dataset.id));
    if (addCard) return toggleAddCard(addCard.dataset.id, true);
    if (acSave) return saveNewCard(acSave.dataset.id);
    if (acCancel) return toggleAddCard(acCancel.dataset.id, false);
    if (zoom) openLightbox(findUpload(zoom.dataset.id));
  });

  document.getElementById('uploadList').addEventListener('change', e => {
    const radio = e.target.closest('input[type="radio"][name^="card-"]');
    if (!radio) return;
    const item = radio.closest('.import-item');
    const card = cards.find(c => c.id === radio.value);
    if (card) syncCardFields(item, card);
    item.querySelectorAll('.cand').forEach(c => c.classList.toggle('selected', c === radio.closest('.cand')));
  });

  document.getElementById('runAllBtn').addEventListener('click', runAll);

  /* ---------- 手动录入 ---------- */
  function fillManualSelects() {
    document.getElementById('mCard').innerHTML = cardOptions();
    document.getElementById('mMarket').innerHTML = optionsHTML('market', 'JP');
    document.getElementById('mCurrency').innerHTML = optionsHTML('currency', 'JPY');
    document.getElementById('mPriceType').innerHTML = optionsHTML('price_type', 'listing', ['sold_observation']);
    document.getElementById('mCondition').innerHTML = optionsHTML('condition', 'nm');
    document.getElementById('mSourceType').innerHTML = optionsHTML('source_type', 'store');
    document.getElementById('mDate').value = today();
  }

  document.getElementById('manualForm').addEventListener('submit', async e => {
    e.preventDefault();
    const cardId = document.getElementById('mCard').value;
    const price = document.getElementById('mPrice').value;
    const source = document.getElementById('mSourceName').value.trim();
    if (!cardId) return toast('请选择卡牌', 'err');
    if (!price || Number(price) <= 0) return toast('请填写正确的价格', 'err');
    if (!source) return toast('请填写来源卡店', 'err');

    const btn = document.getElementById('mSubmit');
    btn.disabled = true;
    try {
      await API.createPriceRecord({
        card_id: cardId,
        price: Number(price),
        currency: document.getElementById('mCurrency').value,
        market: document.getElementById('mMarket').value,
        price_type: document.getElementById('mPriceType').value,
        card_condition: document.getElementById('mCondition').value,
        source_name: source,
        source_type: document.getElementById('mSourceType').value,
        recorded_at: isoFromDate(document.getElementById('mDate').value),
        screenshot_url: '',
        notes: document.getElementById('mNotes').value.trim(),
      });
      toast('价格记录已保存');
      document.getElementById('mPrice').value = '';
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------- 标签页 ---------- */
  function switchTab(tab) {
    document.querySelectorAll('#tabs .tab').forEach(x => x.classList.toggle('active', x.dataset.tab === tab));
    document.getElementById('panel-upload').style.display = tab === 'upload' ? '' : 'none';
    document.getElementById('panel-manual').style.display = tab === 'manual' ? '' : 'none';
  }
  document.getElementById('tabs').addEventListener('click', e => {
    const t = e.target.closest('.tab');
    if (!t) return;
    switchTab(t.dataset.tab);
  });

  /* ---------- 启动 ---------- */
  (async function init() {
    renderNav('import');
    try {
      const res = await API.getCards();
      cards = res.cards || [];
      fillManualSelects();
      if (!cards.length) {
        document.getElementById('uploadList').innerHTML =
          emptyState('卡牌数据库为空', '请先到「卡牌数据库」录入卡牌，再进行价格导入（OCR 识别到卡号后也可在此新增卡牌）');
      } else {
        renderUploads();
      }
    } catch (err) {
      document.getElementById('uploadList').innerHTML = emptyState('加载失败', err.message);
    }
  })();
})();
