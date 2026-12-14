'use strict';
(function (root) {
  const Core = root.AnnouncementCore;
  if (!Core) { console.error('[AnnouncementAdmin] AnnouncementCore missing'); return; }

  const TOKENS = ['{customerName}', '{orderNumber}', '{car}', '{vin}', '{employeeName}', '{today}'];
  const KNOWN = { customerName: 1, orderNumber: 1, car: 1, vin: 1, employeeName: 1, today: 1 };
  const DEFAULT_ERR_MSG = 'Hello {employeeName},\nplease fix these orders:\n{orderLines}';

  const state = {
    host: null,
    password: '',
    data: null,
    rules: [],
    file: null,
    tab: 'messages',
    errBusy: false,
    errOpen: new Set(),
    roRules: {},
    composing: null,
    previewTimer: null,
    previewNetTimer: null,
    tracking: null,
    previewCache: {},
    loading: true,
    pendingRule: null,
    bound: false,
    trackingBusy: false,
    trackingStamp: '',
    justSent: new Set(),
    live: null
  };

  function pass() {
    try {
      return state.password
        || sessionStorage.getItem('reserved-orders-admin-pass')
        || localStorage.getItem('reserved-orders-admin-pass')
        || sessionStorage.getItem('admin-pass')
        || localStorage.getItem('admin-pass')
        || 'osama1234';
    } catch (_) { return state.password || 'osama1234'; }
  }
  function savePass(v) {
    state.password = v;
    try { sessionStorage.setItem('reserved-orders-admin-pass', v); } catch (_) { /* ignore */ }
  }
  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'ann-toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function hasArabic(text) { return /[\u0600-\u06FF]/.test(String(text || '')); }
  function textDir(text) { return hasArabic(text) ? 'rtl' : 'ltr'; }
  function titleCase(name) {
    const s = String(name || '').trim();
    if (!s) return '—';
    if (hasArabic(s)) return s;
    return s.toLowerCase().replace(/(^|\s)(\S)/g, (_, a, b) => a + b.toUpperCase());
  }
  function last4(n) {
    const s = String(n || '');
    return s ? '…' + s.slice(-4) : '—';
  }
  function clock(d) {
    const x = d instanceof Date ? d : new Date();
    return String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0');
  }
  function prettyPhone(sample) {
    if (!sample || !sample.hasPhone) return '';
    const m = String(sample.phoneMasked || '');
    const last = (m.match(/(\d{2,4})\s*$/) || [])[1] || '';
    return last ? `+966 •• ••• ${last}` : m;
  }
  function daysLabel(n) {
    const d = Number(n) || 0;
    if (d === 0) return 'same day';
    return d > 0 ? `+${d} days` : `${d} days`;
  }
  function ruleLabel(r) {
    if (!r) return '';
    const cars = (r.products || []).length ? (r.products || []).join(', ') : 'ALL';
    return `${cars} · ${r.name || r.id}`;
  }
  function findRule(id) {
    return (state.rules || []).find((r) => r && r.id === id) || null;
  }
  function msgStatus(ann) {
    if (!ann) return 'draft';
    if (ann.status === 'draft' || !ann.id) return 'draft';
    if (ann.status === 'paused' || ann.active === false) return 'paused';
    return 'live';
  }
  function snapshot(ann) {
    if (!ann) return '';
    return JSON.stringify({
      title: ann.title || '',
      message: ann.message || '',
      dates: ann.dates || {},
      dateFormat: ann.dateFormat || '',
      ruleId: ann.ruleId || '',
      status: msgStatus(ann)
    });
  }
  function isDirty() {
    const c = state.composing;
    if (!c) return false;
    return snapshot(c.announcement) !== c.baseline;
  }
  function guardNav() {
    if (!isDirty()) return true;
    return window.confirm('Discard changes?');
  }
  function unknownTokens(text) {
    const out = [];
    String(text || '').replace(/\{([^}]+)\}/g, (full, raw) => {
      const tok = String(raw || '').trim();
      if (KNOWN[tok] || /^date\d+$/i.test(tok) || /^col:/i.test(tok)) return;
      if (!out.includes(full)) out.push(full);
    });
    return out;
  }
  function hasStrayPlus(text) {
    return /\+\s*\{|\}\s*\+/.test(String(text || ''));
  }
  function publishBlock() {
    const c = state.composing;
    if (!c) return 'Open a message first';
    const ann = c.announcement;
    if (!ann.ruleId) return 'Choose who gets it';
    if (!String(ann.message || '').trim()) return 'Write the message';
    const unk = unknownTokens(ann.message);
    if (unk.length) return 'Unknown tokens: ' + unk.join(', ');
    if (Core.detectDates(ann.message).length) return 'Tag every typed date first';
    const toks = Core.dateTokens(ann.message);
    if (toks.some((t) => !Core.dateSpecValid((ann.dates || {})[t]))) return 'Fix invalid date specs';
    return '';
  }

  async function api(path, opts) {
    const o = Object.assign({ headers: {} }, opts || {});
    o.headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
    const pwd = pass();
    if (pwd) o.headers['x-admin-password'] = pwd;
    let url = `/api/announcements${path}`;
    if ((o.method || 'GET').toUpperCase() === 'GET') {
      url += (url.includes('?') ? '&' : '?') + 'password=' + encodeURIComponent(pwd);
    } else if (o.body && typeof o.body === 'object' && !(o.body instanceof Blob)) {
      o.body = JSON.stringify(Object.assign({}, o.body, { password: pwd }));
    }
    const res = await fetch(url, o);
    const json = await res.json().catch(() => ({}));
    if (res.status === 401 && !o._retriedDefault) {
      state.password = 'osama1234';
      return api(path, Object.assign({}, opts || {}, { _retriedDefault: true }));
    }
    if (res.status === 401) {
      state.needsPassword = true;
      render();
      throw new Error(json.error || 'password required');
    }
    if (!res.ok) throw new Error(json.error || res.statusText);
    return json;
  }

  async function loadRules() {
    const res = await fetch('/api/report-sheet/bo-error-rules');
    const json = await res.json();
    state.rules = Array.isArray(json.rules) ? json.rules : [];
    state.file = json.file || null;
    return state.rules;
  }

  async function roApi(path, body) {
    const opts = body === undefined
      ? {}
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ password: pass() }, body)) };
    const url = '/api/reserved-orders' + path + (body === undefined ? (path.includes('?') ? '&' : '?') + 'password=' + encodeURIComponent(pass()) : '');
    const res = await fetch(url, opts);
    const json = await res.json().catch(() => ({}));
    return { res, json };
  }

  async function loadRoRules() {
    try {
      const { res, json } = await roApi('/bo-rules');
      if (!res.ok) return;
      const map = {};
      (json.rules || []).forEach((r) => { if (r && r.id) map[r.id] = r; });
      state.roRules = map;
    } catch (_) { /* keep previous */ }
  }

  function ruleForRo(rule) {
    return {
      id: rule.id,
      name: rule.name || rule.id,
      products: Array.isArray(rule.products) ? rule.products : [],
      conditions: Array.isArray(rule.conditions) ? rule.conditions : [],
      matchMode: rule.matchMode === 'any' ? 'any' : 'all',
      message: DEFAULT_ERR_MSG
    };
  }
  function condKey(r) {
    const conds = (r.conditions || []).map((c) => {
      const raw = c.values != null ? c.values : c.value;
      const list = Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[\n,;|]/);
      return [Core.fold(c.column || c.header || ''), c.operator || 'equals', list.map((v) => Core.fold(v)).filter(Boolean).join('|')].join('~');
    });
    return JSON.stringify({ c: conds, p: (r.products || []).map((p) => Core.fold(p)).sort(), m: r.matchMode === 'any' ? 'any' : 'all' });
  }

  async function pushErrorRule(rule, confirmRepublish, opts) {
    if (state.errBusy) return { ok: false };
    state.errBusy = true;
    try {
      const ro = state.roRules[rule.id];
      if (ro && ro.archived) throw new Error('This condition is archived in Reserved Orders. Restore it there first.');
      if (!ro || condKey(ro) !== condKey(rule)) {
        const base = ro ? Object.assign({}, ro) : { message: DEFAULT_ERR_MSG, errorLabel: rule.name || rule.id, active: true };
        ['current', 'column', 'columns', 'operator', 'incorrectValues', 'product'].forEach((k) => { delete base[k]; });
        const payload = Object.assign(base, ruleForRo(rule), {
          errorLabel: rule.name || rule.id,
          correctValue: rule.correctValue || '',
          active: true
        });
        const saved = await roApi('/bo-rules', { rule: payload, analyze: true });
        if (!saved.res.ok) throw new Error(saved.json.error || 'Could not prepare the condition for employees.');
      }
      const out = await roApi('/bo-rules/' + encodeURIComponent(rule.id) + '/push-targeted', {
        recordIds: [],
        kind: 'error',
        confirmRepublish: !!confirmRepublish
      });
      if (out.res.status === 409 && out.json.needsConfirm) {
        state.errBusy = false;
        const again = window.confirm(out.json.error || 'This same result was already pushed. Push again?');
        if (again) return pushErrorRule(rule, true, opts);
        return { ok: false, needsConfirm: true };
      }
      if (!out.res.ok) throw new Error(out.json.error || 'Push failed');
      toast(`Pushed to ${out.json.employeeCount || 0} employees`);
      await loadRoRules();
      return { ok: true, json: out.json };
    } catch (err) {
      toast(err.message || String(err));
      return { ok: false, error: err.message };
    } finally {
      state.errBusy = false;
    }
  }

  function blankAnn(rule) {
    const a = Core.cleanAnnouncement({
      id: '',
      ruleId: rule ? rule.id : '',
      title: rule ? (rule.name || '') : '',
      message: '',
      condition: rule
        ? { products: rule.products || [], conditions: rule.conditions || [], matchMode: rule.matchMode || 'all' }
        : { products: [], conditions: [], matchMode: 'all' },
      status: 'draft',
      active: false,
      dates: {},
      dateFormat: 'dd.mm.yyyy'
    });
    a.id = '';
    a.status = 'draft';
    a.active = false;
    return a;
  }
  function startComposer(ann, rule) {
    const a = Object.assign({}, ann);
    if (!a.id) a.id = '';
    if (!a.status) a.status = a.active === false ? 'draft' : 'live';
    state.composing = {
      announcement: a,
      rule: rule || findRule(a.ruleId) || null,
      sampleIdx: 0,
      sendShift: 0,
      preview: a.ruleId ? state.previewCache[a.ruleId] || null : null,
      previewLoading: false,
      baseline: snapshot(a),
      saving: false
    };
    if (a.ruleId) schedulePreview(true);
  }
  function openMessageForRule(rule) {
    state.pendingRule = rule;
    state.tab = 'messages';
    if (!state.data) { if (state.host) render(); return; }
    const existing = ((state.data && state.data.announcements) || []).find((a) => a.ruleId === rule.id);
    startComposer(existing ? Object.assign({}, existing) : blankAnn(rule), rule);
    if (existing) state.composing.announcement.id = existing.id;
    else state.composing.announcement.id = '';
    state.composing.baseline = snapshot(state.composing.announcement);
    render();
  }

  function liveAnns() {
    return ((state.data && state.data.announcements) || []).filter((a) => msgStatus(a) === 'live');
  }
  function kpi() {
    const live = liveAnns();
    const ids = new Set(live.map((a) => a.id));
    const tr = ((state.tracking && state.tracking.announcements) || []).filter((t) => ids.has(t.id));
    let total = 0; let sent = 0; let opened = 0; let noPhone = 0;
    tr.forEach((t) => { total += t.total || 0; sent += t.sent || 0; opened += t.opened || 0; noPhone += t.noPhone || 0; });
    const pending = Math.max(0, total - sent);
    const pct = total ? Math.round((sent / total) * 100) : 0;
    return { empty: !live.length, liveCount: live.length, total, sent, opened, pending, noPhone, pct, loading: state.loading };
  }
  function trackingStamp(tr) {
    return JSON.stringify(((tr && tr.announcements) || []).map((a) => [
      a.id, a.sent, a.opened, a.total,
      (a.employees || []).map((e) => [e.name, e.sent, e.opened, (e.orders || []).map((o) => o.status + ':' + (o.sentAt || o.openedAt || ''))])
    ]));
  }
  function markNewlySent(prev, next) {
    const old = new Set();
    ((prev && prev.announcements) || []).forEach((a) => {
      (a.employees || []).forEach((e) => {
        (e.orders || []).forEach((o) => {
          if (o.status === 'sent') old.add(a.id + '::' + (o.orderNumber || o.key || ''));
        });
      });
    });
    const fresh = new Set();
    ((next && next.announcements) || []).forEach((a) => {
      (a.employees || []).forEach((e) => {
        (e.orders || []).forEach((o) => {
          const k = a.id + '::' + (o.orderNumber || o.key || '');
          if (o.status === 'sent' && !old.has(k)) fresh.add(k);
        });
      });
    });
    state.justSent = fresh;
  }
  function patchLiveTracking() {
    if (!state.host) return;
    const strip = document.getElementById('ann-kpi-strip');
    if (strip) {
      const wrap = document.createElement('div');
      wrap.innerHTML = renderKpis();
      if (wrap.firstElementChild) strip.replaceWith(wrap.firstElementChild);
    }
    if (state.tab === 'tracking') {
      const panel = state.host.querySelector('.ann-panel');
      if (panel) panel.innerHTML = renderTracking();
    } else {
      const list = document.getElementById('ann-msg-list');
      if (list) list.innerHTML = renderList();
    }
  }
  async function refreshTracking() {
    if (!state.host || !state.data || state.needsPassword || state.trackingBusy) return;
    state.trackingBusy = true;
    try {
      const next = await api('/tracking?_=' + Date.now());
      const stamp = trackingStamp(next);
      if (stamp === state.trackingStamp) return;
      markNewlySent(state.tracking, next);
      state.tracking = next;
      state.trackingStamp = stamp;
      patchLiveTracking();
    } catch (_) { /* keep last snapshot */ }
    finally { state.trackingBusy = false; }
  }
  function startLiveSync() {
    if (state.live) return;
    const live = { ws: null, poll: null, retry: null, stopped: false };
    state.live = live;
    const connect = () => {
      if (live.stopped) return;
      if (live.ws && (live.ws.readyState === 0 || live.ws.readyState === 1)) return;
      try {
        const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        live.ws = new WebSocket(protocol + '//' + location.host);
      } catch (_) {
        live.retry = setTimeout(connect, 2000);
        return;
      }
      live.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg && (msg.type === 'announcement_updated' || msg.type === 'reserved_orders_updated')) {
            refreshTracking();
          }
        } catch (_) { /* ignore */ }
      };
      live.ws.onclose = () => {
        live.ws = null;
        if (!live.stopped) live.retry = setTimeout(connect, 1500);
      };
      live.ws.onerror = () => { try { live.ws.close(); } catch (_) { /* ignore */ } };
    };
    connect();
    live.poll = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      refreshTracking();
    }, 3000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshTracking();
    });
  }
  function kpiCell(label, value, sub) {
    return `<article><em>${esc(label)}</em><b>${value}</b>${sub ? `<small>${esc(sub)}</small>` : ''}</article>`;
  }
  function renderKpis() {
    const k = kpi();
    if (k.loading) {
      return `<div class="ann-kpi-strip" id="ann-kpi-strip">${[0, 1, 2, 3, 4].map(() => '<article><em>…</em><b>—</b></article>').join('')}</div>`;
    }
    if (k.empty) {
      const dash = '—';
      const hint = 'Publish a message to start tracking';
      return `<div class="ann-kpi-strip" id="ann-kpi-strip">
        ${kpiCell('Orders to message', dash, hint)}
        ${kpiCell('Sent', dash, 'live messages only')}
        ${kpiCell('WhatsApp opened', dash, 'live messages only')}
        ${kpiCell('Not sent', dash, hint)}
        ${kpiCell('% done', dash, hint)}
      </div>`;
    }
    const live = k.liveCount === 1 ? '1 live message' : `${k.liveCount} live messages`;
    return `<div class="ann-kpi-strip" id="ann-kpi-strip">
      ${kpiCell('Orders to message', String(k.total), live)}
      ${kpiCell('Sent', String(k.sent), 'live messages only')}
      ${kpiCell('WhatsApp opened', String(k.opened), 'live messages only')}
      ${kpiCell('Not sent', String(k.pending), k.noPhone ? `${k.noPhone} have no phone` : live)}
      ${kpiCell('% done', `${k.pct}%`, live)}
    </div>`;
  }

  function renderPassGate() {
    return `<div class="ann-pass"><span class="ann-muted">Admin password for Announcement</span>
      <input id="ann-pass-input" type="password" placeholder="password" />
      <button type="button" class="bon-own primary" data-ann="save-pass">Unlock</button></div>`;
  }

  function renderList() {
    const anns = ((state.data && state.data.announcements) || []);
    const sel = state.composing && state.composing.announcement;
    const selId = sel ? (sel.id || 'new') : '';
    if (state.loading) return `<div class="ann-skel"><i></i><i></i><i></i></div>`;
    const cards = anns.map((a) => {
      const st = msgStatus(a);
      const tr = ((state.tracking && state.tracking.announcements) || []).find((t) => t.id === a.id) || {};
      const pct = tr.total ? Math.round((tr.sent / tr.total) * 100) : 0;
      const rule = findRule(a.ruleId);
      const foot = st === 'draft' || !a.id
        ? `${tr.total || 0} orders · not published`
        : `${tr.sent || 0} / ${tr.total || 0} sent`;
      return `<button type="button" class="ann-msg-card ${selId && a.id === sel.id ? 'is-sel' : ''}" data-ann="pick-msg" data-id="${esc(a.id)}" aria-label="${esc(a.title || 'Message')}">
        <div class="ann-msg-card-top"><b>${esc(a.title || a.id)}</b><span class="ann-st ${st}">${st}</span></div>
        <div class="ann-msg-meta">${esc(ruleLabel(rule) || 'No condition')}</div>
        <div class="ann-progress" aria-hidden="true"><i style="width:${pct}%"></i></div>
        <div class="ann-msg-meta">${esc(foot)}</div>
      </button>`;
    }).join('');
    const newSel = sel && !sel.id ? '<button type="button" class="ann-msg-card is-sel" data-ann="new-msg"><div class="ann-msg-card-top"><b>New message</b><span class="ann-st draft">Draft</span></div><div class="ann-msg-meta">Not published</div></button>' : '';
    if (!anns.length && !(sel && !sel.id)) {
      return `<button type="button" class="ann-new" data-ann="new-msg">+ New message</button>
        <p class="ann-empty">No customer messages yet — + New message</p>`;
    }
    return `<button type="button" class="ann-new" data-ann="new-msg">+ New message</button>${newSel}${cards}`;
  }

  function checkLineHtml(text) {
    if (hasStrayPlus(text)) return `<span class="ann-check is-warn">⚠ Stray “+” next to a token</span>`;
    const unk = unknownTokens(text);
    if (unk.length) return `<span class="ann-check is-warn">⚠ Unknown: ${esc(unk.join(', '))}</span>`;
    return `<span class="ann-check">✓ All details fill in for every order</span>`;
  }

  function whoPillsHtml() {
    const c = state.composing;
    if (!c) return '';
    if (c.previewLoading) return `<span class="ann-pill"><i class="ann-spin"></i> matching…</span>`;
    const p = c.preview;
    if (!c.announcement.ruleId) return '';
    if (!p) return '';
    const bits = [`<span class="ann-pill">${p.orderCount || 0} orders</span>`, `<span class="ann-pill">${p.employeeCount || 0} employees</span>`];
    if (p.noPhone) bits.push(`<span class="ann-pill warn">${p.noPhone} no phone</span>`);
    return bits.join('');
  }

  function dateKind(spec) {
    if (!spec) return 'rel-sent';
    if (spec.source === 'fixed') return 'fixed';
    if (spec.source === 'column') return 'column';
    if (spec.source === 'relative' && spec.base === 'column') return 'rel-col';
    return 'rel-sent';
  }

  function datesHtml() {
    const c = state.composing;
    if (!c) return '';
    const ann = c.announcement;
    const literals = Core.detectDates(ann.message || '');
    const tokens = Core.dateTokens(ann.message || '');
    const ov = (state.data && state.data.overview) || {};
    const dateHeaders = ov.dateHeaders || [];
    const headers = ov.headers || [];
    const colOpts = dateHeaders.concat(headers).filter((v, i, a) => v && a.indexOf(v) === i);
    const sample = sampleOf();
    const sentAt = Core.addDays(new Date(), Number(c.sendShift) || 0);
    function fieldsFor(t, spec, litRaw) {
      const kind = dateKind(spec);
      const example = sample ? Core.formatDate(Core.resolveDate(spec, { row: sample.row, sentAt }), ann.dateFormat || 'dd.mm.yyyy') : '—';
      let extra = '';
      if (kind === 'rel-sent' || kind === 'rel-col') {
        extra = `<div class="ann-kind-fields">
          <button type="button" class="bon-own ann-step" data-ann="days" data-tok="${esc(t)}" data-d="-1" aria-label="Minus one day">−</button>
          <b>${esc(daysLabel(spec.days))}</b>
          <button type="button" class="bon-own ann-step" data-ann="days" data-tok="${esc(t)}" data-d="1" aria-label="Plus one day">+</button>
          ${kind === 'rel-col' ? `<select data-ann-col="${esc(t)}">${colOpts.map((h) => `<option value="${esc(h)}" ${Core.fold(h) === Core.fold(spec.column || '') ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select>` : ''}
        </div>`;
      } else if (kind === 'column') {
        extra = `<div class="ann-kind-fields"><select data-ann-col="${esc(t)}"><option value="">Column</option>${colOpts.map((h) => `<option value="${esc(h)}" ${Core.fold(h) === Core.fold(spec.column || '') ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select></div>`;
      } else {
        extra = `<div class="ann-kind-fields"><input type="date" data-ann-fixed="${esc(t)}" value="${esc(spec.fixed || '')}" /></div>`;
      }
      const kinds = [
        ['rel-sent', 'Sending day ±'],
        ['column', 'BO date'],
        ['rel-col', 'BO date ±'],
        ['fixed', 'Fixed']
      ];
      return `<div class="ann-date-mini ${litRaw ? 'is-bad' : ''}">
        <code>${litRaw ? `You typed ${esc(litRaw)} — where does it come from?` : `{${esc(t)}}`}</code>
        <div class="ann-kind">${kinds.map(([k, lab]) => `<button type="button" class="${kind === k ? 'is-on' : ''}" data-ann="spec" data-tok="${esc(t)}" data-kind="${k}" ${litRaw ? `data-raw="${esc(litRaw)}"` : ''}>${lab}</button>`).join('')}</div>
        ${extra}
        <div class="ann-muted">${esc(Core.describeDate(spec))} · this order → ${esc(example || '—')}</div>
      </div>`;
    }
    const litCards = literals.map((d) => fieldsFor(Core.nextDateToken(ann.message, ann.dates), { source: 'fixed', fixed: d.iso }, d.raw)).join('');
    const tokCards = tokens.map((t) => fieldsFor(t, (ann.dates && ann.dates[t]) || { source: 'relative', base: 'sent', days: 3 })).join('');
    const open = literals.length || tokens.length;
    return `<div class="ann-dates-slot ${open ? 'is-open' : ''}" id="ann-dates-slot">
      <div class="ann-dates-inner">
        <p class="ann-sec-lab">3 · Dates in the message</p>
        <div class="ann-date-row">${litCards}${tokCards}</div>
      </div>
    </div>`;
  }

  function sampleOf() {
    const c = state.composing;
    if (!c || !c.preview) return null;
    const samples = c.preview.samples || [];
    return samples[c.sampleIdx] || samples[0] || null;
  }

  function bubbleText() {
    const c = state.composing;
    if (!c) return '';
    const sample = sampleOf();
    if (!sample) return '';
    const ov = (state.data && state.data.overview) || {};
    const fields = (c.preview && c.preview.fields) || Core.fieldsOf(ov.headers || []);
    const sentAt = Core.addDays(new Date(), Number(c.sendShift) || 0);
    const extra = sample.customer ? { customerName: titleCase(sample.customer) } : {};
    return Core.render(c.announcement.message, {
      row: sample.row,
      fields,
      employeeName: sample.employee,
      sentAt,
      dates: c.announcement.dates || {},
      dateFormat: c.announcement.dateFormat || 'dd.mm.yyyy',
      extra
    });
  }

  function phoneHtml() {
    const c = state.composing;
    if (state.loading) return `<div class="ann-skel"><i></i><i></i><i></i></div>`;
    if (!c || !c.announcement.ruleId) {
      return `<p class="ann-prev-lab">Preview · real order</p><div class="ann-phone"><div class="ann-phone-empty">Choose who gets it to see a real order</div></div>`;
    }
    if (c.previewLoading && !c.preview) {
      return `<p class="ann-prev-lab">Preview · real order</p><div class="ann-skel"><i></i><i></i><i></i></div>`;
    }
    const samples = (c.preview && c.preview.samples) || [];
    const sample = sampleOf();
    const shift = Number(c.sendShift) || 0;
    const sentAt = Core.addDays(new Date(), shift);
    const day = shift === 0 ? 'Today' : (Core.formatDate(sentAt, c.announcement.dateFormat || 'dd.mm.yyyy') || '—');
    const text = bubbleText();
    const name = sample ? titleCase(sample.customer) : '—';
    const initial = (name.replace(/[^A-Za-z\u0600-\u06FF]/g, '')[0] || '?').toUpperCase();
    const phone = sample && sample.hasPhone ? prettyPhone(sample) : '';
    const chips = samples.map((s, i) => `<button type="button" class="bon-own ann-ochip ${i === (c.sampleIdx || 0) ? 'is-on' : ''}" data-ann="sample" data-i="${i}" aria-label="Preview order ${esc(s.orderNumber || '')}">${esc(last4(s.orderNumber))}</button>`).join('');
    return `<p class="ann-prev-lab">Preview · real order</p>
      <div class="ann-order-chips">${chips}</div>
      <div class="ann-phone" id="ann-phone">
        <div class="ann-phone-head">
          <div class="ann-av" aria-hidden="true">${esc(initial)}</div>
          <div class="ann-phone-who">
            <b>${esc(name)}</b>
            ${phone ? `<span>${esc(phone)}</span>` : `<span class="no-ph">no number in column X</span>`}
          </div>
        </div>
        <div class="ann-chat">
          ${sample ? `<div class="ann-day">${esc(day)}</div>
            <div class="ann-wa-bubble" id="ann-bubble" dir="${textDir(text)}">${esc(text)}<span class="ann-wa-meta">${esc(clock(new Date()))} ✓✓</span></div>`
            : `<div class="ann-phone-empty">No matching order yet</div>`}
        </div>
      </div>
      <div class="ann-shift">If sent
        <button type="button" class="bon-own ann-shift-btn ${shift === 0 ? 'is-on' : ''}" data-ann="send-shift" data-d="0">today</button>
        <button type="button" class="bon-own ann-shift-btn ${shift === 2 ? 'is-on' : ''}" data-ann="send-shift" data-d="2">in 2 days</button>
        <button type="button" class="bon-own ann-shift-btn ${shift === 5 ? 'is-on' : ''}" data-ann="send-shift" data-d="5">in 5 days</button>
      </div>
      <details class="ann-how"><summary>How “sending day” dates work</summary>
        <p>Before the employee sends, the date is counted from today. When they tap Send, it is counted from that moment. Mark as sent locks the text.</p>
      </details>`;
  }

  function actionHtml() {
    const c = state.composing;
    if (!c) return '';
    const st = isDirty() ? 'dirty' : msgStatus(c.announcement);
    const n = (c.preview && c.preview.employeeCount) || 0;
    let label = 'Draft · not visible to employees';
    if (st === 'dirty') label = 'Unsaved changes';
    else if (st === 'live') label = `Live · ${n} employees can see it`;
    else if (st === 'paused') label = 'Paused';
    const block = publishBlock();
    const live = msgStatus(c.announcement) === 'live';
    const primary = live ? 'Update' : `Publish to ${n} employees`;
    const busy = c.saving ? '<i class="ann-spin"></i> ' : '';
    return `<div class="ann-sticky-bar" id="ann-action">
      <div class="ann-bar-st"><i class="ann-dot ${st}"></i><span>${esc(label)}</span></div>
      <div class="ann-bar-actions">
        ${c.announcement.id ? `<button type="button" class="ann-del" data-ann="del-msg">Delete</button>` : ''}
        ${c.announcement.id && msgStatus(c.announcement) !== 'draft' ? `<button type="button" class="bon-own" data-ann="pause-msg">${msgStatus(c.announcement) === 'paused' ? 'Resume' : 'Pause'}</button>` : ''}
        <button type="button" class="bon-own" data-ann="save-draft">${busy}Save draft</button>
        <button type="button" class="bon-own primary ${c.saving ? 'ann-busy' : ''}" data-ann="publish" ${block ? 'disabled' : ''} title="${esc(block)}" aria-label="${esc(primary)}">${busy}${esc(primary)}</button>
      </div>
    </div>`;
  }

  function editorHtml() {
    const c = state.composing;
    if (!c) {
      return `<div class="ann-editor-card"><div class="ann-editor-body"><p class="ann-empty">Select a message or + New message</p></div></div>`;
    }
    const ann = c.announcement;
    const ov = (state.data && state.data.overview) || {};
    const headers = ov.headers || [];
    const templates = ((state.data && state.data.templates) || []).filter((t) => t && t.active !== false);
    const dir = textDir(ann.message);
    return `<div class="ann-editor-card">
      <div class="ann-editor-body">
        <div>
          <p class="ann-sec-lab">1 · Who gets it</p>
          <div class="ann-who-row">
            <select id="ann-who" class="ann-who-sel" aria-label="Who gets it">
              <option value="">Choose a BO error condition…</option>
              ${(state.rules || []).map((r) => `<option value="${esc(r.id)}" ${ann.ruleId === r.id ? 'selected' : ''}>${esc(ruleLabel(r))}</option>`).join('')}
            </select>
            <div class="ann-count-pills" id="ann-who-pills">${whoPillsHtml()}</div>
          </div>
        </div>
        <div>
          <div class="ann-sec-head">
            <p class="ann-sec-lab">2 · The message</p>
            <div class="ann-tpl-row"><span>Start from</span>${templates.map((t) => `<button type="button" class="ann-tpl" data-ann="use-tpl" data-id="${esc(t.id)}">${esc(t.name)}</button>`).join('')}</div>
          </div>
          <div class="ann-title-row"><label for="ann-msg-title">Title</label><input id="ann-msg-title" class="ann-title-input" maxlength="120" value="${esc(ann.title || '')}" /></div>
          <div class="ann-box">
            <div class="ann-box-tools">
              ${TOKENS.map((t) => `<button type="button" class="ann-tok" data-ann="tok" data-tok="${t}" aria-label="Insert ${t}">${t}</button>`).join('')}
              <span class="ann-tool-div"></span>
              <button type="button" class="ann-date-add" data-ann="tok-date" aria-label="Insert date token">+ Date</button>
              <select id="ann-col-tok" class="ann-col-sel" aria-label="Insert BO column"><option value="">BO column…</option>${headers.map((h) => h ? `<option value="${esc(h)}">${esc(h)}</option>` : '').join('')}</select>
            </div>
            <textarea id="ann-msg-body" class="ann-msg-ta" dir="${dir}" maxlength="2000" rows="6">${esc(ann.message || '')}</textarea>
            <div class="ann-box-foot"><div id="ann-check">${checkLineHtml(ann.message)}</div><div class="ann-char" id="ann-count">${(ann.message || '').length} / 2000</div></div>
          </div>
        </div>
        ${datesHtml()}
        <div class="ann-opt-row">
          <label>Date format
            <select id="ann-date-fmt" class="ann-fmt">${['dd.mm.yyyy', 'dd/mm/yyyy', 'yyyy-mm-dd', 'd mmm yyyy', 'ar'].map((f) => `<option value="${f}" ${ann.dateFormat === f ? 'selected' : ''}>${f}</option>`).join('')}
            </select>
          </label>
          <button type="button" class="bon-own ann-ghost" data-ann="save-as-tpl">Save as template</button>
        </div>
      </div>
      ${actionHtml()}
    </div>`;
  }

  function renderComposer() {
    return `<div class="ann-v2">
      <div class="ann-msg-list" id="ann-msg-list">${renderList()}</div>
      <div id="ann-editor-host">${editorHtml()}</div>
      <div class="ann-phone-col" id="ann-phone-host">${phoneHtml()}</div>
    </div>`;
  }

  function statusPill(order) {
    if (order.status === 'sent') return '<span class="ann-pill ok">✓ Sent</span>';
    if (order.status === 'opened') return '<span class="ann-pill msg">WhatsApp opened</span>';
    if (!order.hasPhone) return '<span class="ann-pill msg">No phone · not sent</span>';
    return '<span class="ann-pill bad">Not sent</span>';
  }

  function renderTracking() {
    const rows = ((state.tracking && state.tracking.announcements) || []).filter((r) => r.active !== false);
    const filter = state.trFilter || 'everyone';
    const q = Core.fold(state.trQ || '');
    const sel = state.trAnn || '';
    return `<div class="ann-grid">${rows.map((r) => {
      const pct = r.total ? Math.round((r.sent / r.total) * 100) : 0;
      return `<article class="ann-card ${sel === r.id ? 'is-sel' : ''}" data-ann="tr-ann" data-id="${esc(r.id)}">
        <b>${esc(r.title)}</b>
        <div class="ann-muted">${r.sent}/${r.total} · ${r.datesFromSending ? 'dates from sending day' : 'fixed / BO dates'}</div>
        <div class="ann-progress"><i style="width:${pct}%"></i></div>
      </article>`;
    }).join('')}</div>
    <div class="ann-actions">
      <select id="ann-tr-status">
        <option value="everyone" ${filter === 'everyone' ? 'selected' : ''}>Everyone</option>
        <option value="pending" ${filter === 'pending' ? 'selected' : ''}>Has not-sent orders</option>
        <option value="none" ${filter === 'none' ? 'selected' : ''}>Sent nothing</option>
        <option value="all" ${filter === 'all' ? 'selected' : ''}>All sent</option>
      </select>
      <input id="ann-tr-q" type="search" placeholder="Employee or order number" value="${esc(state.trQ || '')}" />
      <button type="button" class="bon-own" data-ann="remind-all">Remind everyone with pending</button>
      <button type="button" class="bon-own" data-ann="export-csv">Export to Excel</button>
    </div>
    ${(sel ? rows.filter((r) => r.id === sel) : rows).flatMap((r) => (r.employees || []).filter((e) => {
      if (filter === 'pending' && e.sent >= e.total) return false;
      if (filter === 'none' && e.sent > 0) return false;
      if (filter === 'all' && e.sent < e.total) return false;
      if (!q) return true;
      const blob = Core.fold([e.name].concat((e.orders || []).map((o) => o.orderNumber)).join(' '));
      return blob.includes(q);
    }).map((e) => {
      const freshHere = (e.orders || []).some((o) => state.justSent.has(r.id + '::' + (o.orderNumber || o.key || '')));
      if (freshHere) state.errOpen.add(r.id + '::' + e.name);
      const open = state.errOpen.has(r.id + '::' + e.name);
      const pending = Math.max(0, (e.total || 0) - (e.sent || 0));
      const pct = e.total ? Math.round((e.sent / e.total) * 100) : 0;
      return `<details class="ann-emp" data-ann-emp="${esc(r.id)}::${esc(e.name)}" ${open ? 'open' : ''}>
        <summary><span>${esc(e.name)}</span><span class="ann-muted">${e.total} orders · ${e.sent} sent · ${e.opened || 0} opened · ${pending} not sent</span><span class="ann-progress" style="width:90px"><i style="width:${pct}%"></i></span></summary>
        <table class="ann-table"><thead><tr><th>Order</th><th>Car</th><th>Customer</th><th>Phone</th><th>Status</th><th></th></tr></thead>
        <tbody>${(e.orders || []).map((o) => {
          const fresh = state.justSent.has(r.id + '::' + (o.orderNumber || o.key || ''));
          return `<tr class="${fresh ? 'is-fresh' : ''}">
          <td>${esc(o.orderNumber || '—')}</td><td>${esc(o.car || '—')}</td><td>${esc(o.customer || '—')}</td>
          <td>${esc(o.phoneMasked || '—')}</td><td>${statusPill(o)}</td>
          <td>${o.status === 'sent'
            ? `<button type="button" class="bon-own" data-ann="view-text" data-text="${esc(o.text || '')}">View text</button>`
            : `<button type="button" class="bon-own" data-ann="remind-one" data-emp="${esc(e.name)}" data-order="${esc(o.orderNumber || '')}">Remind</button>`}</td>
        </tr>`;
        }).join('')}</tbody></table>
      </details>`;
    })).join('')}`;
  }

  function render() {
    if (!state.host) return;
    const ov = (state.data && state.data.overview) || {};
    if (state.tab !== 'messages' && state.tab !== 'tracking') state.tab = 'messages';
    state.host.innerHTML = `
      <div class="ann-shell">
        ${state.needsPassword ? renderPassGate() : ''}
        <div class="ann-head">
          <div class="ann-head-left">
            <h2>Announcement</h2>
            <div class="ann-file-pill"><b>${esc(ov.fileName || 'Back Order')}</b><span>${ov.rowCount || 0} rows · ${(ov.products || []).length} cars</span></div>
          </div>
          <div class="ann-seg-tabs">
            <button type="button" class="bon-own ${state.tab === 'messages' ? 'is-on' : ''}" data-ann="tab" data-tab="messages">Customer messages</button>
            <button type="button" class="bon-own ${state.tab === 'tracking' ? 'is-on' : ''}" data-ann="tab" data-tab="tracking">Tracking</button>
            <button type="button" class="bon-own ann-reload" data-ann="reload" aria-label="Reload">↻</button>
          </div>
        </div>
        ${!ov.rowCount && !state.loading ? '<p class="ann-muted">No Back Order rows yet. Upload slot 1 (Back Order) in Excel Uploads, then Push to live.</p>' : ''}
        ${renderKpis()}
        <div class="ann-panel is-on">${state.tab === 'tracking' ? renderTracking() : renderComposer()}</div>
      </div>`;
    bind();
  }

  function syncFromDom() {
    const c = state.composing;
    if (!c) return;
    const ann = c.announcement;
    const title = document.getElementById('ann-msg-title');
    const body = document.getElementById('ann-msg-body');
    const fmt = document.getElementById('ann-date-fmt');
    if (title) ann.title = title.value;
    if (body) ann.message = body.value;
    if (fmt) ann.dateFormat = fmt.value || 'dd.mm.yyyy';
    Object.keys(ann.dates || {}).forEach((t) => {
      const fixed = document.querySelector(`[data-ann-fixed="${CSS.escape(t)}"]`);
      const col = document.querySelector(`[data-ann-col="${CSS.escape(t)}"]`);
      if (!ann.dates[t]) ann.dates[t] = {};
      if (fixed && fixed.value) ann.dates[t].fixed = fixed.value;
      if (col && col.value) ann.dates[t].column = col.value;
    });
  }

  function patchSoft() {
    const check = document.getElementById('ann-check');
    const count = document.getElementById('ann-count');
    const action = document.getElementById('ann-action');
    const pills = document.getElementById('ann-who-pills');
    const body = document.getElementById('ann-msg-body');
    const c = state.composing;
    if (!c) return;
    if (check) check.innerHTML = checkLineHtml(c.announcement.message);
    if (count) count.textContent = `${(c.announcement.message || '').length} / 2000`;
    if (pills) pills.innerHTML = whoPillsHtml();
    if (action) {
      const wrap = document.createElement('div');
      wrap.innerHTML = actionHtml();
      action.replaceWith(wrap.firstElementChild);
    }
    if (body) body.dir = textDir(c.announcement.message);
    const bubble = document.getElementById('ann-bubble');
    if (bubble) {
      const text = bubbleText();
      bubble.dir = textDir(text);
      bubble.innerHTML = `${esc(text)}<span class="ann-wa-meta">${esc(clock(new Date()))} ✓✓</span>`;
    }
  }

  function patchDatesAndPreview() {
    const slot = document.getElementById('ann-dates-slot');
    if (slot) {
      const wrap = document.createElement('div');
      wrap.innerHTML = datesHtml();
      slot.replaceWith(wrap.firstElementChild);
    }
    const phone = document.getElementById('ann-phone-host');
    if (phone) phone.innerHTML = phoneHtml();
    patchSoft();
  }

  function insertAtCaret(tok) {
    const ta = document.getElementById('ann-msg-body');
    if (!ta) return;
    ta.focus();
    const start = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const end = ta.selectionEnd == null ? start : ta.selectionEnd;
    const before = ta.value.slice(0, start);
    const needSpace = start > 0 && !/[\s\n]$/.test(before);
    const insert = (needSpace ? ' ' : '') + tok;
    if (typeof ta.setRangeText === 'function') ta.setRangeText(insert, start, end, 'end');
    else {
      ta.value = before + insert + ta.value.slice(end);
      const pos = start + insert.length;
      ta.setSelectionRange(pos, pos);
    }
    syncFromDom();
    patchDatesAndPreview();
  }

  function applyWho(id) {
    const c = state.composing;
    if (!c) return;
    const rule = findRule(id);
    c.announcement.ruleId = id || '';
    c.rule = rule;
    c.announcement.condition = rule
      ? { products: rule.products || [], conditions: rule.conditions || [], matchMode: rule.matchMode || 'all' }
      : { products: [], conditions: [], matchMode: 'all' };
    c.sampleIdx = 0;
    if (id && state.previewCache[id]) {
      c.preview = state.previewCache[id];
      c.previewLoading = false;
      patchDatesAndPreview();
    } else {
      c.preview = null;
      c.previewLoading = !!id;
      patchDatesAndPreview();
    }
    schedulePreview(true);
  }

  function applySpec(tok, kind, litRaw) {
    const c = state.composing;
    if (!c) return;
    const ann = c.announcement;
    const dateHeaders = ((state.data && state.data.overview && state.data.overview.dateHeaders) || []);
    const cur = (ann.dates && ann.dates[tok]) || {};
    let spec = { source: 'relative', base: 'sent', days: 3 };
    if (kind === 'fixed') spec = { source: 'fixed', fixed: cur.fixed || Core.isoDate(new Date()) };
    if (kind === 'column') spec = { source: 'column', column: cur.column || dateHeaders[0] || '' };
    if (kind === 'rel-col') spec = { source: 'relative', base: 'column', column: cur.column || dateHeaders[0] || '', days: cur.days || 0 };
    if (kind === 'rel-sent') spec = { source: 'relative', base: 'sent', days: cur.days == null ? 3 : cur.days };
    if (litRaw) {
      const next = Core.nextDateToken(ann.message, ann.dates);
      ann.message = ann.message.replace(litRaw, `{${next}}`);
      tok = next;
      const ta = document.getElementById('ann-msg-body');
      if (ta) ta.value = ann.message;
    }
    if (!ann.dates) ann.dates = {};
    ann.dates[tok] = spec;
    patchDatesAndPreview();
  }

  function schedulePreview(forceNet) {
    const c = state.composing;
    if (!c) return;
    clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(() => patchSoft(), 120);
    if (!c.announcement.ruleId) return;
    if (!forceNet && c.preview) return;
    clearTimeout(state.previewNetTimer);
    state.previewNetTimer = setTimeout(() => loadPreview(), 400);
  }

  async function loadPreview() {
    const c = state.composing;
    if (!c || !c.announcement.ruleId) return;
    const key = c.announcement.ruleId;
    c.previewLoading = true;
    const pills = document.getElementById('ann-who-pills');
    if (pills) pills.innerHTML = whoPillsHtml();
    try {
      const prev = await api('/preview', { method: 'POST', body: { announcement: c.announcement } });
      if (state.composing !== c) return;
      c.preview = prev;
      state.previewCache[key] = prev;
      c.previewLoading = false;
      patchDatesAndPreview();
    } catch (err) {
      if (state.composing !== c) return;
      c.previewLoading = false;
      toast(err.message || String(err));
      patchSoft();
    }
  }

  async function reload() {
    state.loading = true;
    try {
      await loadRules();
      await loadRoRules();
      state.data = await api('/');
      state.needsPassword = false;
      try {
        state.tracking = await api('/tracking');
        state.trackingStamp = trackingStamp(state.tracking);
      } catch (_) { state.tracking = null; state.trackingStamp = ''; }
    } catch (err) {
      toast(err.message || String(err));
    }
    state.loading = false;
    if (state.pendingRule) {
      const rule = state.pendingRule;
      state.pendingRule = null;
      openMessageForRule(rule);
      return;
    }
    render();
  }

  async function persist(kind) {
    const c = state.composing;
    if (!c) return;
    syncFromDom();
    const ann = Object.assign({}, c.announcement);
    if (kind === 'publish') {
      const block = publishBlock();
      if (block) return toast(block);
      ann.status = 'live';
      ann.active = true;
    } else if (kind === 'pause') {
      ann.status = 'paused';
      ann.active = false;
    } else if (kind === 'resume') {
      ann.status = 'live';
      ann.active = true;
    } else {
      if (msgStatus(ann) === 'live') { ann.status = 'live'; ann.active = true; }
      else { ann.status = 'draft'; ann.active = false; }
    }
    if (c.rule) {
      ann.ruleId = c.rule.id;
      ann.condition = {
        products: c.rule.products || [],
        conditions: c.rule.conditions || [],
        matchMode: c.rule.matchMode || 'all'
      };
    }
    c.saving = true;
    patchSoft();
    try {
      const saved = await api('/', { method: 'POST', body: { announcement: ann } });
      const out = (saved && saved.announcement) || saved || ann;
      c.announcement = Object.assign({}, c.announcement, out, { status: ann.status, active: ann.active });
      c.baseline = snapshot(c.announcement);
      if (state.data && Array.isArray(state.data.announcements)) {
        const list = state.data.announcements.filter((a) => a.id !== c.announcement.id);
        list.push(c.announcement);
        state.data.announcements = list;
      }
      try {
        state.tracking = await api('/tracking?_=' + Date.now());
        state.trackingStamp = trackingStamp(state.tracking);
      } catch (_) { /* keep */ }
      const n = (c.preview && c.preview.employeeCount) || 0;
      toast(kind === 'publish' ? `Published · ${n} employees` : kind === 'pause' ? 'Paused' : kind === 'resume' ? 'Live again' : 'Draft saved');
      c.saving = false;
      render();
    } catch (err) {
      c.saving = false;
      patchSoft();
      toast(err.message || String(err));
    }
  }

  async function staffRecordId(name) {
    const { res, json } = await roApi('/notifications');
    if (!res.ok) return '';
    const hit = (json.staff || []).find((p) => Core.sameEmployee(p.name, name) || Core.fold(p.name) === Core.fold(name));
    return (hit && (hit.recordId || hit.id)) || '';
  }
  async function remindEmployee(name, order) {
    const id = await staffRecordId(name);
    const body = {
      title: 'Pending customer message',
      message: order
        ? `Please send the customer WhatsApp for order ${order}.`
        : 'Please send the pending customer WhatsApp messages in My tasks.',
      recordIds: id ? [id] : []
    };
    const out = await roApi('/notifications', body);
    if (!out.res.ok) throw new Error(out.json.error || 'Could not send reminder');
    toast('Reminder sent');
  }
  function exportCsv() {
    const rows = [['Employee', 'Order', 'Car', 'Customer', 'Status', 'Opened', 'Sent', 'Text']];
    ((state.tracking && state.tracking.announcements) || []).forEach((r) => {
      (r.employees || []).forEach((e) => {
        (e.orders || []).forEach((o) => {
          rows.push([e.name, o.orderNumber, o.car, o.customer, o.status, o.openedAt || '', o.sentAt || '', o.text || '']);
        });
      });
    });
    const csv = '\ufeff' + rows.map((line) => line.map((cell) => `"${String(cell == null ? '' : cell).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'announcement-tracking.csv';
    a.click();
  }

  function pickMessage(id) {
    if (!guardNav()) return;
    const ann = ((state.data && state.data.announcements) || []).find((a) => a.id === id);
    if (!ann) return;
    startComposer(Object.assign({}, ann), findRule(ann.ruleId));
    render();
  }
  function newMessage() {
    if (!guardNav()) return;
    const ann = blankAnn(null);
    ann.id = '';
    startComposer(ann, null);
    state.composing.announcement.id = '';
    state.composing.baseline = snapshot(state.composing.announcement);
    render();
  }

  function bind() {
    const host = state.host;
    host.onclick = async (ev) => {
      const btn = ev.target.closest('[data-ann]');
      if (!btn) return;
      const act = btn.getAttribute('data-ann');
      try {
        if (act === 'save-pass') {
          savePass((document.getElementById('ann-pass-input') || {}).value || '');
          await reload();
        } else if (act === 'reload') await reload();
        else if (act === 'tab') {
          const next = btn.getAttribute('data-tab');
          if (next !== state.tab && !guardNav()) return;
          state.tab = next;
          render();
        } else if (act === 'pick-msg') pickMessage(btn.getAttribute('data-id'));
        else if (act === 'new-msg') newMessage();
        else if (act === 'tok') insertAtCaret(btn.getAttribute('data-tok'));
        else if (act === 'tok-date') {
          syncFromDom();
          const tok = Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates);
          if (!state.composing.announcement.dates) state.composing.announcement.dates = {};
          state.composing.announcement.dates[tok] = { source: 'relative', base: 'sent', days: 3 };
          insertAtCaret(`{${tok}}`);
        } else if (act === 'spec') {
          syncFromDom();
          applySpec(btn.getAttribute('data-tok') || Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates), btn.getAttribute('data-kind'), btn.getAttribute('data-raw'));
        } else if (act === 'days') {
          syncFromDom();
          const tok = btn.getAttribute('data-tok');
          const spec = state.composing.announcement.dates[tok] || { source: 'relative', base: 'sent', days: 0 };
          spec.days = Math.max(-60, Math.min(60, (Number(spec.days) || 0) + Number(btn.getAttribute('data-d'))));
          state.composing.announcement.dates[tok] = spec;
          patchDatesAndPreview();
        } else if (act === 'use-tpl') {
          const t = ((state.data.templates || []).find((x) => x.id === btn.getAttribute('data-id')));
          if (!t) return;
          if (state.composing.announcement.message && isDirty() && !window.confirm('Replace the current message with this template?')) return;
          state.composing.announcement.message = t.body || '';
          const ta = document.getElementById('ann-msg-body');
          if (ta) ta.value = t.body || '';
          patchDatesAndPreview();
        } else if (act === 'save-as-tpl') {
          syncFromDom();
          const name = window.prompt('Template name', state.composing.announcement.title || 'Message');
          if (!name) return;
          const t = Core.cleanTemplate({ id: `t${Date.now().toString(36)}`, name, category: 'other', lang: 'ar', body: state.composing.announcement.message, active: true });
          const list = ((state.data && state.data.templates) || []).concat([t]);
          await api('/templates', { method: 'POST', body: { templates: list } });
          state.data.templates = list;
          toast('Template saved');
        } else if (act === 'sample') {
          state.composing.sampleIdx = Number(btn.getAttribute('data-i')) || 0;
          const phone = document.getElementById('ann-phone-host');
          if (phone) phone.innerHTML = phoneHtml();
        } else if (act === 'send-shift') {
          state.composing.sendShift = Number(btn.getAttribute('data-d')) || 0;
          const phone = document.getElementById('ann-phone-host');
          if (phone) phone.innerHTML = phoneHtml();
        } else if (act === 'publish') await persist('publish');
        else if (act === 'save-draft') await persist('draft');
        else if (act === 'pause-msg') {
          const st = msgStatus(state.composing.announcement);
          await persist(st === 'paused' ? 'resume' : 'pause');
        } else if (act === 'del-msg') {
          if (!window.confirm('Delete this message?')) return;
          const id = state.composing.announcement.id;
          if (id) await api('/remove', { method: 'POST', body: { id } });
          state.composing = null;
          await reload();
        } else if (act === 'tr-ann') {
          state.trAnn = state.trAnn === btn.getAttribute('data-id') ? '' : btn.getAttribute('data-id');
          render();
        } else if (act === 'view-text') window.alert(btn.getAttribute('data-text') || '');
        else if (act === 'remind-one') await remindEmployee(btn.getAttribute('data-emp'), btn.getAttribute('data-order'));
        else if (act === 'remind-all') {
          const pending = [];
          ((state.tracking && state.tracking.announcements) || []).forEach((r) => {
            (r.employees || []).forEach((e) => { if (e.sent < e.total) pending.push(e.name); });
          });
          const names = Array.from(new Set(pending));
          if (!names.length) return toast('Nobody has pending orders');
          if (!window.confirm(`Send a reminder to ${names.length} employee(s)?`)) return;
          for (let i = 0; i < names.length; i += 1) await remindEmployee(names[i]);
        } else if (act === 'export-csv') exportCsv();
      } catch (err) {
        toast(err.message || String(err));
      }
    };
    host.oninput = (ev) => {
      if (!ev.target) return;
      if (ev.target.id === 'ann-msg-body' || ev.target.id === 'ann-msg-title' || ev.target.id === 'ann-date-fmt') {
        syncFromDom();
        const c = state.composing;
        const toks = Core.dateTokens((c && c.announcement.message) || '').join();
        const lits = Core.detectDates((c && c.announcement.message) || '').map((d) => d.raw).join();
        if (c && (toks !== c._tokSig || lits !== c._litSig)) {
          c._tokSig = toks;
          c._litSig = lits;
          patchDatesAndPreview();
        } else {
          patchSoft();
        }
      }
      if (ev.target.id === 'ann-tr-q') {
        state.trQ = ev.target.value;
        const val = ev.target.value;
        clearTimeout(state.trTimer);
        state.trTimer = setTimeout(() => {
          render();
          const el = document.getElementById('ann-tr-q');
          if (el) { el.focus(); el.value = val; try { el.setSelectionRange(val.length, val.length); } catch (_) { /* ignore */ } }
        }, 280);
      }
    };
    host.onchange = (ev) => {
      if (!ev.target) return;
      if (ev.target.id === 'ann-who') applyWho(ev.target.value);
      else if (ev.target.id === 'ann-col-tok' && ev.target.value) {
        insertAtCaret(`{col:${ev.target.value}}`);
        ev.target.value = '';
      } else if (ev.target.id === 'ann-date-fmt') {
        syncFromDom();
        patchDatesAndPreview();
      } else if (ev.target.id === 'ann-tr-status') { state.trFilter = ev.target.value; render(); }
      else if (ev.target.hasAttribute('data-ann-fixed') || ev.target.hasAttribute('data-ann-col')) {
        syncFromDom();
        patchDatesAndPreview();
      }
    };
    host.onkeydown = (ev) => {
      const meta = ev.ctrlKey || ev.metaKey;
      if (!meta || !state.composing || state.tab !== 'messages') return;
      if (ev.key.toLowerCase() === 's') { ev.preventDefault(); persist('draft'); }
      if (ev.key === 'Enter' && !publishBlock()) { ev.preventDefault(); persist('publish'); }
    };
    if (!host._annToggleBound) {
      host._annToggleBound = true;
      host.addEventListener('toggle', (ev) => {
        const d = ev.target;
        if (!d || !d.getAttribute) return;
        const k = d.getAttribute('data-ann-emp');
        if (!k) return;
        if (d.open) state.errOpen.add(k); else state.errOpen.delete(k);
      }, true);
    }
  }

  function mount(host) {
    if (!host) return;
    state.host = host;
    if (!state.bound) {
      state.bound = true;
      window.addEventListener('beforeunload', (e) => {
        if (!isDirty()) return;
        e.preventDefault();
        e.returnValue = '';
      });
    }
    startLiveSync();
    reload();
  }

  root.AnnouncementAdmin = { mount, reload, openMessageForRule, pushErrorRule };
})(typeof window !== 'undefined' ? window : globalThis);
