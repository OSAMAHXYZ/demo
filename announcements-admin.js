(function () {
  const Core = window.AnnouncementsCore;
  const Boe = window.BoeConditions;
  const API = "/api/announcements";
  const PASS_KEY = "reserved-orders-admin-pass";
  let state = { tab: "cars", selected: [], car: "", bootstrap: null, draft: null };

  function pass() {
    try { return sessionStorage.getItem(PASS_KEY) || localStorage.getItem(PASS_KEY) || "osama1234"; } catch (_e) { return "osama1234"; }
  }
  function setPass(value) {
    try { sessionStorage.setItem(PASS_KEY, value); localStorage.setItem(PASS_KEY, value); } catch (_e) { /* ignore */ }
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  async function api(path, opts) {
    const options = Object.assign({ headers: {} }, opts || {});
    options.headers["Content-Type"] = "application/json";
    options.headers["x-announcements-admin"] = pass();
    if (options.json) {
      options.body = JSON.stringify(Object.assign({ password: pass() }, options.json));
      delete options.json;
    }
    const url = options.method && options.method !== "GET" ? `${API}${path}` : `${API}${path}${path.includes("?") ? "&" : "?"}password=${encodeURIComponent(pass())}`;
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) throw new Error("password");
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  function wrapSave() {
    const Store = window.ReportSheetStore;
    if (!Store || Store.__annWrapped) return;
    const orig = Store.saveBoErrorRulesToServer;
    if (typeof orig !== "function") return;
    Store.__annWrapped = true;
    Store.saveBoErrorRulesToServer = async function (rules) {
      const data = await orig.call(Store, rules);
      askMessage();
      return data;
    };
  }

  function askMessage(ruleId, products) {
    if (document.getElementById("ann-ask")) return;
    const box = document.createElement("div");
    box.id = "ann-ask";
    box.className = "ann-ask";
    box.innerHTML = `<div class="box">
      <h3>Is there a message employees should send?</h3>
      <p class="ann-note">Yes opens the announcement composer with this condition.</p>
      <div class="row">
        <button type="button" class="btn" data-ann="no">No</button>
        <button type="button" class="btn-primary" data-ann="yes">Yes</button>
      </div>
    </div>`;
    document.body.appendChild(box);
    box.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-ann]");
      if (!btn) return;
      box.remove();
      if (btn.dataset.ann === "yes") {
        state.tab = "compose";
        state.draft = {
          ruleId: ruleId || (state.draft && state.draft.ruleId) || "",
          products: products || (state.draft && state.draft.products) || state.selected.slice(),
          text: (state.draft && state.draft.text) || "",
          dateSlots: (state.draft && state.draft.dateSlots) || [],
        };
        if (state.root) render(state.root);
        const tab = document.querySelector('[data-admin-panel="announcement"]');
        if (tab) tab.click();
      }
    });
  }

  async function load() {
    state.bootstrap = await api("/bootstrap");
  }

  function carRules(car) {
    const rules = (state.bootstrap && state.bootstrap.rules) || [];
    if (!car) return rules;
    return rules.filter((r) => !r.products || !r.products.length || r.products.some((p) => Core.sameName(p, car)));
  }

  function messagesFor(car) {
    return ((state.bootstrap && state.bootstrap.messages) || []).filter((m) => !car || (m.products || []).some((p) => Core.sameName(p, car)) || !(m.products || []).length);
  }

  function paintCars(root) {
    const cars = (state.bootstrap && state.bootstrap.cars) || [];
    if (!cars.length) {
      root.innerHTML = '<p class="ann-note">Push a Back Order file from Excel Uploads first.</p>';
      return;
    }
    root.innerHTML = `<div class="ann-toolbar">
        <button type="button" class="btn" data-ann="new-multi">New error condition for ticked cars</button>
        <span class="ann-note">${esc(state.bootstrap.fileName || "")} · ${cars.length} cars</span>
      </div>
      <div class="ann-cars">${cars.map((c) => `<button type="button" class="ann-car${Core.sameName(state.car, c.name) ? " is-on" : ""}" data-open="${esc(c.name)}">
        <label><input type="checkbox" data-tick="${esc(c.name)}" ${state.selected.some((s) => Core.sameName(s, c.name)) ? "checked" : ""}/> ${esc(c.name)}</label>
        <span>${c.orderCount} order${c.orderCount === 1 ? "" : "s"}</span>
      </button>`).join("")}</div>
      ${state.car ? paintCarDetail() : ""}`;
  }

  function paintCarDetail() {
    const rules = carRules(state.car);
    const msgs = messagesFor(state.car);
    return `<div class="ann-panel">
      <h3>${esc(state.car)}</h3>
      <p class="ann-note">Error conditions and customer messages for this car.</p>
      <div class="ann-list">${rules.length ? rules.map((r) => `<button type="button" class="ann-rule" data-compose="${esc(r.id)}"><b>${esc(r.name || r.id)}</b><div class="ann-note">${esc(Boe && typeof Boe.describeRule === "function" ? Boe.describeRule(r) : (r.name || ""))}</div></button>`).join("") : '<p class="ann-note">No conditions yet.</p>'}</div>
      <div class="ann-toolbar"><button type="button" class="btn-primary" data-ann="new-one">New error condition</button></div>
      <h3>Messages</h3>
      <div class="ann-list">${msgs.length ? msgs.map((m) => `<div class="ann-msg"><b>${esc(m.title)}</b><div class="ann-note">${esc(m.text).slice(0, 140)}</div></div>`).join("") : '<p class="ann-note">No messages yet.</p>'}</div>
    </div>`;
  }

  function paintCompose(root) {
    const draft = state.draft || { text: "", products: state.selected.slice(), dateSlots: [] };
    const headers = (state.bootstrap && state.bootstrap.headers) || [];
    const dates = Core.findDates(draft.text || "");
    root.innerHTML = `<h3>Message composer</h3>
      <label>Title<input data-f="title" value="${esc(draft.title || "")}"></label>
      <label>Message<textarea data-f="text">${esc(draft.text || "")}</textarea></label>
      <div class="ann-dates">${dates.map((d, i) => {
        const slot = (draft.dateSlots || [])[i] || { token: d.token, kind: "fixed", raw: d.raw };
        return `<div class="ann-date"><b>${esc(d.raw)}</b> → ${esc(d.token)}
          <select data-kind="${i}">${Core.DATE_KINDS.map((k) => `<option value="${k.id}" ${slot.kind === k.id ? "selected" : ""}>${esc(k.label)}</option>`).join("")}</select>
          ${slot.kind === "bo_column" || slot.kind === "bo_plus" ? `<select data-col="${i}">${headers.map((h) => `<option ${slot.column === h ? "selected" : ""}>${esc(h)}</option>`).join("")}</select>` : ""}
          ${slot.kind === "bo_plus" || slot.kind === "send_plus" ? `<input data-days="${i}" type="number" value="${esc(slot.days || 4)}" min="0">` : ""}
        </div>`;
      }).join("") || '<p class="ann-note">Type a date (25/11/2026, 2026-11-25, 25 Nov 2026) and choose where it comes from.</p>'}</div>
      <div class="ann-preview" id="ann-preview"></div>
      <div class="ann-toolbar">
        <button type="button" class="btn" data-ann="preview">Preview</button>
        <button type="button" class="btn-primary" data-ann="publish">Publish</button>
      </div>`;
    const area = root.querySelector("[data-f=text]");
    if (area) area.addEventListener("input", () => { draft.text = area.value; state.draft = draft; });
    root.querySelectorAll("[data-kind]").forEach((sel) => sel.addEventListener("change", () => {
      syncSlots(root, draft); state.draft = draft; paintCompose(root);
    }));
    syncSlots(root, draft);
    preview(root, draft);
  }

  function syncSlots(root, draft) {
    const dates = Core.findDates(draft.text || "");
    draft.dateSlots = dates.map((d, i) => {
      const kind = (root.querySelector(`[data-kind="${i}"]`) || {}).value || "fixed";
      const column = (root.querySelector(`[data-col="${i}"]`) || {}).value || "";
      const days = Number((root.querySelector(`[data-days="${i}"]`) || {}).value || 0);
      return { token: d.token, raw: d.raw, kind, column, days, fixed: d.raw };
    });
    const tok = Core.tokenizeDates(draft.text || "");
    draft.tokenText = tok.text;
  }

  function preview(root, draft) {
    const box = root.querySelector("#ann-preview");
    if (!box) return;
    const cars = (state.bootstrap && state.bootstrap.cars) || [];
    box.textContent = Core.fillPlaceholders(draft.tokenText || draft.text || "", {
      Product: (draft.products && draft.products[0]) || (cars[0] && cars[0].name) || "CAMRY",
      "Customer name": "Customer",
      "Back Order Number": "BO-1",
    }, draft.dateSlots, new Date());
  }

  async function publish(root) {
    const draft = state.draft || {};
    syncSlots(root, draft);
    const tok = Core.tokenizeDates(draft.text || "");
    await api("/message", {
      method: "POST",
      json: {
        ruleId: draft.ruleId || "",
        products: draft.products || state.selected,
        title: (root.querySelector("[data-f=title]") || {}).value || "Announcement",
        text: tok.text,
        dateSlots: draft.dateSlots,
        published: true,
      },
    });
    await load();
    state.tab = "cars";
    render(state.root);
  }

  function paintCondition(root) {
    const headers = (state.bootstrap && state.bootstrap.headers) || [];
    const products = state.selected.length ? state.selected.slice() : (state.car ? [state.car] : []);
    root.innerHTML = `<h3>New error condition</h3>
      <p class="ann-note">Cars: ${esc(products.join(", ") || "none ticked")}</p>
      <div class="ann-grid">
        <select data-c="column">${headers.map((h) => `<option>${esc(h)}</option>`).join("")}</select>
        <select data-c="op">${((Boe && Boe.OPERATORS) || ["equals", "contains", "empty"]).map((o) => `<option value="${o}">${esc(((Boe && Boe.OPERATOR_TEXT) || {})[o] || o)}</option>`).join("")}</select>
        <input data-c="value" placeholder="Value">
      </div>
      <div class="ann-toolbar">
        <button type="button" class="btn" data-ann="test">Test</button>
        <button type="button" class="btn-primary" data-ann="save-cond">Save</button>
      </div>
      <pre class="ann-note" id="ann-test"></pre>`;
  }

  async function saveCondition(root) {
    const Store = window.ReportSheetStore;
    const column = (root.querySelector("[data-c=column]") || {}).value;
    const operator = (root.querySelector("[data-c=op]") || {}).value || "equals";
    const value = (root.querySelector("[data-c=value]") || {}).value || "";
    const products = state.selected.length ? state.selected.slice() : (state.car ? [state.car] : []);
    const rule = {
      id: `ann_${Date.now().toString(36)}`,
      name: `${products[0] || "Car"} condition`,
      products,
      matchMode: "all",
      active: true,
      submitted: true,
      conditions: [{ column, operator, values: value ? [value] : [] }],
    };
    const current = ((state.bootstrap && state.bootstrap.rules) || []).slice();
    current.push(rule);
    state.draft = { ruleId: rule.id, products, text: "", dateSlots: [] };
    if (Store && typeof Store.saveBoErrorRulesToServer === "function") {
      await Store.saveBoErrorRulesToServer(current);
    }
  }

  function paintTemplates(root) {
    const list = (state.bootstrap && state.bootstrap.templates) || Core.DEFAULT_TEMPLATES;
    root.innerHTML = `<h3>Quick templates</h3>
      ${list.map((t, i) => `<label>${esc(t.name)}<textarea data-t="${i}">${esc(t.body)}</textarea></label>`).join("")}
      <button type="button" class="btn-primary" data-ann="save-tpl">Save templates</button>`;
  }

  async function paintTracking(root) {
    root.innerHTML = "<p class='ann-note'>Loading tracking…</p>";
    const data = await api("/tracking");
    root.innerHTML = (data.rows || []).map((row) => `<h3>${esc(row.message.title)}</h3>
      <table class="ann-table"><thead><tr><th>Employee</th><th>Orders</th><th>Sent</th><th>Pending</th><th>Last sent</th></tr></thead>
      <tbody>${(row.employees || []).map((e) => `<tr><td>${esc(e.employee)}</td><td>${e.orders}</td><td>${e.sent}</td><td>${e.pending}</td><td>${esc((e.lastSent || "").replace("T", " ").slice(0, 16))}</td></tr>`).join("") || "<tr><td colspan='5'>No matching orders</td></tr>"}</tbody></table>`).join("") || "<p class='ann-note'>Publish a message first.</p>";
  }

  function render(root) {
    state.root = root;
    const needPass = !pass();
    root.innerHTML = "";
    const shell = document.createElement("div");
    shell.className = "ann-shell";
    shell.innerHTML = `${needPass ? `<div class="ann-pass"><input id="ann-pass" type="password" placeholder="Admin password"><button type="button" class="btn-primary" data-ann="pass">Save password</button></div>` : ""}
      <div class="ann-tabs">
        <button type="button" class="${state.tab === "cars" ? "is-on" : ""}" data-tab="cars">Cars</button>
        <button type="button" class="${state.tab === "compose" ? "is-on" : ""}" data-tab="compose">Composer</button>
        <button type="button" class="${state.tab === "templates" ? "is-on" : ""}" data-tab="templates">Templates</button>
        <button type="button" class="${state.tab === "track" ? "is-on" : ""}" data-tab="track">Employee tracking</button>
      </div>
      <div id="ann-body"></div>`;
    root.appendChild(shell);
    const body = shell.querySelector("#ann-body");
    const go = async () => {
      try {
        if (!pass()) { body.innerHTML = '<p class="ann-note">Enter the Reserved Orders admin password.</p>'; return; }
        if (!state.bootstrap) await load();
        if (state.tab === "cars") paintCars(body);
        else if (state.tab === "compose") paintCompose(body);
        else if (state.tab === "templates") paintTemplates(body);
        else if (state.tab === "track") await paintTracking(body);
      } catch (err) {
        if (String(err.message) === "password") {
          try { sessionStorage.removeItem(PASS_KEY); localStorage.removeItem(PASS_KEY); } catch (_e) { /* ignore */ }
          body.innerHTML = '<p class="ann-note">Password was rejected. Enter it above.</p>';
        } else body.innerHTML = `<p class="ann-note">${esc(err.message)}</p>`;
      }
    };
    go();
    shell.addEventListener("click", async (e) => {
      const tab = e.target.closest("[data-tab]");
      if (tab) { state.tab = tab.dataset.tab; render(root); return; }
      const passBtn = e.target.closest("[data-ann=pass]");
      if (passBtn) {
        const input = shell.querySelector("#ann-pass");
        setPass((input && input.value) || "");
        render(root);
        return;
      }
      const tick = e.target.closest("[data-tick]");
      if (tick) {
        const name = tick.getAttribute("data-tick");
        if (tick.checked) { if (!state.selected.some((s) => Core.sameName(s, name))) state.selected.push(name); }
        else state.selected = state.selected.filter((s) => !Core.sameName(s, name));
        e.stopPropagation();
        return;
      }
      const open = e.target.closest("[data-open]");
      if (open && !e.target.closest("[data-tick]")) { state.car = open.getAttribute("data-open"); render(root); return; }
      const compose = e.target.closest("[data-compose]");
      if (compose) {
        state.tab = "compose";
        state.draft = { ruleId: compose.getAttribute("data-compose"), products: state.car ? [state.car] : state.selected.slice(), text: "", dateSlots: [] };
        render(root);
        return;
      }
      const act = e.target.closest("[data-ann]");
      if (!act) return;
      if (act.dataset.ann === "new-one" || act.dataset.ann === "new-multi") { state.tab = "condition"; paintCondition(body); return; }
      if (act.dataset.ann === "test") {
        const column = (body.querySelector("[data-c=column]") || {}).value;
        const operator = (body.querySelector("[data-c=op]") || {}).value;
        const value = (body.querySelector("[data-c=value]") || {}).value;
        const data = await api("/test", { method: "POST", json: { rule: { products: state.selected.length ? state.selected : (state.car ? [state.car] : []), conditions: [{ column, operator, values: value ? [value] : [] }] } } });
        body.querySelector("#ann-test").textContent = `${data.orderCount || 0} matching · ${data.excludedCount || 0} not matching`;
        return;
      }
      if (act.dataset.ann === "save-cond") { await saveCondition(body); return; }
      if (act.dataset.ann === "preview") { syncSlots(body, state.draft || {}); preview(body, state.draft || {}); return; }
      if (act.dataset.ann === "publish") { await publish(body); return; }
      if (act.dataset.ann === "save-tpl") {
        const templates = Array.from(body.querySelectorAll("[data-t]")).map((el, i) => ({
          id: ((state.bootstrap.templates || Core.DEFAULT_TEMPLATES)[i] || {}).id || `t${i + 1}`,
          name: ((state.bootstrap.templates || Core.DEFAULT_TEMPLATES)[i] || {}).name || "Template",
          body: el.value,
        }));
        await api("/templates", { method: "POST", json: { templates } });
        await load();
      }
    });
  }

  window.AnnouncementAdmin = {
    mount(root) {
      wrapSave();
      if (!root) return;
      state.root = root;
      render(root);
    },
    afterRuleSave: askMessage,
  };
  wrapSave();
})();
