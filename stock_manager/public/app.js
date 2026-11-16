/* DoorStock front-end: a dependency-free single page app. */
(() => {
  'use strict';

  const CFG = Object.assign({ companyName: 'DoorStock', currency: 'INR', locale: 'en-IN' }, window.DS_CONFIG || {});
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const app = $('#app');

  const state = { me: null, perms: null, cats: {}, roles: {}, channels: [], payments: [], offline: false, cart: [] };

  // ---------------------------------------------------------------- utils
  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const moneyFmt = new Intl.NumberFormat(CFG.locale, { style: 'currency', currency: CFG.currency, maximumFractionDigits: 0 });
  const money2Fmt = new Intl.NumberFormat(CFG.locale, { style: 'currency', currency: CFG.currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const numFmt = new Intl.NumberFormat(CFG.locale, { maximumFractionDigits: 3 });
  const compactFmt = new Intl.NumberFormat(CFG.locale, { notation: 'compact', maximumFractionDigits: 1 });
  const money = (n) => moneyFmt.format(n || 0);
  const money2 = (n) => money2Fmt.format(n || 0);
  const qty = (n) => numFmt.format(n || 0);
  const compact = (n) => compactFmt.format(n || 0);
  const pct = (cur, prev) => (prev ? ((cur - prev) / prev) * 100 : null);
  const deltaHtml = (cur, prev, label = 'vs previous') => {
    const p = pct(cur, prev);
    if (p == null) return `<div class="delta">${cur ? 'New this period' : '&nbsp;'}</div>`;
    const cls = p >= 0 ? 'up' : 'down';
    return `<div class="delta"><span class="${cls}">${p >= 0 ? '▲' : '▼'} ${Math.abs(p).toFixed(1)}%</span> ${esc(label)}</div>`;
  };
  const fmtDate = (s) => {
    if (!s) return '';
    const d = new Date(s.replace(' ', 'T'));
    return d.toLocaleDateString(CFG.locale, { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const fmtDateTime = (s) => {
    if (!s) return '';
    const d = new Date(s.replace(' ', 'T'));
    return `${d.toLocaleDateString(CFG.locale, { day: '2-digit', month: 'short' })}, ${d.toLocaleTimeString(CFG.locale, { hour: '2-digit', minute: '2-digit' })}`;
  };
  const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const catLabel = (c) => (state.cats[c] ? state.cats[c].label : c);
  const catTag = (c) => `<span class="tag c-${esc(c)}">${esc(state.cats[c] ? state.cats[c].short : c)}</span>`;
  const can = (action, cat) => {
    const v = state.perms && state.perms[action];
    if (Array.isArray(v)) return cat ? v.includes(cat) : v.length > 0;
    return !!v;
  };
  const stockClass = (it) => (it.qty <= 0 ? 'out' : it.qty <= it.reorder_level ? 'low' : '');
  const stockBadge = (it) =>
    it.qty <= 0 ? '<span class="badge bad">Out of stock</span>' : it.qty <= it.reorder_level ? '<span class="badge warn">Low</span>' : '';
  const MOVE_LABELS = {
    OPENING: ['Opening', 'info'],
    IN: ['Stock in', 'ok'],
    OUT: ['Stock out', 'warn'],
    ADJUST: ['Adjustment', 'info'],
    SALE: ['Sale', 'bad'],
    SALE_VOID: ['Sale void', 'ok'],
    PROD_IN: ['Produced', 'ok'],
    PROD_OUT: ['Used in production', 'warn'],
  };
  const moveBadge = (t) => `<span class="badge ${MOVE_LABELS[t] ? MOVE_LABELS[t][1] : ''}">${esc(MOVE_LABELS[t] ? MOVE_LABELS[t][0] : t)}</span>`;
  const signed = (n) => `<span class="${n >= 0 ? 'up' : 'down'}">${n > 0 ? '+' : ''}${qty(n)}</span>`;
  const debounce = (fn, ms = 250) => {
    let t;
    return (...a) => (clearTimeout(t), (t = setTimeout(() => fn(...a), ms)));
  };

  // ---------------------------------------------------------------- api
  class ApiError extends Error {
    constructor(message, status, data) {
      super(message);
      this.status = status;
      this.data = data;
    }
  }

  async function api(path, { method = 'GET', body } = {}) {
    let res;
    try {
      res = await fetch(path, {
        method,
        credentials: 'same-origin',
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch {
      setOffline(true);
      throw new ApiError(
        method === 'GET'
          ? 'Cannot reach the DoorStock server and no saved copy of this page is available.'
          : 'Cannot reach the DoorStock server. Your change was NOT saved. Check the factory network and try again.',
        0
      );
    }
    if (method === 'GET') setOffline(res.headers.get('X-DS-Cache') === '1');
    else if (res.status !== 503) setOffline(false);
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    if (!res.ok) {
      if (res.status === 401 && path !== '/api/auth/login') {
        state.me = null;
        location.hash = '#/login';
      }
      if (data && data.code === 'MUST_CHANGE_PASSWORD') location.hash = '#/account';
      throw new ApiError((data && data.error) || `Request failed (${res.status})`, res.status, data);
    }
    return data;
  }

  function setOffline(off) {
    if (state.offline === off) return;
    state.offline = off;
    const banner = $('#offline-banner');
    if (banner) banner.hidden = !off;
    const pill = $('#conn-pill');
    if (pill) {
      pill.classList.toggle('off', off);
      pill.lastChild.textContent = off ? 'Offline' : 'Online';
    }
  }

  // ---------------------------------------------------------------- ui helpers
  function toast(msg, kind = '') {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = msg;
    $('#toasts').append(el);
    setTimeout(() => el.remove(), kind === 'error' ? 6000 : 3500);
  }

  const modal = $('#modal');
  /** Open a form modal. onSubmit(values, form) may return a promise; throw to show an error. */
  function openModal({ title, body, submitLabel = 'Save', onSubmit, wide = false, onOpen, footer }) {
    modal.className = wide ? 'wide' : '';
    modal.innerHTML = `
      <form method="dialog" novalidate>
        <div class="modal-head"><h2 id="modal-title">${esc(title)}</h2><button type="button" class="btn ghost sm" data-close aria-label="Close">✕</button></div>
        <div class="modal-body"><div class="form-error" hidden></div>${body}</div>
        <div class="modal-foot">${footer ?? `<button type="button" class="btn" data-close>Cancel</button>${onSubmit ? `<button class="btn primary" type="submit">${esc(submitLabel)}</button>` : ''}`}</div>
      </form>`;
    const form = $('form', modal);
    $$('[data-close]', modal).forEach((b) => b.addEventListener('click', () => modal.close()));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!onSubmit) return modal.close();
      const err = $('.form-error', form);
      const btn = $('button[type=submit]', form);
      err.hidden = true;
      btn.disabled = true;
      try {
        const values = Object.fromEntries(new FormData(form));
        const keep = await onSubmit(values, form);
        if (keep !== true) modal.close();
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
    modal.showModal();
    if (onOpen) onOpen(form);
    const first = $('input:not([type=hidden]):not([type=radio]), select, textarea', form);
    if (first) first.focus();
    return form;
  }

  function confirmBox(title, message, { danger = false, confirmLabel = 'Confirm', withReason = false } = {}) {
    return new Promise((resolve) => {
      let done = false;
      openModal({
        title,
        body: `<p>${esc(message)}</p>${withReason ? '<div class="field"><label>Reason</label><input name="reason" required maxlength="200"></div>' : ''}`,
        footer: `<button type="button" class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" type="submit">${esc(confirmLabel)}</button>`,
        onSubmit: (v) => {
          if (withReason && !v.reason.trim()) throw new Error('Please give a reason');
          done = true;
          resolve(withReason ? v.reason.trim() : true);
        },
      });
      modal.addEventListener('close', () => !done && resolve(false), { once: true });
    });
  }

  function barChart(points, { key = 'revenue', format = compact, height = 220 } = {}) {
    if (!points.length) return '<div class="empty">No data</div>';
    const W = 760;
    const H = height;
    const pad = { l: 48, r: 8, t: 12, b: 26 };
    const max = Math.max(...points.map((p) => p[key]), 1);
    const nice = niceMax(max);
    const bw = (W - pad.l - pad.r) / points.length;
    const y = (v) => pad.t + (H - pad.t - pad.b) * (1 - v / nice);
    const every = Math.ceil(points.length / 16);
    let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart">`;
    for (let i = 0; i <= 4; i++) {
      const v = (nice / 4) * i;
      svg += `<line class="axis" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${esc(format(v))}</text>`;
    }
    points.forEach((p, i) => {
      const x = pad.l + i * bw;
      const h = H - pad.b - y(p[key]);
      svg += `<rect class="bar" x="${x + bw * 0.15}" y="${y(p[key])}" width="${Math.max(bw * 0.7, 1)}" height="${Math.max(h, p[key] ? 1 : 0)}" rx="2"><title>${esc(p.label)}: ${esc(format === compact ? money(p[key]) : format(p[key]))}${p.units != null && key !== 'units' ? ` · ${qty(p.units)} units` : ''}</title></rect>`;
      if (i % every === 0) svg += `<text x="${x + bw / 2}" y="${H - 8}" text-anchor="middle">${esc(p.label)}</text>`;
    });
    return svg + '</svg>';
  }
  function niceMax(v) {
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return v;
  }

  // Item picker built on <datalist>; returns the chosen item id via a hidden input.
  function itemPickerHtml(name, items, { placeholder = 'Search by SKU or name…', selected } = {}) {
    const id = `dl-${name}-${Math.random().toString(36).slice(2, 7)}`;
    const sel = selected ? items.find((i) => i.id === selected) : null;
    return `<input list="${id}" class="item-picker" data-for="${esc(name)}" placeholder="${esc(placeholder)}" autocomplete="off" value="${sel ? esc(pickLabel(sel)) : ''}">
      <input type="hidden" name="${esc(name)}" value="${sel ? sel.id : ''}">
      <datalist id="${id}">${items.map((i) => `<option value="${esc(pickLabel(i))}"></option>`).join('')}</datalist>`;
  }
  const pickLabel = (i) => `${i.sku} · ${i.name}`;
  function bindPickers(root, items, onChange) {
    $$('.item-picker', root).forEach((inp) => {
      const hidden = $(`input[type=hidden][name="${inp.dataset.for}"]`, inp.parentElement);
      const sync = () => {
        const it = items.find((i) => pickLabel(i) === inp.value);
        hidden.value = it ? it.id : '';
        if (onChange) onChange(it || null, inp);
      };
      inp.addEventListener('input', sync);
      inp.addEventListener('change', sync);
    });
  }

  // ---------------------------------------------------------------- shell
  const NAV = () => [
    ['', 'Overview'],
    ['#/', 'Dashboard', '▦'],
    ...['raw', 'door', 'hardware'].filter((c) => can('view', c)).map((c) => [`#/c/${c}`, catLabel(c), null, c]),
    ['', 'Work'],
    can('sell') && ['#/sales', 'Sales & Invoices', '₹'],
    can('production') && ['#/production', 'Production', '⚙'],
    ['#/ledger', 'Stock ledger', '≡'],
    can('reports') && ['#/analytics', 'Analytics', '↗'],
    ['', 'Admin'],
    can('users') && ['#/users', 'Users & roles', '👥'],
    ['#/account', 'My account', '⚿'],
  ].filter(Boolean);

  function renderShell() {
    const u = state.me;
    app.innerHTML = `
      <div class="shell">
        <aside class="sidebar">
          <div class="brand"><img src="/icon.svg" alt=""><div><b>DoorStock</b><span>${esc(CFG.companyName)}</span></div></div>
          <nav class="nav">${NAV()
            .map(([href, label, ico, cat]) =>
              !href ? `<div class="nav-section">${esc(label)}</div>` : `<a href="${href}" data-nav="${href}">${cat ? `<span class="dot ${cat}"></span>` : `<span class="ico">${ico}</span>`}${esc(label)}</a>`
            )
            .join('')}</nav>
          <div class="sidebar-foot">Signed in as <b>${esc(u.username)}</b><br>${esc(state.roles[u.role] || u.role)}</div>
        </aside>
        <div class="main">
          <header class="topbar">
            <button class="btn ghost menu-btn" id="menu-btn" aria-label="Menu">☰</button>
            <div class="title" id="page-title"></div>
            <span class="pill${state.offline ? ' off' : ''}" id="conn-pill"><span class="led"></span><span>${state.offline ? 'Offline' : 'Online'}</span></span>
            <div class="user-chip"><div class="avatar">${esc(u.full_name.slice(0, 1).toUpperCase())}</div><div class="who">${esc(u.full_name)}<small>${esc(state.roles[u.role] || u.role)}</small></div></div>
            <button class="btn sm" id="logout-btn">Sign out</button>
          </header>
          <div class="offline-banner" id="offline-banner" ${state.offline ? '' : 'hidden'}>You are offline. Showing the last saved copy of each page; stock changes and sales can't be saved until the connection to the factory server is back.</div>
          <main class="content" id="view"></main>
        </div>
      </div>`;
    $('#menu-btn').addEventListener('click', () => $('.shell').classList.toggle('nav-open'));
    $('#logout-btn').addEventListener('click', logout);
    $$('.nav a').forEach((a) => a.addEventListener('click', () => $('.shell').classList.remove('nav-open')));
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } catch {}
    if (window.caches) caches.delete('doorstock-api').catch(() => {});
    state.me = null;
    location.hash = '#/login';
  }

  function setTitle(t) {
    document.title = `${t} · DoorStock`;
    const el = $('#page-title');
    if (el) el.textContent = t;
  }

  // ---------------------------------------------------------------- router
  const routes = [
    [/^#\/login$/, viewLogin, { public: true }],
    [/^#\/?$/, viewDashboard],
    [/^#\/c\/(raw|door|hardware)$/, viewCategory],
    [/^#\/item\/(\d+)$/, viewItem],
    [/^#\/sales$/, viewSales],
    [/^#\/production$/, viewProduction],
    [/^#\/analytics$/, viewAnalytics],
    [/^#\/ledger$/, viewLedger],
    [/^#\/users$/, viewUsers],
    [/^#\/account$/, viewAccount],
  ];

  async function router() {
    const hash = location.hash || '#/';
    const match = routes.find(([re]) => re.test(hash.split('?')[0]));
    if (!match) return (location.hash = '#/');
    const [re, view, opts = {}] = match;
    if (!opts.public && !state.me) {
      try {
        await loadMe();
      } catch {
        return (location.hash = '#/login');
      }
    }
    if (!opts.public) {
      if (state.me.must_change_password && hash !== '#/account') return (location.hash = '#/account');
      if (!$('#view')) renderShell();
      $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === (hash === '#' ? '#/' : hash)));
    }
    const args = hash.split('?')[0].match(re).slice(1);
    const target = opts.public ? app : $('#view');
    if (!opts.public) target.innerHTML = '<div class="empty">Loading…</div>';
    try {
      await view(target, ...args);
    } catch (err) {
      if (err.status === 401) return;
      target.innerHTML = `<div class="card card-pad"><h2>Something went wrong</h2><p class="muted">${esc(err.message)}</p><button class="btn" id="retry">Try again</button></div>`;
      $('#retry', target)?.addEventListener('click', router);
    }
    window.scrollTo(0, 0);
  }

  async function loadMe() {
    const me = await api('/api/me');
    state.me = me.user;
    state.perms = me.perms;
    state.cats = me.categories;
    state.roles = me.roles;
    state.channels = me.channels;
    state.payments = me.payment_methods;
  }

  // ---------------------------------------------------------------- login
  async function viewLogin(root) {
    document.title = 'Sign in · DoorStock';
    root.innerHTML = `
      <div class="login-wrap">
        <form class="card login-card" id="login-form">
          <div class="brand"><img src="/icon.svg" alt="" width="40" height="40"><div><b>DoorStock</b><span>${esc(CFG.companyName)}</span></div></div>
          <h1 style="margin-bottom:16px">Sign in</h1>
          <div class="form-error" hidden></div>
          <div class="field"><label for="u">Username</label><input id="u" name="username" autocomplete="username" required autofocus></div>
          <div class="field"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
          <button class="btn primary" style="width:100%" type="submit">Sign in</button>
          <p class="muted small" style="margin:14px 0 0">First time? Sign in as <b>admin</b> / <b>admin123</b>, then set a new password.</p>
        </form>
      </div>`;
    const form = $('#login-form');
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('.form-error', form);
      err.hidden = true;
      try {
        await api('/api/auth/login', { method: 'POST', body: Object.fromEntries(new FormData(form)) });
        await loadMe();
        location.hash = state.me.must_change_password ? '#/account' : '#/';
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      }
    });
  }

  // ---------------------------------------------------------------- dashboard
  async function viewDashboard(root) {
    setTitle('Dashboard');
    const d = await api('/api/dashboard');
    const cats = Object.keys(d.categories);
    const totalValue = cats.reduce((s, c) => s + d.categories[c].stock_value, 0);
    const alerts = cats.reduce((s, c) => s + d.categories[c].low_stock + d.categories[c].out_of_stock, 0);
    const hour = new Date().getHours();
    root.innerHTML = `
      <div class="page-head"><div><h1>Good ${hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, ${esc(state.me.full_name.split(' ')[0])}</h1>
        <p>${new Date().toLocaleDateString(CFG.locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</p></div>
        <div class="actions">
          ${can('sell') ? '<a class="btn primary" href="#/sales">+ New sale</a>' : ''}
          ${can('stock') ? '<button class="btn" id="quick-in">Stock in</button><button class="btn" id="quick-out">Stock out</button>' : ''}
        </div></div>
      <div class="grid kpis">
        ${d.sales ? `
        <div class="card kpi"><div class="label">Sales today</div><div class="value">${money(d.sales.today.revenue)}</div><div class="delta">${d.sales.today.orders} invoices</div></div>
        <div class="card kpi"><div class="label">Sales · ${esc(d.sales.month_label)}</div><div class="value">${money(d.sales.month.revenue)}</div>${deltaHtml(d.sales.month.revenue, d.sales.prev_month.revenue, 'vs last month')}</div>` : ''}
        <div class="card kpi"><div class="label">Stock value (at cost)</div><div class="value">${money(totalValue)}</div><div class="delta">${cats.reduce((s, c) => s + d.categories[c].items, 0)} active items</div></div>
        <div class="card kpi"><div class="label">Stock alerts</div><div class="value ${alerts ? 'down' : ''}">${alerts}</div><div class="delta">low or out of stock</div></div>
      </div>
      <div class="grid cats">${cats
        .map((c) => {
          const s = d.categories[c];
          return `<a class="card cat-card c-${c}" href="#/c/${c}">
            <h2>${esc(catLabel(c))} <span class="tag">${s.items} items</span></h2>
            <div class="row"><span class="muted">Stock value</span><b>${money(s.stock_value)}</b></div>
            ${state.cats[c].sellable ? `<div class="row"><span class="muted">Retail value</span><b>${money(s.retail_value)}</b></div>` : `<div class="row"><span class="muted">Units on hand</span><b>${qty(s.units)}</b></div>`}
            <div class="row"><span class="muted">Low / out of stock</span><b class="${s.low_stock + s.out_of_stock ? 'down' : ''}">${s.low_stock} / ${s.out_of_stock}</b></div>
          </a>`;
        })
        .join('')}</div>
      ${d.sales ? `
      <div class="grid two">
        <div class="card"><div class="card-head"><h2>Sales this month</h2><a class="small" href="#/analytics">Analytics →</a></div><div class="card-pad">${barChart(d.trend)}</div></div>
        <div class="card"><div class="card-head"><h2>Top sellers this month</h2><span class="sub">by revenue</span></div>
          ${d.top_sellers.length ? `<table><tbody>${d.top_sellers
            .map((i) => `<tr class="clickable" data-href="#/item/${i.id}"><td><span class="rank r${i.rank}">${i.rank}</span></td><td>${esc(i.name)}<span class="sub">${esc(i.sku)} · ${catTag(i.category)}</span></td><td class="num">${qty(i.qty)} ${esc(i.unit)}<span class="sub">${money(i.value)}</span></td></tr>`)
            .join('')}</tbody></table>` : '<div class="empty">No sales yet this month</div>'}
        </div>
      </div>` : ''}
      <div class="grid two">
        <div class="card"><div class="card-head"><h2>Needs restocking</h2><span class="sub">at or below reorder level</span></div>
          ${d.low_stock.length ? `<div class="table-wrap"><table><thead><tr><th>Item</th><th class="num">In stock</th><th class="num">Reorder at</th><th></th></tr></thead><tbody>${d.low_stock
            .map((i) => `<tr><td><a href="#/item/${i.id}">${esc(i.name)}</a><span class="sub">${esc(i.sku)} · ${catTag(i.category)}</span></td><td class="num stock ${stockClass(i)}">${qty(i.qty)} ${esc(i.unit)}</td><td class="num">${qty(i.reorder_level)}</td><td class="num">${can('stock', i.category) ? `<button class="btn sm" data-in="${i.id}">Stock in</button>` : ''}</td></tr>`)
            .join('')}</tbody></table></div>` : '<div class="empty">All items are above their reorder level 👍</div>'}
        </div>
        <div class="card"><div class="card-head"><h2>Recent activity</h2><a class="small" href="#/ledger">Ledger →</a></div>
          ${movementsTable(d.recent, { compact: true })}
        </div>
      </div>`;
    bindRowLinks(root);
    $$('[data-in]', root).forEach((b) => b.addEventListener('click', () => stockModal({ itemId: +b.dataset.in, type: 'IN' })));
    $('#quick-in', root)?.addEventListener('click', () => stockModal({ type: 'IN' }));
    $('#quick-out', root)?.addEventListener('click', () => stockModal({ type: 'OUT' }));
  }

  function bindRowLinks(root) {
    $$('tr[data-href]', root).forEach((tr) =>
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button, a, input')) return;
        location.hash = tr.dataset.href;
      })
    );
  }

  function movementsTable(rows, { compact: small = false, showItem = true } = {}) {
    if (!rows.length) return '<div class="empty">No stock movements yet</div>';
    if (small) {
      return `<div class="table-wrap"><table><tbody>${rows
        .map(
          (m) => `<tr><td><a href="#/item/${m.item_id}">${esc(m.name)}</a><span class="sub">${moveBadge(m.type)} ${esc(m.user_name || '')}</span></td>
            <td class="num">${signed(m.qty)} <span class="muted small">${esc(m.unit)}</span><span class="sub">${fmtDateTime(m.created_at)}</span></td></tr>`
        )
        .join('')}</tbody></table></div>`;
    }
    return `<div class="table-wrap"><table><thead><tr><th>When</th>${showItem ? '<th>Item</th>' : ''}<th>Type</th><th class="num">Qty</th>${small ? '' : '<th class="num">Balance</th><th>Reference / party</th><th>Note</th>'}<th>By</th></tr></thead><tbody>${rows
      .map(
        (m) => `<tr>
          <td class="nowrap">${fmtDateTime(m.created_at)}</td>
          ${showItem ? `<td><a href="#/item/${m.item_id}">${esc(m.name)}</a><span class="sub">${esc(m.sku)}${small ? '' : ` · ${catTag(m.category)}`}</span></td>` : ''}
          <td>${moveBadge(m.type)}</td>
          <td class="num">${signed(m.qty)} <span class="muted small">${esc(m.unit)}</span></td>
          ${small ? '' : `<td class="num">${qty(m.balance_after)}</td><td>${esc(m.ref)}${m.party ? `<span class="sub">${esc(m.party)}</span>` : ''}</td><td class="small">${esc(m.note)}</td>`}
          <td class="small nowrap">${esc(m.user_name || '')}</td></tr>`
      )
      .join('')}</tbody></table></div>`;
  }

  // ---------------------------------------------------------------- category
  async function viewCategory(root, cat) {
    if (!can('view', cat)) return (root.innerHTML = '<div class="card card-pad">Your role does not have access to this category.</div>');
    setTitle(catLabel(cat));
    const sellable = state.cats[cat].sellable;
    const filters = { q: '', group: '', low: false, archived: false };
    const summary = await api(`/api/categories/${cat}/summary`);
    const s = summary.stats;
    root.innerHTML = `
      <div class="page-head c-${cat}"><div><h1>${esc(catLabel(cat))}</h1><p>${cat === 'raw' ? 'Timber, boards, surfaces, glass and consumables used on the factory floor.' : cat === 'door' ? 'Finished doors ready for dispatch or the showroom.' : 'Locks, handles, hinges and accessories on display and sale in the showroom.'}</p></div>
        <div class="actions">
          ${can('manageItems', cat) ? '<button class="btn" id="new-item">+ New item</button>' : ''}
          ${can('stock', cat) ? '<button class="btn primary" id="stock-in">Stock in</button><button class="btn" id="stock-out">Stock out</button>' : ''}
          <a class="btn" href="/api/export/items.csv?category=${cat}" download>Export CSV</a>
        </div></div>
      <div class="grid kpis">
        <div class="card kpi"><div class="label">Active items</div><div class="value">${s.items}</div><div class="delta">${summary.groups.length} groups</div></div>
        <div class="card kpi"><div class="label">Stock value (at cost)</div><div class="value">${money(s.stock_value)}</div>${sellable ? `<div class="delta">Retail ${money(s.retail_value)}</div>` : `<div class="delta">${qty(s.units)} units on hand</div>`}</div>
        <div class="card kpi"><div class="label">Low / out of stock</div><div class="value ${s.low_stock + s.out_of_stock ? 'down' : ''}">${s.low_stock} / ${s.out_of_stock}</div><div class="delta">at or below reorder level</div></div>
        <div class="card kpi"><div class="label">${sellable ? 'Sold' : 'Used'} · ${esc(summary.month.label)}</div><div class="value">${sellable ? money(summary.month.revenue) : qty(summary.month.units)}</div><div class="delta">${sellable ? `${qty(summary.month.units)} units, ${summary.month.orders} invoices` : `worth ${money(summary.month.revenue)} at cost`}</div></div>
      </div>
      <div class="card">
        <div class="toolbar">
          <input type="search" id="q" placeholder="Search SKU, name, specs…" aria-label="Search">
          <div class="chips" id="groups"><button class="chip active" data-group="">All</button>${summary.groups
            .map((g) => `<button class="chip" data-group="${esc(g.name)}">${esc(g.name || 'Ungrouped')} (${g.items})</button>`)
            .join('')}</div>
          <span style="flex:1"></span>
          <label class="check"><input type="checkbox" id="low"> Low stock only</label>
          ${can('manageItems', cat) ? '<label class="check"><input type="checkbox" id="archived"> Show archived</label>' : ''}
        </div>
        <div id="items-table"><div class="empty">Loading…</div></div>
      </div>`;

    let items = [];
    const load = async () => {
      const qs = new URLSearchParams({ category: cat, q: filters.q, low: filters.low ? '1' : '', include_archived: filters.archived ? '1' : '' });
      items = await api(`/api/items?${qs}`);
      draw();
    };
    const draw = () => {
      const rows = items.filter((i) => !filters.group || i.item_group === filters.group);
      $('#items-table', root).innerHTML = rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Item</th><th>Group</th><th>Location</th><th class="num">In stock</th><th class="num">Reorder at</th><th class="num">Cost</th>${sellable ? '<th class="num">Price</th>' : ''}<th class="num">Value</th><th></th></tr></thead><tbody>${rows
            .map(
              (i) => `<tr class="clickable" data-href="#/item/${i.id}">
            <td class="nowrap"><b>${esc(i.sku)}</b></td>
            <td>${esc(i.name)} ${i.active ? '' : '<span class="badge">Archived</span>'}${i.specs ? `<span class="sub">${esc(i.specs)}</span>` : ''}</td>
            <td>${esc(i.item_group)}</td><td class="small">${esc(i.location)}</td>
            <td class="num"><span class="stock ${stockClass(i)}">${qty(i.qty)}</span> <span class="muted small">${esc(i.unit)}</span> ${stockBadge(i)}</td>
            <td class="num">${qty(i.reorder_level)}</td>
            <td class="num">${money2(i.cost_price)}</td>
            ${sellable ? `<td class="num">${money2(i.sale_price)}</td>` : ''}
            <td class="num">${money(i.qty * i.cost_price)}</td>
            <td class="num nowrap">${can('stock', cat) && i.active ? `<button class="btn sm ok" data-act="IN" data-id="${i.id}" title="Stock in">+ In</button> <button class="btn sm" data-act="OUT" data-id="${i.id}" title="Stock out">− Out</button>` : ''}</td>
          </tr>`
            )
            .join('')}</tbody></table></div>`
        : '<div class="empty">No items match. ' + (can('manageItems', cat) && !items.length ? 'Add your first item with “New item”.' : '') + '</div>';
      bindRowLinks(root);
      $$('[data-act]', root).forEach((b) =>
        b.addEventListener('click', () => stockModal({ itemId: +b.dataset.id, type: b.dataset.act, category: cat, onDone: () => viewCategory(root, cat) }))
      );
    };
    $('#q', root).addEventListener('input', debounce((e) => ((filters.q = e.target.value), load())));
    $('#low', root).addEventListener('change', (e) => ((filters.low = e.target.checked), load()));
    $('#archived', root)?.addEventListener('change', (e) => ((filters.archived = e.target.checked), load()));
    $$('#groups .chip', root).forEach((c) =>
      c.addEventListener('click', () => {
        $$('#groups .chip', root).forEach((x) => x.classList.toggle('active', x === c));
        filters.group = c.dataset.group;
        draw();
      })
    );
    const refresh = () => viewCategory(root, cat);
    $('#new-item', root)?.addEventListener('click', () => itemModal({ category: cat, groups: summary.groups.map((g) => g.name), onDone: refresh }));
    $('#stock-in', root)?.addEventListener('click', () => stockModal({ type: 'IN', category: cat, onDone: refresh }));
    $('#stock-out', root)?.addEventListener('click', () => stockModal({ type: 'OUT', category: cat, onDone: refresh }));
    await load();
  }

  const UNITS = ['pcs', 'set', 'pair', 'sheet', 'cft', 'sqft', 'm', 'kg', 'ltr', 'box', 'roll'];
  function itemModal({ category, item, groups = [], onDone }) {
    const cat = item ? item.category : category;
    const sellable = state.cats[cat].sellable;
    const v = item || { unit: 'pcs', cost_price: '', sale_price: '', reorder_level: '' };
    openModal({
      title: item ? `Edit ${item.sku}` : `New ${state.cats[cat].short.toLowerCase()} item`,
      wide: true,
      body: `
        <div class="form-grid">
          <div class="field"><label>SKU / code *</label><input name="sku" required maxlength="40" value="${esc(v.sku)}" placeholder="e.g. ${cat === 'raw' ? 'RM-PLY-19' : cat === 'door' ? 'DR-FLUSH-7x3' : 'HW-HINGE-4'}"></div>
          <div class="field" style="grid-column: span 2"><label>Name *</label><input name="name" required maxlength="120" value="${esc(v.name)}"></div>
          <div class="field"><label>Group</label><input name="item_group" list="dl-groups" maxlength="60" value="${esc(v.item_group)}"><datalist id="dl-groups">${groups.filter(Boolean).map((g) => `<option value="${esc(g)}">`).join('')}</datalist></div>
          <div class="field"><label>Unit</label><input name="unit" list="dl-units" maxlength="20" value="${esc(v.unit)}"><datalist id="dl-units">${UNITS.map((u) => `<option value="${u}">`).join('')}</datalist></div>
          <div class="field"><label>Storage location</label><input name="location" maxlength="60" value="${esc(v.location)}"></div>
        </div>
        <div class="field"><label>Specifications</label><input name="specs" maxlength="300" value="${esc(v.specs)}" placeholder="Size, thickness, finish, grade…"></div>
        <div class="form-grid">
          <div class="field"><label>Cost price</label><input name="cost_price" type="number" step="0.01" min="0" value="${esc(v.cost_price)}"></div>
          ${sellable ? `<div class="field"><label>Sale price</label><input name="sale_price" type="number" step="0.01" min="0" value="${esc(v.sale_price)}"></div>` : ''}
          <div class="field"><label>Reorder level</label><input name="reorder_level" type="number" step="any" min="0" value="${esc(v.reorder_level)}"></div>
          ${item ? '' : '<div class="field"><label>Opening stock</label><input name="opening_qty" type="number" step="any" min="0" placeholder="0"></div>'}
        </div>
        ${item ? `<label class="check"><input type="checkbox" name="active" ${item.active ? 'checked' : ''}> Active (uncheck to archive this item)</label>` : ''}`,
      onSubmit: async (vals) => {
        const body = { ...vals, category: cat };
        if (item) body.active = vals.active === 'on';
        const saved = item ? await api(`/api/items/${item.id}`, { method: 'PUT', body }) : await api('/api/items', { method: 'POST', body });
        toast(item ? 'Item updated' : `${saved.sku} created`, 'ok');
        onDone && onDone(saved);
      },
    });
  }

  async function stockModal({ itemId, type = 'IN', category, onDone }) {
    const cats = (state.perms.stock || []).filter((c) => !category || c === category);
    const lists = await Promise.all(cats.map((c) => api(`/api/items?category=${c}`)));
    const items = lists.flat();
    const preset = itemId ? items.find((i) => i.id === itemId) : null;
    if (itemId && !preset) return toast('You cannot move stock for this item', 'error');
    const form = openModal({
      title: preset ? `Update stock · ${preset.name}` : 'Update stock',
      submitLabel: 'Save movement',
      body: `
        <div class="type-tabs">
          <label><input type="radio" name="type" value="IN" ${type === 'IN' ? 'checked' : ''}><span>＋ Stock in</span></label>
          <label><input type="radio" name="type" value="OUT" ${type === 'OUT' ? 'checked' : ''}><span>− Stock out</span></label>
          <label><input type="radio" name="type" value="ADJUST" ${type === 'ADJUST' ? 'checked' : ''}><span>⟳ Stock count</span></label>
        </div>
        ${preset ? `<input type="hidden" name="item_id" value="${preset.id}">` : `<div class="field"><label>Item *</label>${itemPickerHtml('item_id', items)}</div>`}
        <div class="stock-hint" id="hint">${preset ? hint(preset) : 'Pick an item to see its current stock.'}</div>
        <div class="form-grid">
          <div class="field"><label id="qty-label">Quantity *</label><input name="qty" type="number" step="any" min="0" required></div>
          <div class="field"><label id="party-label">Supplier</label><input name="party" maxlength="100"></div>
          <div class="field"><label id="ref-label">Bill / GRN no.</label><input name="ref" maxlength="60"></div>
        </div>
        <div class="field"><label id="note-label">Note</label><textarea name="note" maxlength="300" rows="2"></textarea></div>`,
      onSubmit: async (v) => {
        if (!v.item_id) throw new Error('Choose an item from the list');
        const r = await api('/api/stock/move', { method: 'POST', body: v });
        toast(`${r.item.name}: ${r.delta > 0 ? '+' : ''}${qty(r.delta)} → ${qty(r.balance)} ${r.item.unit}`, 'ok');
        if (onDone) onDone();
        else router();
      },
    });
    function hint(it) {
      return `<b>${esc(it.name)}</b> · in stock <b class="stock ${stockClass(it)}">${qty(it.qty)} ${esc(it.unit)}</b> · reorder at ${qty(it.reorder_level)}`;
    }
    const syncType = () => {
      const t = $('input[name=type]:checked', form).value;
      $('#qty-label', form).textContent = t === 'ADJUST' ? 'Counted quantity (physical stock) *' : 'Quantity *';
      $('#party-label', form).textContent = t === 'IN' ? 'Supplier' : t === 'OUT' ? 'Issued to (dept / person)' : 'Counted by';
      $('#ref-label', form).textContent = t === 'IN' ? 'Bill / GRN no.' : t === 'OUT' ? 'Issue slip / job no.' : 'Count sheet no.';
      $('#note-label', form).textContent = t === 'ADJUST' ? 'Reason for difference *' : 'Note';
    };
    $$('input[name=type]', form).forEach((r) => r.addEventListener('change', syncType));
    syncType();
    bindPickers(form, items, (it) => ($('#hint', form).innerHTML = it ? hint(it) : 'Pick an item to see its current stock.'));
  }

  // ---------------------------------------------------------------- item detail
  async function viewItem(root, id) {
    const { item, monthly } = await api(`/api/items/${id}`);
    const hist = await api(`/api/movements?item_id=${id}&limit=100`);
    setTitle(item.name);
    const sellable = state.cats[item.category].sellable;
    const months = [];
    const now = new Date();
    for (let k = 11; k >= 0; k--) {
      const d = new Date(now.getFullYear(), now.getMonth() - k, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const m = monthly.find((x) => x.month === key);
      months.push({ label: d.toLocaleDateString(CFG.locale, { month: 'short' }), units: m ? m.qty : 0, revenue: m ? m.revenue : 0 });
    }
    root.innerHTML = `
      <p><a href="#/c/${item.category}">← ${esc(catLabel(item.category))}</a></p>
      <div class="page-head c-${item.category}"><div><h1>${esc(item.name)} ${item.active ? '' : '<span class="badge">Archived</span>'}</h1><p>${esc(item.sku)} · ${catTag(item.category)} ${item.item_group ? `· ${esc(item.item_group)}` : ''}</p></div>
        <div class="actions">
          ${can('stock', item.category) && item.active ? '<button class="btn primary" data-t="IN">Stock in</button><button class="btn" data-t="OUT">Stock out</button><button class="btn" data-t="ADJUST">Stock count</button>' : ''}
          ${can('manageItems', item.category) ? '<button class="btn" id="edit">Edit</button>' : ''}
        </div></div>
      <div class="grid kpis">
        <div class="card kpi"><div class="label">In stock</div><div class="value stock ${stockClass(item)}">${qty(item.qty)} <span class="small muted">${esc(item.unit)}</span></div><div class="delta">Reorder at ${qty(item.reorder_level)} ${stockBadge(item)}</div></div>
        <div class="card kpi"><div class="label">Stock value</div><div class="value">${money(item.qty * item.cost_price)}</div><div class="delta">Cost ${money2(item.cost_price)} / ${esc(item.unit)}</div></div>
        ${sellable ? `<div class="card kpi"><div class="label">Sale price</div><div class="value">${money2(item.sale_price)}</div><div class="delta">Margin ${item.sale_price ? (((item.sale_price - item.cost_price) / item.sale_price) * 100).toFixed(1) : 0}%</div></div>
        <div class="card kpi"><div class="label">Sold · last 12 months</div><div class="value">${qty(months.reduce((s, m) => s + m.units, 0))}</div><div class="delta">${money(months.reduce((s, m) => s + m.revenue, 0))}</div></div>` : ''}
      </div>
      <div class="grid two">
        <div class="card card-pad"><h2 style="margin-bottom:12px">Details</h2>
          <table><tbody>
            <tr><td class="muted">Specifications</td><td>${esc(item.specs) || '—'}</td></tr>
            <tr><td class="muted">Location</td><td>${esc(item.location) || '—'}</td></tr>
            <tr><td class="muted">Unit</td><td>${esc(item.unit)}</td></tr>
            <tr><td class="muted">Created</td><td>${fmtDate(item.created_at)}</td></tr>
            <tr><td class="muted">Last change</td><td>${fmtDateTime(item.updated_at)}</td></tr>
          </tbody></table></div>
        ${sellable ? `<div class="card"><div class="card-head"><h2>Units sold per month</h2></div><div class="card-pad">${barChart(months, { key: 'units', format: (v) => qty(v) })}</div></div>` : ''}
      </div>
      <div class="card"><div class="card-head"><h2>Stock history</h2><span class="sub">${hist.total} movements</span><a class="btn sm" href="/api/export/movements.csv?item_id=${item.id}" download>Export CSV</a></div>${movementsTable(hist.rows, { showItem: false })}</div>`;
    const refresh = () => viewItem(root, id);
    $$('[data-t]', root).forEach((b) => b.addEventListener('click', () => stockModal({ itemId: item.id, type: b.dataset.t, category: item.category, onDone: refresh })));
    $('#edit', root)?.addEventListener('click', () => itemModal({ item, onDone: refresh }));
  }

  // ---------------------------------------------------------------- sales
  async function viewSales(root) {
    if (!can('sell')) return (root.innerHTML = '<div class="card card-pad">Your role cannot record sales.</div>');
    setTitle('Sales & invoices');
    const lists = await Promise.all(state.perms.sell.map((c) => api(`/api/items?category=${c}`)));
    const items = lists.flat();
    root.innerHTML = `
      <div class="page-head"><div><h1>Sales & invoices</h1><p>Record a sale; stock is reduced automatically and the sale feeds the best-seller analytics.</p></div></div>
      <div class="pos">
        <div class="card">
          <div class="card-head"><h2>New sale</h2><button class="btn sm ghost" id="clear-cart">Clear</button></div>
          <form class="add-line" id="add-line">
            <div class="field"><label>Item</label>${itemPickerHtml('item_id', items)}</div>
            <div class="field"><label>Qty</label><input name="qty" type="number" step="any" min="0" value="1"></div>
            <div class="field"><label>Unit price</label><input name="price" type="number" step="0.01" min="0"></div>
            <button class="btn primary" type="submit">Add</button>
          </form>
          <div id="cart"></div>
        </div>
        <form class="card card-pad" id="checkout">
          <h2 style="margin-bottom:12px">Customer & payment</h2>
          <div class="form-error" hidden></div>
          <div class="form-grid">
            <div class="field"><label>Customer name</label><input name="customer_name" maxlength="100"></div>
            <div class="field"><label>Phone</label><input name="customer_phone" maxlength="30" inputmode="tel"></div>
            <div class="field"><label>Channel</label><select name="channel">${state.channels.map((c) => `<option value="${c}">${c[0].toUpperCase() + c.slice(1)}</option>`).join('')}</select></div>
            <div class="field"><label>Payment</label><select name="payment_method">${state.payments.map((c) => `<option value="${c}">${c.toUpperCase()}</option>`).join('')}</select></div>
          </div>
          <div class="field"><label>Discount</label><input name="discount" type="number" step="0.01" min="0" value="0"></div>
          <div class="field"><label>Note</label><input name="note" maxlength="300"></div>
          <div class="totals" id="totals"></div>
          <button class="btn primary" style="width:100%" type="submit" id="complete">Complete sale</button>
        </form>
      </div>
      <div class="card">
        <div class="card-head"><h2>Recent invoices</h2></div>
        <div class="toolbar"><input type="search" id="sq" placeholder="Invoice no., customer, phone"><label class="check">From <input type="date" id="sfrom"></label><label class="check">To <input type="date" id="sto"></label></div>
        <div id="sales-list"><div class="empty">Loading…</div></div>
      </div>`;

    const addForm = $('#add-line', root);
    const checkout = $('#checkout', root);
    bindPickers(addForm, items, (it) => {
      if (it) addForm.price.value = it.sale_price;
    });
    const drawCart = () => {
      const cart = state.cart;
      $('#cart', root).innerHTML = cart.length
        ? `<div class="table-wrap"><table><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Total</th><th></th></tr></thead><tbody>${cart
            .map((l, i) => {
              const it = items.find((x) => x.id === l.item_id);
              const short = it && l.qty > it.qty;
              return `<tr><td>${esc(it ? it.name : l.item_id)}<span class="sub">${esc(it ? it.sku : '')} · ${it ? `${qty(it.qty)} ${esc(it.unit)} in stock` : ''} ${short ? '<span class="badge bad">Not enough stock</span>' : ''}</span></td>
                <td class="num"><input class="inline" type="number" step="any" min="0" data-i="${i}" data-k="qty" value="${l.qty}"></td>
                <td class="num"><input class="inline" type="number" step="0.01" min="0" data-i="${i}" data-k="unit_price" value="${l.unit_price}"></td>
                <td class="num">${money2(l.qty * l.unit_price)}</td><td><button class="btn sm ghost danger" data-rm="${i}" aria-label="Remove">✕</button></td></tr>`;
            })
            .join('')}</tbody></table></div>`
        : '<div class="empty">Add items to start an invoice</div>';
      const sub = cart.reduce((s, l) => s + l.qty * l.unit_price, 0);
      const disc = Number(checkout.discount.value) || 0;
      $('#totals', root).innerHTML = `<div><span>Subtotal (${cart.length} line${cart.length === 1 ? '' : 's'})</span><span>${money2(sub)}</span></div><div><span>Discount</span><span>− ${money2(disc)}</span></div><div class="grand"><span>Total</span><span>${money2(Math.max(sub - disc, 0))}</span></div>`;
      $$('[data-rm]', root).forEach((b) => b.addEventListener('click', () => (state.cart.splice(+b.dataset.rm, 1), drawCart())));
      $$('input.inline', root).forEach((inp) =>
        inp.addEventListener('change', () => {
          state.cart[+inp.dataset.i][inp.dataset.k] = Number(inp.value) || 0;
          drawCart();
        })
      );
    };
    addForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const id = Number(addForm.item_id.value);
      const it = items.find((x) => x.id === id);
      if (!it) return toast('Choose an item from the list', 'error');
      const q = Number(addForm.qty.value);
      if (!(q > 0)) return toast('Quantity must be more than 0', 'error');
      const existing = state.cart.find((l) => l.item_id === id);
      if (existing) existing.qty += q;
      else state.cart.push({ item_id: id, qty: q, unit_price: addForm.price.value === '' ? it.sale_price : Number(addForm.price.value) });
      addForm.reset();
      addForm.qty.value = 1;
      addForm.item_id.value = '';
      $('.item-picker', addForm).focus();
      drawCart();
    });
    checkout.discount.addEventListener('input', drawCart);
    $('#clear-cart', root).addEventListener('click', () => ((state.cart = []), drawCart()));
    checkout.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('.form-error', checkout);
      err.hidden = true;
      if (!state.cart.length) return toast('Add at least one item', 'error');
      const btn = $('#complete', root);
      btn.disabled = true;
      try {
        const sale = await api('/api/sales', { method: 'POST', body: { ...Object.fromEntries(new FormData(checkout)), lines: state.cart } });
        state.cart = [];
        checkout.reset();
        toast(`Sale ${sale.invoice_no} saved`, 'ok');
        invoiceModal(sale);
        // refresh stock numbers shown in the picker
        const fresh = (await Promise.all(state.perms.sell.map((c) => api(`/api/items?category=${c}`)))).flat();
        items.splice(0, items.length, ...fresh);
        drawCart();
        loadSales();
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    const loadSales = async () => {
      const qs = new URLSearchParams({ q: $('#sq', root).value, from: $('#sfrom', root).value, to: $('#sto', root).value, limit: 50 });
      const r = await api(`/api/sales?${qs}`);
      $('#sales-list', root).innerHTML = r.rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Channel</th><th class="num">Items</th><th class="num">Total</th><th>Status</th><th>By</th></tr></thead><tbody>${r.rows
            .map(
              (s) => `<tr class="clickable" data-sale="${s.id}"><td><b>${esc(s.invoice_no)}</b></td><td class="nowrap">${fmtDateTime(s.created_at)}</td><td>${esc(s.customer_name || '—')}<span class="sub">${esc(s.customer_phone)}</span></td><td>${esc(s.channel)}</td><td class="num">${s.line_count}</td><td class="num">${money2(s.total)}</td><td>${s.status === 'void' ? '<span class="badge bad">Void</span>' : '<span class="badge ok">Paid</span>'}</td><td class="small">${esc(s.user_name || '')}</td></tr>`
            )
            .join('')}</tbody></table></div><p class="muted small" style="padding:0 16px">Showing ${r.rows.length} of ${r.total}</p>`
        : '<div class="empty">No invoices found</div>';
      $$('[data-sale]', root).forEach((tr) => tr.addEventListener('click', async () => invoiceModal(await api(`/api/sales/${tr.dataset.sale}`), loadSales)));
    };
    $('#sq', root).addEventListener('input', debounce(loadSales));
    $('#sfrom', root).addEventListener('change', loadSales);
    $('#sto', root).addEventListener('change', loadSales);
    drawCart();
    await loadSales();
  }

  function invoiceHtml(s) {
    return `<div class="invoice">
      <div class="inv-head"><div><h2>${esc(CFG.companyName)}</h2><div class="small">${esc(CFG.companyAddress || '')}<br>${esc(CFG.companyPhone || '')}${CFG.taxId ? `<br>Tax ID: ${esc(CFG.taxId)}` : ''}</div></div>
        <div style="text-align:right"><h2>${s.status === 'void' ? 'VOID ' : ''}Invoice</h2><div class="small"><b>${esc(s.invoice_no)}</b><br>${fmtDateTime(s.created_at)}<br>${esc(s.channel)} · ${esc(String(s.payment_method).toUpperCase())}</div></div></div>
      ${s.customer_name || s.customer_phone ? `<p class="small"><b>Bill to:</b> ${esc(s.customer_name)} ${esc(s.customer_phone)}</p>` : ''}
      <table><thead><tr><th>#</th><th>Item</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead><tbody>${s.lines
        .map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.name)}<span class="sub">${esc(l.sku)}</span></td><td class="num">${qty(l.qty)} ${esc(l.unit)}</td><td class="num">${money2(l.unit_price)}</td><td class="num">${money2(l.line_total)}</td></tr>`)
        .join('')}</tbody></table>
      <div class="totals" style="max-width:280px;margin-left:auto"><div><span>Subtotal</span><span>${money2(s.subtotal)}</span></div><div><span>Discount</span><span>− ${money2(s.discount)}</span></div><div class="grand"><span>Total</span><span>${money2(s.total)}</span></div></div>
      ${s.note ? `<p class="small">Note: ${esc(s.note)}</p>` : ''}
      ${s.status === 'void' ? `<p class="small down">Voided: ${esc(s.void_reason)}</p>` : ''}
      <p class="small muted">Served by ${esc(s.user_name || '')}. Thank you for your business.</p></div>`;
  }

  function invoiceModal(sale, onChange) {
    const form = openModal({
      title: `Invoice ${sale.invoice_no}`,
      wide: true,
      body: invoiceHtml(sale),
      footer: `${can('voidSales') && sale.status !== 'void' ? '<button type="button" class="btn danger" id="void">Void sale</button><span style="flex:1"></span>' : ''}<button type="button" class="btn" data-close>Close</button><button type="button" class="btn primary" id="print">Print</button>`,
    });
    $('#print', form).addEventListener('click', () => {
      $('#print-area').innerHTML = invoiceHtml(sale);
      window.print();
    });
    $('#void', form)?.addEventListener('click', async () => {
      const reason = await confirmBox('Void this sale?', `Stock for ${sale.invoice_no} will be returned and the sale removed from analytics.`, { danger: true, confirmLabel: 'Void sale', withReason: true });
      if (!reason) return;
      try {
        await api(`/api/sales/${sale.id}/void`, { method: 'POST', body: { reason } });
        toast('Sale voided and stock returned', 'ok');
        onChange && onChange();
      } catch (ex) {
        toast(ex.message, 'error');
      }
    });
  }

  // ---------------------------------------------------------------- production
  async function viewProduction(root) {
    if (!can('production')) return (root.innerHTML = '<div class="card card-pad">Your role cannot record production.</div>');
    setTitle('Production');
    const [doors, raws, runs] = await Promise.all([api('/api/items?category=door'), api('/api/items?category=raw'), api('/api/production?limit=30')]);
    root.innerHTML = `
      <div class="page-head"><div><h1>Production</h1><p>Record a finished batch: raw materials used are deducted and finished doors are added in one step.</p></div></div>
      <form class="card" id="prod">
        <div class="card-head"><h2>New production entry</h2></div>
        <div class="card-pad">
          <div class="form-error" hidden></div>
          <div class="form-grid">
            <div class="field" style="grid-column: span 2"><label>Finished door produced *</label>${itemPickerHtml('output_item_id', doors)}</div>
            <div class="field"><label>Quantity produced *</label><input name="output_qty" type="number" step="any" min="0" required></div>
          </div>
          <h3 style="margin:8px 0">Raw materials used</h3>
          <div id="inputs"></div>
          <button type="button" class="btn sm" id="add-input">+ Add material</button>
          <div class="field" style="margin-top:12px"><label>Note</label><input name="note" maxlength="300" placeholder="Batch no., line, supervisor…"></div>
          <button class="btn primary" type="submit">Save production</button>
        </div>
      </form>
      <div class="card" style="margin-top:16px"><div class="card-head"><h2>Recent production</h2></div>
        ${runs.length ? `<div class="table-wrap"><table><thead><tr><th>Ref</th><th>Date</th><th>Produced</th><th>Materials used</th><th>Note</th><th>By</th></tr></thead><tbody>${runs
          .map((r) => `<tr><td><b>${esc(r.ref)}</b></td><td class="nowrap">${fmtDateTime(r.created_at)}</td><td><a href="#/item/${r.output_item_id}">${qty(r.output_qty)} × ${esc(r.name)}</a></td><td class="small">${r.inputs.map((i) => `${qty(i.qty)} ${esc(i.unit)} ${esc(i.name)}`).join(', ') || '—'}</td><td class="small">${esc(r.note)}</td><td class="small">${esc(r.user_name || '')}</td></tr>`)
          .join('')}</tbody></table></div>` : '<div class="empty">No production recorded yet</div>'}
      </div>`;
    const form = $('#prod', root);
    bindPickers($('.form-grid', form), doors);
    let n = 0;
    const addRow = () => {
      const row = document.createElement('div');
      row.className = 'form-grid';
      row.innerHTML = `<div class="field" style="grid-column: span 2">${itemPickerHtml(`raw_${n}`, raws, { placeholder: 'Raw material…' })}<span class="small muted" data-avail></span></div>
        <div class="field" style="display:flex;gap:6px"><input name="rawqty_${n}" type="number" step="any" min="0" placeholder="Qty used"><button type="button" class="btn ghost danger" aria-label="Remove">✕</button></div>`;
      $('#inputs', root).append(row);
      bindPickers(row, raws, (it) => ($('[data-avail]', row).textContent = it ? `Available: ${qty(it.qty)} ${it.unit}` : ''));
      $('button', row).addEventListener('click', () => row.remove());
      n++;
    };
    addRow();
    $('#add-input', root).addEventListener('click', addRow);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(form));
      const err = $('.form-error', form);
      err.hidden = true;
      const inputs = Object.keys(v)
        .filter((k) => k.startsWith('raw_') && v[k])
        .map((k) => ({ item_id: Number(v[k]), qty: Number(v[`rawqty_${k.slice(4)}`]) }));
      try {
        if (!v.output_item_id) throw new Error('Choose the finished door from the list');
        const r = await api('/api/production', { method: 'POST', body: { output_item_id: Number(v.output_item_id), output_qty: v.output_qty, inputs, note: v.note } });
        toast(`${r.ref}: ${qty(r.output_qty)} × ${r.output.name} added to stock`, 'ok');
        viewProduction(root);
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      }
    });
  }

  // ---------------------------------------------------------------- analytics
  const analyticsState = { period: 'month', offset: 0, category: '', sort: '' };
  async function viewAnalytics(root) {
    if (!can('reports')) return (root.innerHTML = '<div class="card card-pad">Your role cannot view analytics.</div>');
    setTitle('Analytics');
    const st = analyticsState;
    const viewCats = state.perms.view;
    root.innerHTML = `
      <div class="page-head"><div><h1>Analytics</h1><p>Best to worst selling items by week, month or year. Raw materials rank by how much is used.</p></div>
        <div class="actions"><a class="btn" id="csv" download>Export CSV</a></div></div>
      <div class="card card-pad" style="margin-bottom:16px;display:flex;flex-wrap:wrap;gap:12px;align-items:center">
        <div class="seg" id="period">${['week', 'month', 'year'].map((p) => `<button data-p="${p}" class="${st.period === p ? 'active' : ''}">${p[0].toUpperCase() + p.slice(1)}</button>`).join('')}</div>
        <div class="period-nav"><button class="btn sm" id="prev" aria-label="Previous period">‹</button><span class="lbl" id="plabel">…</span><button class="btn sm" id="next" aria-label="Next period">›</button><button class="btn sm ghost" id="now">Current</button></div>
        <span style="flex:1"></span>
        <select id="cat" style="width:auto"><option value="">All sales</option>${viewCats.map((c) => `<option value="${c}" ${st.category === c ? 'selected' : ''}>${esc(catLabel(c))}${state.cats[c].sellable ? '' : ' (usage)'}</option>`).join('')}</select>
        <select id="sort" style="width:auto"><option value="">Auto rank</option><option value="qty" ${st.sort === 'qty' ? 'selected' : ''}>Rank by quantity</option><option value="value" ${st.sort === 'value' ? 'selected' : ''}>Rank by value</option></select>
      </div>
      <div id="an-body"><div class="empty">Loading…</div></div>`;
    const reload = () => viewAnalytics(root);
    $$('#period button', root).forEach((b) => b.addEventListener('click', () => ((st.period = b.dataset.p), (st.offset = 0), reload())));
    $('#prev', root).addEventListener('click', () => (st.offset--, reload()));
    $('#next', root).addEventListener('click', () => (st.offset++, reload()));
    $('#now', root).addEventListener('click', () => ((st.offset = 0), reload()));
    $('#cat', root).addEventListener('change', (e) => ((st.category = e.target.value), reload()));
    $('#sort', root).addEventListener('change', (e) => ((st.sort = e.target.value), reload()));
    $('#next', root).disabled = st.offset >= 0;

    const qs = new URLSearchParams({ period: st.period, offset: st.offset, category: st.category, sort: st.sort });
    const [rk, tr] = await Promise.all([api(`/api/reports/ranking?${qs}`), api(`/api/reports/trend?${qs}`)]);
    $('#plabel', root).textContent = rk.range.label;
    $('#csv', root).href = `/api/export/ranking.csv?${qs}`;
    const t = rk.totals;
    const p = rk.previous ? rk.previous.totals : {};
    const usage = rk.usage;
    const sold = rk.items.filter((i) => i.qty > 0);
    const unsold = rk.items.filter((i) => i.qty === 0);
    const byVal = rk.sort === 'value';
    const metric = (i) => (byVal ? money(i.value) : `${qty(i.qty)} ${esc(i.unit)}`);
    const listCard = (title, arr, cls) =>
      `<div class="card"><div class="card-head"><h2>${title}</h2><span class="sub">${esc(rk.range.label)}</span></div>${arr.length ? `<table><tbody>${arr
        .map((i) => `<tr class="clickable" data-href="#/item/${i.id}"><td style="width:40px"><span class="rank ${cls === 'top' ? `r${i.rank}` : ''}">${i.rank}</span></td><td>${esc(i.name)}<span class="sub">${esc(i.sku)} · ${catTag(i.category)}</span></td><td class="num">${metric(i)}<span class="sub">${byVal ? `${qty(i.qty)} ${esc(i.unit)}` : money(i.value)}</span></td></tr>`)
        .join('')}</tbody></table>` : '<div class="empty">Nothing to show</div>'}</div>`;

    $('#an-body', root).innerHTML = `
      <div class="grid kpis">
        <div class="card kpi"><div class="label">${usage ? 'Material used (at cost)' : 'Revenue'}</div><div class="value">${money(t.revenue)}</div>${deltaHtml(t.revenue, p.revenue, `vs ${rk.previous ? rk.previous.label : ''}`)}</div>
        <div class="card kpi"><div class="label">${usage ? 'Units used' : 'Units sold'}</div><div class="value">${qty(t.units)}</div>${deltaHtml(t.units, p.units)}</div>
        <div class="card kpi"><div class="label">${usage ? 'Issues / batches' : 'Invoices'}</div><div class="value">${t.orders}</div>${deltaHtml(t.orders, p.orders)}</div>
        ${usage ? '' : `<div class="card kpi"><div class="label">Average invoice</div><div class="value">${money(t.avg_order)}</div>${deltaHtml(t.avg_order, p.avg_order)}</div>`}
      </div>
      <div class="card" style="margin-bottom:16px"><div class="card-head"><h2>${usage ? 'Material usage' : 'Sales'} · ${esc(rk.range.label)}</h2><span class="sub">${st.period === 'year' ? 'per month' : 'per day'}</span></div><div class="card-pad">${barChart(tr.points)}</div></div>
      <div class="grid two">
        ${listCard(usage ? 'Most used' : 'Best sellers', sold.slice(0, 5), 'top')}
        ${listCard(usage ? 'Least used' : 'Slowest movers', [...unsold.slice(-5).reverse(), ...sold.slice(-Math.max(0, 5 - unsold.length)).reverse()].slice(0, 5), 'bottom')}
      </div>
      <div class="card">
        <div class="card-head"><h2>Full ranking: ${usage ? 'most to least used' : 'best to worst selling'}</h2><span class="sub">ranked by ${byVal ? 'value' : 'quantity'} · ${rk.items.length} items</span></div>
        ${rk.items.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Item</th><th>Category</th><th class="num">${usage ? 'Qty used' : 'Qty sold'}</th><th class="num">${usage ? 'Value' : 'Revenue'}</th><th>Share</th><th class="num">vs previous</th><th class="num">In stock</th></tr></thead><tbody>${rk.items
          .map(
            (i) => `<tr class="clickable" data-href="#/item/${i.id}">
              <td><span class="rank ${i.qty > 0 && i.rank <= 3 ? `r${i.rank}` : ''}">${i.rank}</span></td>
              <td>${esc(i.name)}<span class="sub">${esc(i.sku)}${i.item_group ? ` · ${esc(i.item_group)}` : ''}</span></td>
              <td>${catTag(i.category)}</td>
              <td class="num">${qty(i.qty)} <span class="muted small">${esc(i.unit)}</span> ${i.qty === 0 ? `<span class="badge warn">${usage ? 'Not used' : 'No sales'}</span>` : ''}</td>
              <td class="num">${money(i.value)}</td>
              <td><div class="share"><div class="bar"><i style="width:${Math.min(i.share, 100)}%"></i></div><span class="small">${i.share}%</span></div></td>
              <td class="num">${i.change_pct == null ? '<span class="badge info">New</span>' : i.change_pct === 0 ? '<span class="muted">—</span>' : `<span class="${i.change_pct > 0 ? 'up' : 'down'}">${i.change_pct > 0 ? '▲' : '▼'} ${Math.abs(i.change_pct)}%</span>`}<span class="sub">prev ${qty(i.prev_qty)}</span></td>
              <td class="num"><span class="stock ${stockClass({ qty: i.stock, reorder_level: i.reorder_level })}">${qty(i.stock)}</span></td></tr>`
          )
          .join('')}</tbody></table></div>` : '<div class="empty">No items in this view</div>'}
      </div>`;
    bindRowLinks(root);
  }

  // ---------------------------------------------------------------- ledger
  async function viewLedger(root) {
    setTitle('Stock ledger');
    const f = { category: '', type: '', from: '', to: '', q: '', offset: 0 };
    root.innerHTML = `
      <div class="page-head"><div><h1>Stock ledger</h1><p>Every stock movement with who made it and when. Entries cannot be edited, so the history stays trustworthy.</p></div>
        <div class="actions"><a class="btn" id="csv" download>Export CSV</a></div></div>
      <div class="card">
        <div class="toolbar">
          <input type="search" id="q" placeholder="SKU, item, reference, party">
          <select id="cat" style="width:auto"><option value="">All categories</option>${state.perms.view.map((c) => `<option value="${c}">${esc(catLabel(c))}</option>`).join('')}</select>
          <select id="type" style="width:auto"><option value="">All types</option>${Object.entries(MOVE_LABELS).map(([k, v]) => `<option value="${k}">${v[0]}</option>`).join('')}</select>
          <label class="check">From <input type="date" id="from"></label><label class="check">To <input type="date" id="to"></label>
        </div>
        <div id="rows"><div class="empty">Loading…</div></div>
      </div>`;
    const load = async () => {
      const qs = new URLSearchParams({ ...f, limit: 100 });
      $('#csv', root).href = `/api/export/movements.csv?${new URLSearchParams({ ...f, offset: '' })}`;
      const r = await api(`/api/movements?${qs}`);
      $('#rows', root).innerHTML =
        movementsTable(r.rows) +
        `<div class="toolbar" style="border:0;justify-content:space-between"><span class="muted small">${r.total ? `${f.offset + 1}–${f.offset + r.rows.length} of ${r.total}` : ''}</span><span class="actions"><button class="btn sm" id="pg-prev" ${f.offset ? '' : 'disabled'}>‹ Newer</button><button class="btn sm" id="pg-next" ${f.offset + r.rows.length < r.total ? '' : 'disabled'}>Older ›</button></span></div>`;
      $('#pg-prev', root).addEventListener('click', () => ((f.offset = Math.max(0, f.offset - 100)), load()));
      $('#pg-next', root).addEventListener('click', () => ((f.offset += 100), load()));
    };
    const set = (k) => (e) => ((f[k] = e.target.value), (f.offset = 0), load());
    $('#q', root).addEventListener('input', debounce(set('q')));
    ['cat', 'type', 'from', 'to'].forEach((id) => $(`#${id}`, root).addEventListener('change', set(id === 'cat' ? 'category' : id)));
    await load();
  }

  // ---------------------------------------------------------------- users
  async function viewUsers(root) {
    if (!can('users')) return (root.innerHTML = '<div class="card card-pad">Only administrators can manage users.</div>');
    setTitle('Users & roles');
    const [users, audit] = await Promise.all([api('/api/users'), api('/api/audit?limit=30')]);
    const ROLE_HELP = {
      admin: 'Everything, including users and backups',
      manager: 'All stock, sales, production, analytics and backups',
      store: 'Raw materials and finished doors: stock in/out, production',
      sales: 'Showroom hardware stock, selling doors and hardware',
    };
    root.innerHTML = `
      <div class="page-head"><div><h1>Users & roles</h1><p>Each person gets their own login. Their role decides which categories and dashboards they see.</p></div>
        <div class="actions"><button class="btn primary" id="add">+ Add user</button></div></div>
      <div class="grid kpis">${Object.entries(state.roles).map(([k, v]) => `<div class="card kpi"><div class="label">${esc(v)}</div><div class="small" style="margin-top:4px">${esc(ROLE_HELP[k] || '')}</div></div>`).join('')}</div>
      <div class="card" style="margin-bottom:16px"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr></thead><tbody>${users
        .map((u) => `<tr><td><b>${esc(u.full_name)}</b></td><td>${esc(u.username)}</td><td>${esc(state.roles[u.role])}</td><td>${u.active ? '<span class="badge ok">Active</span>' : '<span class="badge">Disabled</span>'} ${u.must_change_password ? '<span class="badge warn">Must change password</span>' : ''}</td><td class="small">${u.last_login_at ? fmtDateTime(u.last_login_at) : 'Never'}</td><td class="num"><button class="btn sm" data-edit="${u.id}">Edit</button></td></tr>`)
        .join('')}</tbody></table></div></div>
      <div class="card"><div class="card-head"><h2>Audit log</h2><span class="sub">latest 30 events</span></div>
        <div class="table-wrap"><table><thead><tr><th>When</th><th>User</th><th>Action</th><th>Detail</th></tr></thead><tbody>${audit
          .map((a) => `<tr><td class="nowrap small">${fmtDateTime(a.created_at)}</td><td class="small">${esc(a.user_name || '')}</td><td><span class="badge">${esc(a.action)}</span></td><td class="small"><code>${esc(a.detail)}</code></td></tr>`)
          .join('')}</tbody></table></div></div>`;
    const roleOpts = (sel) => Object.entries(state.roles).map(([k, v]) => `<option value="${k}" ${k === sel ? 'selected' : ''}>${esc(v)}</option>`).join('');
    $('#add', root).addEventListener('click', () =>
      openModal({
        title: 'Add user',
        body: `<div class="form-grid"><div class="field"><label>Full name *</label><input name="full_name" required maxlength="80"></div><div class="field"><label>Username *</label><input name="username" required maxlength="40" autocomplete="off"></div></div>
          <div class="form-grid"><div class="field"><label>Role *</label><select name="role">${roleOpts('store')}</select></div><div class="field"><label>Temporary password * (min 8)</label><input name="password" type="text" required minlength="8" autocomplete="off"></div></div>
          <p class="small muted">They will be asked to choose their own password at first sign-in.</p>`,
        submitLabel: 'Create user',
        onSubmit: async (v) => {
          await api('/api/users', { method: 'POST', body: v });
          toast('User created', 'ok');
          viewUsers(root);
        },
      })
    );
    $$('[data-edit]', root).forEach((b) =>
      b.addEventListener('click', () => {
        const u = users.find((x) => x.id === +b.dataset.edit);
        openModal({
          title: `Edit ${u.username}`,
          body: `<div class="field"><label>Full name</label><input name="full_name" value="${esc(u.full_name)}" maxlength="80"></div>
            <div class="field"><label>Role</label><select name="role">${roleOpts(u.role)}</select></div>
            <div class="field"><label>Reset password (leave blank to keep)</label><input name="password" type="text" minlength="8" autocomplete="off"></div>
            <label class="check"><input type="checkbox" name="active" ${u.active ? 'checked' : ''}> Account active</label>`,
          onSubmit: async (v) => {
            await api(`/api/users/${u.id}`, { method: 'PUT', body: { full_name: v.full_name, role: v.role, password: v.password || undefined, active: v.active === 'on' } });
            toast('User updated', 'ok');
            viewUsers(root);
          },
        });
      })
    );
  }

  // ---------------------------------------------------------------- account
  async function viewAccount(root) {
    setTitle('My account');
    const u = state.me;
    root.innerHTML = `
      <div class="page-head"><div><h1>My account</h1><p>${esc(u.full_name)} · ${esc(state.roles[u.role])}</p></div></div>
      ${u.must_change_password ? '<div class="form-error">Please set a new password before continuing.</div>' : ''}
      <div class="grid two">
        <form class="card card-pad" id="pw">
          <h2 style="margin-bottom:12px">Change password</h2>
          <div class="form-error" hidden></div>
          <div class="field"><label>Current password</label><input name="current_password" type="password" autocomplete="current-password" required></div>
          <div class="field"><label>New password (min 8 characters)</label><input name="new_password" type="password" autocomplete="new-password" minlength="8" required></div>
          <div class="field"><label>Repeat new password</label><input name="repeat" type="password" autocomplete="new-password" required></div>
          <button class="btn primary" type="submit">Update password</button>
        </form>
        <div class="card card-pad">
          <h2 style="margin-bottom:8px">Offline & install</h2>
          <p class="small">DoorStock runs on a computer inside the factory, so it works with <b>no internet</b>: every phone, tablet and PC on the factory Wi-Fi opens it in the browser.</p>
          <p class="small">You can install it like an app: in Chrome or Edge use <b>Install app</b> in the address bar; on Android choose <b>Add to Home screen</b>. If the factory server can't be reached, the last viewed pages stay readable.</p>
          ${can('backup') ? `<h2 style="margin:16px 0 8px">Backup</h2><p class="small">Download a full copy of the database. Keep it on a USB drive or another computer. Do this at least weekly.</p><a class="btn" href="/api/admin/backup" download>Download backup</a>` : ''}
        </div>
      </div>`;
    const form = $('#pw', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = Object.fromEntries(new FormData(form));
      const err = $('.form-error', form);
      err.hidden = true;
      try {
        if (v.new_password !== v.repeat) throw new Error('New passwords do not match');
        await api('/api/me/password', { method: 'POST', body: v });
        toast('Password updated', 'ok');
        const wasForced = state.me.must_change_password;
        await loadMe();
        if (wasForced) {
          renderShell();
          location.hash = '#/';
        } else form.reset();
      } catch (ex) {
        err.textContent = ex.message;
        err.hidden = false;
      }
    });
  }

  // ---------------------------------------------------------------- boot
  window.addEventListener('hashchange', router);
  window.addEventListener('online', () => state.me && router());
  // Service workers need a secure context: localhost, or HTTPS on the LAN (see README).
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  router();
})();
