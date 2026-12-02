// js/ui.js — 共享 UI（导航渲染、格式化、空状态、toast、徽章）
window.UI = (function () {
  const NAV = [
    { key: 'home',      label: '首页',       href: 'index.html' },
    { key: 'cards',     label: '卡牌数据库', href: 'cards.html' },
    { key: 'history',   label: '价格行情',   href: 'history.html' },
    { key: 'compare',   label: '市场对比',   href: 'compare.html' },
    { key: 'import',    label: '截图上传',   href: 'import.html' },
  ];

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // 渲染顶部导航到所有 [data-nav] 容器
  function renderNav(active) {
    document.querySelectorAll('[data-nav]').forEach(h => {
      h.className = 'nav';
      h.innerHTML =
        '<a class="brand" href="index.html">OPCG<span class="dot">charge</span></a>' +
        '<nav class="nav-links" id="navLinks">' +
        NAV.map(n =>
          '<a href="' + n.href + '" class="' + (n.key === active ? 'active' : '') + '"' +
          (n.soon ? ' title="即将上线"' : '') + '>' + n.label + '</a>'
        ).join('') +
        '</nav>' +
        '<button class="nav-toggle" id="navToggle" aria-label="菜单">☰</button>';
    });
    const btn = document.getElementById('navToggle');
    const links = document.getElementById('navLinks');
    if (btn && links) {
      btn.addEventListener('click', () => links.classList.toggle('open'));
      links.addEventListener('click', e => {
        if (e.target.tagName === 'A') links.classList.remove('open');
      });
    }
  }

  const SYM = { JPY: '¥', CNY: '¥', USD: '$', TWD: 'NT$', HKD: 'HK$' };
  function yen(n, currency) {
    const c = currency || 'JPY';
    return (SYM[c] || '¥') + Number(n || 0).toLocaleString('ja-JP');
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d)) return String(iso);
    const p = x => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function cardIcon(w, h) {
    w = w || 40; h = h || 32;
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 40 32" aria-hidden="true">' +
      '<rect x="3" y="2" width="34" height="28" rx="5" fill="#FFFCF7" stroke="#201D1A" stroke-width="2"/>' +
      '<rect x="3" y="2" width="34" height="8" rx="5" fill="#201D1A"/>' +
      '<circle cx="34" cy="6" r="3" fill="#E8F52B" stroke="#201D1A" stroke-width="1.5"/>' +
      '<line x1="8" y1="16" x2="32" y2="16" stroke="#201D1A" stroke-width="2"/>' +
      '<line x1="8" y1="21" x2="26" y2="21" stroke="#C9C1B5" stroke-width="2"/>' +
      '<line x1="8" y1="26" x2="29" y2="26" stroke="#C9C1B5" stroke-width="2"/>' +
      '</svg>';
  }

  function emptyState(title, hint) {
    return '<div class="empty"><div class="empty-icon">' + cardIcon(48, 38) + '</div>' +
      '<b>' + escapeHtml(title || '暂无数据') + '</b>' +
      (hint ? '<span>' + escapeHtml(hint) + '</span>' : '') + '</div>';
  }

  function toast(msg, type) {
    let box = document.querySelector('.toast-wrap');
    if (!box) {
      box = document.createElement('div');
      box.className = 'toast-wrap';
      document.body.appendChild(box);
    }
    const t = document.createElement('div');
    t.className = 'toast ' + (type || 'info');
    t.textContent = msg;
    box.appendChild(t);
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, 2600);
  }

  function badge(text, cls) {
    return '<span class="badge ' + (cls || '') + '">' + escapeHtml(text) + '</span>';
  }

  function variantBadge(v) { return badge(OPCG.label('variant', v), 'v-' + v); }
  function rarityBadge(r) { return r ? badge(r, 'r-' + r) : ''; }
  function marketBadge(m) { return m ? badge(OPCG.label('market', m), 'market-' + m) : ''; }

  // 三类价格徽章：挂牌 / 成交 / 售出挂牌观察（P4，详情页与历史页共用）
  function priceTypeBadge(record) {
    const pt = record && record.price_type;
    if (pt === 'sold') return badge('成交', 'pt-sold');
    if (pt === 'sold_observation') return badge('售出观察', 'pt-observation');
    if (pt === 'listing') return badge('挂牌', 'pt-listing');
    return badge(pt ? OPCG.label('price_type', pt) : '', 'dim');
  }

  function field(label, inputHtml, opts) {
    opts = opts || {};
    const req = opts.required ? '<span class="req">*</span>' : '';
    const cls = 'field' + (opts.full ? ' full' : '');
    return '<div class="' + cls + '"><label>' + label + ' ' + req + '</label>' + inputHtml + '</div>';
  }

  return {
    escapeHtml, renderNav, yen, fmtDate, cardIcon,
    emptyState, toast, badge, variantBadge, rarityBadge, marketBadge, priceTypeBadge, field,
  };
})();
