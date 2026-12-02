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
    tab: 'errors',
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

  // The message push is a separate Reserved Orders rule (id + "-msg") so it never overwrites the
  // Order Errors rule or any message already written there, and both can exist side by side.
  function msgRuleId(rule) { return `${rule.id}-msg`; }

  function errPills(rule) {
    const pills = [];
    const e = state.roRules[rule.id];
    if (e && e.notificationStatus === 'pushed') {
      pills.push(e.pushKind === 'message'
        ? '<span class="ann-pill msg">Sent as message</span>'
        : `<span class="ann-pill ok">Order Errors · ${e.affectedEmployees || 0} employees · ${e.affectedOrders || 0} orders</span>`);
    }
    const m = state.roRules[msgRuleId(rule)];
    if (m && m.notificationStatus === 'pushed') {
      pills.push(`<span class="ann-pill msg">Message · ${m.affectedEmployees || 0} employees · ${m.affectedOrders || 0} orders</span>`);
    }
    return pills.length ? pills.join(' ') : '<span class="ann-pill">Not pushed to employees</span>';
  }

  function messageFields(rule, draft) {
    return {
      id: msgRuleId(rule),
      name: `${rule.name || rule.id} · message`,
      errorLabel: rule.name || rule.id,
      message: String(draft.text || '').trim(),
      messageMode: 'perOrder',
      deadlineSource: 'sent',
      deadlineDays: Math.max(0, Math.min(30, Number(draft.days) || 0)),
      pushKind: 'message'
    };
  }

  async function previewErrorRule(id) {
    const rule = state.rules.find((r) => r.id === id);
    if (!rule) return;
    state.errSel = id;
    state.errNote = '';
    state.errNoteBad = false;
    state.errRepublish = '';
    state.errPreview = { id, loading: true };
    render();
    try {
      const { res, json } = await roApi('/bo-rules/test', { rule: ruleForRo(rule) });
      if (!res.ok) throw new Error(json.error || 'Could not check this condition');
      const by = new Map();
      (json.orders || []).forEach((o) => {
        const name = String(o.salesmanName || 'Unassigned');
        const key = Core.fold(name) || 'unassigned';
        if (!by.has(key)) by.set(key, { name, rows: [] });
        by.get(key).rows.push(o);
      });
      const groups = Array.from(by.values()).sort((a, b) => b.rows.length - a.rows.length || a.name.localeCompare(b.name));
      state.errPreview = { id, loading: false, data: json, groups };
    } catch (err) {
      state.errPreview = { id, loading: false, error: err.message || String(err) };
    }
    if (state.errSel === id) render();
  }

  const MSG_TOKENS = ['{customerName}', '{orderNumber}', '{product}', '{wrongValue}', '{correctValue}', '{deadline}', '{salesmanName}', '{employeeName}'];

  function askPushToEmployees(rule) {
    const pv = state.errPreview && state.errPreview.id === rule.id ? state.errPreview : null;
    const orders = pv && pv.data ? Number(pv.data.orderCount) || 0 : 0;
    const emps = pv && pv.data ? Number(pv.data.employeeCount) || 0 : 0;
    const ro = state.roRules[rule.id];
    const wasMessage = !!(ro && ro.notificationStatus === 'pushed' && ro.pushKind === 'message');
    const prev = state.roRules[msgRuleId(rule)];
    const draft = {
      mode: 'errors',
      text: prev && prev.messageMode === 'perOrder' && prev.message ? String(prev.message) : '',
      days: prev ? Math.max(0, Math.min(30, Number(prev.deadlineDays) || 0)) : 0
    };
    const wrap = document.createElement('div');
    wrap.className = 'ann-ask';
    wrap.innerHTML = `<div class="ann-ask-card ann-push-card"><h3>Push “${esc(rule.name || rule.id)}” to employees</h3>
      <p class="ann-muted"><b>${emps}</b> employee${emps === 1 ? '' : 's'} · <b>${orders}</b> order${orders === 1 ? '' : 's'}. Each employee gets only his own orders.</p>
      <label class="ann-choice"><input type="radio" name="ann-pm" value="errors" checked>
        <span><b>Just to employees</b><small>Orders appear under <b>Order Errors</b> in Reserved Orders.</small></span></label>
      <label class="ann-choice"><input type="radio" name="ann-pm" value="message">
        <span><b>With a message</b><small>You write the message. Each employee gets one message per order under <b>Messages</b>, ready to send to the customer.</small></span></label>
      <div class="ann-msgbox" hidden>
        <textarea id="ann-pm-text" dir="auto" maxlength="1000" rows="4" placeholder="Write the message. Use the buttons below to add order details.">${esc(draft.text)}</textarea>
        <div class="ann-chips">${MSG_TOKENS.map((t) => `<button type="button" class="bon-own ann-chip" data-tok="${esc(t)}">${esc(t)}</button>`).join('')}</div>
        <div class="ann-pm-days">Deadline <button type="button" class="bon-own" data-d="-1">−</button><b id="ann-pm-days"></b><button type="button" class="bon-own" data-d="1">+</button> <span class="ann-muted">after sending (used by {deadline})</span></div>
        <div class="ann-pm-ex" id="ann-pm-ex"></div>
      </div>
      <p class="ann-muted">The BO Errors dashboard and the condition itself are not changed.${wasMessage ? ' This condition was sent as a message before; Order Errors will replace that card.' : ''}</p>
      <div class="ann-actions">
        <button type="button" class="bon-own" data-a="no">Cancel</button>
        <button type="button" class="bon-own primary" data-a="yes">Yes, just to employees</button>
      </div></div>`;
    const q = (s) => wrap.querySelector(s);
    let timer = 0;
    function example() {
      clearTimeout(timer);
      const box = q('#ann-pm-ex');
      if (!box) return;
      if (!draft.text.trim()) { box.textContent = 'Type the message to see an example for the first order.'; return; }
      box.textContent = 'Building example…';
      timer = setTimeout(async () => {
        try {
          const { res, json } = await roApi('/bo-rules/test', { rule: Object.assign(ruleForRo(rule), messageFields(rule, draft)) });
          if (!res.ok) throw new Error(json.error || 'Could not build the example');
          const p = (json.previews || [])[0];
          const o = p && (p.orders || [])[0];
          box.textContent = o ? `Example for ${p.salesmanName || 'employee'} · order ${o.orderNumber || o.boNumber || ''}:\n${o.message || ''}` : '';
        } catch (err) { box.textContent = err.message || String(err); }
      }, 450);
    }
    function sync() {
      const isMsg = draft.mode === 'message';
      q('.ann-msgbox').hidden = !isMsg;
      const go = q('[data-a="yes"]');
      go.textContent = isMsg ? 'Send messages to employees' : 'Yes, just to employees';
      go.disabled = isMsg && !draft.text.trim();
      q('#ann-pm-days').textContent = draft.days ? ` +${draft.days} day${draft.days === 1 ? '' : 's'} ` : ' same day ';
    }
    wrap.addEventListener('change', (ev) => {
      if (ev.target && ev.target.name === 'ann-pm') { draft.mode = ev.target.value === 'message' ? 'message' : 'errors'; sync(); if (draft.mode === 'message') example(); }
    });
    wrap.addEventListener('input', (ev) => {
      if (ev.target && ev.target.id === 'ann-pm-text') { draft.text = ev.target.value; sync(); example(); }
    });
    wrap.addEventListener('click', (ev) => {
      const chip = ev.target.closest('[data-tok]');
      if (chip) {
        const ta = q('#ann-pm-text');
        const tok = chip.getAttribute('data-tok');
        const a = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
        const b = ta.selectionEnd == null ? a : ta.selectionEnd;
        ta.value = ta.value.slice(0, a) + tok + ta.value.slice(b);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = a + tok.length;
        draft.text = ta.value;
        sync(); example();
        return;
      }
      const step = ev.target.closest('[data-d]');
      if (step) {
        draft.days = Math.max(0, Math.min(30, draft.days + Number(step.getAttribute('data-d'))));
        sync(); example();
        return;
      }
      const btn = ev.target.closest('[data-a]');
      if (!btn) { if (ev.target === wrap) { clearTimeout(timer); wrap.remove(); } return; }
      if (btn.disabled) return;
      clearTimeout(timer);
      wrap.remove();
      if (btn.getAttribute('data-a') === 'yes') pushErrorRule(rule, false, { mode: draft.mode, text: draft.text, days: draft.days });
    });
    document.body.appendChild(wrap);
    sync();
  }

  async function pushErrorRule(rule, confirmRepublish, opts) {
    if (state.errBusy) return;
    const o = opts || { mode: 'errors' };
    const asMessage = o.mode === 'message';
    state.errBusy = true;
    state.errNote = '';
    state.errNoteBad = false;
    state.errRepublish = '';
    render();
    try {
      let targetId = rule.id;
      let recordIds = [];
      if (asMessage) {
        if (!String(o.text || '').trim()) throw new Error('Write the message first.');
        targetId = msgRuleId(rule);
        const mro = state.roRules[targetId];
        if (mro && mro.archived) throw new Error('This message is archived in Reserved Orders. Restore it there first.');
        const base = mro ? Object.assign({}, mro) : { active: true };
        ['current', 'column', 'columns', 'operator', 'incorrectValues', 'product'].forEach((k) => { delete base[k]; });
        const payload = Object.assign(base, ruleForRo(rule), messageFields(rule, o), { active: true });
        const saved = await roApi('/bo-rules', { rule: payload, analyze: true });
        if (!saved.res.ok) throw new Error(saved.json.error || 'Could not prepare the message for employees.');
        // Per-order messages are kept on the publication only for a selected audience, so address every
        // employee who has matching orders by name (the same people "all employees" would reach).
        const found = await roApi('/bo-rules/test', { rule: payload });
        if (!found.res.ok) throw new Error(found.json.error || 'Could not find the employees for this condition.');
        recordIds = Array.from(new Set((found.json.orders || []).map((x) => x && x.recordId).filter(Boolean)));
        if (!recordIds.length) throw new Error('No employee with an account has orders matching this condition.');
      } else {
        const ro = state.roRules[rule.id];
        if (ro && ro.archived) throw new Error('This condition is archived in Reserved Orders. Restore it there first.');
        if (!ro || condKey(ro) !== condKey(rule)) {
          const base = ro ? Object.assign({}, ro) : { message: DEFAULT_ERR_MSG, errorLabel: rule.name || rule.id, active: true };
          ['current', 'column', 'columns', 'operator', 'incorrectValues', 'product'].forEach((k) => { delete base[k]; });
          const payload = Object.assign(base, ruleForRo(rule), ro ? { message: ro.message || DEFAULT_ERR_MSG } : {});
          const saved = await roApi('/bo-rules', { rule: payload, analyze: true });
          if (!saved.res.ok) throw new Error(saved.json.error || 'Could not prepare the condition for employees.');
        }
      }
      const out = await roApi('/bo-rules/' + encodeURIComponent(targetId) + '/push-targeted', { recordIds, kind: asMessage ? 'message' : 'error', confirmRepublish: !!confirmRepublish });
      if (out.res.status === 409 && out.json.needsConfirm) {
        state.errRepublish = rule.id;
        state.errRepublishOpts = o;
        state.errNote = out.json.error || 'This same result was already pushed to the same employees.';
        return;
      }
      if (!out.res.ok) throw new Error(out.json.error || 'Push failed');
      state.errNote = asMessage
        ? `Sent with your message · ${out.json.employeeCount || 0} employees · ${out.json.orderCount || 0} orders. Each order is its own message in Messages.`
        : `Pushed to employees · ${out.json.employeeCount || 0} employees · ${out.json.orderCount || 0} orders are now in Order Errors.`;
      toast(`Pushed to ${out.json.employeeCount || 0} employees`);
      await loadRoRules();
    } catch (err) {
      state.errNote = err.message || String(err);
      state.errNoteBad = true;
      toast(state.errNote);
    } finally {
      state.errBusy = false;
      render();
    }
  }

  function renderErrors() {
    const rules = state.rules.slice().sort((a, b) => String(a.name || a.id).localeCompare(String(b.name || b.id)));
    const sel = rules.find((r) => r.id === state.errSel) || null;
    const pv = sel && state.errPreview && state.errPreview.id === sel.id ? state.errPreview : null;
    const items = rules.map((r) => {
      
      const desc = Boe && Boe.describeRule ? Boe.describeRule(r) : '';
      return `<button type="button" class="bon-own ann-err-item ${r.id === state.errSel ? 'is-sel' : ''}" data-ann="err-pick" data-rule="${esc(r.id)}" data-name="${esc(r.name || r.id)}">
        <span class="ann-err-top"><b>${esc(r.name || r.id)}</b>${r.active === false ? '<em class="ann-pill">off</em>' : ''}</span>
        <span class="ann-muted">${esc(desc)}</span>
        ${errPills(r)}</button>`;
    }).join('');
    let detail = '<div class="ann-muted ann-err-empty">Choose an error condition on the left. You will see which employees have orders matching it, then you can push it to them.</div>';
    if (sel) {
      
      const desc = Boe && Boe.describeRule ? Boe.describeRule(sel) : '';
      const cars = (sel.products || []).length ? sel.products.join(', ') : 'All cars';
      let body = '';
      if (!pv || pv.loading) body = '<p class="ann-muted">Checking the Back Order file…</p>';
      else if (pv.error) body = `<p class="ann-note bad">${esc(pv.error)}</p>`;
      else {
        const d = pv.data || {};
        const orders = Number(d.orderCount) || 0;
        const emps = Number(d.employeeCount) || 0;
        body = `<div class="ann-err-sum"><b>${orders}</b> order${orders === 1 ? '' : 's'} · <b>${emps}</b> employee${emps === 1 ? '' : 's'}${d.totalRows ? ` · ${d.totalRows} BO rows checked` : ''}</div>
          <div class="ann-err-emps">${(pv.groups || []).map((g) => {
            const open = state.errOpen.has(g.name) ? ' open' : '';
            return `<details class="ann-emp" data-emp="${esc(g.name)}"${open}><summary><span>${esc(g.name)}</span><i>${g.rows.length}</i></summary>
              <table class="ann-table"><thead><tr><th>Order</th><th>Car</th><th>Customer</th><th>Current</th></tr></thead><tbody>
              ${g.rows.map((o) => `<tr><td>${esc(o.orderNumber || '—')}</td><td>${esc(o.product || '—')}</td><td>${esc(o.customerName || '—')}</td><td>${esc(o.currentValue || '—')}</td></tr>`).join('')}
              </tbody></table></details>`;
          }).join('') || '<p class="ann-muted">No employee has orders matching this condition right now.</p>'}</div>
          <div class="ann-actions">
            <button type="button" class="bon-own primary" data-ann="err-push" data-rule="${esc(sel.id)}" ${orders && !state.errBusy ? '' : 'disabled'}>${state.errBusy ? 'Pushing…' : 'Push to employees'}</button>
            <button type="button" class="bon-own" data-ann="err-pick" data-rule="${esc(sel.id)}">Refresh</button>
          </div>`;
      }
      detail = `<div class="ann-card ann-err-detail"><h4>${esc(sel.name || sel.id)}</h4>
        <div class="ann-muted">${esc(desc)}</div>
        <div class="ann-muted">Cars: ${esc(cars)} · ${errPills(sel)}</div>
        ${body}
        ${state.errNote ? `<p class="ann-note ${state.errNoteBad ? 'bad' : 'ok'}">${esc(state.errNote)}${state.errRepublish === sel.id ? ` <button type="button" class="bon-own primary" data-ann="err-push-again" data-rule="${esc(sel.id)}">Push again</button>` : ''}</p>` : ''}
      </div>`;
    }
    return `<div class="ann-err">
      <div class="ann-err-list">
        <input id="ann-err-search" type="search" placeholder="Search error conditions (${rules.length})" />
        <div class="ann-err-items">${items || '<p class="ann-muted">No error conditions yet. Add them in BO Errors checks.</p>'}</div>
      </div>
      <div class="ann-err-right">${detail}</div>
    </div>`;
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

  function products() {
    return ((state.data && state.data.overview && state.data.overview.products) || []);
  }

  function rulesForCar(car) {
    return state.rules.filter((r) => {
      const ps = Array.isArray(r.products) ? r.products : [];
      if (!ps.length) return true;
      return ps.some((p) => Core.fold(p) === Core.fold(car));
    });
  }

  function annForRule(ruleId) {
    return ((state.data && state.data.announcements) || []).find((a) => a.ruleId === ruleId) || null;
  }

  function kpi() {
    const anns = ((state.data && state.data.announcements) || []).filter((a) => a.active !== false);
    const tr = (state.tracking && state.tracking.announcements) || [];
    let total = 0; let sent = 0;
    tr.forEach((t) => { total += t.total || 0; sent += t.sent || 0; });
    const pending = Math.max(0, total - sent);
    const pct = total ? Math.round((sent / total) * 100) : 0;
    return { active: anns.length, total, sent, pending, pct };
  }

  function openMessageForRule(rule) {
    state.composing = {
      announcement: Core.cleanAnnouncement({
        id: '',
        ruleId: rule.id,
        title: rule.name || rule.id,
        message: '',
        condition: { products: rule.products || [], conditions: rule.conditions || [], matchMode: rule.matchMode || 'all' },
        active: true,
        dates: {},
        dateFormat: 'dd/mm/yyyy'
      }),
      step: 'message',
      rule
    };
    state.tab = 'cars';
    render();
  }

  function renderPassGate() {
    return `<div class="ann-pass"><span class="ann-muted">Admin password for Announcement</span>
      <input id="ann-pass-input" type="password" placeholder="password" />
      <button type="button" class="bon-own primary" data-ann="save-pass">Unlock</button></div>`;
  }

  function renderKpis() {
    const k = kpi();
    return `<div class="ann-kpis">
      <article class="ann-kpi"><em>Active messages</em><b>${k.active}</b></article>
      <article class="ann-kpi"><em>Orders to message</em><b>${k.total}</b></article>
      <article class="ann-kpi"><em>Sent on WhatsApp</em><b>${k.sent}</b></article>
      <article class="ann-kpi"><em>Pending</em><b>${k.pending}</b></article>
      <article class="ann-kpi"><em>% done</em><b>${k.pct}%</b><div class="ann-meter"><i style="width:${k.pct}%"></i></div></article>
    </div>`;
  }

  function renderCars() {
    const list = products();
    const cards = [`<button type="button" class="ann-car ${state.selectedCars.has('__all__') ? 'is-sel' : ''}" data-ann="toggle-car" data-car="__all__"><b>All cars</b><small>Every product in BO</small></button>`]
      .concat(list.map((p) => {
        const sel = state.selectedCars.has(p.name) ? 'is-sel' : '';
        const rcount = rulesForCar(p.name).length;
        return `<button type="button" class="ann-car ${sel}" data-ann="open-car" data-car="${esc(p.name)}"><b>${esc(p.name)}</b><small>${p.rows} orders · ${rcount} conditions</small></button>`;
      }));
    const n = state.selectedCars.size;
    return `<div class="ann-top"><label class="ann-muted">Search <input id="ann-car-search" type="search" placeholder="Car name" /></label>
      <button type="button" class="bon-own" data-ann="reload">Reload</button></div>
      ${n ? `<div class="ann-selbar"><span>${n} selected</span><button type="button" class="bon-own" data-ann="clear-sel">Clear</button><button type="button" class="bon-own primary" data-ann="new-cond-sel">+ New condition for these ${n} cars</button></div>` : ''}
      <div class="ann-grid" id="ann-car-grid">${cards.join('')}</div>
      ${state.drawerCar ? renderDrawer() : ''}
      ${state.composing ? renderComposer() : ''}`;
  }

  function renderDrawer() {
    const car = state.drawerCar;
    const rules = rulesForCar(car);
    return `<div class="ann-drawer is-open" id="ann-drawer">
      <div class="ann-drawer-head"><div><b>${esc(car)}</b><div class="ann-muted">Conditions & messages</div></div>
        <button type="button" class="bon-own" data-ann="close-drawer">Close</button></div>
      <div class="ann-drawer-body">
        <button type="button" class="bon-own primary" data-ann="new-cond" data-car="${esc(car)}">+ New error condition for ${esc(car)}</button>
        ${rules.map((r) => {
          const ann = annForRule(r.id);
          const desc = Boe && Boe.describeRule ? Boe.describeRule(r) : '';
          return `<article class="ann-card"><h4>${esc(r.name || r.id)}</h4>
            <div class="ann-muted">${esc(r.severity || '')} · ${esc(desc)}</div>
            <div class="ann-muted">${ann ? `Message on · ${ann.active === false ? 'paused' : 'active'}` : 'No customer message'}</div>
            <div class="ann-actions">
              <button type="button" class="bon-own" data-ann="msg" data-rule="${esc(r.id)}">${ann ? 'Edit message' : 'Add message'}</button>
              ${ann ? `<button type="button" class="bon-own" data-ann="toggle-ann" data-id="${esc(ann.id)}">${ann.active === false ? 'Resume' : 'Pause'}</button>` : ''}
              <button type="button" class="bon-own" data-ann="edit-cond" data-rule="${esc(r.id)}">Edit condition</button>
              <button type="button" class="bon-own" data-ann="del-cond" data-rule="${esc(r.id)}">Remove</button>
            </div></article>`;
        }).join('') || '<p class="ann-muted">No conditions yet.</p>'}
        ${state.editing ? renderCondEditor() : ''}
      </div></div>`;
  }

  function renderCondEditor() {
    const e = state.editing;
    const headers = ((state.data && state.data.overview && state.data.overview.headers) || []);
    const ops = ['equals', 'not_equals', 'contains', 'not_contains', 'empty', 'not_empty', 'gt', 'lt', 'in_list', 'not_in_list'];
    const cars = products().map((p) => p.name);
    return `<div class="ann-card" id="ann-cond-editor"><h4>${e.id ? 'Edit' : 'New'} condition</h4>
      <label class="ann-muted">Name<input id="ann-cond-name" value="${esc(e.name || '')}" /></label>
      <label class="ann-muted">Severity<select id="ann-cond-sev"><option ${e.severity === 'error' ? 'selected' : ''}>error</option><option ${e.severity === 'warn' ? 'selected' : ''}>warn</option><option ${e.severity === 'info' ? 'selected' : ''}>info</option></select></label>
      <div class="ann-chips" id="ann-cond-cars">
        <button type="button" class="bon-own ${!(e.products || []).length ? 'primary' : ''}" data-ann="chip-all">All cars</button>
        ${cars.map((c) => `<button type="button" class="bon-own ${(e.products || []).some((x) => Core.fold(x) === Core.fold(c)) ? 'primary' : ''}" data-ann="chip-car" data-car="${esc(c)}">${esc(c)}</button>`).join('')}
      </div>
      <div id="ann-cond-rows">${(e.conditions || [{ header: headers[0] || '', operator: 'equals', value: '' }]).map((row, i) => `
        <div class="ann-actions" data-row="${i}">
          <select data-f="header">${headers.map((h) => `<option value="${esc(h)}" ${Core.fold(h) === Core.fold(row.header) ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select>
          <select data-f="operator">${ops.map((op) => `<option value="${op}" ${row.operator === op ? 'selected' : ''}>${op}</option>`).join('')}</select>
          <input data-f="value" value="${esc(row.value || '')}" />
          <button type="button" class="bon-own" data-ann="del-row" data-i="${i}">✕</button>
        </div>`).join('')}</div>
      <div class="ann-actions">
        <button type="button" class="bon-own" data-ann="add-row">+ Row</button>
        <label class="ann-muted">Match <select id="ann-cond-mode"><option value="all" ${e.matchMode !== 'any' ? 'selected' : ''}>ALL</option><option value="any" ${e.matchMode === 'any' ? 'selected' : ''}>ANY</option></select></label>
        <button type="button" class="bon-own" data-ann="test-cond">Test</button>
        <button type="button" class="bon-own primary" data-ann="save-cond" ${e.tested ? '' : 'disabled'}>Save condition</button>
      </div>
      <div id="ann-test-out" class="ann-muted">${e.testHtml || ''}</div>
    </div>`;
  }

  function renderComposer() {
    const c = state.composing;
    if (!c) return '';
    const ann = c.announcement;
    const literals = Core.detectDates(ann.message || '');
    const tokens = Core.dateTokens(ann.message || '');
    const dateHeaders = ((state.data && state.data.overview && state.data.overview.dateHeaders) || []);
    const headers = ((state.data && state.data.overview && state.data.overview.headers) || []);
    return `<div class="ann-card" id="ann-composer"><h4>Customer message · ${esc(ann.title || '')}</h4>
      <label class="ann-muted">Title<input id="ann-msg-title" value="${esc(ann.title || '')}" /></label>
      <label class="ann-muted">Message<textarea id="ann-msg-body" dir="auto">${esc(ann.message || '')}</textarea></label>
      <div class="ann-chips">
        ${['customerName', 'orderNumber', 'car', 'employeeName', 'today'].map((t) => `<button type="button" class="bon-own" data-ann="tok" data-tok="{${t}}">${t}</button>`).join('')}
        <button type="button" class="bon-own" data-ann="tok-date">+ Date</button>
        <select id="ann-col-tok"><option value="">+ Any BO column…</option>${headers.map((h) => `<option value="${esc(h)}">${esc(h)}</option>`).join('')}</select>
      </div>
      <div class="ann-muted">Dates in the message</div>
      ${literals.map((d) => `<div class="ann-date-card" data-lit="${esc(d.raw)}"><b>“${esc(d.raw)}” — where does this date come from?</b>
        <div class="ann-actions">
          <button type="button" class="bon-own" data-ann="lit" data-kind="fixed" data-raw="${esc(d.raw)}">Fixed date</button>
          <button type="button" class="bon-own" data-ann="lit" data-kind="column" data-raw="${esc(d.raw)}">From BO file</button>
          <button type="button" class="bon-own" data-ann="lit" data-kind="rel-col" data-raw="${esc(d.raw)}">BO date + days</button>
          <button type="button" class="bon-own" data-ann="lit" data-kind="rel-sent" data-raw="${esc(d.raw)}">Sending date + days</button>
        </div></div>`).join('')}
      ${tokens.map((t) => {
        const spec = (ann.dates && ann.dates[t]) || { source: 'relative', base: 'sent', days: 4 };
        const bad = !Core.dateSpecValid(spec);
        return `<div class="ann-date-card ${bad ? 'is-bad' : ''}" data-tok="${t}"><b>{${t}} · ${esc(Core.describeDate(spec))}</b>
          <div class="ann-actions">
            <button type="button" class="bon-own" data-ann="spec" data-tok="${t}" data-kind="fixed">Fixed</button>
            <button type="button" class="bon-own" data-ann="spec" data-tok="${t}" data-kind="column">Column</button>
            <button type="button" class="bon-own" data-ann="spec" data-tok="${t}" data-kind="rel-col">BO + days</button>
            <button type="button" class="bon-own" data-ann="spec" data-tok="${t}" data-kind="rel-sent">Sent + days</button>
          </div>
          <div class="ann-actions">
            <input type="date" data-ann-fixed="${t}" value="${esc(spec.fixed || '')}" />
            <select data-ann-col="${t}"><option value="">Column</option>${dateHeaders.concat(headers).filter((v, i, a) => a.indexOf(v) === i).map((h) => `<option value="${esc(h)}" ${Core.fold(h) === Core.fold(spec.column || '') ? 'selected' : ''}>${esc(h)}</option>`).join('')}</select>
            <button type="button" class="bon-own" data-ann="days" data-tok="${t}" data-d="-1">−</button>
            <b>${Number(spec.days) || 0} days</b>
            <button type="button" class="bon-own" data-ann="days" data-tok="${t}" data-d="1">+</button>
          </div></div>`;
      }).join('')}
      <label class="ann-muted">Date format
        <select id="ann-date-fmt">
          ${['dd/mm/yyyy', 'dd.mm.yyyy', 'yyyy-mm-dd', 'd mmm yyyy', 'ar'].map((f) => `<option value="${f}" ${ann.dateFormat === f ? 'selected' : ''}>${f}</option>`).join('')}
        </select>
      </label>
      <label class="ann-muted"><input type="checkbox" id="ann-active" ${ann.active !== false ? 'checked' : ''}/> Show to employees now</label>
      <div id="ann-preview" class="ann-bubbles ann-muted">Preview…</div>
      <div class="ann-actions">
        <button type="button" class="bon-own" data-ann="composer-back">Back</button>
        ${ann.id ? `<button type="button" class="bon-own" data-ann="del-msg">Delete message</button>` : ''}
        <button type="button" class="bon-own primary" data-ann="publish">Publish to employees</button>
      </div>
    </div>`;
  }

  function renderTracking() {
    const rows = ((state.tracking && state.tracking.announcements) || []);
    return `<div class="ann-actions">
      <select id="ann-tr-msg"><option value="">All messages</option>${rows.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join('')}</select>
      <select id="ann-tr-status"><option value="everyone">Everyone</option><option value="pending">Has pending</option><option value="none">Sent nothing</option><option value="all">All sent</option></select>
      <input id="ann-tr-q" type="search" placeholder="Employee search" />
      <button type="button" class="bon-own" data-ann="reload">Reload</button>
    </div>
    <div class="ann-grid">${rows.map((r) => {
      const pct = r.total ? Math.round((r.sent / r.total) * 100) : 0;
      return `<article class="ann-card"><b>${esc(r.title)}</b><div class="ann-muted">${r.sent}/${r.total}</div><div class="ann-progress"><i style="width:${pct}%"></i></div></article>`;
    }).join('')}</div>
    <table class="ann-table"><thead><tr><th>Employee</th><th>Orders</th><th>Sent</th><th>Pending</th><th>Progress</th><th>Last</th></tr></thead>
    <tbody>${rows.flatMap((r) => r.employees.map((e) => {
      const pending = e.total - e.sent;
      const pct = e.total ? Math.round((e.sent / e.total) * 100) : 0;
      return `<tr data-ann="expand-emp" data-annid="${esc(r.id)}" data-emp="${esc(e.name)}"><td>${esc(e.name)}</td><td>${e.total}</td><td>${e.sent}</td><td>${pending}</td><td><div class="ann-progress"><i style="width:${pct}%"></i></div></td><td class="ann-muted">${esc(e.lastAt || '—')}</td></tr>`;
    })).join('')}</tbody></table>`;
  }

  function renderTemplates() {
    const templates = ((state.data && state.data.templates) || []);
    return `<div class="ann-grid">${templates.map((t) => `<article class="ann-card" data-ann="edit-tpl" data-id="${esc(t.id)}"><div class="ann-muted">${esc(t.category)} · ${esc(t.lang)}</div><b>${esc(t.name)}</b><p class="ann-muted">${esc((t.body || '').slice(0, 120))}</p></article>`).join('')}
      <button type="button" class="ann-car" data-ann="new-tpl"><b>+ New template</b></button>
      <button type="button" class="ann-car" data-ann="restore-tpl"><b>Restore defaults</b></button>
    </div>
    <div class="ann-card" id="ann-tpl-ed" hidden>
      <label class="ann-muted">Name<input id="ann-tpl-name" /></label>
      <label class="ann-muted">Type<select id="ann-tpl-cat">${Core.TEMPLATE_CATEGORIES.map((c) => `<option>${c}</option>`).join('')}</select></label>
      <label class="ann-muted">Language<select id="ann-tpl-lang"><option>ar</option><option>en</option><option>both</option></select></label>
      <label class="ann-muted">Body<textarea id="ann-tpl-body" dir="auto"></textarea></label>
      <label class="ann-muted"><input type="checkbox" id="ann-tpl-active" checked /> Show to employees</label>
      <div class="ann-actions"><button type="button" class="bon-own primary" data-ann="save-tpl">Save</button><button type="button" class="bon-own" data-ann="del-tpl">Delete</button></div>
      <div id="ann-tpl-preview" class="ann-bubble"></div>
    </div>`;
  }

  function render() {
    if (!state.host) return;
    const ov = (state.data && state.data.overview) || {};
    const prevList = state.host.querySelector('.ann-err-items');
    const prevScroll = prevList ? prevList.scrollTop : 0;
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
          <button type="button" class="bon-own ${state.tab === 'errors' ? 'is-on' : ''}" data-ann="tab" data-tab="errors">Error conditions</button>
          <button type="button" class="bon-own ${state.tab === 'cars' ? 'is-on' : ''}" data-ann="tab" data-tab="cars">Cars & conditions</button>
          <button type="button" class="bon-own ${state.tab === 'tracking' ? 'is-on' : ''}" data-ann="tab" data-tab="tracking">Employee tracking</button>
          <button type="button" class="bon-own ${state.tab === 'templates' ? 'is-on' : ''}" data-ann="tab" data-tab="templates">Quick templates</button>
        </div>
        <div class="ann-panel ${state.tab === 'errors' ? 'is-on' : ''}">${state.tab === 'errors' ? renderErrors() : ''}</div>
        <div class="ann-panel ${state.tab === 'cars' ? 'is-on' : ''}">${state.tab === 'cars' ? renderCars() : ''}</div>
        <div class="ann-panel ${state.tab === 'tracking' ? 'is-on' : ''}">${state.tab === 'tracking' ? renderTracking() : ''}</div>
        <div class="ann-panel ${state.tab === 'templates' ? 'is-on' : ''}">${state.tab === 'templates' ? renderTemplates() : ''}</div>
      </div>`;
    const nextList = state.host.querySelector('.ann-err-items');
    if (nextList && prevScroll) nextList.scrollTop = prevScroll;
    bind();
    if (state.composing) schedulePreview();
  }

  function readCondFromDom() {
    const e = state.editing || {};
    e.name = (document.getElementById('ann-cond-name') || {}).value || '';
    e.severity = (document.getElementById('ann-cond-sev') || {}).value || 'error';
    e.matchMode = (document.getElementById('ann-cond-mode') || {}).value || 'all';
    e.conditions = Array.from(document.querySelectorAll('#ann-cond-rows [data-row]')).map((row) => ({
      header: (row.querySelector('[data-f="header"]') || {}).value || '',
      operator: (row.querySelector('[data-f="operator"]') || {}).value || 'equals',
      value: (row.querySelector('[data-f="value"]') || {}).value || ''
    }));
    state.editing = e;
    return e;
  }

  function syncComposerFromDom() {
    if (!state.composing) return;
    const ann = state.composing.announcement;
    ann.title = (document.getElementById('ann-msg-title') || {}).value || '';
    ann.message = (document.getElementById('ann-msg-body') || {}).value || '';
    ann.dateFormat = (document.getElementById('ann-date-fmt') || {}).value || 'dd/mm/yyyy';
    ann.active = !!(document.getElementById('ann-active') || {}).checked;
    Object.keys(ann.dates || {}).forEach((t) => {
      const fixed = document.querySelector(`[data-ann-fixed="${t}"]`);
      const col = document.querySelector(`[data-ann-col="${t}"]`);
      if (fixed && fixed.value) ann.dates[t].fixed = fixed.value;
      if (col && col.value) ann.dates[t].column = col.value;
    });
  }

  async function schedulePreview() {
    syncComposerFromDom();
    clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(async () => {
      try {
        const prev = await api('/preview', { method: 'POST', body: { announcement: state.composing.announcement } });
        const box = document.getElementById('ann-preview');
        if (!box) return;
        box.innerHTML = `<div class="ann-muted">${prev.orderCount} orders · ${prev.employeeCount} employees · ${prev.noPhone} no phone</div>`
          + (prev.previews || []).map((p) => `<div class="ann-bubble"><b>${esc(p.employee)}</b> · ${esc(p.orderNumber)} · ${esc(p.car)}<br/>${esc(p.message)}</div>`).join('');
        if (!prev.fields || !prev.fields.phone) toast('BO file has no phone column');
        if (!prev.fields || !prev.fields.customer) toast('BO file has no customer column');
      } catch (err) {
        const box = document.getElementById('ann-preview');
        if (box) box.textContent = err.message || String(err);
      }
    }, 350);
  }

  async function saveCondition() {
    const e = readCondFromDom();
    if (!e.tested) return toast('Test the condition first');
    const fresh = await fetch('/api/report-sheet/bo-error-rules').then((r) => r.json());
    if (!fresh || !Array.isArray(fresh.rules)) return toast('Could not refresh rules — not saved');
    const id = e.id || (`c${Date.now().toString(36)}`);
    const rule = {
      id,
      name: e.name || id,
      severity: e.severity || 'error',
      products: Array.isArray(e.products) ? e.products : [],
      conditions: e.conditions || [],
      matchMode: e.matchMode || 'all'
    };
    const cleaned = Boe && Boe.sanitizeRules ? Boe.sanitizeRules([rule])[0] : rule;
    const merged = fresh.rules.filter((r) => r.id !== id).concat([cleaned]);
    if (!root.ReportSheetStore || typeof root.ReportSheetStore.saveBoErrorRulesToServer !== 'function') {
      return toast('ReportSheetStore.saveBoErrorRulesToServer missing');
    }
    state._annSavingRules = true;
    await root.ReportSheetStore.saveBoErrorRulesToServer(merged);
    state._annSavingRules = false;
    await loadRules();
    const existing = annForRule(id);
    if (existing) {
      existing.condition = { products: cleaned.products, conditions: cleaned.conditions, matchMode: cleaned.matchMode };
      await api('/', { method: 'POST', body: { announcement: existing } });
    }
    state.editing = null;
    toast('Condition saved');
    askMessage(cleaned);
    await reload();
  }

  function askMessage(rule) {
    const wrap = document.createElement('div');
    wrap.className = 'ann-ask';
    wrap.innerHTML = `<div class="ann-ask-card"><h3>“${esc(rule.name || rule.id)}” is saved</h3>
      <p>Is there a message employees should send to these customers?</p>
      <div class="ann-actions">
        <button type="button" class="bon-own" data-a="no">No message</button>
        <button type="button" class="bon-own primary" data-a="yes">Yes, write the message</button>
      </div></div>`;
    wrap.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-a]');
      if (!btn) return;
      wrap.remove();
      if (btn.getAttribute('data-a') === 'yes') openMessageForRule(rule);
    });
    document.body.appendChild(wrap);
  }

  function hookRuleSave() {
    const store = root.ReportSheetStore;
    if (!store || store._annHooked || typeof store.saveBoErrorRulesToServer !== 'function') return;
    const orig = store.saveBoErrorRulesToServer.bind(store);
    store.saveBoErrorRulesToServer = async function wrapped(list) {
      const result = await orig(list);
      try {
        if (state._annSavingRules) return result;
        const prev = JSON.parse(state.lastRulesJson || '[]');
        const next = Array.isArray(list) ? list : [];
        state.lastRulesJson = JSON.stringify(next);
        const added = next.find((r) => !prev.some((p) => p.id === r.id));
        const changed = next.find((r) => {
          const p = prev.find((x) => x.id === r.id);
          if (!p) return false;
          return JSON.stringify(p.conditions || []) !== JSON.stringify(r.conditions || [])
            || JSON.stringify(p.products || []) !== JSON.stringify(r.products || []);
        });
        const target = added || changed;
        if (target) askMessage(target);
      } catch (_) { /* never break original save */ }
      return result;
    };
    store._annHooked = true;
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
        else if (act === 'err-pick') await previewErrorRule(btn.getAttribute('data-rule'));
        else if (act === 'err-push') {
          const rule = state.rules.find((r) => r.id === btn.getAttribute('data-rule'));
          if (rule) askPushToEmployees(rule);
        } else if (act === 'err-push-again') {
          const rule = state.rules.find((r) => r.id === btn.getAttribute('data-rule'));
          if (rule) await pushErrorRule(rule, true, state.errRepublishOpts);
        }
        else if (act === 'open-car') { state.drawerCar = btn.getAttribute('data-car'); render(); }
        else if (act === 'close-drawer') { state.drawerCar = ''; state.editing = null; render(); }
        else if (act === 'toggle-car') {
          const car = btn.getAttribute('data-car');
          if (state.selectedCars.has(car)) state.selectedCars.delete(car); else state.selectedCars.add(car);
          render();
        } else if (act === 'clear-sel') { state.selectedCars.clear(); render(); }
        else if (act === 'new-cond' || act === 'new-cond-sel') {
          const cars = act === 'new-cond'
            ? (btn.getAttribute('data-car') && btn.getAttribute('data-car') !== '__all__' ? [btn.getAttribute('data-car')] : [])
            : Array.from(state.selectedCars).filter((c) => c !== '__all__');
          state.editing = { id: '', name: '', severity: 'error', products: cars, conditions: [{ header: '', operator: 'equals', value: '' }], matchMode: 'all', tested: false };
          if (!state.drawerCar) state.drawerCar = cars[0] || 'All cars';
          render();
        } else if (act === 'edit-cond') {
          const rule = state.rules.find((r) => r.id === btn.getAttribute('data-rule'));
          state.editing = Object.assign({ tested: false }, rule);
          render();
        } else if (act === 'chip-all') { state.editing.products = []; render(); }
        else if (act === 'chip-car') {
          const car = btn.getAttribute('data-car');
          const set = new Set(state.editing.products || []);
          if (set.has(car)) set.delete(car); else set.add(car);
          state.editing.products = Array.from(set);
          render();
        } else if (act === 'add-row') {
          readCondFromDom();
          state.editing.conditions.push({ header: '', operator: 'equals', value: '' });
          state.editing.tested = false;
          render();
        } else if (act === 'del-row') {
          readCondFromDom();
          state.editing.conditions.splice(+btn.getAttribute('data-i'), 1);
          state.editing.tested = false;
          render();
        } else if (act === 'test-cond') {
          const e = readCondFromDom();
          const rule = { id: 'tmp', name: e.name || 'tmp', products: e.products || [], conditions: e.conditions || [], matchMode: e.matchMode || 'all' };
          const res = await fetch('/api/report-sheet/bo-error-rules/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rule }) });
          const json = await res.json();
          if (!res.ok) throw new Error(json.error || 'test failed');
          e.tested = true;
          e.testHtml = `Matched ${json.count != null ? json.count : (json.rows && json.rows.length) || 0} rows`;
          state.editing = e;
          render();
        } else if (act === 'save-cond') await saveCondition();
        else if (act === 'del-cond') {
          const id = btn.getAttribute('data-rule');
          const fresh = await fetch('/api/report-sheet/bo-error-rules').then((r) => r.json());
          if (!fresh || !Array.isArray(fresh.rules)) return toast('Could not refresh rules');
          const merged = fresh.rules.filter((r) => r.id !== id);
          state._annSavingRules = true;
          await root.ReportSheetStore.saveBoErrorRulesToServer(merged);
          state._annSavingRules = false;
          toast('Condition removed');
          await reload();
        } else if (act === 'msg') {
          const rule = state.rules.find((r) => r.id === btn.getAttribute('data-rule'));
          const existing = annForRule(rule.id);
          if (existing) {
            state.composing = { announcement: Object.assign({}, existing), rule, step: 'message' };
            render();
          } else openMessageForRule(rule);
        } else if (act === 'toggle-ann') {
          const ann = ((state.data && state.data.announcements) || []).find((a) => a.id === btn.getAttribute('data-id'));
          if (!ann) return;
          ann.active = ann.active === false;
          await api('/', { method: 'POST', body: { announcement: ann } });
          await reload();
        } else if (act === 'tok') {
          const ta = document.getElementById('ann-msg-body');
          if (!ta) return;
          const tok = btn.getAttribute('data-tok');
          const start = ta.selectionStart || ta.value.length;
          ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
          syncComposerFromDom();
          schedulePreview();
        } else if (act === 'tok-date') {
          syncComposerFromDom();
          const tok = Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates);
          const ta = document.getElementById('ann-msg-body');
          const start = ta.selectionStart || ta.value.length;
          ta.value = ta.value.slice(0, start) + `{${tok}}` + ta.value.slice(start);
          state.composing.announcement.dates[tok] = { source: 'relative', base: 'sent', days: 4 };
          syncComposerFromDom();
          render();
        } else if (act === 'lit') {
          syncComposerFromDom();
          const raw = btn.getAttribute('data-raw');
          const kind = btn.getAttribute('data-kind');
          const tok = Core.nextDateToken(state.composing.announcement.message, state.composing.announcement.dates);
          const iso = (Core.detectDates(raw)[0] || {}).iso || '';
          const dateHeaders = ((state.data && state.data.overview && state.data.overview.dateHeaders) || []);
          let spec = { source: 'fixed', fixed: iso };
          if (kind === 'column') spec = { source: 'column', column: dateHeaders[0] || '' };
          if (kind === 'rel-col') spec = { source: 'relative', base: 'column', column: dateHeaders[0] || '', days: 5 };
          if (kind === 'rel-sent') spec = { source: 'relative', base: 'sent', days: 4 };
          state.composing.announcement.message = state.composing.announcement.message.replace(raw, `{${tok}}`);
          state.composing.announcement.dates[tok] = spec;
          render();
        } else if (act === 'spec') {
          syncComposerFromDom();
          const tok = btn.getAttribute('data-tok');
          const kind = btn.getAttribute('data-kind');
          const dateHeaders = ((state.data && state.data.overview && state.data.overview.dateHeaders) || []);
          const cur = state.composing.announcement.dates[tok] || {};
          if (kind === 'fixed') state.composing.announcement.dates[tok] = { source: 'fixed', fixed: cur.fixed || Core.isoDate(new Date()) };
          if (kind === 'column') state.composing.announcement.dates[tok] = { source: 'column', column: cur.column || dateHeaders[0] || '' };
          if (kind === 'rel-col') state.composing.announcement.dates[tok] = { source: 'relative', base: 'column', column: cur.column || dateHeaders[0] || '', days: cur.days || 5 };
          if (kind === 'rel-sent') state.composing.announcement.dates[tok] = { source: 'relative', base: 'sent', days: cur.days || 4 };
          render();
        } else if (act === 'days') {
          syncComposerFromDom();
          const tok = btn.getAttribute('data-tok');
          const d = Number(btn.getAttribute('data-d')) || 0;
          const spec = state.composing.announcement.dates[tok] || { source: 'relative', base: 'sent', days: 0 };
          spec.days = Math.max(-365, Math.min(365, (Number(spec.days) || 0) + d));
          state.composing.announcement.dates[tok] = spec;
          render();
        } else if (act === 'composer-back') { state.composing = null; render(); }
        else if (act === 'publish') {
          syncComposerFromDom();
          const ann = state.composing.announcement;
          if (Core.detectDates(ann.message).length) return toast('Tag every literal date first');
          const tokens = Core.dateTokens(ann.message);
          if (tokens.some((t) => !Core.dateSpecValid(ann.dates[t]))) return toast('Fix invalid date specs');
          await api('/', { method: 'POST', body: { announcement: ann } });
          toast('Published');
          state.composing = null;
          await reload();
        } else if (act === 'del-msg') {
          syncComposerFromDom();
          const id = state.composing.announcement.id;
          if (id) await api('/remove', { method: 'POST', body: { id } });
          state.composing = null;
          await reload();
        } else if (act === 'new-tpl' || act === 'edit-tpl') {
          const ed = document.getElementById('ann-tpl-ed');
          ed.hidden = false;
          const t = act === 'edit-tpl'
            ? ((state.data.templates || []).find((x) => x.id === btn.getAttribute('data-id')) || {})
            : { id: '', name: '', category: 'other', lang: 'ar', body: '', active: true };
          state._tpl = Object.assign({}, t);
          document.getElementById('ann-tpl-name').value = t.name || '';
          document.getElementById('ann-tpl-cat').value = t.category || 'other';
          document.getElementById('ann-tpl-lang').value = t.lang || 'ar';
          document.getElementById('ann-tpl-body').value = t.body || '';
          document.getElementById('ann-tpl-active').checked = t.active !== false;
          document.getElementById('ann-tpl-preview').textContent = Core.render(t.body || '', {
            employeeName: 'Ahmed', extra: { customerName: 'Sara', car: 'CAMRY', orderNumber: '123' }, sentAt: new Date(), dates: {}
          });
        } else if (act === 'save-tpl') {
          const t = Core.cleanTemplate({
            id: (state._tpl && state._tpl.id) || `t${Date.now().toString(36)}`,
            name: document.getElementById('ann-tpl-name').value,
            category: document.getElementById('ann-tpl-cat').value,
            lang: document.getElementById('ann-tpl-lang').value,
            body: document.getElementById('ann-tpl-body').value,
            active: document.getElementById('ann-tpl-active').checked
          });
          const list = ((state.data && state.data.templates) || []).filter((x) => x.id !== t.id).concat([t]);
          await api('/templates', { method: 'POST', body: { templates: list } });
          await reload();
        } else if (act === 'del-tpl') {
          const id = state._tpl && state._tpl.id;
          const list = ((state.data && state.data.templates) || []).filter((x) => x.id !== id);
          await api('/templates', { method: 'POST', body: { templates: list } });
          await reload();
        } else if (act === 'restore-tpl') {
          const customs = ((state.data && state.data.templates) || []).filter((t) => !Core.DEFAULT_TEMPLATES.some((d) => d.id === t.id));
          await api('/templates', { method: 'POST', body: { templates: Core.DEFAULT_TEMPLATES.concat(customs) } });
          await reload();
        }
      } catch (err) {
        toast(err.message || String(err));
      }
    };
    host.oninput = (ev) => {
      if (ev.target && (ev.target.id === 'ann-msg-body' || ev.target.id === 'ann-msg-title' || ev.target.id === 'ann-date-fmt')) schedulePreview();
      if (ev.target && ev.target.id === 'ann-col-tok' && ev.target.value) {
        const ta = document.getElementById('ann-msg-body');
        const tok = `{col:${ev.target.value}}`;
        const start = ta.selectionStart || ta.value.length;
        ta.value = ta.value.slice(0, start) + tok + ta.value.slice(start);
        ev.target.value = '';
        syncComposerFromDom();
        schedulePreview();
      }
      if (ev.target && ev.target.id === 'ann-err-search') {
        const q = Core.fold(ev.target.value);
        host.querySelectorAll('.ann-err-item').forEach((el) => {
          const name = Core.fold(el.getAttribute('data-name') || '');
          el.style.display = !q || name.includes(q) ? '' : 'none';
        });
      }
      if (ev.target && ev.target.id === 'ann-car-search') {
        const q = Core.fold(ev.target.value);
        host.querySelectorAll('#ann-car-grid .ann-car').forEach((card) => {
          const name = Core.fold(card.querySelector('b') && card.querySelector('b').textContent);
          card.style.display = !q || name.includes(q) ? '' : 'none';
        });
      }
    };
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && state.drawerCar) { state.drawerCar = ''; state.editing = null; render(); }
    }, { once: false });
  }

  function mount(host) {
    if (!host) return;
    state.host = host;
    if (!host.dataset.annToggle) {
      host.dataset.annToggle = '1';
      host.addEventListener('toggle', (ev) => {
        const d = ev.target;
        if (!d || !d.classList || !d.classList.contains('ann-emp')) return;
        const k = d.getAttribute('data-emp');
        if (d.open) state.errOpen.add(k); else state.errOpen.delete(k);
      }, true);
    }
    hookRuleSave();
    reload();
  }

  root.AnnouncementAdmin = { mount, reload, openMessageForRule };
})(typeof window !== 'undefined' ? window : globalThis);
