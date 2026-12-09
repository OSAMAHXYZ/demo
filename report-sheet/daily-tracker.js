/**
 * Daily Tracker dashboards (Jeddah + Jubail). One module, two mounts.
 */
(function (global) {
  const Calc = global.DailyTrackerCalc;
  const instances = [];
  const EXCELJS_SRC = "https://cdn.jsdelivr.net/npm/exceljs@4.4.0/dist/exceljs.min.js";

  function $(sel, root) { return (root || document).querySelector(sel); }
  function escapeHtml(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function initials(name) {
    return String(name || "")
      .split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "?";
  }
  function fmt(n, digits) {
    const x = Number(n);
    if (!Number.isFinite(x)) return "0";
    return x.toLocaleString("en-GB", { maximumFractionDigits: digits == null ? 1 : digits });
  }
  function pct(n) {
    return `${Math.round((Number(n) || 0) * 100)}%`;
  }
  function todayKey() {
    const now = new Date();
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(now);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  }
  function clockNow(stamp) {
    if (stamp && String(stamp).length >= 16) return String(stamp).slice(11, 16);
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Riyadh", hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(new Date());
    const get = (t) => (parts.find((p) => p.type === t) || {}).value;
    return `${get("hour")}:${get("minute")}`;
  }
  function isAdmin() {
    const Auth = global.ReportSheetAuth;
    return !!(Auth && typeof Auth.isAdmin === "function" && Auth.isAdmin(Auth.current && Auth.current()));
  }
  function centersList() {
    if (global.JubailCenters && Array.isArray(global.JubailCenters.CENTERS)) return global.JubailCenters.CENTERS.slice();
    if (global.RO_CONFIG && Array.isArray(global.RO_CONFIG.centers)) return global.RO_CONFIG.centers.slice();
    return ["Khafji Center", "Jubail Center", "Jubail 3", "Hafr Albatin"];
  }
  function loadExcelJS() {
    if (global.ExcelJS) return Promise.resolve(global.ExcelJS);
    return new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = EXCELJS_SRC;
      s.onload = () => resolve(global.ExcelJS);
      s.onerror = () => reject(new Error("ExcelJS failed to load"));
      document.head.appendChild(s);
    });
  }

  function skeleton() {
    return `<div class="dt-skel" role="status">Loading Daily Tracker…</div>`;
  }

  function ringSvg(pctVal, band) {
    const color = band === "ahead" ? "var(--dt-ahead)" : band === "onpace" ? "var(--dt-pace)" : band === "vacation" ? "var(--dt-vac)" : "var(--dt-behind)";
    const r = 26;
    const c = 2 * Math.PI * r;
    const p = Math.max(0, Math.min(1, Number(pctVal) || 0));
    return `<svg class="dt-ring" viewBox="0 0 72 72" aria-hidden="true">
      <circle cx="36" cy="36" r="${r}" stroke="var(--ex-line)"></circle>
      <circle class="dt-prog" cx="36" cy="36" r="${r}" stroke="${color}"
        stroke-dasharray="${c}" stroke-dashoffset="${c}" data-offset="${c * (1 - p)}"
        transform="rotate(-90 36 36)" stroke-linecap="round"></circle>
      <text x="36" y="40" text-anchor="middle" font-size="13" font-weight="800" fill="currentColor">${Math.round(p * 100)}%</text>
    </svg>`;
  }

  function animateRings(root) {
    const reduce = global.matchMedia && global.matchMedia("(prefers-reduced-motion: reduce)").matches;
    root.querySelectorAll(".dt-prog").forEach((el) => {
      const to = el.getAttribute("data-offset");
      if (reduce) { el.style.strokeDashoffset = to; return; }
      el.style.transition = "stroke-dashoffset .9s var(--ex-ease, ease)";
      requestAnimationFrame(() => { el.style.strokeDashoffset = to; });
    });
  }

  function barHtml(card) {
    const max = Math.max(card.dailyBase || 1, ...card.bars.map((b) => b.count), 1);
    const lineTop = 100 - Math.min(100, (card.dailyBase / max) * 100);
    return `<div class="dt-bars" aria-hidden="true">
      <span class="dt-line" style="bottom:${lineTop}%"></span>
      ${card.bars.map((b) => {
        const h = Math.max(4, (b.count / max) * 100);
        return `<span class="dt-bar${b.day === card._day ? " is-today" : ""}" style="height:${h}%" tabindex="0">
          <span class="dt-tip">${escapeHtml(b.day)} · ${b.count}</span>
        </span>`;
      }).join("")}
    </div>`;
  }

  function cardHtml(card, day) {
    card._day = day;
    const cls = `dt-card${card.vacation ? " is-vac" : ""}${card.band === "behind" ? " is-behind" : ""}${card.alertBehind ? " is-alert" : ""}`;
    return `<button type="button" class="${cls}" data-dt-card="${escapeHtml(card.name)}" aria-label="${escapeHtml(card.name)}">
      <div class="dt-card-head">
        <span class="dt-av">${escapeHtml(initials(card.name))}</span>
        <div style="min-width:0;flex:1">
          <div class="dt-name">${escapeHtml(card.name)}</div>
          ${card.center ? `<div class="dt-center">${escapeHtml(card.center)}</div>` : ""}
        </div>
        <span class="dt-badge ${card.band}">${escapeHtml(card.paceLabel)}</span>
      </div>
      ${card.vacation ? `<p class="hint" style="margin:12px 0 0;color:var(--ex-muted)">On vacation · not in team totals</p>` : `
      <div class="dt-ring-wrap">
        ${ringSvg(card.monthPct, card.band)}
        <div class="dt-facts">
          <div>Today <b>${fmt(card.todayPays, 0)} / ${fmt(card.requiredToday)}</b> · ${pct(card.todayPct)}</div>
          <div>Month to date <b>${fmt(card.mtd, 0)} of ${fmt(card.target, 0)}</b></div>
          <div>Pace <b>${fmt(card.mtd, 0)} vs ${fmt(card.expectedByNow)}</b></div>
          <div>Working days <b>${card.elapsed} of ${card.workingDays}</b></div>
          <div>Last update <b>${escapeHtml(card.activity.lastLabel || "—")}</b></div>
        </div>
      </div>
      <div class="dt-chips">
        <span class="dt-chip">Payment ${card.activity.counts.Payment}</span>
        <span class="dt-chip">In progress ${card.activity.counts["In progress"]}</span>
        <span class="dt-chip">Cancelled ${card.activity.counts.Cancelled}</span>
        <span class="dt-chip">${card.notUpdated} of ${card.assigned} cars not updated</span>
      </div>
      ${barHtml(card)}`}
    </button>`;
  }

  function filterCards(model, state) {
    let list = Calc.sortCards(model.cards, state.sort);
    const q = String(state.search || "").trim().toLowerCase();
    if (q) list = list.filter((c) => c.name.toLowerCase().includes(q) || String(c.center || "").toLowerCase().includes(q));
    if (state.center) list = list.filter((c) => c.center === state.center);
    let unmatched = model.unmatched || [];
    if (q) unmatched = unmatched.filter((c) => c.name.toLowerCase().includes(q));
    if (state.center) unmatched = unmatched.filter((c) => c.center === state.center);
    return { list, unmatched };
  }

  function paint(inst) {
    const el = inst.el;
    if (!el) return;
    if (inst.loading && !inst.model) {
      el.innerHTML = skeleton();
      return;
    }
    if (inst.error) {
      el.innerHTML = `<div class="dt-error"><p>${escapeHtml(inst.error)}</p><button type="button" class="dt-primary" data-dt-retry>Retry</button></div>`;
      return;
    }
    const model = inst.model;
    if (!model) return;
    const named = (inst.employees || []).filter((e) => e && e.name && !/^Employee\s*\d+$/i.test(e.name) && !/^not assigned$/i.test(e.name));
    const hasTargets = named.some((e) => Number(e.target) > 0 || e.vacation);
    if (!hasTargets) {
      el.innerHTML = `<div class="dt-empty">
        <p>No targets pushed for this month yet.</p>
        <p><a href="admin.html">Open Admin · Employees &amp; Targets</a> and click Push to live.</p>
      </div>`;
      return;
    }
    const team = model.team;
    const { list, unmatched } = filterCards(model, inst.state);
    const showCenter = inst.cfg.region === "jubail";
    const maxDay = todayKey();
    const bannerMonth = Calc.shiftMonth(Calc.monthKeyFromDay(todayKey()), -1);
    const workSoFar = Calc.workingDaysThrough(Calc.monthKeyFromDay(todayKey()), todayKey());
    const showBanner = isAdmin() && !inst.state.bannerOff && workSoFar.length >= 1 && workSoFar.length <= 3;
    el.innerHTML = `
      ${showBanner ? `<div class="dt-banner">${escapeHtml(Calc.monthTitle(bannerMonth))} report is ready: Export
        <span><button type="button" data-dt-export>Export</button> <button type="button" data-dt-banner-x>Dismiss</button></span></div>` : ""}
      <h2 class="dt-finding">${team.onPace} of ${team.salesmen} salesmen on pace for ${escapeHtml(model.monthTitle)}</h2>
      <p class="dt-sub">${escapeHtml(model.day)} · ${model.workdaysSoFar} working days so far · ${team.updatedToday} updated today · Live, last sync ${escapeHtml(inst.lastSync || "—")}</p>
      <div class="dt-controls">
        <div class="dt-step">
          <button type="button" data-dt-prev aria-label="Previous day">‹</button>
          <input type="date" data-dt-date value="${escapeHtml(inst.state.day)}" max="${maxDay}">
          <button type="button" data-dt-next aria-label="Next day">›</button>
        </div>
        <input type="search" data-dt-search placeholder="Search salesman" value="${escapeHtml(inst.state.search)}">
        ${showCenter ? `<select data-dt-center><option value="">All centers</option>${centersList().map((c) => `<option${inst.state.center === c ? " selected" : ""}>${escapeHtml(c)}</option>`).join("")}</select>` : ""}
        <select data-dt-sort>
          <option value="behind"${inst.state.sort === "behind" ? " selected" : ""}>Behind first</option>
          <option value="best"${inst.state.sort === "best" ? " selected" : ""}>Best first</option>
          <option value="today"${inst.state.sort === "today" ? " selected" : ""}>Most today</option>
          <option value="name"${inst.state.sort === "name" ? " selected" : ""}>Name</option>
        </select>
        <button type="button" data-dt-refresh>Refresh</button>
        ${isAdmin() ? `<button type="button" class="dt-primary" data-dt-export>Export month (Excel)</button>` : ""}
      </div>
      <div class="dt-strip">
        <div class="dt-tile"><div class="lab">Payments this month</div><div class="val">${fmt(team.mtd, 0)} / ${fmt(team.target, 0)}</div>
          <div class="dt-meter"><i style="width:${Math.min(100, team.monthPct * 100)}%"></i></div></div>
        <div class="dt-tile"><div class="lab">Today vs required</div><div class="val">${fmt(team.today, 0)} / ${fmt(team.requiredToday)}</div>
          <div class="hint">${pct(team.todayPct)} of today's required proforma</div></div>
        <div class="dt-tile"><div class="lab">Status updates today</div><div class="val">${team.updatedToday} of ${team.salesmen}</div>
          <div class="hint">salesmen with an update</div></div>
        <div class="dt-tile"><div class="lab">Cars not updated</div><div class="val">${fmt(team.notUpdated, 0)}</div>
          <div class="hint">of ${fmt(team.assigned, 0)} assigned</div></div>
      </div>
      <div class="dt-grid">${list.map((c) => cardHtml(c, model.day)).join("") || `<div class="dt-empty">No salesmen match these filters.</div>`}</div>
      ${unmatched.length ? `<section class="dt-unmatched"><h3>Unmatched in targets</h3>
        <p class="dt-sub">These advisors are in the Reserved Order file but have no target set.</p>
        <div class="dt-grid">${unmatched.map((c) => cardHtml(c, model.day)).join("")}</div></section>` : ""}
      <div class="dt-drawer" data-dt-drawer hidden>
        <div class="dt-scrim" data-dt-close></div>
        <aside class="dt-panel" role="dialog" aria-modal="true" aria-label="Salesman detail"></aside>
      </div>
      <div class="dt-dialog" data-dt-export-dlg>
        <form class="dt-box" data-dt-export-form>
          <h3 style="margin:0 0 8px">Export month (Excel)</h3>
          <label class="field"><span>Month</span><input type="month" name="month" required></label>
          <p class="hint" style="color:var(--ex-muted);font-size:12px">Closed months plus the current month-to-date. Re-freeze overwrites a closed month's saved targets.</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">
            <button type="submit" class="dt-primary">Download</button>
            ${isAdmin() ? `<button type="button" data-dt-refreeze>Re-freeze</button>` : ""}
            <button type="button" data-dt-export-x>Cancel</button>
          </div>
        </form>
      </div>
    `;
    animateRings(el);
  }

  function openDrawer(inst, card) {
    const wrap = $("[data-dt-drawer]", inst.el);
    const panel = $(".dt-panel", inst.el);
    if (!wrap || !panel) return;
    wrap.hidden = false;
    wrap.classList.add("open");
    const rows = (card.dayRows || []).map((r) => `<tr class="${Calc.isWeekend(r.day) ? "dt-weekend" : ""}">
      <td>${escapeHtml(r.day)}</td><td>${escapeHtml(r.first || "—")} – ${escapeHtml(r.last || "—")}</td>
      <td>${r.payment}</td><td>${r.inProgress}</td><td>${r.cancelled}</td>
      <td>${pct(r.dailyPct)}</td><td>${r.running}</td></tr>`).join("");
    const evRows = (card.events || []).slice().reverse().map((e) => `<tr>
      <td>${escapeHtml(e.orderNumber || "—")}</td><td>${escapeHtml(e.vin || "—")}</td>
      <td>${escapeHtml(e.status)}</td><td>${escapeHtml(Calc.clockLabel(e.changedAt) || e.changedAt || "")}</td>
      <td>${escapeHtml(e.note || "")}</td></tr>`).join("");
    panel.innerHTML = `
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:start">
        <div><h2>${escapeHtml(card.name)}</h2><p class="dt-sub">${escapeHtml(card.center || inst.cfg.label || "")}${card.unmatched ? " · no target set" : ""}</p></div>
        <button type="button" data-dt-close>Close</button>
      </div>
      <div class="dt-strip" style="grid-template-columns:1fr 1fr">
        <div class="dt-tile"><div class="lab">Month to date</div><div class="val">${fmt(card.mtd, 0)} / ${fmt(card.target, 0)}</div></div>
        <div class="dt-tile"><div class="lab">Needed per remaining day</div><div class="val">${fmt(card.neededPerRemainingDay)}</div></div>
      </div>
      <div class="dt-tabs">
        <button type="button" class="on" data-dt-tab="days">Days</button>
        <button type="button" data-dt-tab="events">Order events</button>
      </div>
      <div data-dt-pane="days">
        <table class="dt-table"><thead><tr><th>Day</th><th>Active</th><th>Payment</th><th>In progress</th><th>Cancelled</th><th>Daily %</th><th>Running</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="7">No working days yet.</td></tr>`}</tbody></table>
      </div>
      <div data-dt-pane="events" hidden>
        <table class="dt-table"><thead><tr><th>Order</th><th>VIN</th><th>Status</th><th>Time</th><th>Note</th></tr></thead>
        <tbody>${evRows || `<tr><td colspan="5">No status events this month.</td></tr>`}</tbody></table>
      </div>
    `;
  }

  function closeDrawer(inst) {
    const wrap = $("[data-dt-drawer]", inst.el);
    if (!wrap) return;
    wrap.classList.remove("open");
    wrap.hidden = true;
  }

  function rebuild(inst) {
    const payload = inst.payload || { advisors: [], events: [], staff: [] };
    const freeze = payload.freeze;
    const month = Calc.monthKeyFromDay(inst.state.day);
    const current = todayKey().slice(0, 7);
    let employees = inst.employees || [];
    let workingDays = inst.workingDays || 22;
    if (freeze && freeze.month === month && month !== current) {
      employees = freeze.employees || employees;
      workingDays = freeze.workingDays || workingDays;
    }
    inst.model = Calc.computeTracker({
      day: inst.state.day,
      workingDays,
      employees,
      events: payload.events || [],
      advisors: payload.advisors || [],
      staff: payload.staff || [],
      resolveIdentity: inst.cfg.resolveIdentity,
      nowStamp: payload.now || "",
    });
    paint(inst);
  }

  async function loadTargets(inst) {
    const Store = global.ReportSheetStore;
    if (!Store || typeof Store.readTargetsForRegion !== "function") return;
    const region = inst.cfg.region;
    inst.employees = await Store.readTargetsForRegion(region);
    inst.workingDays = await Store.readWorkingDaysForRegion(region);
  }

  async function loadTracker(inst, silent) {
    if (!silent) inst.loading = true;
    inst.error = "";
    if (!silent) paint(inst);
    try {
      await loadTargets(inst);
      const month = Calc.monthKeyFromDay(inst.state.day);
      const current = todayKey().slice(0, 7);
      const q = month && month !== current ? `?month=${encodeURIComponent(month)}` : "";
      const res = await fetch(`${inst.cfg.api}/tracker${q}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Tracker ${res.status}`);
      inst.payload = data;
      inst.lastSync = clockNow(data.now);
      inst.loading = false;
      rebuild(inst);
    } catch (err) {
      inst.loading = false;
      inst.error = err.message || "Could not load Daily Tracker.";
      paint(inst);
    }
  }

  function chartPng(builder) {
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 720;
    canvas.style.position = "fixed";
    canvas.style.left = "-9999px";
    document.body.appendChild(canvas);
    const chart = new global.Chart(canvas.getContext("2d"), Object.assign({
      options: { animation: false, responsive: false, plugins: { legend: { labels: { color: "#0b1324" } } } },
    }, builder(canvas)));
    const png = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
    chart.destroy();
    canvas.remove();
    return png;
  }

  async function exportMonth(inst, month, refreeze) {
    const ExcelJS = await loadExcelJS();
    if (refreeze) {
      await fetch(`${inst.cfg.api}/tracker/refreeze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "osama1234", month }),
      });
    }
    const res = await fetch(`${inst.cfg.api}/tracker?month=${encodeURIComponent(month)}`, { cache: "no-store" });
    const payload = await res.json();
    if (!res.ok) throw new Error(payload.error || "tracker");
    let employees = inst.employees;
    let workingDays = inst.workingDays;
    if (payload.freeze) {
      employees = payload.freeze.employees || employees;
      workingDays = payload.freeze.workingDays || workingDays;
    }
    const lastDay = `${month}-${String(Calc.daysInMonth(month)).padStart(2, "0")}`;
    const viewDay = lastDay > todayKey() ? todayKey() : lastDay;
    const model = Calc.computeTracker({
      day: viewDay,
      workingDays,
      employees,
      events: payload.events || [],
      advisors: payload.advisors || [],
      staff: payload.staff || [],
      resolveIdentity: inst.cfg.resolveIdentity,
      nowStamp: payload.now || "",
    });
    const rows = Calc.monthReportRows(model);
    const people = (model.cards || []).concat(model.unmatched || []);
    const days = Calc.monthDays(month);

    const achPng = chartPng(() => ({
      type: "bar",
      data: {
        labels: people.map((c) => c.name),
        datasets: [
          { label: "Target", data: people.map((c) => c.target), backgroundColor: "rgba(148,163,184,.35)" },
          { label: "Achieved", data: people.map((c) => c.mtd), backgroundColor: people.map((c) => (c.band === "ahead" ? "#0f9d76" : c.band === "onpace" ? "#2563eb" : "#eb0a1e")) },
        ],
      },
      options: { indexAxis: "y", animation: false, responsive: false, plugins: { legend: { display: true } } },
    }));
    const workDays = Calc.workingDaysThrough(month, viewDay);
    let run = 0;
    const cum = workDays.map((d) => {
      run += people.reduce((s, c) => s + ((c.dayRows || []).find((r) => r.day === d)?.payment || 0), 0);
      return run;
    });
    const paceLine = workDays.map((_, i) => (model.team.target / Math.max(1, workingDays)) * (i + 1));
    const daily = workDays.map((d, i) => (i === 0 ? cum[0] : cum[i] - cum[i - 1]));
    const teamPng = chartPng(() => ({
      type: "bar",
      data: {
        labels: workDays,
        datasets: [
          { type: "bar", label: "Daily payments", data: daily, backgroundColor: "rgba(37,99,235,.25)" },
          { type: "line", label: "Cumulative", data: cum, borderColor: "#eb0a1e", backgroundColor: "#eb0a1e" },
          { type: "line", label: "Target pace", data: paceLine, borderColor: "#64748b", borderDash: [6, 4] },
        ],
      },
      options: { animation: false, responsive: false },
    }));
    const mixPng = chartPng(() => ({
      type: "bar",
      data: {
        labels: people.map((c) => c.name),
        datasets: [
          { label: "Payment", data: people.map((c) => c.mtd), backgroundColor: "#0f9d76" },
          { label: "In progress", data: people.map((c) => (c.activity && c.activity.counts["In progress"]) || 0), backgroundColor: "#2563eb" },
          { label: "Cancelled", data: people.map((c) => (c.activity && c.activity.counts.Cancelled) || 0), backgroundColor: "#d97706" },
          { label: "Reversed", data: people.map((c) => c.reversed || 0), backgroundColor: "#64748b" },
        ],
      },
      options: { animation: false, responsive: false, scales: { x: { stacked: true }, y: { stacked: true } } },
    }));

    const wb = new ExcelJS.Workbook();
    wb.creator = "Daily Tracker";
    const ws = wb.addWorksheet("Monthly report", {
      pageSetup: {
        orientation: "landscape",
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        paperSize: 9,
        margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
        printTitlesRow: "1:2",
      },
      views: [{ state: "frozen", ySplit: 8 }],
    });
    const title = `Daily Tracker · ${inst.cfg.label} · ${Calc.monthTitle(month)}`;
    ws.mergeCells("A1:N1");
    const h = ws.getCell("A1");
    h.value = title;
    h.font = { bold: true, color: { argb: "FFFFFFFF" }, size: 16 };
    h.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFEB0A1E" } };
    h.alignment = { vertical: "middle" };
    ws.getRow(1).height = 28;
    ws.mergeCells("A2:N2");
    ws.getCell("A2").value = `Generated ${new Date().toLocaleString("en-GB")} · Working days ${workingDays} · Source: Reserved Order file + Report Sheet targets`;
    ws.getCell("A2").font = { color: { argb: "FFFFFFFF" } };
    ws.getCell("A2").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC40718" } };

    const kpis = [
      ["Team target", model.team.target],
      ["Achieved (Payments)", model.team.mtd],
      ["Achievement %", model.team.monthPct],
      ["Salesmen on target", `${model.team.onPace} of ${model.team.salesmen}`],
    ];
    kpis.forEach((pair, i) => {
      const col = 1 + i * 3;
      ws.mergeCells(4, col, 4, col + 2);
      ws.getCell(4, col).value = pair[0];
      ws.getCell(4, col).font = { bold: true };
      ws.mergeCells(5, col, 5, col + 2);
      ws.getCell(5, col).value = pair[1];
      ws.getCell(5, col).font = { bold: true, size: 16 };
      const fill = ["FF0F9D76", "FF2563EB", "FFEB0A1E", "FF64748B"][i];
      ws.getCell(4, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: fill } };
      ws.getCell(4, col).font = { bold: true, color: { argb: "FFFFFFFF" } };
      ws.getCell(5, col).border = { outline: true };
    });
    ws.getCell("G5").numFmt = "0%";

    const img1 = wb.addImage({ base64: achPng, extension: "png" });
    ws.addImage(img1, { tl: { col: 0, row: 6 }, ext: { width: 920, height: 280 } });
    const img2 = wb.addImage({ base64: teamPng, extension: "png" });
    ws.addImage(img2, { tl: { col: 0, row: 22 }, ext: { width: 920, height: 260 } });
    const img3 = wb.addImage({ base64: mixPng, extension: "png" });
    ws.addImage(img3, { tl: { col: 0, row: 37 }, ext: { width: 920, height: 260 } });

    let r = 52;
    ws.getCell(`A${r}`).value = "Employee details";
    ws.getCell(`A${r}`).font = { bold: true, size: 13 };
    r += 1;
    const headers = ["Rank", "Salesman", "Center", "Target", "Working days", "Days active", "Payments", "Achievement %", "Avg per working day", "Best day", "In progress", "Cancelled", "Reversed", "Cars not updated at month end", "Result"];
    headers.forEach((label, i) => {
      const cell = ws.getCell(r, i + 1);
      cell.value = label;
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0B1324" } };
    });
    const headerRow = r;
    rows.forEach((row, idx) => {
      r += 1;
      const vals = [idx + 1, row.name, row.center, row.target, row.workingDays, row.daysActive, row.payments, row.achievement, row.avgPerDay, row.bestDay, row.inProgress, row.cancelled, row.reversed, row.notUpdated, row.result];
      vals.forEach((v, i) => {
        const cell = ws.getCell(r, i + 1);
        cell.value = v;
        cell.alignment = { horizontal: i === 1 || i === 2 || i === 9 || i === 14 ? "left" : "right" };
        if (idx % 2) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF7F9FC" } };
        cell.border = { bottom: { style: "thin", color: { argb: "FFE3E8F0" } } };
      });
      ws.getCell(r, 8).numFmt = "0%";
      const resultFill = row.result === "Ahead" ? "FF0F9D76" : row.result === "On target" ? "FF2563EB" : row.result === "Vacation" ? "FF94A3B8" : "FFEB0A1E";
      ws.getCell(r, 15).fill = { type: "pattern", pattern: "solid", fgColor: { argb: resultFill } };
      ws.getCell(r, 15).font = { bold: true, color: { argb: "FFFFFFFF" } };
    });
    r += 1;
    ws.getCell(r, 2).value = "Totals";
    ws.getCell(r, 4).value = rows.reduce((s, x) => s + x.target, 0);
    ws.getCell(r, 7).value = rows.reduce((s, x) => s + x.payments, 0);
    ws.getRow(r).font = { bold: true };
    ws.addConditionalFormatting({
      ref: `H${headerRow + 1}:H${r - 1}`,
      rules: [{ type: "dataBar", minValue: { type: "num", value: 0 }, maxValue: { type: "num", value: 1 }, color: "EB0A1E" }],
    });

    r += 2;
    ws.getCell(`A${r}`).value = "Daily heatmap";
    ws.getCell(`A${r}`).font = { bold: true };
    r += 1;
    ws.getCell(r, 1).value = "Salesman";
    days.forEach((d, i) => {
      const cell = ws.getCell(r, i + 2);
      cell.value = Number(d.slice(8));
      if (Calc.isWeekend(d)) {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
        ws.getColumn(i + 2).width = 3.2;
      } else ws.getColumn(i + 2).width = 4.2;
    });
    ws.getCell(r, days.length + 2).value = "Total";
    const heatStart = r + 1;
    people.forEach((card) => {
      r += 1;
      ws.getCell(r, 1).value = card.name;
      let tot = 0;
      days.forEach((d, i) => {
        const n = (card.heatmap && card.heatmap[d]) || ((card.dayRows || []).find((row) => row.day === d) || {}).payment || 0;
        tot += n;
        const cell = ws.getCell(r, i + 2);
        cell.value = n || "";
        if (Calc.isWeekend(d)) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
      });
      ws.getCell(r, days.length + 2).value = tot;
    });
    r += 1;
    ws.getCell(r, 1).value = "Total";
    days.forEach((d, i) => {
      ws.getCell(r, i + 2).value = people.reduce((s, card) => s + (((card.dayRows || []).find((row) => row.day === d) || {}).payment || 0), 0);
    });
    if (people.length) {
      ws.addConditionalFormatting({
        ref: `B${heatStart}:${ws.getCell(r - 1, days.length + 1).address}`,
        rules: [{ type: "colorScale", cfvo: [{ type: "min" }, { type: "percentile", value: 50 }, { type: "max" }], color: ["FFFFFF", "FECACA", "EB0A1E"] }],
      });
    }
    r += 2;
    ws.mergeCells(r, 1, r, 8);
    ws.getCell(r, 1).value = "Payment counted once per car, on the day it first reached Payment; reversed if later cancelled in the same month.";
    ws.getCell(r, 1).font = { italic: true, color: { argb: "FF64748B" } };

    [12, 28, 14, 10, 12, 12, 10, 14, 14, 18, 12, 12, 10, 16, 12].forEach((w, i) => { ws.getColumn(i + 1).width = w; });

    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const city = inst.cfg.region === "jubail" ? "Jubail" : "Jeddah";
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `Daily-Tracker-${city}-${month}.xlsx`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function bind(inst) {
    inst.el.addEventListener("click", (ev) => {
      const t = ev.target.closest("[data-dt-retry],[data-dt-refresh],[data-dt-prev],[data-dt-next],[data-dt-card],[data-dt-close],[data-dt-tab],[data-dt-export],[data-dt-export-x],[data-dt-banner-x],[data-dt-refreeze]");
      if (!t) return;
      if (t.hasAttribute("data-dt-retry") || t.hasAttribute("data-dt-refresh")) loadTracker(inst);
      else if (t.hasAttribute("data-dt-prev")) {
        let d = Calc.addDays(inst.state.day, -1);
        const min = Calc.shiftMonth(todayKey().slice(0, 7), -1) + "-01";
        if (d >= min) { inst.state.day = d; loadTracker(inst); }
      } else if (t.hasAttribute("data-dt-next")) {
        const n = Calc.addDays(inst.state.day, 1);
        if (n <= todayKey()) { inst.state.day = n; loadTracker(inst); }
      } else if (t.hasAttribute("data-dt-card")) {
        const name = t.getAttribute("data-dt-card");
        const { list, unmatched } = filterCards(inst.model, inst.state);
        const card = list.concat(unmatched).find((c) => c.name === name);
        if (card) openDrawer(inst, card);
      } else if (t.hasAttribute("data-dt-close")) closeDrawer(inst);
      else if (t.hasAttribute("data-dt-tab")) {
        inst.el.querySelectorAll("[data-dt-tab]").forEach((b) => b.classList.toggle("on", b === t));
        inst.el.querySelectorAll("[data-dt-pane]").forEach((p) => { p.hidden = p.getAttribute("data-dt-pane") !== t.getAttribute("data-dt-tab"); });
      } else if (t.hasAttribute("data-dt-export")) {
        const dlg = $("[data-dt-export-dlg]", inst.el);
        const input = $("[name=month]", inst.el);
        if (input) input.value = Calc.shiftMonth(todayKey().slice(0, 7), -1);
        if (dlg) dlg.classList.add("open");
      } else if (t.hasAttribute("data-dt-export-x")) {
        const dlg = $("[data-dt-export-dlg]", inst.el);
        if (dlg) dlg.classList.remove("open");
      } else if (t.hasAttribute("data-dt-banner-x")) {
        inst.state.bannerOff = true;
        paint(inst);
      } else if (t.hasAttribute("data-dt-refreeze")) {
        const month = ($("[name=month]", inst.el) || {}).value;
        if (month) exportMonth(inst, month, true).catch((e) => alert(e.message));
      }
    });
    inst.el.addEventListener("change", (ev) => {
      if (ev.target.matches("[data-dt-date]")) {
        let v = ev.target.value;
        if (v > todayKey()) v = todayKey();
        inst.state.day = v;
        loadTracker(inst);
      } else if (ev.target.matches("[data-dt-sort]")) {
        inst.state.sort = ev.target.value;
        paint(inst);
      } else if (ev.target.matches("[data-dt-center]")) {
        inst.state.center = ev.target.value;
        paint(inst);
      }
    });
    inst.el.addEventListener("input", (ev) => {
      if (ev.target.matches("[data-dt-search]")) {
        inst.state.search = ev.target.value;
        paint(inst);
      }
    });
    inst.el.addEventListener("submit", (ev) => {
      if (!ev.target.matches("[data-dt-export-form]")) return;
      ev.preventDefault();
      const month = ev.target.month.value;
      exportMonth(inst, month, false).catch((e) => alert(e.message));
    });
    inst.el.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape") closeDrawer(inst);
    });
  }

  if (!global.__dtEscBound) {
    global.__dtEscBound = true;
    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      instances.forEach((inst) => { if (inst.visible) closeDrawer(inst); });
    });
  }

  function matchesRegion(msg, region) {
    if (!msg || msg.type !== "reserved_orders_updated") return false;
    const r = String(msg.region || "");
    if (region === "jubail") return r === "jubail";
    return !r || r === "esal";
  }

  function startLive(inst) {
    const connect = () => {
      if (inst.stopped) return;
      try {
        const proto = location.protocol === "https:" ? "wss:" : "ws:";
        inst.ws = new WebSocket(`${proto}//${location.host}`);
      } catch {
        inst.wsTimer = setTimeout(connect, 2000);
        return;
      }
      inst.ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (matchesRegion(msg, inst.cfg.region)) loadTracker(inst, true);
          if (msg.type === "report_sheet_updated") loadTracker(inst, true);
        } catch (e) { /* ignore */ }
      };
      inst.ws.onclose = () => { inst.ws = null; if (!inst.stopped) inst.wsTimer = setTimeout(connect, 1500); };
    };
    connect();
    inst.poll = setInterval(() => {
      if (inst.visible && document.visibilityState === "visible") loadTracker(inst, true);
    }, 60000);
  }

  function mount(el, options) {
    if (!el || !Calc) return null;
    const existing = instances.find((x) => x.el === el);
    if (existing) {
      existing.visible = true;
      loadTracker(existing, true);
      return existing;
    }
    const inst = {
      el,
      cfg: {
        region: options && options.region === "jubail" ? "jubail" : "esal",
        api: String((options && options.api) || "/api/reserved-orders").replace(/\/+$/, ""),
        label: (options && options.label) || "Jeddah",
        resolveIdentity: options && options.resolveIdentity,
      },
      state: { day: todayKey(), search: "", center: "", sort: "behind", bannerOff: false },
      employees: [],
      workingDays: 22,
      visible: true,
      stopped: false,
    };
    el.classList.add("dt-root");
    bind(inst);
    startLive(inst);
    instances.push(inst);
    loadTracker(inst);
    return inst;
  }

  function setVisible(el, on) {
    const inst = instances.find((x) => x.el === el);
    if (inst) {
      inst.visible = !!on;
      if (on) loadTracker(inst, true);
    }
  }

  function refreshAll() {
    instances.forEach((inst) => loadTracker(inst, true));
  }

  global.DailyTracker = { mount, setVisible, refreshAll };
})(typeof window !== "undefined" ? window : globalThis);
