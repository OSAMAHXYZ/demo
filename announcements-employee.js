'use strict';
(function (root) {
  const Core = root.AnnouncementCore;
  if (!Core) { console.error('[AnnouncementEmployee] core missing'); return; }

  const state = {
    tab: 'todo',
    data: null,
    employee: '',
    ready: false,
    timer: null,
    tplCustomer: null,
    custom: { name: '', phone: '', car: '' }
  };

  function whoName() {
    const el = document.getElementById('who');
    return Core.cell(el && el.textContent);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function ensureUi() {
    if (root.__roMyTasks) return false;
    const rail = document.querySelector('.rail-list, nav.jump');
    const main = document.getElementById('main');
    if (!rail || !main) return false;
    if (!document.getElementById('ann-rail-btn')) {
      const errorsBtn = rail.querySelector('[data-view="errors"]');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'ann-rail-btn';
      btn.setAttribute('data-view', 'announcements');
      btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10v4h3l5 4V6l-5 4H4zm12.5 2a2.5 2.5 0 00-1.5-2.3v4.6A2.5 2.5 0 0016.5 12zM15 7.1A5 5 0 0118.9 12 5 5 0 0115 16.9"/></svg><span>Announcements</span><span id="ann-rail-badge" class="count ann-rail-badge" hidden>0</span>`;
      if (errorsBtn && errorsBtn.nextSibling) rail.insertBefore(btn, errorsBtn.nextSibling);
      else rail.appendChild(btn);
      btn.addEventListener('click', () => show());
    }
    if (!document.getElementById('ann-board')) {
      const section = document.createElement('section');
      section.id = 'ann-board';
      section.className = 'ann-emp view hidden';
      section.innerHTML = '<div id="ann-emp-root"></div>';
      main.appendChild(section);
    }
    document.querySelectorAll('.rail-list [data-view], nav.jump [data-view]').forEach((b) => {
      if (b.id === 'ann-rail-btn') return;
      b.addEventListener('click', () => hide(), { capture: true });
    });
    return true;
  }

  function setBadge(n) {
    const badge = document.getElementById('ann-rail-badge');
    if (!badge) return;
    if (n > 0) { badge.hidden = false; badge.textContent = String(n); }
    else { badge.hidden = true; badge.textContent = '0'; }
  }

  async function fetchMine() {
    const employee = whoName();
    state.employee = employee;
    if (!employee) return;
    const res = await fetch(`/api/announcements/mine?employee=${encodeURIComponent(employee)}`);
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || res.statusText);
    state.data = json;
    const pending = (json.tasks || []).filter((t) => !t.sentAt).length;
    setBadge(pending);
    if (!document.getElementById('ann-board')?.classList.contains('hidden')) render();
  }

  function hide() {
    const board = document.getElementById('ann-board');
    const btn = document.getElementById('ann-rail-btn');
    if (board) board.classList.add('hidden');
    if (btn) btn.classList.remove('nav-on');
  }

  function show() {
    ensureUi();
    const board = document.getElementById('ann-board');
    const btn = document.getElementById('ann-rail-btn');
    document.querySelectorAll('#main > .view, #main > #order-board, #main > #marketing-board, #main > #mc-center, #main > #order-errors').forEach((el) => {
      if (el && el.id !== 'ann-board') el.classList.add('hidden');
    });
    document.querySelectorAll('.rail-list [data-view], nav.jump [data-view]').forEach((b) => b.classList.remove('nav-on'));
    if (btn) btn.classList.add('nav-on');
    if (board) board.classList.remove('hidden');
    reload();
  }

  function groupTasks(tasks) {
    const map = new Map();
    (tasks || []).forEach((t) => {
      if (!map.has(t.title)) map.set(t.title, []);
      map.get(t.title).push(t);
    });
    return map;
  }

  function renderCard(t, sent) {
    return `<article class="ann-e-card">
      <div><span class="ann-e-pill">${esc(t.car || '—')}</span> · <b>${esc(t.orderNumber || '')}</b></div>
      <div>${esc(t.customer || '—')} · ${t.phoneMasked ? esc(t.phoneMasked) : '<span style="color:#f5b84b">No phone in BO file</span>'}</div>
      <div class="ann-e-bubble">${esc(t.message || '')}</div>
      <div class="ann-e-actions">
        <button type="button" data-ann-e="copy" data-msg="${esc(t.message || '')}">Copy</button>
        ${sent
          ? `<span>✓ Sent ${esc(t.sentAt || '')}</span><button type="button" class="wa" data-ann-e="wa" data-annid="${esc(t.annId)}" data-key="${esc(t.key)}" data-msg="${esc(t.message || '')}" data-phone="${esc(t.phone || '')}">Send again</button>`
          : `<button type="button" class="wa" data-ann-e="wa" data-annid="${esc(t.annId)}" data-key="${esc(t.key)}" data-msg="${esc(t.message || '')}" data-phone="${esc(t.phone || '')}">Send on WhatsApp</button>`}
      </div>
    </article>`;
  }

  function render() {
    const root = document.getElementById('ann-emp-root');
    if (!root || !state.data) return;
    const tasks = state.data.tasks || [];
    const todo = tasks.filter((t) => !t.sentAt);
    const sent = tasks.filter((t) => t.sentAt);
    const templates = state.data.templates || [];
    const orders = state.data.orders || [];
    let body = '';
    if (state.tab === 'todo') {
      const g = groupTasks(todo);
      body = Array.from(g.entries()).map(([title, list]) => `<div class="ann-e-group"><h3>${esc(title)}</h3>${list.map((t) => renderCard(t, false)).join('')}</div>`).join('')
        || '<p>No announcements to send.</p>';
    } else if (state.tab === 'sent') {
      const g = groupTasks(sent);
      body = Array.from(g.entries()).map(([title, list]) => `<div class="ann-e-group"><h3>${esc(title)}</h3>${list.map((t) => renderCard(t, true)).join('')}</div>`).join('')
        || '<p>Nothing sent yet.</p>';
    } else {
      const cust = state.tplCustomer;
      body = `<div class="ann-e-tpl">
        <div class="ann-e-card">
          <b>Customer</b>
          <input id="ann-e-ord-q" type="search" placeholder="Search your orders" />
          <div id="ann-e-ord-list">${orders.slice(0, 40).map((o) => `<button type="button" data-ann-e="pick" data-key="${esc(o.key)}">${esc(o.customer || o.orderNumber)} · ${esc(o.car)}</button>`).join('')}</div>
          <hr/>
          <b>Another customer</b>
          <input id="ann-e-c-name" placeholder="Name" value="${esc(state.custom.name)}" />
          <input id="ann-e-c-phone" placeholder="Phone" value="${esc(state.custom.phone)}" />
          <input id="ann-e-c-car" placeholder="Car" value="${esc(state.custom.car)}" />
          <button type="button" data-ann-e="custom">Use these details</button>
        </div>
        <div class="ann-e-tpl-grid">${templates.map((t) => {
          const msg = Core.render(t.body, {
            employeeName: state.employee,
            extra: {
              customerName: (cust && cust.customer) || state.custom.name || 'Customer',
              car: (cust && cust.car) || state.custom.car || 'Car',
              orderNumber: (cust && cust.orderNumber) || '',
              vin: (cust && cust.vin) || ''
            },
            sentAt: new Date(),
            dates: {}
          });
          const first = (((cust && cust.customer) || state.custom.name || 'customer').split(/\s+/)[0]) || 'customer';
          return `<article class="ann-e-card"><div class="ann-e-pill">${esc(t.category)}</div><b>${esc(t.name)}</b>
            <div class="ann-e-bubble">${esc(msg)}</div>
            <button type="button" class="wa" data-ann-e="tpl-wa" data-tid="${esc(t.id)}" data-key="${esc((cust && cust.key) || '')}" data-msg="${esc(msg)}" data-phone="${esc((cust && cust.phone) || state.custom.phone || '')}">Send to ${esc(first)}</button>
          </article>`;
        }).join('')}</div>
      </div>`;
    }
    root.innerHTML = `
      <div class="ann-e-top"><div><h1>Announcements</h1><p>WhatsApp messages for your customers</p></div>
        <button type="button" data-ann-e="reload">Refresh</button></div>
      <div class="ann-e-kpis">
        <article class="ann-e-kpi"><em>To send</em><b>${todo.length}</b></article>
        <article class="ann-e-kpi"><em>Sent</em><b>${sent.length}</b></article>
        <article class="ann-e-kpi"><em>Templates</em><b>${templates.length}</b></article>
      </div>
      <div class="ann-e-tabs">
        <button type="button" class="${state.tab === 'todo' ? 'is-on' : ''}" data-ann-e="tab" data-tab="todo">To send</button>
        <button type="button" class="${state.tab === 'sent' ? 'is-on' : ''}" data-ann-e="tab" data-tab="sent">Sent</button>
        <button type="button" class="${state.tab === 'tpl' ? 'is-on' : ''}" data-ann-e="tab" data-tab="tpl">Quick templates</button>
      </div>
      ${body}`;
    bind(root);
  }

  async function markSent(payload) {
    const res = await fetch('/api/announcements/sent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ employee: state.employee }, payload))
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || res.statusText);
  }

  function openWa(phone, text) {
    const a = document.createElement('a');
    a.href = Core.waLink(phone, text);
    a.target = '_blank';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function bind(root) {
    root.onclick = async (ev) => {
      const btn = ev.target.closest('[data-ann-e]');
      if (!btn) return;
      const act = btn.getAttribute('data-ann-e');
      try {
        if (act === 'reload') await reload();
        else if (act === 'tab') { state.tab = btn.getAttribute('data-tab'); render(); }
        else if (act === 'copy') {
          await navigator.clipboard.writeText(btn.getAttribute('data-msg') || '');
        } else if (act === 'wa') {
          const msg = btn.getAttribute('data-msg') || '';
          openWa(btn.getAttribute('data-phone') || '', msg);
          await markSent({ annId: btn.getAttribute('data-annid'), key: btn.getAttribute('data-key'), message: msg });
          await reload();
        } else if (act === 'pick') {
          state.tplCustomer = (state.data.orders || []).find((o) => o.key === btn.getAttribute('data-key')) || null;
          render();
        } else if (act === 'custom') {
          state.custom = {
            name: (document.getElementById('ann-e-c-name') || {}).value || '',
            phone: (document.getElementById('ann-e-c-phone') || {}).value || '',
            car: (document.getElementById('ann-e-c-car') || {}).value || ''
          };
          state.tplCustomer = null;
          render();
        } else if (act === 'tpl-wa') {
          const msg = btn.getAttribute('data-msg') || '';
          openWa(btn.getAttribute('data-phone') || '', msg);
          const key = btn.getAttribute('data-key');
          if (key) await markSent({ templateId: btn.getAttribute('data-tid'), key });
          await reload();
        }
      } catch (err) {
        console.error(err);
        alert(err.message || String(err));
      }
    };
    const q = document.getElementById('ann-e-ord-q');
    if (q) {
      q.oninput = () => {
        const needle = Core.fold(q.value);
        document.querySelectorAll('#ann-e-ord-list button').forEach((b) => {
          b.style.display = !needle || Core.fold(b.textContent).includes(needle) ? '' : 'none';
        });
      };
    }
  }

  async function reload() {
    try { await fetchMine(); render(); } catch (err) { console.error(err); }
  }

  function waitReady() {
    const app = document.getElementById('app');
    const who = document.getElementById('who');
    const ready = app && !app.classList.contains('hidden') && who && Core.cell(who.textContent);
    if (ready) {
      state.ready = true;
      ensureUi();
      fetchMine().catch(() => {});
      clearInterval(state.timer);
      state.timer = setInterval(() => { fetchMine().catch(() => {}); }, 120000);
      return;
    }
    const obs = new MutationObserver(() => {
      if (document.getElementById('app') && !document.getElementById('app').classList.contains('hidden')
        && document.getElementById('who') && Core.cell(document.getElementById('who').textContent)) {
        obs.disconnect();
        waitReady();
      }
    });
    obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  root.AnnouncementEmployee = { reload, show };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', waitReady);
  else waitReady();
})(typeof window !== 'undefined' ? window : globalThis);
