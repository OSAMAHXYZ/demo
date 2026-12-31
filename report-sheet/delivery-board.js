/**
 * Delivery dashboard (Jeddah). Live copy of the Delivery data collector, drawn on one screen.
 * Data: /api/report-delivery/board (delivery-board.js on the server). Nothing is written back.
 *
 * Rules, the same as the collector:
 *   month      a car belongs to a month by its proforma date, or the day it was assigned
 *   delivered  the car has an invoice date, or its status is Claimed or تم التسليم
 *   open       not delivered and not cancelled (الغاء)
 *   late       open for more than 5 days since the proforma date
 */
(function () {
  "use strict";
  const LATE_DAYS = 5;
  const STATUS_EN = {
    "تم التسليم": "Delivered", "جاهز للتسليم": "Ready for delivery", "تسليم متقدم": "Advance delivery", "صادرة": "Issued",
    "مرور": "Traffic", "رجوع مرور": "Returned from traffic", "بطاقة": "Card", "فسح": "Clearance", "معلقة": "On hold", "الغاء": "Cancelled",
  };
  const STEPS = [
    ["proforma", "Proforma"], ["guest", "Sent to customer"], ["signed", "Signatures back"], ["accounts", "Sent to accounts"],
    ["approved", "Accounts approved"], ["card", "Istimara issued"], ["note", "Delivery note"], ["delivered", "Delivered"],
  ];
  const FILTERS = [["employee", "Employee"], ["carrier", "Carrier"], ["type", "Sales type"], ["city", "City"], ["status", "Status"]];
  const NONE = "Not set";

  const S = { host: null, data: null, month: "", pick: {}, timer: 0, busy: false, failed: "", list: null, lastFocus: null };
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => Number(n || 0).toLocaleString("en-US");
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const ms = (d) => Date.parse(`${d}T00:00:00Z`);
  const gap = (a, b) => (a && b ? Math.round((ms(b) - ms(a)) / 864e5) : null);
  const mean = (list) => (list.length ? list.reduce((s, x) => s + x, 0) / list.length : null);
  const days = (n) => (n == null ? "–" : `${n.toFixed(1)} days`);
  const monthName = (m) => new Date(`${m}-15T00:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const dayName = (d) => (d ? new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) : "–");
  const statusName = (s) => STATUS_EN[s] || s || NONE;
  const labelOf = (key, value) => (key === "status" ? statusName(value === NONE ? "" : value) : value);
  const valueOf = (row, key) => row[key] || NONE;
  const ago = (at) => {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000));
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(at).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  };

  const rows = (skip) => S.data.rows.filter((r) => FILTERS.every(([k]) => k === skip || !S.pick[k] || valueOf(r, k) === S.pick[k]));
  const ageOf = (r) => (r.proforma ? Math.max(0, gap(r.proforma, S.data.today)) : null);
  const isLate = (r) => r.state === "open" && ageOf(r) != null && ageOf(r) > LATE_DAYS;

  function group(list, key) {
    const map = new Map();
    list.forEach((r) => {
      const name = valueOf(r, key);
      if (!map.has(name)) map.set(name, { name, id: key === "employee" ? r.employeeId : "", cars: 0, delivered: 0, open: 0, late: 0, leads: [] });
      const g = map.get(name);
      if (!g.id && key === "employee") g.id = r.employeeId;
      g.cars += 1;
      if (r.state === "delivered") g.delivered += 1;
      if (r.state === "open") g.open += 1;
      if (isLate(r)) g.late += 1;
      if (r.lead != null) g.leads.push(r.lead);
    });
    return [...map.values()].sort((a, b) => (a.name === NONE) - (b.name === NONE) || b.cars - a.cars || a.name.localeCompare(b.name));
  }

  // ---------- Loading ----------

  async function load(quiet) {
    if (S.busy) return;
    S.busy = true;
    const month = S.month;
    if (!quiet && S.host) S.host.classList.add("is-loading");
    try {
      const rev = quiet && S.data && S.data.month === month ? `&rev=${encodeURIComponent(S.data.rev)}` : "";
      const res = await fetch(`/api/report-delivery/board?month=${encodeURIComponent(month)}${rev}`, { cache: "no-store" });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `Error ${res.status}`);
      S.failed = "";
      if (body.unchanged) { S.data.connection = body.connection; paintLink(); }
      else {
        S.data = body;
        S.month = body.month;
        FILTERS.forEach(([k]) => { if (S.pick[k] && !body.rows.some((r) => valueOf(r, k) === S.pick[k])) delete S.pick[k]; });
        paint();
      }
    } catch (err) {
      S.failed = String((err && err.message) || err);
      if (S.data) paintLink(); else paintEmpty();
    } finally {
      S.busy = false;
      if (S.host) S.host.classList.remove("is-loading");
      if (S.month !== month && S.data && S.data.month !== S.month) load();
    }
  }

  const visible = () => document.body.classList.contains("delivery-mode") && !document.hidden;

  function mount(host) {
    if (!host) return;
    if (S.host !== host) {
      S.host = host;
      host.className = "dlb";
      host.addEventListener("click", onClick);
      host.addEventListener("change", onChange);
      document.addEventListener("keydown", (e) => { if (e.key === "Escape" && S.list) closeList(); });
      host.innerHTML = '<p class="dlb-wait" role="status">Loading the Delivery data…</p>';
      S.timer = setInterval(() => { if (visible()) load(true); }, 15000);
      document.addEventListener("visibilitychange", () => { if (visible()) load(true); });
      load();
    } else load(true);
  }

  // ---------- Painting ----------

  function linkHtml() {
    const c = S.data && S.data.connection;
    if (!c) return "";
    const page = `<a href="${esc(c.page)}" target="_blank" rel="noopener">Delivery data collector</a>`;
    if (S.failed) return `<i class="bad"></i><span>The server did not answer. These are the last numbers.</span>`;
    if (!c.enabled) return `<i class="bad"></i><span>The connection to the ${page} is switched off on this server.</span>`;
    if (/password refused/.test(c.error)) return `<i class="bad"></i><span>The ${page} did not accept this server's password. Set DT_LIVE_COLLECTOR_PASSWORD to the collector's password.${c.changedAt ? ` These numbers are from ${esc(ago(c.changedAt))}.` : ""}</span>`;
    if (c.error) return `<i class="bad"></i><span title="${esc(c.error)}">No answer from the ${page}. ${c.changedAt ? `These numbers are from ${esc(ago(c.changedAt))}.` : "No data has arrived yet."}</span>`;
    if (!c.checkedAt) return `<i></i><span>Connecting to the ${page}…</span>`;
    return `<i class="ok"></i><span>Live from the ${page}, checked ${esc(ago(c.checkedAt))}</span>`;
  }
  function paintLink() {
    const el = S.host.querySelector(".dlb-link");
    if (el) el.innerHTML = linkHtml();
  }
  function paintEmpty() {
    S.host.innerHTML = `<div class="dlb-wait" role="alert"><strong>The Delivery data did not load</strong><span>${esc(S.failed)}</span><button type="button" data-act="refresh">Try again</button></div>`;
  }

  function kpi(id, name, value, note, tone, share) {
    return `<button type="button" class="dlb-kpi ${tone || ""}" data-list="${id}"><span>${name}</span><strong>${value}</strong><em>${note}</em>${share == null ? "" : `<i style="--w:${Math.min(100, share)}%"></i>`}</button>`;
  }

  function journey(list) {
    const cars = list.filter((r) => r.state !== "cancelled");
    const steps = STEPS.map(([key, name]) => {
      const at = (r) => (key === "delivered" ? r.invoice : r[key]);
      const reached = cars.filter((r) => (key === "delivered" ? r.state === "delivered" : r[key]));
      const spent = key === "proforma" ? [] : reached.map((r) => gap(r.proforma, at(r))).filter((n) => n != null && n >= 0);
      return { key, name, n: reached.length, share: pct(reached.length, cars.length), day: mean(spent) };
    });
    // Longest stretch between two steps, on average
    let slow = -1; let most = 0;
    steps.forEach((s, i) => { const prev = i > 1 ? steps[i - 1].day : 0; if (i && s.day != null && prev != null && s.day - prev > most) { most = s.day - prev; slow = i; } });
    return `<ol class="dlb-road">${steps.map((s, i) => `<li class="${i === slow ? "slow" : ""} ${s.key === "delivered" ? "end" : ""}">
        <button type="button" data-list="step:${s.key}" title="Cars that have not reached this step" style="--p:${s.share}"><b>${num(s.n)}</b></button>
        <strong>${s.name}</strong><span>${s.key === "proforma" ? "Start" : s.day == null ? "No dates" : `Day ${s.day.toFixed(1)}`}</span>
      </li>`).join("")}</ol>
      <p class="dlb-note">${slow > 0 ? `The longest wait is between <b>${steps[slow - 1].name}</b> and <b>${steps[slow].name}</b>: ${days(most)} on average.` : "The ring shows how many of the cars reached each step."}</p>`;
  }

  function daily(list) {
    const [y, m] = S.data.month.split("-").map(Number);
    const count = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const cols = Array.from({ length: count }, (_, i) => ({ d: `${S.data.month}-${String(i + 1).padStart(2, "0")}`, a: 0, b: 0 }));
    const find = new Map(cols.map((c) => [c.d, c]));
    list.forEach((r) => { const a = find.get(r.proforma); if (a) a.a += 1; const b = r.invoice && find.get(r.invoice); if (b) b.b += 1; });
    const top = Math.max(4, ...cols.map((c) => Math.max(c.a, c.b)));
    const unit = [1, 2, 5, 10, 20, 50, 100, 200].find((u) => top / u <= 4) || 500;
    const max = Math.ceil(top / unit) * unit;
    const ticks = []; for (let t = 0; t <= max; t += unit) ticks.push(t);
    return `<div class="dlb-days"><div class="dlb-axis">${ticks.map((t) => `<span style="bottom:${(t / max) * 100}%">${t}</span>`).join("")}</div>
      <div class="dlb-bars">${ticks.map((t) => `<hr style="bottom:${(t / max) * 100}%">`).join("")}${cols.map((c, i) => `<div class="${c.d === S.data.today ? "today" : ""}" tabindex="0" data-tip="${esc(dayName(c.d))}: ${c.a} proforma, ${c.b} delivered" aria-label="${esc(dayName(c.d))}: ${c.a} proforma, ${c.b} delivered"><i class="in" style="height:${(c.a / max) * 100}%"></i><i class="out" style="height:${(c.b / max) * 100}%"></i><small>${i % 5 === 0 || i === count - 1 && count % 5 > 2 ? i + 1 : ""}</small></div>`).join("")}</div></div>`;
  }

  /** Clickable rows with one bar: delivered part and the rest. */
  function bars(key, list, limit) {
    const all = group(list, key);
    const max = Math.max(1, ...all.map((g) => g.cars));
    const shown = limit && all.length > limit ? all.slice(0, limit) : all;
    return `<div class="dlb-rows">${shown.map((g) => `<button type="button" data-pick="${key}" data-value="${esc(g.name)}" aria-pressed="${S.pick[key] === g.name}">
        <bdi>${esc(labelOf(key, g.name))}</bdi><span class="dlb-bar"><i class="out" style="width:${(g.delivered / max) * 100}%"></i><i class="rest" style="width:${((g.cars - g.delivered) / max) * 100}%"></i></span><b>${num(g.cars)}</b></button>`).join("") || '<p class="dlb-none">No cars</p>'}</div>
      ${shown.length < all.length ? `<p class="dlb-note">${num(all.length - shown.length)} more in the ${key === "city" ? "City" : "filter"} list above.</p>` : ""}`;
  }

  function employees(list) {
    const t = S.data.targets;
    const all = group(list, "employee");
    const known = t ? Object.values(t).some((x) => x.target > 0) : false;
    return `<table class="dlb-table"><thead><tr><th>Employee</th><th>Cars</th>${known ? "<th>Target</th>" : ""}<th>Delivered</th><th>Late</th><th>Lead time</th></tr></thead><tbody>${all.map((g) => {
      const target = known && t[g.id] ? t[g.id].target : 0;
      return `<tr><th><button type="button" data-pick="employee" data-value="${esc(g.name)}" aria-pressed="${S.pick.employee === g.name}"><bdi>${esc(g.name)}</bdi></button></th><td>${num(g.cars)}</td>${known ? `<td>${target ? `${num(target)} <small>${pct(g.cars, target)}%</small>` : "–"}</td>` : ""}<td>${num(g.delivered)} <small>${pct(g.delivered, g.cars)}%</small></td><td class="${g.late ? "late" : ""}">${num(g.late)}</td><td>${g.leads.length ? mean(g.leads).toFixed(1) : "–"}</td></tr>`;
    }).join("")}</tbody></table>`;
  }

  function waiting(list) {
    const open = list.filter((r) => r.state === "open").sort((a, b) => (ageOf(b) || 0) - (ageOf(a) || 0));
    if (!open.length) return '<p class="dlb-none">Every car is delivered.</p>';
    return `<table class="dlb-table dlb-open"><thead><tr><th>Car</th><th>Status</th><th>Employee</th><th>Waiting</th></tr></thead><tbody>${open.slice(0, 40).map((r) => `<tr><th><span>${esc(r.product || NONE)}</span><small>${esc(r.vin)}</small></th><td><bdi>${esc(statusName(r.status))}</bdi></td><td><bdi>${esc(valueOf(r, "employee"))}</bdi></td><td class="${isLate(r) ? "late" : ""}">${ageOf(r) == null ? "–" : `${ageOf(r)} d`}</td></tr>`).join("")}</tbody></table>`;
  }

  function paint() {
    const D = S.data;
    const list = rows();
    const active = list.filter((r) => r.state !== "cancelled");
    const done = list.filter((r) => r.state === "delivered");
    const open = list.filter((r) => r.state === "open");
    const late = open.filter(isLate);
    const leads = list.map((r) => r.lead).filter((n) => n != null);
    const notes = list.filter((r) => r.note).length;
    const at = D.months.indexOf(D.month);
    const scroll = S.host.querySelector(".dlb-open-wrap");
    const keep = scroll ? scroll.scrollTop : 0;
    const picked = FILTERS.filter(([k]) => S.pick[k]);
    S.host.innerHTML = `
      <header class="dlb-head">
        <div><h1>Delivery</h1><p class="dlb-link">${linkHtml()}</p></div>
        <div class="dlb-month"><button type="button" data-act="prev" aria-label="Previous month" ${at <= 0 ? "disabled" : ""}>‹</button>
          <select data-month aria-label="Month">${D.months.slice().reverse().map((m) => `<option value="${m}" ${m === D.month ? "selected" : ""}>${monthName(m)}</option>`).join("")}</select>
          <button type="button" data-act="next" aria-label="Next month" ${at < 0 || at >= D.months.length - 1 ? "disabled" : ""}>›</button></div>
        <div class="dlb-filters">${FILTERS.map(([k, name]) => `<select data-filter="${k}" aria-label="${name}" class="${S.pick[k] ? "on" : ""}"><option value="">${name}</option>${group(rows(k), k).map((g) => `<option value="${esc(g.name)}" ${S.pick[k] === g.name ? "selected" : ""}>${esc(labelOf(k, g.name))} (${g.cars})</option>`).join("")}</select>`).join("")}
          ${picked.length ? '<button type="button" data-act="clear">Clear filters</button>' : ""}<button type="button" data-act="refresh">Refresh</button></div>
      </header>
      <section class="dlb-kpis" aria-label="Totals">
        ${kpi("all", "Cars this month", num(list.length), list.length - active.length ? `${num(list.length - active.length)} cancelled` : "None cancelled")}
        ${kpi("delivered", "Delivered", num(done.length), `${pct(done.length, active.length)}% of the active cars`, "good", pct(done.length, active.length))}
        ${kpi("open", "Still open", num(open.length), "Not delivered yet", "wait")}
        ${kpi("late", `Late, over ${LATE_DAYS} days`, num(late.length), late.length ? "Open since the proforma date" : "No car is late", late.length ? "late" : "")}
        ${kpi("lead", "Average lead time", leads.length ? mean(leads).toFixed(1) : "–", leads.length ? `days, from ${num(leads.length)} cars` : "No lead time yet")}
        ${kpi("notes", "Delivery notes", num(notes), `${pct(notes, active.length)}% of the active cars`, "", pct(notes, active.length))}
      </section>
      <section class="dlb-grid">
        <article class="dlb-card journey"><h2>From proforma to delivery</h2>${journey(list)}</article>
        <article class="dlb-card daily"><h2>Day by day <span class="dlb-key"><i class="in"></i>Proforma <i class="out"></i>Delivered</span></h2>${daily(list)}</article>
        <article class="dlb-card people"><h2>Employees</h2><div class="dlb-scroll">${employees(rows("employee"))}</div></article>
        <article class="dlb-card"><h2>Carriers <span class="dlb-key"><i class="out"></i>Delivered <i class="rest"></i>Not yet</span></h2><div class="dlb-scroll">${bars("carrier", rows("carrier"))}</div></article>
        <article class="dlb-card"><h2>Top cities</h2><div class="dlb-scroll">${bars("city", rows("city"), 9)}</div></article>
        <article class="dlb-card waiting"><h2>Waiting longest <button type="button" data-list="open">See all ${num(open.length)}</button></h2><div class="dlb-scroll dlb-open-wrap">${waiting(list)}</div></article>
      </section>
      <div class="dlb-modal" hidden></div>`;
    const wrap = S.host.querySelector(".dlb-open-wrap");
    if (wrap) wrap.scrollTop = keep;
    if (S.list) openList(S.list, true);
  }

  // ---------- List of cars ----------

  function listFor(id) {
    const list = rows();
    if (id.startsWith("step:")) {
      const key = id.slice(5);
      const step = STEPS.find(([k]) => k === key);
      const missing = list.filter((r) => r.state !== "cancelled" && (key === "delivered" ? r.state !== "delivered" : !r[key]));
      return [`Not yet: ${step[1]}`, missing];
    }
    return {
      all: ["Cars this month", list],
      delivered: ["Delivered", list.filter((r) => r.state === "delivered")],
      open: ["Still open", list.filter((r) => r.state === "open")],
      late: [`Late, over ${LATE_DAYS} days`, list.filter(isLate)],
      lead: ["Cars with a lead time, longest first", list.filter((r) => r.lead != null)],
      notes: ["Cars with a delivery note", list.filter((r) => r.note)],
    }[id];
  }
  const COLS = [
    ["VIN", (r) => r.vin], ["Order", (r) => r.order], ["Model", (r) => r.product], ["Status", (r) => statusName(r.status)], ["Employee", (r) => r.employee],
    ["Sales type", (r) => r.type], ["Carrier", (r) => r.carrier], ["City", (r) => r.city], ["Proforma", (r) => r.proforma], ["Delivery note", (r) => r.note],
    ["Invoice", (r) => r.invoice], ["Lead time", (r) => (r.lead == null ? "" : r.lead)], ["Days waiting", (r) => (r.state === "open" && ageOf(r) != null ? ageOf(r) : "")],
  ];
  function sorted(id, list) {
    return list.slice().sort((a, b) => (id === "lead" ? b.lead - a.lead : (b.state === "open" ? ageOf(b) || 0 : -1) - (a.state === "open" ? ageOf(a) || 0 : -1)) || String(a.proforma).localeCompare(String(b.proforma)));
  }
  function openList(id, again) {
    const box = S.host.querySelector(".dlb-modal");
    const found = listFor(id);
    if (!box || !found) return;
    if (!again) S.lastFocus = id;
    S.list = id;
    const list = sorted(id, found[1]);
    box.hidden = false;
    box.innerHTML = `<div role="dialog" aria-modal="true" aria-label="${esc(found[0])}"><header><h2>${esc(found[0])} <span>${num(list.length)} cars, ${monthName(S.data.month)}</span></h2><button type="button" data-act="excel" ${list.length ? "" : "disabled"}>Download Excel</button><button type="button" data-act="close">Close</button></header>
      <div class="dlb-scroll"><table class="dlb-table"><thead><tr>${COLS.map(([h]) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${list.map((r) => `<tr class="${isLate(r) ? "is-late" : ""}">${COLS.map(([, f]) => `<td><bdi>${esc(f(r) === "" ? "–" : f(r))}</bdi></td>`).join("")}</tr>`).join("") || `<tr><td colspan="${COLS.length}">No cars here.</td></tr>`}</tbody></table></div></div>`;
    if (!again) box.querySelector('[data-act="close"]').focus();
  }
  function closeList() {
    const box = S.host.querySelector(".dlb-modal");
    S.list = null;
    if (box) { box.hidden = true; box.innerHTML = ""; }
    const back = S.lastFocus && S.host.querySelector(`[data-list="${S.lastFocus}"]`);
    if (back) back.focus();
  }
  function excel() {
    const X = window.XLSX;
    const found = S.list && listFor(S.list);
    if (!X || !found) return;
    const sheet = X.utils.aoa_to_sheet([COLS.map(([h]) => h)].concat(sorted(S.list, found[1]).map((r) => COLS.map(([, f]) => f(r)))));
    sheet["!cols"] = COLS.map(([h]) => ({ wch: h === "VIN" ? 20 : 15 }));
    const book = X.utils.book_new();
    X.utils.book_append_sheet(book, sheet, "Delivery");
    X.writeFile(book, `Delivery ${S.data.month} ${found[0].replace(/[^\w ]/g, "")}.xlsx`);
  }

  // ---------- Actions ----------

  function setMonth(m) { if (m && m !== S.month) { S.month = m; load(); } }
  function onClick(e) {
    if (e.target.classList.contains("dlb-modal")) return closeList();
    const b = e.target.closest("button");
    if (!b || b.disabled) return undefined;
    if (b.dataset.pick) {
      const k = b.dataset.pick;
      if (S.pick[k] === b.dataset.value) delete S.pick[k]; else S.pick[k] = b.dataset.value;
      return paint();
    }
    if (b.dataset.list) return openList(b.dataset.list);
    const months = (S.data && S.data.months) || [];
    const at = months.indexOf(S.data && S.data.month);
    if (b.dataset.act === "prev") return setMonth(months[at - 1]);
    if (b.dataset.act === "next") return setMonth(months[at + 1]);
    if (b.dataset.act === "clear") { S.pick = {}; return paint(); }
    if (b.dataset.act === "refresh") return load();
    if (b.dataset.act === "close") return closeList();
    if (b.dataset.act === "excel") return excel();
    return undefined;
  }
  function onChange(e) {
    const el = e.target;
    if (el.dataset.filter) { if (el.value) S.pick[el.dataset.filter] = el.value; else delete S.pick[el.dataset.filter]; paint(); }
    else if (el.hasAttribute("data-month")) setMonth(el.value);
  }

  window.DeliveryBoard = { mount };
})();
