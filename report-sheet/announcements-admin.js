'use strict';
(function (root) {
  const Core = root.AnnouncementCore;
  const Boe = root.BoeConditions;
  if (!Core) { console.error('[AnnouncementAdmin] AnnouncementCore missing'); return; }

  const state = {
    host: null,
    password: '',
    data: null,
    rules: [],
    file: null,
    tab: 'messages',
    errSel: '',
    errPreview: null,
    errNote: '',
    errBusy: false,
    errRepublish: '',
    errRepublishOpts: null,
    errOpen: new Set(),
    roRules: {},
    selectedCars: new Set(),
    drawerCar: '',
    editing: null,
    composing: null,
    previewTimer: null,
    lastRulesJson: '[]',
    tracking: null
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

  async function api(path, opts) {
    const o = Object.assign({ headers: {} }, opts || {});
    o.headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
    const pwd = pass();
    if (pwd) o.headers['x-admin-password'] = pwd;
    let url = `/api/announcements${path}`;
    if ((o.method || 'GET').toUpperCase() === 'GET') {
      url += (url.includes('?') ? '&' : '?') + 'password=' + encodeURIComponent(pwd);
    } else if (o.body && typeof o.body === 'object' && !(o.body instanceof Blob)) {
      const body = Object.assign({}, o.body, { password: pwd });
      o.body = JSON.stringify(body);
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
    state.lastRulesJson = JSON.stringify(state.rules);
    return state.rules;
  }

  /* ---- Error conditions → push to employees (Order Errors in Reserved Orders) ----
     Uses the same Reserved Orders engine as the old BO Error Condition panel:
     save the condition there (only if it is new or its condition changed), then
     push-targeted with no employee filter = every employee gets his own orders. */
  const DEFAULT_ERR_MSG = 'Hello {employeeName},\nplease fix these orders:\n{orderLines}';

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

  function openMessageForRule(rule) {
    const existing = ((state.data && state.data.announcements) || []).find((a) => a.ruleId === rule.id);
    state.composing = {
      announcement: existing
        ? Object.assign({}, existing)
        : Core.cleanAnnouncement({
          id: '',
          ruleId: rule.id,
          title: rule.name || rule.id,
          message: '',
          condition: { products: rule.products || [], conditions: rule.conditions || [], matchMode: rule.matchMode || 'all' },
          active: true,
          dates: {},
          dateFormat: 'dd.mm.yyyy'
        }),
      rule,
      sampleIdx: 0,
      sendShift: 0,
      preview: null,
      dirtyText: false
    };
    state.tab = 'messages';
    render();
    loadComposerPreview();
  }

  function kpi() {
    const anns = ((state.data && state.data.announcements) || []).filter((a) => a.active !== false);
    const tr = (state.tracking && state.tracking.announcements) || [];
    let total = 0; let sent = 0; let opened = 0; let noPhone = 0;
    tr.forEach((t) => { total += t.total || 0; sent += t.sent || 0; opened += t.opened || 0; noPhone += t.noPhone || 0; });
    const pending = Math.max(0, total - sent);
    const pct = total ? Math.round((sent / total) * 100) : 0;
    return { active: anns.length, total, sent, opened, pending, noPhone, pct };
  }

  function isEnglish(text) {
    const s = String(text || '');
    return /[A-Za-z]/.test(s) && !/[\u0600-\u06FF]/.test(s);
  }

  function dateKind(spec) {
    if (!spec) return 'rel-sent';
    if (spec.source === 'fixed') return 'fixed';
    if (spec.source === 'column') return 'column';
    if (spec.source === 'relative' && spec.base === 'column') return 'rel-col';
    return 'rel-sent';
  }

  function renderPassGate() {
    return `<div class="ann-pass"><span class="ann-muted">Admin password for Announcement</span>
      <input id="ann-pass-input" type="password" placeholder="password" />
      <button type="button" class="bon-own primary" data-ann="save-pass">Unlock</button></div>`;
  }

  function renderKpis() {
    const k = kpi();
    return `<div class="ann-kpis">
      <article class="ann-kpi"><em>Orders to message</em><b>${k.total}</b></article>
      <article class="ann-kpi"><em>Sent</em><b>${k.sent}</b></article>
      <article class="ann-kpi"><em>WhatsApp opened</em><b>${k.opened}</b></article>
      <article class="ann-kpi"><em>Not sent</em><b>${k.pending}</b><div class="ann-muted">${k.noPhone} have no phone</div></article>
      <article class="ann-kpi"><em>% done</em><b>${k.pct}%</b><div class="ann-meter"><i style="width:${k.pct}%"></i></div></article>
    </div>`;
  }

  function renderMessageList() {
    const anns = ((state.data && state.data.announcements) || []);
    if (!anns.length) return `<p class="ann-muted">No customer messages yet. Create a condition in BO Errors checks and tick <b>Customer WhatsApp message</b>.</p>`;
    return `<div class="ann-grid">${anns.map((a) => {
      const tr = ((state.tracking && state.tracking.announcements) || []).find((t) => t.id === a.id) || {};
      const pct = tr.total ? Math.round((tr.sent / tr.total) * 100) : 0;
      return `<article class="ann-card" data-ann="edit-msg" data-id="${esc(a.id)}">
        <b>${esc(a.title || a.id)}</b>
        <div class="ann-muted">${tr.sent || 0}/${tr.total || 0} sent · ${a.active === false ? 'paused' : 'live'}</div>
        <div class="ann-progress"><i style="width:${pct}%"></i></div>
      </article>`;
    }).join('')}</div>`;
  }

  function renderComposer() {
    const c = state.composing;
    if (!c) return renderMessageList();
    const ann = c.announcement;
    const literals = Core.detectDates(ann.message || '');
    const tokens = Core.dateTokens(ann.message || '');
    const ov = (state.data && state.data.overview) || {};
    const dateHeaders = ov.dateHeaders || [];
    const headers = ov.headers || [];
    const templates = ((state.data && state.data.templates) || []).filter((t) => t && t.active !== false);
    const dir = isEnglish(ann.message) ? 'auto' : 'rtl';
    const samples = (c.preview && c.preview.samples) || [];
    const sample = samples[c.sampleIdx] || samples[0];
    const fields = (c.preview && c.preview.fields) || Core.fieldsOf(headers);
    const shift = Number(c.sendShift) || 0;
    const sentAt = Core.addDays(new Date(), shift);
    const bubble = sample
      ? Core.render(ann.message, { row: sample.row, fields, employeeName: sample.employee, sentAt, dates: ann.dates, dateFormat: ann.dateFormat || 'dd.mm.yyyy' })
      : '';
    const stats = c.preview || {};
    const colOpts = dateHeaders.concat(headers).filter((v, i, a) => v && a.indexOf(v) === i);
    function specCard(t, spec, litRaw) {
      const kind = dateKind(spec);
      const example = sample ? Core.formatDate(Core.resolveDate(spec, { row: sample.row, sentAt }), ann.dateFormat || 'dd.mm.yyyy') : '—';
      return `<div class="ann-date-card ${litRaw ? 'is-bad' : ''}" data-tok="${esc(t)}">
        <b>${litRaw ? `You typed ${esc(litRaw)} — where does it come from?` : `{${esc(t)}} · ${esc(Core.describeDate(spec))}`}</b>
        <div class="ann-seg">
          <button type="button" class="bon-own ${kind === 'fixed' ? 'primary' : ''}" data-ann="spec" data-tok="${esc(t)}" data-kind="fixed" ${litRaw ? `data-raw="${esc(litRaw)}"` : ''}>Fixed date</button>
          <button type="button" class="bon-own ${kind === 'column' ? 'primary' : ''}" data-ann="spec" data-tok="${esc(t)}" data-kind="column" ${litRaw ? `data-raw="${esc(litRaw)}"` : ''}>From BO file</button>
          <button type="button" class="bon-own ${kind === 'rel-col' ? 'primary' : ''}" data-ann="spec" data-tok="${esc(t)}" data-kind="rel-col" ${litRaw ? `data-raw="${esc(litRaw)}"` : ''}>BO date ± days</button>
          <button type="button" class="bon-own ${kind === 'rel-sent' ? 'primary' : ''}" data-ann="spec" data-tok="${esc(t)}" data-kind="rel-sent" ${litRaw ? `data-raw="${esc(litRaw)}"` : ''}>Sending day ± days</button>
        </div>
        <div class="ann-actions">
          <input type="date" data-ann-fixed="${esc(t)}" value="${esc(spec.fixed || '')}" />
          <select data-ann-col="${esc(t)}"><option value="">Column</option>${colOpts.map((h) => `<option value="${esc(h)}" ${Core.fold(h) === Core.fold(spec.column || '') ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select>
          <button type="button" class="bon-own" data-ann="days" data-tok="${esc(t)}" data-d="-1">−</button>
          <b>${Number(spec.days) || 0} days</b>
          <button type="button" class="bon-own" data-ann="days" data-tok="${esc(t)}" data-d="1">+</button>
        </div>
        <div class="ann-muted">${esc(Core.describeDate(spec))} · This order → ${esc(example || '—')}</div>
      </div>`;
    }
    return `<div class="ann-composer">
      <div class="ann-comp-left">
        <div class="ann-muted">Start from</div>
        <div class="ann-chips">${templates.map((t) => `<button type="button" class="bon-own" data-ann="use-tpl" data-id="${esc(t.id)}">${esc(t.name)}</button>`).join('')}
          <button type="button" class="bon-own" data-ann="save-as-tpl">Save as template</button></div>
        <label class="ann-muted">Title<input id="ann-msg-title" value="${esc(ann.title || '')}" /></label>
        <label class="ann-muted">Message<textarea id="ann-msg-body" dir="${dir}" maxlength="2000">${esc(ann.message || '')}</textarea></label>
        <div class="ann-chips">
          ${['{customerName}', '{orderNumber}', '{car}', '{vin}', '{employeeName}', '{today}'].map((t) => `<button type="button" class="bon-own" data-ann="tok" data-tok="${t}">${t}</button>`).join('')}
          <button type="button" class="bon-own" data-ann="tok-date">+ Date</button>
          <select id="ann-col-tok"><option value="">+ Any BO column…</option>${headers.map((h) => h ? `<option value="${esc(h)}">${esc(h)}</option>` : '').join('')}</select>
        </div>
        ${literals.map((d) => specCard(Core.nextDateToken(ann.message, ann.dates), { source: 'fixed', fixed: d.iso }, d.raw)).join('')}
        ${tokens.map((t) => specCard(t, (ann.dates && ann.dates[t]) || { source: 'relative', base: 'sent', days: 3 })).join('')}
        <label class="ann-muted">Date format
          <select id="ann-date-fmt">${['dd.mm.yyyy', 'dd/mm/yyyy', 'yyyy-mm-dd', 'd mmm yyyy', 'ar'].map((f) => `<option value="${f}" ${ann.dateFormat === f ? 'selected' : ''}>${f}</option>`).join('')}</select>
        </label>
        <div class="ann-actions">
          <button type="button" class="bon-own" data-ann="composer-back">Back</button>
          ${ann.id ? `<button type="button" class="bon-own" data-ann="pause-msg">${ann.active === false ? 'Resume' : 'Pause'}</button>
            <button type="button" class="bon-own" data-ann="del-msg">Delete</button>` : ''}
          <button type="button" class="bon-own primary" data-ann="publish" ${literals.length ? 'disabled' : ''}>Publish</button>
        </div>
      </div>
      <div class="ann-comp-right">
        <div class="ann-wa-preview">
          <div class="ann-wa-meta">${sample ? `${esc(sample.customer || '—')} · ${esc(sample.phoneMasked || 'no phone')}` : 'No matching order yet'}</div>
          <div class="ann-wa-bg"><div class="ann-bubble" dir="rtl">${esc(bubble)}</div></div>
        </div>
        <div class="ann-chips">${samples.map((s, i) => `<button type="button" class="bon-own ${i === (c.sampleIdx || 0) ? 'primary' : ''}" data-ann="sample" data-i="${i}">${esc(s.orderNumber || ('Order ' + (i + 1)))}</button>`).join('')}</div>
        <div class="ann-muted">If the employee sends it:</div>
        <div class="ann-chips">
          <button type="button" class="bon-own ${shift === 0 ? 'primary' : ''}" data-ann="send-shift" data-d="0">today</button>
          <button type="button" class="bon-own ${shift === 2 ? 'primary' : ''}" data-ann="send-shift" data-d="2">+2 days</button>
          <button type="button" class="bon-own ${shift === 5 ? 'primary' : ''}" data-ann="send-shift" data-d="5">+5 days</button>
        </div>
        <div class="ann-card"><b>How sending day works</b>
          <ol class="ann-muted"><li>Before sending, the date counts from today.</li><li>On Send, it is counted from that moment.</li><li>Mark as sent locks the text.</li></ol>
        </div>
        <div class="ann-muted">${stats.orderCount || 0} orders · ${stats.employeeCount || 0} employees · No phone in column X: ${stats.noPhone || 0}</div>
      </div>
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
    const k = kpi();
    return `<div class="ann-kpis">
      <article class="ann-kpi"><em>Orders to message</em><b>${k.total}</b></article>
      <article class="ann-kpi"><em>Sent</em><b>${k.sent}</b></article>
      <article class="ann-kpi"><em>WhatsApp opened</em><b>${k.opened}</b></article>
      <article class="ann-kpi"><em>Not sent</em><b>${k.pending}</b><div class="ann-muted">${k.noPhone} have no phone</div></article>
      <article class="ann-kpi"><em>% done</em><b>${k.pct}%</b><div class="ann-meter"><i style="width:${k.pct}%"></i></div></article>
    </div>
    <div class="ann-grid">${rows.map((r) => {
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
      const open = state.errOpen.has(r.id + '::' + e.name);
      const pending = Math.max(0, (e.total || 0) - (e.sent || 0));
      const pct = e.total ? Math.round((e.sent / e.total) * 100) : 0;
      return `<details class="ann-emp" data-ann-emp="${esc(r.id)}::${esc(e.name)}" ${open ? 'open' : ''}>
        <summary><span>${esc(e.name)}</span><span class="ann-muted">${e.total} orders · ${e.sent} sent · ${e.opened || 0} opened · ${pending} not sent</span><span class="ann-progress" style="width:90px"><i style="width:${pct}%"></i></span></summary>
        <table class="ann-table"><thead><tr><th>Order</th><th>Car</th><th>Customer</th><th>Phone</th><th>Status</th><th></th></tr></thead>
        <tbody>${(e.orders || []).map((o) => `<tr>
          <td>${esc(o.orderNumber || '—')}</td><td>${esc(o.car || '—')}</td><td>${esc(o.customer || '—')}</td>
          <td>${esc(o.phoneMasked || '—')}</td><td>${statusPill(o)}</td>
          <td>${o.status === 'sent'
            ? `<button type="button" class="bon-own" data-ann="view-text" data-text="${esc(o.text || '')}">View text</button>`
            : `<button type="button" class="bon-own" data-ann="remind-one" data-emp="${esc(e.name)}" data-order="${esc(o.orderNumber || '')}">Remind</button>`}</td>
        </tr>`).join('')}</tbody></table>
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
        <div class="ann-top">
          <div class="ann-file"><b>${esc(ov.fileName || 'Back Order')}</b>
            <span>${ov.rowCount || 0} rows · ${(ov.products || []).length} cars</span></div>
          <button type="button" class="bon-own" data-ann="reload">Reload</button>
        </div>
        ${!ov.rowCount ? '<p class="ann-muted">No Back Order rows yet. Upload slot 1 (Back Order) in Excel Uploads, then Push to live.</p>' : ''}
        ${renderKpis()}
        <div class="ann-tabs">
          <button type="button" class="bon-own ${state.tab === 'messages' ? 'is-on' : ''}" data-ann="tab" data-tab="messages">Customer messages</button>
          <button type="button" class="bon-own ${state.tab === 'tracking' ? 'is-on' : ''}" data-ann="tab" data-tab="tracking">Tracking</button>
        </div>
        <div class="ann-panel is-on">${state.tab === 'tracking' ? renderTracking() : renderComposer()}</div>
      </div>`;
    bind();
  }

  function syncComposerFromDom() {
    if (!state.composing) return;
    const ann = state.composing.announcement;
    const title = document.getElementById('ann-msg-title');
    const body = document.getElementById('ann-msg-body');
    const fmt = document.getElementById('ann-date-fmt');
    if (title) ann.title = title.value;
    if (body) {
      if (ann.message !== body.value) state.composing.dirtyText = true;
      ann.message = body.value;
    }
    if (fmt) ann.dateFormat = fmt.value || 'dd.mm.yyyy';
    Object.keys(ann.dates || {}).forEach((t) => {
      const fixed = document.querySelector(`[data-ann-fixed="${t}"]`);
      const col = document.querySelector(`[data-ann-col="${t}"]`);
      if (!ann.dates[t]) ann.dates[t] = {};
      if (fixed && fixed.value) ann.dates[t].fixed = fixed.value;
      if (col && col.value) ann.dates[t].column = col.value;
    });
  }

  async function loadComposerPreview() {
    if (!state.composing) return;
    try {
      const prev = await api('/preview', { method: 'POST', body: { announcement: state.composing.announcement } });
      state.composing.preview = prev;
      const box = document.querySelector('.ann-comp-right');
      if (box) render();
    } catch (err) {
      toast(err.message || String(err));
    }
  }

  async function reload() {
    try {
      await loadRules();
      await loadRoRules();
      state.data = await api('/');
      state.needsPassword = false;
      try { state.tracking = await api('/tracking'); } catch (_) { state.tracking = null; }
    } catch (err) {
      toast(err.message || String(err));
    }
    render();
  }

  function applySpec(tok, kind, litRaw) {
    const ann = state.composing.announcement;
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
    }
    if (!ann.dates) ann.dates = {};
    ann.dates[tok] = spec;
  }

  async function staffRecordId(name) {
    const { res, json } = await roApi('/notifications');
    if (!res.ok) return '';
    const hit = (json.staff || []).find((p) => Core.sameEmployee(p.name, name) || Core.fold(p.name) === Core.fold(name));
    return hit && (hit.recordId || hit.id) || '';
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
        else if (act === 'tab') { state.tab = btn.getAttribute('data-tab'); render(); }
        else if (act === 'edit-msg') {
          const ann = ((state.data && state.data.announcements) || []).find((a) => a.id === btn.getAttribute('data-id'));
          if (!ann) return;
          const rule = state.rules.find((r) => r.id === ann.ruleId) || { id: ann.ruleId, products: [], conditions: [] };
          state.composing = { announcement: Object.assign({}, ann), rule, sampleIdx: 0, sendShift: 0, preview: null };
          render();
          loadComposerPreview();
        } else if (act === 'tok') {
          const ta = document.getElementById('ann-msg-body');
          if (!ta) return;
          const tok = btn.getAttribute('data-tok');
          const start = ta.selectionStart || ta.value.length;
          ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
          syncComposerFromDom();
          render();
        } else if (act === 'tok-date') {
          syncComposerFromDom();
          const tok = Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates);
          const ta = document.getElementById('ann-msg-body');
          const start = ta.selectionStart || ta.value.length;
          ta.value = ta.value.slice(0, start) + `{${tok}}` + ta.value.slice(start);
          if (!state.composing.announcement.dates) state.composing.announcement.dates = {};
          state.composing.announcement.dates[tok] = { source: 'relative', base: 'sent', days: 3 };
          syncComposerFromDom();
          render();
        } else if (act === 'spec') {
          syncComposerFromDom();
          applySpec(btn.getAttribute('data-tok') || Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates), btn.getAttribute('data-kind'), btn.getAttribute('data-raw'));
          render();
        } else if (act === 'days') {
          syncComposerFromDom();
          const tok = btn.getAttribute('data-tok');
          const spec = state.composing.announcement.dates[tok] || { source: 'relative', base: 'sent', days: 0 };
          spec.days = Math.max(-60, Math.min(60, (Number(spec.days) || 0) + Number(btn.getAttribute('data-d'))));
          state.composing.announcement.dates[tok] = spec;
          render();
        } else if (act === 'use-tpl') {
          const t = ((state.data.templates || []).find((x) => x.id === btn.getAttribute('data-id')));
          if (!t) return;
          if (state.composing.dirtyText && !window.confirm('Replace the current message with this template?')) return;
          state.composing.announcement.message = t.body || '';
          state.composing.dirtyText = false;
          render();
          loadComposerPreview();
        } else if (act === 'save-as-tpl') {
          syncComposerFromDom();
          const name = window.prompt('Template name', state.composing.announcement.title || 'Message');
          if (!name) return;
          const t = Core.cleanTemplate({ id: `t${Date.now().toString(36)}`, name, category: 'other', lang: 'ar', body: state.composing.announcement.message, active: true });
          const list = ((state.data && state.data.templates) || []).concat([t]);
          await api('/templates', { method: 'POST', body: { templates: list } });
          await reload();
        } else if (act === 'sample') {
          state.composing.sampleIdx = Number(btn.getAttribute('data-i')) || 0;
          render();
        } else if (act === 'send-shift') {
          state.composing.sendShift = Number(btn.getAttribute('data-d')) || 0;
          render();
        } else if (act === 'composer-back') { state.composing = null; render(); }
        else if (act === 'publish') {
          syncComposerFromDom();
          const ann = state.composing.announcement;
          if (Core.detectDates(ann.message).length) return toast('Tag every typed date first');
          const tokens = Core.dateTokens(ann.message);
          if (tokens.some((t) => !Core.dateSpecValid(ann.dates[t]))) return toast('Fix invalid date specs');
          if (state.composing.rule) {
            ann.ruleId = state.composing.rule.id;
            ann.condition = {
              products: state.composing.rule.products || [],
              conditions: state.composing.rule.conditions || [],
              matchMode: state.composing.rule.matchMode || 'all'
            };
          }
          await api('/', { method: 'POST', body: { announcement: ann } });
          toast('Published');
          state.composing = null;
          await reload();
        } else if (act === 'pause-msg') {
          syncComposerFromDom();
          const ann = state.composing.announcement;
          ann.active = ann.active === false;
          await api('/', { method: 'POST', body: { announcement: ann } });
          await reload();
        } else if (act === 'del-msg') {
          const id = state.composing.announcement.id;
          if (id) await api('/remove', { method: 'POST', body: { id } });
          state.composing = null;
          await reload();
        } else if (act === 'tr-ann') {
          state.trAnn = state.trAnn === btn.getAttribute('data-id') ? '' : btn.getAttribute('data-id');
          render();
        } else if (act === 'view-text') {
          window.alert(btn.getAttribute('data-text') || '');
        } else if (act === 'remind-one') {
          await remindEmployee(btn.getAttribute('data-emp'), btn.getAttribute('data-order'));
        } else if (act === 'remind-all') {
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
        syncComposerFromDom();
        clearTimeout(state.previewTimer);
        state.previewTimer = setTimeout(() => { render(); loadComposerPreview(); }, 350);
      }
      if (ev.target.id === 'ann-col-tok' && ev.target.value) {
        const ta = document.getElementById('ann-msg-body');
        const tok = `{col:${ev.target.value}}`;
        const start = ta.selectionStart || ta.value.length;
        ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
        ev.target.value = '';
        syncComposerFromDom();
        render();
      }
      if (ev.target.id === 'ann-tr-q') {
        state.trQ = ev.target.value;
        const val = ev.target.value;
        clearTimeout(state.trTimer);
        state.trTimer = setTimeout(() => {
          render();
          const el = document.getElementById('ann-tr-q');
          if (el) { el.focus(); el.value = val; try { el.setSelectionRange(val.length, val.length); } catch (_) {} }
        }, 280);
      }
      if (ev.target.id === 'ann-tr-status') { state.trFilter = ev.target.value; render(); }
    };
    host.onchange = (ev) => {
      if (!ev.target) return;
      if (ev.target.id === 'ann-tr-status') { state.trFilter = ev.target.value; render(); return; }
      if (ev.target.hasAttribute('data-ann-fixed') || ev.target.hasAttribute('data-ann-col')) {
        syncComposerFromDom();
        render();
      }
    };
    host.addEventListener('toggle', (ev) => {
      const d = ev.target;
      if (!d || !d.getAttribute) return;
      const k = d.getAttribute('data-ann-emp');
      if (!k) return;
      if (d.open) state.errOpen.add(k); else state.errOpen.delete(k);
    }, true);
  }

  function mount(host) {
    if (!host) return;
    state.host = host;
    reload();
  }

  root.AnnouncementAdmin = { mount, reload, openMessageForRule, pushErrorRule };
})(typeof window !== 'undefined' ? window : globalThis);
