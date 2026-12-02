/** One-screen BO Errors checks admin editor — exposes window.BoeErrorAdmin.mount(host). */
(function (global) {
  "use strict";

  const OPS = [
    ["equals", "Equals"],
    ["not_equals", "Does not equal"],
    ["contains", "Contains"],
    ["not_contains", "Does not contain"],
    ["empty", "Is empty"],
    ["not_empty", "Is not empty"],
    ["gt", "Greater than"],
    ["lt", "Less than"],
    ["in_list", "In list"],
    ["not_in_list", "Not in list"],
  ];

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }

  function splitCsv(raw) {
    return String(raw == null ? "" : raw)
      .split(/[\n,;|]/)
      .map((s) => s.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  }

  function formatCorrections(obj) {
    if (!obj || typeof obj !== "object") return "";
    return Object.keys(obj).map((k) => `${k}=${obj[k]}`).join(", ");
  }

  function parseCorrections(raw) {
    const out = {};
    String(raw == null ? "" : raw).split(/[\n,;]/).forEach((pair) => {
      const idx = pair.indexOf("=") >= 0 ? pair.indexOf("=") : pair.indexOf(":");
      if (idx < 0) return;
      const k = pair.slice(0, idx).replace(/\s+/g, " ").trim().toUpperCase();
      const v = pair.slice(idx + 1).replace(/\s+/g, " ").trim();
      if (k && v) out[k] = v;
    });
    return out;
  }

  async function apiJson(url, options) {
    const res = await fetch(url, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function mount(host) {
    if (!host) return;
    if (host.dataset.beaReady === "1") {
      if (typeof host._beaRefresh === "function") host._beaRefresh();
      return;
    }
    host.dataset.beaReady = "1";

    const Store = () => global.ReportSheetStore;
    const Builtins = () => global.BoeBuiltins;
    const Cond = () => global.BoeConditions;

    let pack = { rules: [], file: { headers: [], products: [], rowCount: 0, fileName: "" } };
    let builtinsDraft = [];
    let builtinsDirty = false;
    let query = "";
    let mode = "builtin"; // "builtin" | "custom"
    let selectedId = "";
    let customEditing = blankCustom();
    let lastTest = null;
    const openEmps = new Set();
    let confirmPush = false;
    let confirmDelete = false;
    let statusMsg = "";
    let statusKind = "";
    let busy = false;

    function blankCustom() {
      return {
        id: "",
        name: "",
        severity: "critical",
        matchMode: "all",
        products: [],
        conditions: [{ column: "", operator: "equals", values: [] }],
        active: true,
      };
    }

    function setStatus(msg, kind) {
      statusMsg = msg || "";
      statusKind = kind || "";
      const el = host.querySelector("#bea-status");
      if (el) {
        el.textContent = statusMsg;
        el.className = `bea-status${statusKind ? " is-" + statusKind : ""}`;
      }
    }

    function initBuiltinsDraft() {
      const B = Builtins();
      const S = Store();
      const saved = S && typeof S.readBoeBuiltins === "function" ? S.readBoeBuiltins() : null;
      builtinsDraft = B && typeof B.live === "function" ? B.live(saved) : [];
      if (!selectedId && builtinsDraft.length) {
        mode = "builtin";
        selectedId = builtinsDraft[0].id;
      }
    }

    async function load() {
      initBuiltinsDraft();
      render();
      try {
        const S = Store();
        if (S && typeof S.fetchBoeBuiltinsFromServer === "function") {
          const remote = await S.fetchBoeBuiltinsFromServer().catch(() => null);
          if (remote && !builtinsDirty && Builtins()) {
            builtinsDraft = Builtins().live(remote);
          }
        }
        const data = await apiJson("/api/report-sheet/bo-error-rules", { cache: "no-store" });
        pack = {
          rules: Array.isArray(data.rules) ? data.rules : [],
          file: data.file || { headers: [], products: [], rowCount: 0, fileName: "" },
        };
        if (mode === "custom" && selectedId) {
          const found = pack.rules.find((r) => r.id === selectedId);
          if (found) customEditing = cloneCustom(found);
        }
        render();
      } catch (err) {
        setStatus(err.message || "Could not load BO rules", "err");
      }
    }

    function cloneCustom(r) {
      return {
        id: r.id || "",
        name: r.name || "",
        severity: r.severity || "critical",
        matchMode: r.matchMode === "any" ? "any" : "all",
        products: Array.isArray(r.products) ? r.products.slice() : [],
        conditions: Array.isArray(r.conditions) && r.conditions.length
          ? r.conditions.map((c) => ({
            column: c.column || "",
            operator: c.operator || "equals",
            values: Array.isArray(c.values) ? c.values.slice() : splitCsv(c.values),
          }))
          : [{ column: "", operator: "equals", values: [] }],
        active: r.active !== false,
      };
    }

    function selectedBuiltin() {
      return builtinsDraft.find((r) => r.id === selectedId) || builtinsDraft[0] || null;
    }

    function filterMatch(text) {
      const q = query.trim().toLowerCase();
      if (!q) return true;
      return String(text || "").toLowerCase().includes(q);
    }

    function renderList() {
      const q = query.trim().toLowerCase();
      const bList = builtinsDraft.filter((r) => !q || filterMatch(`${r.name} ${r.how} ${r.id} ${(r.products || []).join(" ")}`));
      const cList = (pack.rules || []).filter((r) => !q || filterMatch(`${r.name} ${(r.products || []).join(" ")}`));
      const onCount = builtinsDraft.filter((r) => r.active !== false).length;

      return `
        <div class="bea-sec-label"><span>Code checks (${builtinsDraft.length})</span><span>${onCount} on</span></div>
        ${bList.map((r) => {
          const sel = mode === "builtin" && selectedId === r.id;
          return `<div class="bea-item${sel ? " is-selected" : ""}${r.active === false ? " is-off" : ""}" data-bea-pick="builtin" data-id="${esc(r.id)}">
            <label class="bea-toggle" title="Toggle check on/off" onclick="event.stopPropagation()">
              <input type="checkbox" data-bea-toggle="${esc(r.id)}"${r.active === false ? "" : " checked"} />
              <span></span>
            </label>
            <div class="bea-item-body">
              <div class="bea-item-name">${esc(r.name)}</div>
              <div class="bea-item-sub">${esc(r.how)}</div>
            </div>
            <span class="bea-sev bea-sev-${esc(r.severity || "critical")}">${esc(r.severity || "critical")}</span>
          </div>`;
        }).join("")}
        <div class="bea-sec-label"><span>Custom conditions (${(pack.rules || []).length})</span><span></span></div>
        ${cList.length ? cList.map((r) => {
          const sel = mode === "custom" && selectedId === r.id;
          const desc = Cond() && typeof Cond().describeRule === "function" ? Cond().describeRule(r) : "";
          return `<div class="bea-item${sel ? " is-selected" : ""}${r.active === false ? " is-off" : ""}" data-bea-pick="custom" data-id="${esc(r.id)}">
            <div class="bea-item-body">
              <div class="bea-item-name">${esc(r.name || "Custom condition")}</div>
              <div class="bea-item-sub">${esc(desc || ((r.products || []).join(", ") || "All cars"))}</div>
            </div>
            <span class="bea-sev bea-sev-${esc(r.severity || "critical")}">${esc(r.severity || "critical")}</span>
          </div>`;
        }).join("") : `<p class="bea-hint" style="padding:6px 8px">No custom conditions yet. Click <b>+ New</b> above.</p>`}
      `;
    }

    function renderBuiltinEditor(rule) {
      if (!rule) return `<p class="bea-hint">Select a code check on the left.</p>`;
      const f = Array.isArray(rule.fields) ? rule.fields : [];
      const has = (k) => f.includes(k);
      return `
        <div class="bea-ed-head">
          <div>
            <h3>${esc(rule.name)}</h3>
            <p class="bea-ed-how">${esc(rule.how)}</p>
          </div>
          <label class="bea-toggle" title="Active">
            <input type="checkbox" id="bea-b-active"${rule.active === false ? "" : " checked"} />
            <span></span>
          </label>
        </div>
        <div class="bea-fields">
          <div class="bea-field">
            <label for="bea-b-sev">Severity</label>
            <select id="bea-b-sev" class="bea-select">
              <option value="critical"${rule.severity === "critical" ? " selected" : ""}>Critical</option>
              <option value="warn"${rule.severity === "warn" ? " selected" : ""}>Warning</option>
              <option value="info"${rule.severity === "info" ? " selected" : ""}>Info</option>
            </select>
          </div>
          ${has("products") ? `<div class="bea-field">
            <label for="bea-b-products">Cars / Products (comma-separated)</label>
            <input id="bea-b-products" class="bea-input" value="${esc((rule.products || []).join(", "))}" placeholder="CAMRY, LC300" />
          </div>` : ""}
          ${has("values") ? `<div class="bea-field">
            <label for="bea-b-values">Values to flag (comma-separated)</label>
            <input id="bea-b-values" class="bea-input" value="${esc((rule.values || []).join(", "))}" placeholder="00, 20" />
          </div>` : ""}
          ${has("suffixes") ? `<div class="bea-field">
            <label for="bea-b-suffixes">Only suffixes (comma-separated)</label>
            <input id="bea-b-suffixes" class="bea-input" value="${esc((rule.suffixes || []).join(", "))}" placeholder="SH" />
          </div>` : ""}
          ${has("excludeSuffixes") ? `<div class="bea-field">
            <label for="bea-b-exsuffixes">Exclude suffixes (comma-separated)</label>
            <input id="bea-b-exsuffixes" class="bea-input" value="${esc((rule.excludeSuffixes || []).join(", "))}" placeholder="SH, VH" />
          </div>` : ""}
          ${has("exceptColA") ? `<div class="bea-field">
            <label for="bea-b-excepta">Except Column A values (comma-separated)</label>
            <input id="bea-b-excepta" class="bea-input" value="${esc((rule.exceptColA || []).join(", "))}" placeholder="EB2C" />
          </div>` : ""}
          ${has("corrections") ? `<div class="bea-field is-full">
            <label for="bea-b-corrections">Suggested corrections (CODE=REPLACEMENT, comma-separated)</label>
            <textarea id="bea-b-corrections" class="bea-textarea" placeholder="089=2VP, 1L6=M22, 4V8=2SQ, 8X8=M40">${esc(formatCorrections(rule.corrections))}</textarea>
          </div>` : ""}
        </div>
      `;
    }

    function columnOptions(sel) {
      const headers = (pack.file && pack.file.headers) || [];
      const list = !sel || headers.includes(sel) ? headers : headers.concat(sel);
      if (!list.length) return `<option value="">No BO columns yet</option>`;
      return `<option value="">Choose BO column…</option>${list.map((h) => `<option value="${esc(h)}"${h === sel ? " selected" : ""}>${esc(h)}</option>`).join("")}`;
    }

    // Matched rows grouped by employee: name + count, click to open the orders.
    function renderByEmployee() {
      const groups = lastTest && Array.isArray(lastTest.byEmployee) ? lastTest.byEmployee : [];
      if (!groups.length) return "";
      return `<div class="bea-emp-list">
        <div class="bea-emp-head"><span>Employee</span><span>${groups.length} employee${groups.length === 1 ? "" : "s"} · click a name to see their orders</span></div>
        ${groups.map((g) => {
          const key = String(g.name || "Unassigned");
          const rows = Array.isArray(g.rows) ? g.rows : [];
          const more = Number(g.count || 0) - rows.length;
          return `<details class="bea-emp" data-bea-emp="${esc(key)}"${openEmps.has(key) ? " open" : ""}>
            <summary><span class="bea-emp-name">${esc(key)}</span><span class="bea-emp-count">${Number(g.count || 0)}</span></summary>
            <table class="bea-sample-tbl"><thead><tr><th>Order</th><th>Car</th><th>Matched</th></tr></thead><tbody>
              ${rows.map((s) => `<tr><td>${esc(s.boNumber || "—")}</td><td>${esc(s.product || "—")}</td><td>${esc(s.values || "✓")}</td></tr>`).join("")}
              ${more > 0 ? `<tr><td colspan="3">+ ${more} more not shown</td></tr>` : ""}
            </tbody></table>
          </details>`;
        }).join("")}
      </div>`;
    }

    function renderCustomEditor() {
      const r = customEditing;
      const cars = (pack.file && pack.file.products) || [];
      const selectedCars = new Set((r.products || []).map((c) => c.toLowerCase()));
      const allCars = !r.products || !r.products.length;
      const testCount = lastTest ? Number(lastTest.orderCount || 0) : null;

      return `
        <div class="bea-ed-head">
          <div>
            <h3>${r.id ? "Edit custom condition" : "New custom condition"}</h3>
            <p class="bea-ed-how">Pick a BO column, run <b>Test now</b>, then click <b>Push to BO Errors dashboard</b> twice to confirm.</p>
          </div>
          ${r.id ? `<button type="button" class="bea-btn bon-own bea-btn-danger" id="bea-del-custom">${confirmDelete ? "Click again to delete" : "Delete"}</button>` : ""}
        </div>
        <div class="bea-fields">
          <div class="bea-field">
            <label for="bea-c-name">Condition name</label>
            <input id="bea-c-name" class="bea-input" value="${esc(r.name)}" placeholder="e.g. Missing customer phone" />
          </div>
          <div class="bea-field">
            <label for="bea-c-sev">Severity</label>
            <select id="bea-c-sev" class="bea-select">
              <option value="critical"${r.severity === "critical" ? " selected" : ""}>Critical</option>
              <option value="warn"${r.severity === "warn" ? " selected" : ""}>Warning</option>
              <option value="info"${r.severity === "info" ? " selected" : ""}>Info</option>
            </select>
          </div>
          <div class="bea-field is-full">
            <label>Cars</label>
            <div class="bea-chips">
              <button type="button" class="bea-chip bon-own${allCars ? " is-on" : ""}" data-bea-car="">All cars</button>
              ${cars.map((c) => `<button type="button" class="bea-chip bon-own${selectedCars.has(c.toLowerCase()) ? " is-on" : ""}" data-bea-car="${esc(c)}">${esc(c)}</button>`).join("")}
            </div>
          </div>
          <div class="bea-field is-full">
            <label>Conditions (${r.matchMode === "any" ? "match ANY" : "match ALL"})</label>
            <div class="bea-cond-list">
              ${(r.conditions || []).map((c, idx) => {
                const hideVal = c.operator === "empty" || c.operator === "not_empty";
                return `<div class="bea-cond-row" data-cond-i="${idx}">
                  <select class="bea-select bea-c-col">${columnOptions(c.column || "")}</select>
                  <select class="bea-select bea-c-op">${OPS.map(([id, lbl]) => `<option value="${id}"${id === (c.operator || "equals") ? " selected" : ""}>${lbl}</option>`).join("")}</select>
                  <input class="bea-input bea-c-val" value="${esc((c.values || []).join(", "))}" placeholder="${hideVal ? "No value needed" : "Value(s)"}"${hideVal ? " disabled" : ""} />
                  <button type="button" class="bea-btn bon-own" data-bea-rm-cond="${idx}" title="Remove row">✕</button>
                </div>`;
              }).join("")}
            </div>
            <div style="display:flex;gap:8px;margin-top:6px;flex-wrap:wrap">
              <button type="button" class="bea-btn bon-own" id="bea-add-cond">+ Add row</button>
              <select id="bea-c-mode" class="bea-select" style="width:auto">
                <option value="all"${r.matchMode !== "any" ? " selected" : ""}>Match ALL rows</option>
                <option value="any"${r.matchMode === "any" ? " selected" : ""}>Match ANY row</option>
              </select>
              <button type="button" class="bea-btn bon-own bea-btn-ok" id="bea-test-btn">Test now</button>
            </div>
          </div>
        </div>
        ${lastTest ? `<div class="bea-test-box is-pass">
          <b>${testCount} matching row${testCount === 1 ? "" : "s"}</b> on ${esc(lastTest.fileName || (pack.file && pack.file.fileName) || "Back Order")}
          ${renderByEmployee()}
        </div>` : ""}
      `;
    }

    function renderFooter() {
      if (mode === "builtin") {
        return `
          <div id="bea-status" class="bea-status${statusKind ? " is-" + statusKind : ""}">${esc(statusMsg || (builtinsDirty ? "Unsaved changes to code checks." : "Code checks match saved configuration."))}</div>
          <div style="display:flex;gap:8px">
            <button type="button" class="bea-btn bon-own" id="bea-reset-one">Reset check</button>
            <button type="button" class="bea-btn bon-own bea-btn-primary" id="bea-save-builtins"${busy ? " disabled" : ""}>Save changes</button>
          </div>
        `;
      }
      const canPush = !!lastTest && !busy;
      const pushLabel = confirmPush
        ? `Click again to confirm push (${Number(lastTest && lastTest.orderCount) || 0} rows)`
        : "Push to BO Errors dashboard";
      return `
        <div id="bea-status" class="bea-status${statusKind ? " is-" + statusKind : ""}">${esc(statusMsg || (lastTest ? "Tested. Click Push twice to confirm." : "Run Test now before pushing."))}</div>
        <div style="display:flex;gap:8px">
          <button type="button" class="bea-btn bon-own ${confirmPush ? "bea-btn-warn" : "bea-btn-primary"}" id="bea-push-custom"${canPush ? "" : " disabled"}>${esc(pushLabel)}</button>
        </div>
      `;
    }

    function render() {
      const file = pack.file || {};
      const rule = mode === "builtin" ? selectedBuiltin() : null;
      host.innerHTML = `<div id="bea">
        <div class="bea-top">
          <div class="bea-top-left">
            <h2 class="bea-title">BO Errors checks</h2>
            <span class="bea-pill">File: <b>${esc(file.fileName || "Back Order")}</b></span>
            <span class="bea-pill">Rows: <b>${Number(file.rowCount || 0)}</b></span>
            <span class="bea-pill">Cars: <b>${(file.products || []).length}</b></span>
          </div>
          <div class="bea-top-right">
            <button type="button" class="bea-btn bon-own bea-btn-primary" id="bea-new-btn">+ New</button>
            <button type="button" class="bea-btn bon-own" id="bea-reload-btn">Reload</button>
          </div>
        </div>
        <div class="bea-grid">
          <section class="bea-pane">
            <div class="bea-pane-head">
              <input type="search" id="bea-search" class="bea-search" value="${esc(query)}" placeholder="Search checks & conditions…" />
            </div>
            <div class="bea-list-scroll" id="bea-list">${renderList()}</div>
          </section>
          <section class="bea-pane">
            <div class="bea-editor-scroll" id="bea-editor">
              ${mode === "builtin" ? renderBuiltinEditor(rule) : renderCustomEditor()}
            </div>
            <div class="bea-editor-foot">${renderFooter()}</div>
          </section>
        </div>
      </div>`;
      bind();
      fitHeight();
    }

    function fitHeight() {
      const el = host.querySelector("#bea");
      if (!el || global.innerWidth <= 960) return;
      const top = el.getBoundingClientRect().top;
      const avail = Math.max(280, Math.floor(global.innerHeight - top - 14));
      el.style.height = `${avail}px`;
      el.style.maxHeight = `${avail}px`;
    }

    function readBuiltinFormIntoDraft() {
      const r = selectedBuiltin();
      if (!r) return;
      const activeEl = host.querySelector("#bea-b-active");
      const sevEl = host.querySelector("#bea-b-sev");
      const prodEl = host.querySelector("#bea-b-products");
      const valEl = host.querySelector("#bea-b-values");
      const sfxEl = host.querySelector("#bea-b-suffixes");
      const exSfxEl = host.querySelector("#bea-b-exsuffixes");
      const exAEl = host.querySelector("#bea-b-excepta");
      const corrEl = host.querySelector("#bea-b-corrections");
      if (activeEl) r.active = !!activeEl.checked;
      if (sevEl) r.severity = sevEl.value;
      if (prodEl) r.products = splitCsv(prodEl.value);
      if (valEl) r.values = splitCsv(valEl.value);
      if (sfxEl) r.suffixes = splitCsv(sfxEl.value);
      if (exSfxEl) r.excludeSuffixes = splitCsv(exSfxEl.value);
      if (exAEl) r.exceptColA = splitCsv(exAEl.value);
      if (corrEl) r.corrections = parseCorrections(corrEl.value);
      builtinsDirty = true;
    }

    function readCustomForm() {
      const nameEl = host.querySelector("#bea-c-name");
      const sevEl = host.querySelector("#bea-c-sev");
      const modeEl = host.querySelector("#bea-c-mode");
      if (nameEl) customEditing.name = nameEl.value.trim();
      if (sevEl) customEditing.severity = sevEl.value;
      if (modeEl) customEditing.matchMode = modeEl.value === "any" ? "any" : "all";
      const rows = [...host.querySelectorAll(".bea-cond-row")].map((row) => ({
        column: row.querySelector(".bea-c-col").value,
        operator: row.querySelector(".bea-c-op").value,
        values: splitCsv(row.querySelector(".bea-c-val").value),
      }));
      customEditing.conditions = rows.length ? rows : [{ column: "", operator: "equals", values: [] }];
    }

    function clearTest() {
      lastTest = null;
      confirmPush = false;
    }

    async function saveBuiltins() {
      if (busy) return;
      readBuiltinFormIntoDraft();
      busy = true;
      setStatus("Saving code checks…", "");
      try {
        const B = Builtins();
        const S = Store();
        if (B && typeof B.live === "function") builtinsDraft = B.live(builtinsDraft);
        if (S && typeof S.saveBoeBuiltinsToServer === "function") {
          await S.saveBoeBuiltinsToServer(builtinsDraft);
        } else if (S && typeof S.writeBoeBuiltins === "function") {
          S.writeBoeBuiltins(builtinsDraft);
        }
        if (S && typeof S.notifyBoeBuiltins === "function") S.notifyBoeBuiltins();
        builtinsDirty = false;
        setStatus("Saved. BO Errors dashboard now uses these checks.", "ok");
      } catch (err) {
        setStatus(err.message || "Could not save code checks", "err");
      }
      busy = false;
      render();
    }

    async function testCustom() {
      if (busy) return;
      readCustomForm();
      const validConds = (customEditing.conditions || []).filter((c) => c.column);
      if (!validConds.length) {
        setStatus("Choose at least one BO column before testing.", "err");
        return;
      }
      busy = true;
      confirmPush = false;
      setStatus("Testing condition against Back Order file…", "");
      try {
        const rule = Object.assign({}, customEditing, {
          name: customEditing.name || `${validConds[0].column} ${validConds[0].operator}`,
          conditions: validConds,
        });
        const res = await apiJson("/api/report-sheet/bo-error-rules/test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rule }),
        });
        lastTest = res;
        setStatus(`Test passed: ${Number(res.orderCount || 0)} matching rows.`, "ok");
      } catch (err) {
        lastTest = null;
        setStatus(err.message || "Test failed", "err");
      }
      busy = false;
      render();
    }

    async function pushCustom() {
      if (!lastTest || busy) return;
      if (!confirmPush) {
        confirmPush = true;
        render();
        return;
      }
      readCustomForm();
      const validConds = (customEditing.conditions || []).filter((c) => c.column);
      if (!validConds.length) {
        setStatus("Choose at least one BO column.", "err");
        return;
      }
      busy = true;
      setStatus("Pushing condition to BO Errors dashboard…", "");
      try {
        const fresh = await apiJson("/api/report-sheet/bo-error-rules", { cache: "no-store" });
        const existing = Array.isArray(fresh.rules) ? fresh.rules : [];
        const rule = Object.assign({}, customEditing, {
          id: customEditing.id || `c${Date.now().toString(36)}`,
          name: customEditing.name || `${validConds[0].column} ${validConds[0].operator}`,
          conditions: validConds,
          active: true,
        });
        const next = existing.filter((x) => x.id !== rule.id).concat(rule);
        const S = Store();
        const saved = await S.saveBoErrorRulesToServer(next);
        pack.rules = Array.isArray(saved.rules) ? saved.rules : next;
        selectedId = rule.id;
        customEditing = cloneCustom(pack.rules.find((x) => x.id === rule.id) || rule);
        lastTest = null;
        confirmPush = false;
        setStatus(`Pushed "${rule.name}" to BO Errors dashboard.`, "ok");
      } catch (err) {
        setStatus(err.message || "Push failed", "err");
      }
      busy = false;
      render();
    }

    async function deleteCustom() {
      if (!customEditing.id || busy) return;
      if (!confirmDelete) {
        confirmDelete = true;
        render();
        return;
      }
      busy = true;
      try {
        const fresh = await apiJson("/api/report-sheet/bo-error-rules", { cache: "no-store" });
        const next = (Array.isArray(fresh.rules) ? fresh.rules : []).filter((x) => x.id !== customEditing.id);
        const saved = await Store().saveBoErrorRulesToServer(next);
        pack.rules = Array.isArray(saved.rules) ? saved.rules : next;
        confirmDelete = false;
        mode = "builtin";
        selectedId = builtinsDraft[0] ? builtinsDraft[0].id : "";
        setStatus("Condition removed.", "ok");
      } catch (err) {
        setStatus(err.message || "Remove failed", "err");
      }
      busy = false;
      render();
    }

    function bind() {
      const search = host.querySelector("#bea-search");
      if (search) {
        search.addEventListener("input", () => {
          query = search.value;
          const list = host.querySelector("#bea-list");
          if (list) { list.innerHTML = renderList(); bindList(); }
        });
      }
      const newBtn = host.querySelector("#bea-new-btn");
      if (newBtn) newBtn.addEventListener("click", () => {
        if (mode === "builtin") readBuiltinFormIntoDraft();
        mode = "custom";
        selectedId = "";
        customEditing = blankCustom();
        clearTest();
        confirmDelete = false;
        statusMsg = "";
        render();
      });
      const reloadBtn = host.querySelector("#bea-reload-btn");
      if (reloadBtn) reloadBtn.addEventListener("click", () => load());

      bindList();

      if (mode === "builtin") {
        host.querySelectorAll("#bea-editor input, #bea-editor select, #bea-editor textarea").forEach((el) => {
          el.addEventListener("change", () => {
            readBuiltinFormIntoDraft();
            const list = host.querySelector("#bea-list");
            if (list) { list.innerHTML = renderList(); bindList(); }
            setStatus("Unsaved changes to code checks.", "");
          });
        });
        const saveBtn = host.querySelector("#bea-save-builtins");
        if (saveBtn) saveBtn.addEventListener("click", saveBuiltins);
        const resetOne = host.querySelector("#bea-reset-one");
        if (resetOne) resetOne.addEventListener("click", () => {
          const B = Builtins();
          const def = B && typeof B.defaults === "function" ? B.defaults().find((d) => d.id === selectedId) : null;
          if (!def) return;
          builtinsDraft = builtinsDraft.map((r) => (r.id === selectedId ? def : r));
          builtinsDirty = true;
          setStatus("Reset check to default. Click Save changes to apply.", "");
          render();
        });
      } else {
        host.querySelectorAll("[data-bea-car]").forEach((btn) => {
          btn.addEventListener("click", () => {
            readCustomForm();
            const car = btn.getAttribute("data-bea-car");
            if (!car) customEditing.products = [];
            else {
              const exists = customEditing.products.some((p) => p.toLowerCase() === car.toLowerCase());
              customEditing.products = exists
                ? customEditing.products.filter((p) => p.toLowerCase() !== car.toLowerCase())
                : customEditing.products.concat(car);
            }
            clearTest();
            render();
          });
        });
        const addCond = host.querySelector("#bea-add-cond");
        if (addCond) addCond.addEventListener("click", () => {
          readCustomForm();
          customEditing.conditions.push({ column: "", operator: "equals", values: [] });
          clearTest();
          render();
        });
        host.querySelectorAll("[data-bea-rm-cond]").forEach((btn) => {
          btn.addEventListener("click", () => {
            readCustomForm();
            const idx = Number(btn.getAttribute("data-bea-rm-cond"));
            customEditing.conditions.splice(idx, 1);
            if (!customEditing.conditions.length) customEditing.conditions.push({ column: "", operator: "equals", values: [] });
            clearTest();
            render();
          });
        });
        host.querySelectorAll("#bea-editor input, #bea-editor select").forEach((el) => {
          el.addEventListener("change", () => {
            readCustomForm();
            clearTest();
            if (el.classList.contains("bea-c-op")) render();
            else {
              const pushBtn = host.querySelector("#bea-push-custom");
              if (pushBtn) { pushBtn.disabled = true; pushBtn.textContent = "Push to BO Errors dashboard"; }
            }
          });
        });
        host.querySelectorAll("details[data-bea-emp]").forEach((d) => {
          d.addEventListener("toggle", () => {
            const k = d.getAttribute("data-bea-emp");
            if (d.open) openEmps.add(k); else openEmps.delete(k);
          });
        });
        const testBtn = host.querySelector("#bea-test-btn");
        if (testBtn) testBtn.addEventListener("click", testCustom);
        const pushBtn = host.querySelector("#bea-push-custom");
        if (pushBtn) pushBtn.addEventListener("click", pushCustom);
        const delBtn = host.querySelector("#bea-del-custom");
        if (delBtn) delBtn.addEventListener("click", deleteCustom);
      }
    }

    function bindList() {
      host.querySelectorAll("[data-bea-pick]").forEach((row) => {
        row.addEventListener("click", () => {
          if (mode === "builtin") readBuiltinFormIntoDraft();
          const kind = row.getAttribute("data-bea-pick");
          const id = row.getAttribute("data-id");
          mode = kind;
          selectedId = id;
          clearTest();
          confirmDelete = false;
          statusMsg = "";
          if (kind === "custom") {
            const found = (pack.rules || []).find((r) => r.id === id);
            customEditing = found ? cloneCustom(found) : blankCustom();
          }
          render();
        });
      });
      host.querySelectorAll("[data-bea-toggle]").forEach((box) => {
        box.addEventListener("change", () => {
          const id = box.getAttribute("data-bea-toggle");
          const target = builtinsDraft.find((r) => r.id === id);
          if (target) {
            target.active = !!box.checked;
            builtinsDirty = true;
            render();
          }
        });
      });
    }

    host._beaRefresh = () => { fitHeight(); load(); };
    global.addEventListener("resize", fitHeight);
    load();
  }

  global.BoeErrorAdmin = { mount };
})(typeof window !== "undefined" ? window : globalThis);
