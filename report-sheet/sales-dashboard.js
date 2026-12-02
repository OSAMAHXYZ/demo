/**
 * SalesDashboard · self-contained Sales Dashboard + Summary in one class.
 *
 * No dependencies (plain DOM + inline SVG + injected CSS, scoped under `.sdc`).
 * Works in the browser (window.SalesDashboard) and in Node (require) for the calculations.
 *
 * Business rules are the same ones the Sales Report uses:
 *   Sales Raw  Col A = salesman, Col P = proforma date, Col V = invoice / delivery date
 *   Delivered  = delivery date falls in the range
 *   Proforma   = proforma date falls in the range and the delivery date is blank (open proforma)
 *   Cancelled  = row flagged cancelled whose cancel (or proforma) date falls in the range
 *   Cancel %   = Cancelled / (Delivered + Cancelled)
 *   Prof+Del % = (Delivered + Proforma) / Target
 *   Target     = monthly target per employee (today = monthly target / working days)
 *
 * Usage
 *   const dash = new SalesDashboard(document.getElementById("host"), { workingDays: 22 });
 *   dash.setData({
 *     rows: SalesDashboard.fromGrid(salesRawGrid),        // or your own record objects, see below
 *     targets: { "Ahmed Al Fitni": 30, "Ghina Alameer": 25 },
 *   });
 *   dash.render();
 *
 * A record is:
 *   { salesman, proformaDate, deliveryDate, cancelled, cancelDate, salesType, product, showroom }
 * Dates may be YYYY-MM-DD strings, Date objects, Excel serial numbers or d/m/yyyy text.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SalesDashboard = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SALES_TYPES = ["Cash", "Bank", "ALJUF", "Employee", "Fleet", "Other"];
  const TYPE_COLORS = { Cash: "#3b82f6", Bank: "#10b981", ALJUF: "#8b5cf6", Employee: "#f59e0b", Fleet: "#64748b", Other: "#94a3b8" };
  const PRESETS = [
    { id: "today", label: "Today" },
    { id: "mtd", label: "MTD" },
    { id: "last_month", label: "Last month" },
    { id: "all", label: "All" },
    { id: "custom", label: "Custom" },
  ];

  // ---------- small helpers ----------
  const str = (v) => (v == null ? "" : String(v).trim());
  const pad = (n) => String(n).padStart(2, "0");
  const esc = (v) => str(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "—");
  const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);
  const pctText = (v) => (v == null ? "—" : `${v}%`);

  function ymd(y, m, d) {
    if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return "";
    return `${y}-${pad(m)}-${pad(d)}`;
  }

  /** Any cell → YYYY-MM-DD, or "" when blank / not a date. */
  function toIso(v) {
    if (v == null || v === "") return "";
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? "" : ymd(v.getFullYear(), v.getMonth() + 1, v.getDate());
    if (typeof v === "number") {
      if (!Number.isFinite(v) || v < 20000 || v > 80000) return "";
      const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
      return ymd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
    }
    const s = str(v);
    if (!s || s === "-" || s === "—") return "";
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return ymd(+m[1], +m[2], +m[3]);
    m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
    if (m) {
      let day = +m[1];
      let month = +m[2];
      if (month > 12 && day <= 12) { const t = day; day = month; month = t; }
      return ymd(+m[3], month, day);
    }
    const t = Date.parse(s);
    if (!Number.isNaN(t)) { const d = new Date(t); return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate()); }
    return "";
  }

  function daysIn(y, m) { return new Date(y, m, 0).getDate(); }

  /** Same day in another month (clamped to the month length). */
  function shiftMonth(iso, delta) {
    const [y, m, d] = iso.split("-").map(Number);
    const idx = y * 12 + (m - 1) + delta;
    const ny = Math.floor(idx / 12);
    const nm = (idx % 12) + 1;
    return ymd(ny, nm, Math.min(d, daysIn(ny, nm)));
  }

  function colIndex(letter) {
    let n = 0;
    String(letter).toUpperCase().split("").forEach((ch) => { n = n * 26 + (ch.charCodeAt(0) - 64); });
    return n - 1;
  }

  function salesTypeOf(raw, paid) {
    const s = str(raw).toLowerCase();
    if (!s) return paid ? "Cash" : "Other";
    if (/fleet|أسطول/.test(s)) return "Fleet";
    if (/employee|emp|موظف|staff/.test(s)) return "Employee";
    if (/aljuf|alj\s*uf|ufinance|u-?finance/.test(s)) return "ALJUF";
    if (/bank|بنك|finance|تمويل/.test(s)) return "Bank";
    if (/cash|نقد/.test(s)) return "Cash";
    return "Other";
  }

  // ---------- period ----------
  /** preset: today | mtd | last_month | all | custom (+ from/to). `today` is a YYYY-MM-DD string. */
  function resolveRange(preset, today, custom) {
    const [y, m] = today.split("-").map(Number);
    if (preset === "today") return { preset, from: today, to: today, label: today, monthly: false };
    if (preset === "mtd") return { preset, from: ymd(y, m, 1), to: today, label: "Month to date", monthly: true };
    if (preset === "last_month") {
      const first = shiftMonth(ymd(y, m, 1), -1);
      const [py, pm] = first.split("-").map(Number);
      return { preset, from: first, to: ymd(py, pm, daysIn(py, pm)), label: "Last month", monthly: true };
    }
    if (preset === "custom" && custom && custom.from && custom.to) {
      const from = custom.from <= custom.to ? custom.from : custom.to;
      const to = custom.from <= custom.to ? custom.to : custom.from;
      return { preset, from, to, label: `${from} → ${to}`, monthly: from.slice(0, 7) === to.slice(0, 7) };
    }
    return { preset: "all", from: "", to: "", label: "All dates", monthly: false };
  }

  const inRange = (iso, r) => !!iso && (!r.from || iso >= r.from) && (!r.to || iso <= r.to);

  /** Same range, one month earlier (for the trend arrows in the Summary). */
  function previousRange(r) {
    if (!r.from || !r.to) return null;
    return { preset: "prev", from: shiftMonth(r.from, -1), to: shiftMonth(r.to, -1), label: "Previous month", monthly: r.monthly };
  }

  // ---------- calculations (pure, testable) ----------
  function normalizeTargets(targets) {
    const out = new Map();
    if (Array.isArray(targets)) {
      targets.forEach((t) => { if (t && str(t.name)) out.set(str(t.name), Math.max(0, Number(t.vacation ? 0 : t.target) || 0)); });
    } else if (targets && typeof targets === "object") {
      Object.keys(targets).forEach((k) => out.set(str(k), Math.max(0, Number(targets[k]) || 0)));
    }
    return out;
  }

  function classify(row, range) {
    const delivered = inRange(row.deliveryDate, range);
    const proforma = !delivered && !row.deliveryDate && !row.cancelled && inRange(row.proformaDate, range);
    const cancelled = !!row.cancelled && inRange(row.cancelDate || row.proformaDate, range);
    return { delivered, proforma, cancelled };
  }

  function compute(rows, targets, range, opts) {
    const o = opts || {};
    const targetMap = normalizeTargets(targets);
    const workingDays = Math.max(1, Number(o.workingDays) || 22);
    const filter = o.filter || {};
    const byEmp = new Map();
    const ensure = (name) => {
      if (!byEmp.has(name)) byEmp.set(name, { name, delivered: 0, proforma: 0, cancelled: 0, target: 0 });
      return byEmp.get(name);
    };
    targetMap.forEach((t, name) => { ensure(name).target = t; });

    const types = Object.fromEntries(SALES_TYPES.map((t) => [t, 0]));
    const byShowroom = new Map();
    const byModel = new Map();
    const bump = (map, key, field) => {
      const k = key || "—";
      if (!map.has(k)) map.set(k, { name: k, delivered: 0, proforma: 0, cancelled: 0 });
      map.get(k)[field] += 1;
    };

    (rows || []).forEach((row) => {
      if (filter.employee && row.salesman !== filter.employee) return;
      if (filter.showroom && (row.showroom || "—") !== filter.showroom) return;
      const c = classify(row, range);
      if (!c.delivered && !c.proforma && !c.cancelled) return;
      const emp = ensure(row.salesman || "Not assigned");
      if (c.delivered) {
        emp.delivered += 1;
        types[salesTypeOf(row.salesType, true)] += 1;
        bump(byShowroom, row.showroom, "delivered");
        bump(byModel, row.product, "delivered");
      }
      if (c.proforma) { emp.proforma += 1; bump(byShowroom, row.showroom, "proforma"); bump(byModel, row.product, "proforma"); }
      if (c.cancelled) { emp.cancelled += 1; bump(byShowroom, row.showroom, "cancelled"); bump(byModel, row.product, "cancelled"); }
    });

    const scale = range.preset === "today" ? 1 / workingDays : range.monthly ? 1 : null;
    const employees = [...byEmp.values()].map((e) => {
      const target = scale == null ? null : Math.round(e.target * scale * 10) / 10;
      return {
        ...e,
        target,
        deliveryPct: target ? pct(e.delivered, target) : null,
        profDelPct: target ? pct(e.delivered + e.proforma, target) : null,
        cancelPct: pct(e.cancelled, e.delivered + e.cancelled),
      };
    }).filter((e) => e.delivered || e.proforma || e.cancelled || e.target)
      .sort((a, b) => (b.delivered + b.proforma) - (a.delivered + a.proforma) || a.name.localeCompare(b.name));

    const sum = (key) => employees.reduce((s, e) => s + (Number(e[key]) || 0), 0);
    const delivered = sum("delivered");
    const proforma = sum("proforma");
    const cancelled = sum("cancelled");
    const target = scale == null ? null : Math.round(sum("target"));
    return {
      range,
      totals: {
        target,
        delivered,
        proforma,
        cancelled,
        remaining: target == null ? null : Math.max(0, target - delivered - proforma),
        deliveryPct: target ? pct(delivered, target) : null,
        profDelPct: target ? pct(delivered + proforma, target) : null,
        cancelPct: pct(cancelled, delivered + cancelled),
      },
      employees,
      types,
      showrooms: [...byShowroom.values()].sort((a, b) => (b.delivered + b.proforma) - (a.delivered + a.proforma)),
      models: [...byModel.values()].sort((a, b) => (b.delivered + b.proforma) - (a.delivered + a.proforma)),
    };
  }

  /** Build records from a Sales Raw grid (array of rows). Col A / P / V are fixed; the rest are found by header. */
  function fromGrid(grid, columns) {
    const rows = Array.isArray(grid) ? grid : [];
    const cols = { salesman: "A", proforma: "P", delivery: "V", ...(columns || {}) };
    let headerAt = -1;
    for (let i = 0; i < Math.min(rows.length, 40); i += 1) {
      const text = (rows[i] || []).map((c) => str(c).toLowerCase()).join("|");
      if (/salesman|sales man|sales employee/.test(text) && /proforma|invoice|delivery/.test(text)) { headerAt = i; break; }
    }
    const header = headerAt >= 0 ? (rows[headerAt] || []).map((c) => str(c).toLowerCase()) : [];
    const find = (letter, re) => {
      if (letter) return colIndex(letter);
      return header.findIndex((h) => re.test(h));
    };
    const idx = {
      salesman: colIndex(cols.salesman),
      proforma: colIndex(cols.proforma),
      delivery: colIndex(cols.delivery),
      salesType: find(cols.salesType, /sales\s*type|payment\s*type|sale\s*type/),
      product: find(cols.product, /^product|model/),
      showroom: find(cols.showroom, /plant|showroom|branch/),
      status: find(cols.status, /status/),
      cancelDate: find(cols.cancelDate, /cancel.*date|date.*cancel/),
    };
    const get = (line, i) => (i >= 0 ? line[i] : "");
    const out = [];
    for (let i = headerAt + 1; i < rows.length; i += 1) {
      const line = rows[i] || [];
      const salesman = str(get(line, idx.salesman));
      if (!salesman && !toIso(get(line, idx.proforma)) && !toIso(get(line, idx.delivery))) continue;
      out.push({
        salesman,
        proformaDate: toIso(get(line, idx.proforma)),
        deliveryDate: toIso(get(line, idx.delivery)),
        cancelled: /cancel|الغاء|إلغاء/i.test(str(get(line, idx.status))),
        cancelDate: toIso(get(line, idx.cancelDate)),
        salesType: str(get(line, idx.salesType)),
        product: str(get(line, idx.product)),
        showroom: str(get(line, idx.showroom)),
      });
    }
    return out;
  }

  // ---------- styles ----------
  const CSS = `
.sdc{--bg:#0f172a;--card:#16213a;--line:#26334f;--ink:#e6edf7;--mute:#8da0bd;--del:#34d399;--pro:#5aa9ff;--bad:#f87171;--warn:#fbbf24;font:14px/1.45 system-ui,Segoe UI,Arial,sans-serif;color:var(--ink);background:var(--bg);padding:16px;border-radius:14px}
.sdc *{box-sizing:border-box}
.sdc-head{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:14px}
.sdc-title{margin:0;font-size:20px}.sdc-sub{color:var(--mute);font-size:12px}
.sdc-tools{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sdc button,.sdc select,.sdc input{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px}
.sdc button{cursor:pointer}.sdc button.on{background:#e11d2e;border-color:#e11d2e;color:#fff}
.sdc-tabs{display:flex;gap:6px;margin-bottom:14px}
.sdc-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px}
.sdc-kpi,.sdc-card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px}
.sdc-kpi span{display:block;color:var(--mute);font-size:12px}.sdc-kpi strong{font-size:24px}
.sdc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:14px}
.sdc-card h3{margin:0 0 10px;font-size:14px}
.sdc-bar{height:12px;background:#0b1325;border-radius:99px;overflow:hidden;display:flex}
.sdc-bar i{display:block;height:100%}
.sdc-meta{display:flex;justify-content:space-between;gap:8px;color:var(--mute);font-size:12px;margin-top:8px;flex-wrap:wrap}
.sdc-meta b{color:var(--ink)}
.sdc-legend{display:grid;gap:4px;margin-top:10px;font-size:13px}
.sdc-legend div{display:flex;align-items:center;gap:8px}.sdc-legend em{width:10px;height:10px;border-radius:3px;display:inline-block}.sdc-legend span{margin-left:auto;color:var(--mute)}
.sdc-ring{display:flex;align-items:center;gap:14px}
.sdc table{width:100%;border-collapse:collapse}
.sdc th,.sdc td{padding:7px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
.sdc th:first-child,.sdc td:first-child{text-align:left}
.sdc th{color:var(--mute);font-weight:600;font-size:12px;cursor:default}
.sdc tbody tr.pick{cursor:pointer}.sdc tbody tr.pick:hover,.sdc tbody tr.sel{background:#1c2b4a}
.sdc-wrap{overflow:auto;max-height:420px}
.sdc-up{color:var(--del)}.sdc-down{color:var(--bad)}.sdc-empty{color:var(--mute);padding:16px;text-align:center}
.sdc-mini{display:inline-block;width:70px;height:6px;background:#0b1325;border-radius:99px;overflow:hidden;vertical-align:middle;margin-left:6px}
.sdc-mini i{display:block;height:100%;background:var(--del)}
`;

  function injectStyles() {
    if (typeof document === "undefined" || document.getElementById("sdc-styles")) return;
    const el = document.createElement("style");
    el.id = "sdc-styles";
    el.textContent = CSS;
    document.head.appendChild(el);
  }

  // ---------- the class ----------
  class SalesDashboard {
    /**
     * @param {HTMLElement} host
     * @param {{ workingDays?: number, today?: string, title?: string, onChange?: Function }} [options]
     */
    constructor(host, options) {
      this.host = host || null;
      this.options = Object.assign({ workingDays: 22, title: "Sales Dashboard" }, options || {});
      this.rows = [];
      this.targets = {};
      this.view = { tab: "dashboard", preset: "mtd", from: "", to: "", employee: "", showroom: "" };
      this.updatedAt = 0;
      injectStyles();
      if (this.host) this.host.addEventListener("click", (e) => this._onClick(e));
      if (this.host) this.host.addEventListener("change", (e) => this._onChange(e));
    }

    static fromGrid(grid, columns) { return fromGrid(grid, columns); }
    static compute(rows, targets, range, opts) { return compute(rows, targets, range, opts); }
    static resolveRange(preset, today, custom) { return resolveRange(preset, today, custom); }

    setData({ rows, targets } = {}) {
      if (Array.isArray(rows)) {
        this.rows = rows.map((r) => ({
          salesman: str(r.salesman),
          proformaDate: toIso(r.proformaDate),
          deliveryDate: toIso(r.deliveryDate),
          cancelled: !!r.cancelled,
          cancelDate: toIso(r.cancelDate),
          salesType: str(r.salesType),
          product: str(r.product),
          showroom: str(r.showroom),
        }));
      }
      if (targets != null) this.targets = targets;
      this.updatedAt = Date.now();
      return this;
    }

    today() { return toIso(this.options.today) || toIso(new Date()); }

    range() {
      return resolveRange(this.view.preset, this.today(), { from: this.view.from, to: this.view.to });
    }

    /** Dashboard numbers for the current range and filters. */
    stats() {
      return compute(this.rows, this.targets, this.range(), {
        workingDays: this.options.workingDays,
        filter: { employee: this.view.employee, showroom: this.view.showroom },
      });
    }

    /** Summary numbers: current range vs the same range one month earlier. */
    summary() {
      const range = this.range();
      const prevRange = previousRange(range);
      const cur = compute(this.rows, this.targets, range, { workingDays: this.options.workingDays });
      const prev = prevRange ? compute(this.rows, this.targets, prevRange, { workingDays: this.options.workingDays }) : null;
      const trend = (a, b) => (b ? Math.round(((a - b) / b) * 1000) / 10 : null);
      return {
        current: cur,
        previous: prev,
        trend: prev ? {
          delivered: trend(cur.totals.delivered, prev.totals.delivered),
          proforma: trend(cur.totals.proforma, prev.totals.proforma),
        } : null,
      };
    }

    /** Download the current employee table as CSV (browser only). */
    exportCsv() {
      const s = this.stats();
      const head = ["Employee", "Target", "Delivered", "Proforma", "Cancelled", "Delivery %", "Prof+Del %", "Cancel %"];
      const lines = [head].concat(s.employees.map((e) => [e.name, e.target ?? "", e.delivered, e.proforma, e.cancelled, e.deliveryPct ?? "", e.profDelPct ?? "", e.cancelPct ?? ""]));
      const csv = lines.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
      if (typeof document === "undefined") return csv;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv;charset=utf-8" }));
      a.download = `sales-dashboard-${this.today()}.csv`;
      a.click();
      URL.revokeObjectURL(a.href);
      return csv;
    }

    // ----- rendering -----
    render() {
      if (!this.host) return this;
      const v = this.view;
      const range = this.range();
      const body = v.tab === "summary" ? this._summaryHtml() : this._dashboardHtml();
      const keepFocus = this.host.contains(document.activeElement) ? document.activeElement.getAttribute("data-sdc") : "";
      this.host.innerHTML = `<div class="sdc">
        <div class="sdc-head">
          <div><h2 class="sdc-title">${esc(this.options.title)}</h2>
            <div class="sdc-sub">${esc(range.label)}${this.updatedAt ? ` · updated ${new Date(this.updatedAt).toLocaleTimeString()}` : ""}</div></div>
          <div class="sdc-tools">
            ${PRESETS.map((p) => `<button type="button" data-sdc-preset="${p.id}" class="${v.preset === p.id ? "on" : ""}">${p.label}</button>`).join("")}
            ${v.preset === "custom" ? `<input type="date" data-sdc="from" value="${esc(v.from)}"><input type="date" data-sdc="to" value="${esc(v.to)}">` : ""}
            <button type="button" data-sdc-act="csv">Export</button>
          </div>
        </div>
        <div class="sdc-tabs">
          <button type="button" data-sdc-tab="dashboard" class="${v.tab === "dashboard" ? "on" : ""}">Dashboard</button>
          <button type="button" data-sdc-tab="summary" class="${v.tab === "summary" ? "on" : ""}">Summary</button>
          ${v.employee || v.showroom ? `<button type="button" data-sdc-act="clear">Clear filter${v.employee ? ` · ${esc(v.employee)}` : ""}</button>` : ""}
        </div>
        ${body}
      </div>`;
      if (keepFocus) { const el = this.host.querySelector(`[data-sdc="${keepFocus}"]`); if (el) el.focus(); }
      return this;
    }

    _dashboardHtml() {
      const s = this.stats();
      const t = s.totals;
      const done = t.delivered + t.proforma;
      const base = t.target || done || 1;
      const typeTotal = Object.values(s.types).reduce((a, b) => a + b, 0);
      const cancelPct = t.cancelPct;
      const ringCirc = 2 * Math.PI * 38;
      const ringDash = cancelPct == null ? 0 : Math.min(100, cancelPct) / 100 * ringCirc;
      return `
      <div class="sdc-kpis">
        <div class="sdc-kpi"><span>Target</span><strong>${t.target == null ? "—" : fmt(t.target)}</strong></div>
        <div class="sdc-kpi"><span>Delivered</span><strong style="color:var(--del)">${fmt(t.delivered)}</strong></div>
        <div class="sdc-kpi"><span>Proforma (open)</span><strong style="color:var(--pro)">${fmt(t.proforma)}</strong></div>
        <div class="sdc-kpi"><span>Delivery %</span><strong>${pctText(t.deliveryPct)}</strong></div>
        <div class="sdc-kpi"><span>Prof + Del %</span><strong>${pctText(t.profDelPct)}</strong></div>
        <div class="sdc-kpi"><span>Cancelled</span><strong style="color:var(--bad)">${fmt(t.cancelled)}</strong></div>
      </div>
      <div class="sdc-grid">
        <div class="sdc-card"><h3>Performance · Delivery &amp; Proforma vs Target</h3>
          <div class="sdc-bar"><i style="width:${Math.min(100, (t.delivered / base) * 100)}%;background:var(--del)"></i><i style="width:${Math.min(100 - Math.min(100, (t.delivered / base) * 100), (t.proforma / base) * 100)}%;background:var(--pro)"></i></div>
          <div class="sdc-meta"><span>Target <b>${t.target == null ? "—" : fmt(t.target)}</b></span><span>Achieved <b>${fmt(done)}</b></span><span>Remaining <b>${t.remaining == null ? "—" : fmt(t.remaining)}</b></span></div>
        </div>
        <div class="sdc-card"><h3>Cancellation</h3>
          <div class="sdc-ring">
            <svg width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="Cancellation rate ${pctText(cancelPct)}">
              <circle cx="48" cy="48" r="38" fill="none" stroke="#0b1325" stroke-width="12"/>
              <circle cx="48" cy="48" r="38" fill="none" stroke="${cancelPct != null && cancelPct > 30 ? "var(--bad)" : "var(--del)"}" stroke-width="12" stroke-dasharray="${ringDash} ${ringCirc}" transform="rotate(-90 48 48)" stroke-linecap="round"/>
              <text x="48" y="53" text-anchor="middle" fill="#e6edf7" font-size="16" font-weight="700">${pctText(cancelPct)}</text>
            </svg>
            <div class="sdc-legend"><div><em style="background:var(--bad)"></em>Cancelled<span>${fmt(t.cancelled)}</span></div><div><em style="background:var(--del)"></em>Delivered<span>${fmt(t.delivered)}</span></div></div>
          </div>
          <div class="sdc-meta">${cancelPct != null && cancelPct > 30 ? "Over 30% — act on cancellations." : "Within the 30% limit."}</div>
        </div>
        <div class="sdc-card"><h3>Sales Type · Delivered cars</h3>
          ${typeTotal ? `<div class="sdc-bar">${SALES_TYPES.filter((k) => s.types[k]).map((k) => `<i title="${k}" style="flex-grow:${s.types[k]};background:${TYPE_COLORS[k]}"></i>`).join("")}</div>
          <div class="sdc-legend">${SALES_TYPES.map((k) => `<div><em style="background:${TYPE_COLORS[k]}"></em>${k}<span>${fmt(s.types[k])} · ${Math.round((s.types[k] / typeTotal) * 100)}%</span></div>`).join("")}</div>`
        : `<div class="sdc-empty">No delivered cars in this period.</div>`}
        </div>
      </div>
      <div class="sdc-card"><h3>Employee schedule &amp; targets <span class="sdc-sub">· click a row to filter</span></h3>
        ${s.employees.length ? `<div class="sdc-wrap"><table><thead><tr><th>Employee</th><th>Target</th><th>Delivered</th><th>Proforma</th><th>Cancelled</th><th>Delivery %</th><th>Prof+Del %</th><th>Cancel %</th></tr></thead><tbody>
        ${s.employees.map((e) => `<tr class="pick${this.view.employee === e.name ? " sel" : ""}" data-sdc-emp="${esc(e.name)}">
          <td>${esc(e.name)}</td><td>${e.target == null ? "—" : fmt(e.target)}</td><td>${fmt(e.delivered)}</td><td>${fmt(e.proforma)}</td><td>${fmt(e.cancelled)}</td>
          <td>${pctText(e.deliveryPct)}<span class="sdc-mini"><i style="width:${Math.min(100, e.deliveryPct || 0)}%"></i></span></td>
          <td>${pctText(e.profDelPct)}</td><td>${pctText(e.cancelPct)}</td></tr>`).join("")}
        </tbody></table></div>` : `<div class="sdc-empty">No data for this period.</div>`}
      </div>`;
    }

    _summaryHtml() {
      const { current, previous, trend } = this.summary();
      const t = current.totals;
      const arrow = (v) => (v == null ? "" : `<span class="${v >= 0 ? "sdc-up" : "sdc-down"}">${v >= 0 ? "▲" : "▼"} ${Math.abs(v)}%</span>`);
      const total = t.delivered + t.proforma;
      const table = (title, list) => `<div class="sdc-card"><h3>${title}</h3>${list.length ? `<div class="sdc-wrap"><table><thead><tr><th>${title.split(" ").pop()}</th><th>Delivered</th><th>Proforma</th><th>Total</th><th>Share</th></tr></thead><tbody>
        ${list.map((r) => { const sum = r.delivered + r.proforma; return `<tr><td>${esc(r.name)}</td><td>${fmt(r.delivered)}</td><td>${fmt(r.proforma)}</td><td>${fmt(sum)}</td><td>${total ? Math.round((sum / total) * 100) : 0}%<span class="sdc-mini"><i style="width:${total ? (sum / total) * 100 : 0}%"></i></span></td></tr>`; }).join("")}
        </tbody></table></div>` : `<div class="sdc-empty">No data.</div>`}</div>`;
      return `
      <div class="sdc-kpis">
        <div class="sdc-kpi"><span>Delivered</span><strong style="color:var(--del)">${fmt(t.delivered)}</strong>${trend ? arrow(trend.delivered) : ""}</div>
        <div class="sdc-kpi"><span>Pro-forma (open)</span><strong style="color:var(--pro)">${fmt(t.proforma)}</strong>${trend ? arrow(trend.proforma) : ""}</div>
        <div class="sdc-kpi"><span>Delivered + Pro-forma</span><strong>${fmt(total)}</strong></div>
        <div class="sdc-kpi"><span>Target</span><strong>${t.target == null ? "—" : fmt(t.target)}</strong></div>
        <div class="sdc-kpi"><span>Prof + Del %</span><strong>${pctText(t.profDelPct)}</strong></div>
        ${previous ? `<div class="sdc-kpi"><span>Previous period delivered</span><strong>${fmt(previous.totals.delivered)}</strong></div>` : ""}
      </div>
      <div class="sdc-card" style="margin-bottom:12px"><h3>Delivered vs Pro-forma</h3>
        <div class="sdc-bar"><i style="width:${total ? (t.delivered / total) * 100 : 0}%;background:var(--del)"></i><i style="width:${total ? (t.proforma / total) * 100 : 0}%;background:var(--pro)"></i></div>
        <div class="sdc-meta"><span><b style="color:var(--del)">●</b> Delivered ${fmt(t.delivered)}</span><span><b style="color:var(--pro)">●</b> Pro-forma ${fmt(t.proforma)}</span></div>
      </div>
      <div class="sdc-grid">${table("By Showroom", current.showrooms)}${table("By Model", current.models)}</div>`;
    }

    // ----- events -----
    _onClick(e) {
      const q = (sel) => e.target.closest(sel);
      const preset = q("[data-sdc-preset]");
      const tab = q("[data-sdc-tab]");
      const act = q("[data-sdc-act]");
      const emp = q("[data-sdc-emp]");
      if (preset) {
        this.view.preset = preset.getAttribute("data-sdc-preset");
        if (this.view.preset === "custom" && !this.view.from) { this.view.from = this.range().from || this.today().slice(0, 8) + "01"; this.view.to = this.today(); }
      } else if (tab) this.view.tab = tab.getAttribute("data-sdc-tab");
      else if (act) {
        const a = act.getAttribute("data-sdc-act");
        if (a === "csv") return this.exportCsv();
        if (a === "clear") { this.view.employee = ""; this.view.showroom = ""; }
      } else if (emp) {
        const name = emp.getAttribute("data-sdc-emp");
        this.view.employee = this.view.employee === name ? "" : name;
      } else return;
      this.render();
      if (typeof this.options.onChange === "function") this.options.onChange(this.view);
    }

    _onChange(e) {
      const key = e.target && e.target.getAttribute && e.target.getAttribute("data-sdc");
      if (key !== "from" && key !== "to") return;
      this.view[key] = e.target.value;
      this.render();
    }
  }

  SalesDashboard.PRESETS = PRESETS;
  return SalesDashboard;
});
