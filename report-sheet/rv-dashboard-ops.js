/* Reserved Vehicles ops upgrade · UI only (uses host helpers from index.html). */
(function (global) {
  "use strict";

  const COL = { prog: "#60a5fa", pay: "#34d399", cancel: "#fb7185", none: "#fbbf24" };
  const AR = { prog: "قيد التنفيذ", pay: "تم الفوترة", cancel: "ملغي", none: "لم يُحدَّث" };
  const EN = { prog: "In progress", pay: "Payment", cancel: "Cancelled", none: "Not updated" };

  function esc(host, v) {
    return host.escapeHtml ? host.escapeHtml(String(v == null ? "" : v)) : String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function $(host, sel) { return host.$(sel); }
  function statusBucket(order) {
    const s = String((order && order.status) || "").trim();
    if (!s) return "none";
    const low = s.toLowerCase();
    if (s === "Payment" || s === "تم الفوترة" || low === "payment") return "pay";
    if (s === "Cancelled" || s === "الغاء" || low === "cancelled" || low === "cancel") return "cancel";
    return "prog";
  }
  function initials(name) {
    const p = String(name || "").trim().split(/\s+/).filter(Boolean);
    if (!p.length) return "?";
    return ((p[0][0] || "") + (p.length > 1 ? p[p.length - 1][0] : "")).toUpperCase();
  }
  function hue(name) {
    let h = 0;
    String(name || "").split("").forEach((ch) => { h = (h * 31 + ch.charCodeAt(0)) % 360; });
    return h;
  }
  function sameEmp(host, a, b) {
    const na = host.resolveSalesmanName ? host.resolveSalesmanName(a) : a;
    const nb = host.resolveSalesmanName ? host.resolveSalesmanName(b) : b;
    const ka = host.nameKey ? host.nameKey(na || a) : String(na || a || "").toLowerCase();
    const kb = host.nameKey ? host.nameKey(nb || b) : String(nb || b || "").toLowerCase();
    return !!(ka && kb && ka === kb);
  }
  function queueAt(host, order, tier) {
    if (typeof host.rvQueueOrderAt === "function") {
      const hit = host.rvQueueOrderAt(order, tier);
      if (hit) return hit;
    }
    let list = order && order.queueOrders;
    if (!Array.isArray(list)) list = list && typeof list === "object" ? [list] : [];
    if (!list.length && Array.isArray(order && order.ahead)) list = order.ahead;
    return list[tier - 1] || null;
  }
  function inMonth(iso, ref) {
    if (!iso) return false;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return false;
    const n = ref || new Date();
    return d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth();
  }
  function inDay(iso, ref) {
    if (!iso) return false;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return false;
    const n = ref || new Date();
    return inMonth(iso, n) && d.getDate() === n.getDate();
  }
  function isPayThisMonth(order, ref) {
    if (statusBucket(order) !== "pay") return false;
    if (inMonth(order.statusChangedAt, ref)) return true;
    if (!order.statusChangedAt && !order.removed) return true;
    if (order.removed && inMonth(order.removedAt, ref)) return true;
    return false;
  }
  function isPayToday(order, ref) {
    return statusBucket(order) === "pay" && inDay(order.statusChangedAt, ref);
  }
  function fmtDate(v) {
    if (v == null || v === "") return "";
    const d = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
  }
  function monthMeta(ref) {
    const n = ref || new Date();
    const daysInMonth = new Date(n.getFullYear(), n.getMonth() + 1, 0).getDate();
    const sellingDays = Math.max(1, daysInMonth - 5);
    const dayIndex = Math.min(n.getDate(), sellingDays);
    const weekday = n.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "short", year: "numeric" });
    return { now: n, daysInMonth, sellingDays, dayIndex, weekday };
  }
  function dailyTarget(host, employee, orders) {
    const meta = monthMeta();
    const monthlyTarget = host.effectiveEmployeeTarget ? host.effectiveEmployeeTarget(employee) : Math.max(0, Number(employee && employee.target) || 0);
    const daily = sellingSafe(monthlyTarget, meta.sellingDays);
    const targetToDate = daily * meta.dayIndex;
    const mine = (orders || []).filter((o) => sameEmp(host, o.salesAdvisor, employee && employee.name));
    const achieved = mine.filter((o) => isPayThisMonth(o, meta.now)).length;
    const payToday = mine.filter((o) => isPayToday(o, meta.now)).length;
    const leftDays = Math.max(1, meta.sellingDays - meta.dayIndex);
    const needPerDay = Math.max(0, monthlyTarget - achieved) / leftDays;
    const achPct = targetToDate > 0 ? achieved / targetToDate : 0;
    const todayPct = daily > 0 ? payToday / daily : 0;
    return {
      ...meta,
      monthlyTarget,
      dailyTarget: daily,
      targetToDate,
      achieved,
      achPct,
      payToday,
      todayPct,
      needPerDay,
      leftDays,
    };
  }
  function sellingSafe(monthly, sellingDays) {
    return sellingDays > 0 ? monthly / sellingDays : 0;
  }
  function salesRawCounts(host, empName) {
    const rows = (host.slots && host.slots.sales && host.slots.sales.rows) || [];
    const meta = monthMeta();
    let profToday = 0, delToday = 0, profMonth = 0, delMonth = 0;
    const soldMonth = [];
    const same = new Map();          // each spelling is compared once, not once per row
    rows.forEach((r) => {
      const who = r._salesmanRaw || r.salesman;
      if (!same.has(who)) same.set(who, sameEmp(host, who, empName));
      if (!same.get(who)) return;
      const p = r.proformaDate;
      const v = r.deliveryDate;
      const hasV = host.hasDeliveryDate ? host.hasDeliveryDate(r) : !!(v && String(v).trim());
      if (p && inMonth(p, meta.now)) {
        profMonth += 1;
        if (inDay(p, meta.now)) profToday += 1;
      }
      if (hasV && inMonth(v, meta.now)) {
        delMonth += 1;
        if (inDay(v, meta.now)) delToday += 1;
      }
      if (p && inMonth(p, meta.now)) {
        soldMonth.push({
          vin: r.vin || "",
          product: r.product || "",
          proformaDate: p,
          deliveryDate: hasV ? v : null,
          open: !hasV,
        });
      }
    });
    return { profToday, delToday, profMonth, delMonth, soldMonth };
  }
  function filteredOrders(host, needle) {
    const data = host.getBoard() || {};
    const view = host.getView() || {};
    const q = String(needle != null ? needle : (view.search || "")).trim().toLowerCase();
    const emp = String(view.emp || "").trim();
    const entry = String(view.entry || "").trim();
    return (data.orders || []).filter((order) => {
      if (emp && !sameEmp(host, order.salesAdvisor, emp)) return false;
      if (entry && statusBucket(order) !== entry) return false;
      if (!q) return true;
      const hay = [
        order.orderNumber, order.vin, order.salesAdvisor, order.customerName, order.product,
        order.vehicle, order.status, order.statusNote, order.leaderNote, host.rvUpdatedBy(order),
      ].join(" ").toLowerCase();
      return hay.includes(q);
    });
  }
  function liveOnly(list) { return (list || []).filter((o) => !o.removed); }
  function removedOnly(list) { return (list || []).filter((o) => o.removed); }

  function fillEmpSelect(host) {
    const sel = $(host, "#rv-emp");
    if (!sel) return;
    const view = host.getView() || {};
    const cur = String(view.emp || "");
    const people = (host.employeeTargets || []).filter((e) => e && String(e.name || "").trim());
    sel.innerHTML = `<option value="">All employees</option>` + people.map((e) =>
      `<option value="${esc(host, e.name)}"${cur === e.name ? " selected" : ""}>${esc(host, e.name)}</option>`
    ).join("");
  }

  function paintHint(host) {
    const meta = monthMeta();
    const hint = $(host, "#rv-live-hint");
    if (hint) {
      hint.textContent = `${meta.weekday} · selling day ${meta.dayIndex} of ${meta.sellingDays} · last 5 days of the month excluded`;
    }
  }

  function paintCancelHints(host, live) {
    const box = $(host, "#rv-cancel-hints");
    if (!box) return;
    const view = host.getView() || {};
    const emp = String(view.emp || "").trim();
    const cancels = live.filter((o) => statusBucket(o) === "cancel");
    if (!cancels.length) {
      box.innerHTML = "";
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const rows = cancels.map((order) => {
      const q1 = queueAt(host, order, 1);
      const qNo = q1 && q1.orderNumber ? String(q1.orderNumber).trim() : "";
      const qWho = q1 && q1.salesAdvisor ? String(q1.salesAdvisor).trim() : "";
      const nextLine = qNo
        ? `Q1 · #${qNo}${qWho ? " · " + qWho : ""}`
        : "No Q1 in BO";
      const mineNext = !!(emp && qWho && sameEmp(host, emp, qWho));
      return `<div class="rv-ops-hint${mineNext ? " is-mine-next" : ""}" title="${esc(host, `${order.salesAdvisor || ""} cancelled ${order.product || order.vehicle || ""} · VIN ${order.vin || ""} · ${nextLine}`)}">
        <span class="rv-ops-hint-who" dir="auto">${esc(host, order.salesAdvisor || "Salesman")}</span>
        <span class="rv-ops-hint-car" dir="auto">${esc(host, order.product || order.vehicle || "Car")}</span>
        <span class="rv-ops-hint-vin mono">${esc(host, order.vin || "—")}</span>
        <span class="rv-ops-hint-next">${esc(host, nextLine)}</span>
        ${mineNext ? '<span class="rv-ops-tag-ok">Your next</span>' : ""}
      </div>`;
    }).join("");
    box.innerHTML = `<div class="rv-ops-hints-head">
        <div><b>Cancelled · ${cancels.length}</b><small>Next order goes to Q1</small></div>
        <button type="button" class="rv-ops-btn" data-rv-status-open="cancel">See cancelled VINs</button>
      </div>
      <div class="rv-ops-hints-list">${rows}</div>`;
  }

  function paintTiles(host, live) {
    const kpis = $(host, "#rv-kpis");
    if (!kpis) return;
    const total = live.length || 1;
    const buckets = ["prog", "pay", "cancel", "none"];
    const counts = { prog: 0, pay: 0, cancel: 0, none: 0 };
    live.forEach((o) => { counts[statusBucket(o)] += 1; });
    kpis.innerHTML = buckets.map((key) => {
      const n = counts[key];
      const pct = Math.round((n / total) * 100);
      return `<button type="button" class="rv-ops-tile rv-ops-tone-${key}" data-rv-status-open="${key}">
        <span class="rv-ops-tile-top"><span class="rv-ops-tile-lab">${esc(host, EN[key])}</span><span class="rv-ops-tile-ar" dir="rtl">${esc(host, AR[key])}</span></span>
        <strong class="rv-ops-tile-val">${n}</strong>
        <span class="rv-ops-tile-pct">${pct}% of cars</span>
        <span class="rv-ops-bar"><i style="width:${pct}%;background:${COL[key]}"></i></span>
        <span class="rv-ops-tile-cta">Open VINs →</span>
      </button>`;
    }).join("");
  }

  function achClass(pct) {
    if (pct >= 1) return "ok";
    if (pct >= 0.75) return "good";
    if (pct >= 0.5) return "mid";
    return "bad";
  }

  function paintTeam(host, allOrders) {
    const card = $(host, "#rv-team-card");
    const empCard = $(host, "#rv-emp-card");
    const view = host.getView() || {};
    const emp = String(view.emp || "").trim();
    if (empCard) empCard.hidden = !emp;
    if (card) card.hidden = !!emp;
    if (emp) {
      paintEmp(host, allOrders, emp);
      return;
    }
    if (!card) return;
    const meta = monthMeta();
    const people = (host.employeeTargets || []).filter((e) => e && String(e.name || "").trim());
    const sample = people[0] ? dailyTarget(host, people[0], allOrders) : dailyTarget(host, { name: "", target: 10 }, allOrders);
    const info = $(host, "#rv-team-info");
    if (info) {
      info.innerHTML = `Daily target = month target ÷ <b>${meta.sellingDays}</b> selling days
        (month has <b>${meta.daysInMonth}</b> days; last 5 excluded).
        Target to date = daily × day <b>${meta.dayIndex}</b>.
        Example: target 10 → <b>${(10 / meta.sellingDays).toFixed(3)}</b>/day · day ${meta.dayIndex} → <b>${((10 / meta.sellingDays) * meta.dayIndex).toFixed(2)}</b> to date.`;
    }
    const body = $(host, "#rv-team-body");
    if (!body) return;
    body.innerHTML = people.map((person) => {
      const t = dailyTarget(host, person, allOrders);
      const sales = salesRawCounts(host, person.name);
      const mine = allOrders.filter((o) => sameEmp(host, o.salesAdvisor, person.name) && !o.removed);
      const pending = mine.filter((o) => { const b = statusBucket(o); return b === "prog" || b === "none"; }).length;
      const cancelled = mine.filter((o) => statusBucket(o) === "cancel").length;
      const cls = achClass(t.achPct);
      return `<tr>
        <td><button type="button" class="rv-ops-name" data-rv-pick-emp="${esc(host, person.name)}">
          <span class="rv-av" style="--h:${hue(person.name)}">${esc(host, initials(person.name))}</span>
          <span dir="auto">${esc(host, person.name)}</span>
        </button></td>
        <td class="num">${t.monthlyTarget}</td>
        <td class="num">${t.dailyTarget.toFixed(2)}</td>
        <td class="num">${t.targetToDate.toFixed(1)}</td>
        <td class="num">${t.achieved}</td>
        <td><div class="rv-ops-ach ${cls}"><span style="width:${Math.min(100, Math.round(t.achPct * 100))}%"></span><b>${Math.round(t.achPct * 100)}%</b></div></td>
        <td class="num">${sales.profToday}</td>
        <td class="num">${sales.delToday}</td>
        <td class="num">${pending}</td>
        <td class="num">${cancelled}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="10" class="rv-muted">No employees in targets yet.</td></tr>`;
  }

  function paintEmp(host, allOrders, empName) {
    const card = $(host, "#rv-emp-card");
    if (!card) return;
    const person = (host.employeeTargets || []).find((e) => sameEmp(host, e.name, empName)) || { name: empName, target: 0 };
    const t = dailyTarget(host, person, allOrders);
    const sales = salesRawCounts(host, empName);
    const mineLive = liveOnly(allOrders).filter((o) => sameEmp(host, o.salesAdvisor, empName));
    const pending = mineLive.filter((o) => { const b = statusBucket(o); return b === "prog" || b === "none"; });
    const progN = pending.filter((o) => statusBucket(o) === "prog").length;
    const noneN = pending.filter((o) => statusBucket(o) === "none").length;
    const head = $(host, "#rv-emp-head");
    if (head) {
      head.innerHTML = `<div class="rv-ops-emp-id">
        <span class="rv-av rv-av-lg" style="--h:${hue(empName)}">${esc(host, initials(empName))}</span>
        <div>
          <h3 dir="auto">${esc(host, empName)}</h3>
          <p>Month target <b>${t.monthlyTarget}</b> ÷ <b>${t.sellingDays}</b> selling days = <b>${t.dailyTarget.toFixed(2)}</b> per day
            · target to date (day <b>${t.dayIndex}</b>) = <b>${t.targetToDate.toFixed(1)}</b></p>
        </div>
        <button type="button" class="rv-ops-btn" data-rv-pick-emp="">← All employees</button>
      </div>`;
    }
    const ring = $(host, "#rv-emp-ring");
    if (ring) {
      const pct = Math.max(0, Math.min(100, Math.round(t.achPct * 100)));
      ring.innerHTML = `<div class="rv-ops-ring" style="background:conic-gradient(${COL.pay} ${pct}%, rgba(148,163,184,.18) 0)">
        <div class="rv-ops-ring-in"><b>${pct}%</b><span>Ach %</span></div>
      </div>
      <div class="rv-ops-ring-copy">
        <p><b>${t.achieved}</b> cars in Payment vs <b>${t.targetToDate.toFixed(1)}</b> target</p>
        <p>Needs <b>${t.needPerDay.toFixed(2)}</b> per day for the <b>${t.leftDays}</b> selling days left</p>
      </div>`;
    }
    const boxes = $(host, "#rv-emp-boxes");
    if (boxes) {
      boxes.innerHTML = [
        ["Today proforma", `${sales.profToday}`, `This month ${sales.profMonth}`],
        ["Today delivered", `${sales.delToday}`, `This month ${sales.delMonth}`],
        ["Today vs daily", `${t.payToday} / ${t.dailyTarget.toFixed(2)}`, `${Math.round(t.todayPct * 100)}% of daily`],
        ["Pending", `${pending.length}`, `${progN} in progress · ${noneN} not updated`],
      ].map(([lab, val, sub]) => `<div class="rv-ops-mini"><span>${esc(host, lab)}</span><strong>${esc(host, val)}</strong><small>${esc(host, sub)}</small></div>`).join("");
    }
    const sold = $(host, "#rv-emp-sold");
    if (sold) {
      const rows = sales.soldMonth.slice(0, 80);
      sold.innerHTML = rows.length
        ? `<table><thead><tr><th>VIN</th><th>Car</th><th>Proforma (P)</th><th>Delivered (V)</th></tr></thead><tbody>${rows.map((r) =>
          `<tr><td class="rv-vin">${esc(host, r.vin || "—")}</td><td>${esc(host, r.product || "—")}</td><td>${esc(host, fmtDate(r.proformaDate) || "—")}</td><td>${esc(host, r.open ? "Open" : (fmtDate(r.deliveryDate) || "—"))}</td></tr>`
        ).join("")}</tbody></table>`
        : `<p class="foot">No Sales Raw proforma rows this month for this employee.</p>`;
    }
    const pend = $(host, "#rv-emp-pending");
    if (pend) {
      pend.innerHTML = pending.length
        ? `<table><thead><tr><th>VIN</th><th>Car</th><th>Status</th><th>Time left</th></tr></thead><tbody>${pending.map((o) => {
          const b = statusBucket(o);
          return `<tr>
            <td class="rv-vin">${esc(host, o.vin || "—")}</td>
            <td>${esc(host, o.product || o.vehicle || "—")}</td>
            <td><span class="rv-ops-pill ${b}">${esc(host, o.status || EN[b])}</span></td>
            <td class="rv-timer" data-date="${esc(host, o.expiryDisplay || "")}" data-deadline="${esc(host, o.deadline || "")}">${esc(host, host.rvRemain(o.deadline) || "—")}</td>
          </tr>`;
        }).join("")}</tbody></table>`
        : `<p class="foot">No pending cars for this employee.</p>`;
    }
  }

  function paintChips(host, live) {
    const box = $(host, "#rv-entry-chips");
    if (!box) return;
    const view = host.getView() || {};
    const cur = String(view.entry || "");
    const counts = { "": live.length, prog: 0, pay: 0, cancel: 0, none: 0 };
    live.forEach((o) => { counts[statusBucket(o)] += 1; });
    const items = [
      ["", "All", counts[""]],
      ["prog", EN.prog, counts.prog],
      ["pay", EN.pay, counts.pay],
      ["cancel", EN.cancel, counts.cancel],
      ["none", EN.none, counts.none],
    ];
    box.innerHTML = items.map(([key, lab, n]) =>
      `<button type="button" class="rv-ops-chip${cur === key ? " is-on" : ""}" data-rv-entry-chip="${key}">${esc(host, lab)} <b>${n}</b></button>`
    ).join("");
  }

  function statusPill(host, order) {
    const b = statusBucket(order);
    const label = order.status || EN[b];
    return `<span class="rv-ops-pill ${b}">${esc(host, label)}</span>`;
  }

  function paintLiveTable(host, needle) {
    const table = $(host, "#rv-live-table");
    if (!table) return;
    const data = host.getBoard() || {};
    const mode = host.getSheetMode();
    const pool = filteredOrders(host, needle);
    const list = mode === "removed" ? removedOnly(pool) : liveOnly(pool);
    const meta = $(host, "#rv-live-meta");
    if (meta) {
      meta.textContent = mode === "removed"
        ? `${list.length} sold VIN row(s)`
        : `${list.length} employee entr${list.length === 1 ? "y" : "ies"} · follows employee + chips + search`;
    }
    if (mode === "removed") {
      table.innerHTML = list.length
        ? `<div class="rv-ops-scroll"><table><thead><tr><th>Sold as</th><th>Salesman</th><th>Customer</th><th>Order</th><th>Product</th><th>VIN</th><th>Last status</th><th>Invoice (V)</th><th>Where</th></tr></thead><tbody>${list.slice(0, 300).map((order) =>
          `<tr class="rv-row-removed" data-rv-sold="${esc(host, order.vin || "")}" style="cursor:pointer">
            <td><strong>${esc(host, order.soldLabel || order.soldKind || "Sold")}</strong></td>
            <td>${esc(host, order.salesAdvisor || "—")}</td>
            <td>${esc(host, order.customerName || "—")}</td>
            <td>${esc(host, order.orderNumber || "—")}</td>
            <td>${esc(host, order.product || order.vehicle || "—")}</td>
            <td class="rv-vin">${esc(host, order.vin || "—")}</td>
            <td>${esc(host, order.status || "—")}</td>
            <td>${esc(host, order.invoiceDate || "—")}</td>
            <td>${order.rtlFound ? "RTL" : "—"}${order.salesFound ? (order.rtlFound ? " + Sales Raw" : "Sales Raw") : ""}</td>
          </tr>`
        ).join("")}</tbody></table></div>`
        : `<p class="foot">No sold VINs yet.</p>`;
      return;
    }
    table.innerHTML = list.length
      ? `<div class="rv-ops-scroll"><table><thead><tr>
          <th>Q</th><th>Order</th><th>VIN</th><th>Car</th><th>Salesman</th><th>Employee entry</th><th>Note</th><th>Updated</th><th>Proforma (P)</th><th>Delivered (V)</th>
        </tr></thead><tbody>${list.slice(0, 400).map((order) => {
          const q1 = queueAt(host, order, 1);
          const qLabel = order.boQueuePosition != null ? `#${order.boQueuePosition}` : (order.queueNumber != null ? String(order.queueNumber) : (q1 && q1.queueNumber != null ? String(q1.queueNumber) : "—"));
          const sales = typeof host.findSalesRawDetailForVin === "function" ? host.findSalesRawDetailForVin(order.vin) : null;
          const pDate = (order.proformaDate && fmtDate(order.proformaDate)) || (sales && sales.proformaDate ? fmtDate(sales.proformaDate) : "");
          const delivered = sales && host.hasDeliveryDate && host.hasDeliveryDate(sales);
          const vDate = delivered ? fmtDate(sales.deliveryDate) : (sales ? "Open" : "—");
          const who = host.rvUpdatedBy(order);
          const when = order.statusChangedDisplay || order.statusNoteDisplay || "";
          const updated = who ? `${who}${when ? " · " + when : ""}` : "No entry yet";
          const b = statusBucket(order);
          return `<tr class="${b === "cancel" ? "rv-row-cancel" : ""}">
            <td class="num">${esc(host, qLabel)}</td>
            <td class="rv-ord">${esc(host, order.orderNumber || "—")}</td>
            <td class="rv-vin">${esc(host, order.vin || "—")}</td>
            <td>${esc(host, order.product || order.vehicle || "—")}</td>
            <td><span class="rv-who"><span class="rv-av" style="--h:${hue(order.salesAdvisor)}">${esc(host, initials(order.salesAdvisor))}</span><span dir="auto">${esc(host, order.salesAdvisor || "—")}</span></span></td>
            <td>${statusPill(host, order)}</td>
            <td dir="auto" title="${esc(host, order.statusNote || "")}">${esc(host, order.statusNote || "—")}</td>
            <td>${esc(host, updated)}</td>
            <td>${esc(host, pDate || "—")}</td>
            <td>${esc(host, vDate)}</td>
          </tr>`;
        }).join("")}</tbody></table></div>`
      : `<p class="foot">No live rows match this employee / chip / search.</p>`;
  }

  function paintMarketing(host) {
    const data = host.getBoard() || {};
    const mkt = $(host, "#rv-mkt-rows");
    const mktCount = $(host, "#rv-mkt-count");
    const history = $(host, "#rv-history");
    if (!mkt || !history) return;
    const mktQuery = String(($(host, "#rv-mkt-search") || {}).value || "").trim().toLowerCase();
    const requests = (data.requests || []).filter((item) => !mktQuery || `${item.orderNumber} ${item.advisorName} ${item.display || item.at} ${item.doneBy || ""} ${(item.fields || []).map((f) => `${f.label} ${f.value}`).join(" ")}`.toLowerCase().includes(mktQuery));
    if (mktCount) {
      mktCount.textContent = requests.length
        ? `${requests.filter((item) => !item.cancelled && !item.done).length} open · ${requests.filter((item) => item.done).length} done · Wide to check · Done for employee`
        : "Wide to review · Done stamps the employee side";
    }
    mkt.innerHTML = requests.length
      ? `<table><thead><tr><th>Order</th><th>Advisor</th><th>When</th><th>Actions</th></tr></thead><tbody>${requests.slice(0, 80).map((item) => {
        const done = item.done === true;
        const cancelled = item.cancelled === true;
        const wideBtn = `<button type="button" class="rv-mkt-wide-btn" data-rv-mkt-wide="${esc(host, item.id || "")}" data-rv-mkt-order="${esc(host, item.orderNumber || "")}">Wide</button>`;
        const status = cancelled
          ? `<span class="rv-mkt-stamp" style="border-color:rgba(148,163,184,.4);background:rgba(148,163,184,.12);color:#64748b">Cancelled</span>`
          : done
            ? `<span class="rv-mkt-stamp" title="${esc(host, item.doneDisplay || item.doneAt || "")}">Done · ${esc(host, item.doneBy || "Leader")}</span>`
            : `<button type="button" class="rv-mkt-done-btn" data-rv-mkt-done="${esc(host, item.id || "")}" data-rv-mkt-order="${esc(host, item.orderNumber || "")}">Done</button>`;
        return `<tr class="${cancelled ? "is-cancelled" : ""}${done ? " is-done" : ""}">
          <td>${esc(host, item.orderNumber || "—")}</td>
          <td>${esc(host, item.advisorName || "—")}</td>
          <td>${esc(host, item.display || (item.at ? new Date(item.at).toLocaleString() : "—"))}</td>
          <td><div class="rv-mkt-actions">${wideBtn}${status}</div></td>
        </tr>`;
      }).join("")}</tbody></table>`
      : `<p class="foot">No marketing orders sent yet.</p>`;

    const historyQuery = String(($(host, "#rv-history-search") || {}).value || "").trim().toLowerCase();
    const orders = data.orders || [];
    const moveByVin = new Map(((data.movement && data.movement.rows) || []).map((row) => [String(row.vin || "").toUpperCase(), row]));
    const assignments = orders.filter((order) => {
      const move = moveByVin.get(String(order.vin || "").toUpperCase());
      const hay = `${order.vin} ${order.salesAdvisor} ${order.orderNumber} ${order.status} ${move ? move.previousEmployee : ""}`;
      return !historyQuery || hay.toLowerCase().includes(historyQuery);
    });
    const historyCount = $(host, "#rv-history-count");
    const liveN = liveOnly(orders).length;
    const remN = removedOnly(orders).length;
    if (historyCount) historyCount.textContent = `${liveN} live · ${remN} removed · who has the VIN on reserved orders`;
    const pageSize = 10;
    let page = host.getHistoryPage();
    const pages = Math.max(1, Math.ceil(assignments.length / pageSize));
    if (page > pages) { page = pages; host.setHistoryPage(page); }
    const slice = assignments.slice((page - 1) * pageSize, page * pageSize);
    history.innerHTML = slice.length
      ? `<table><thead><tr><th>VIN</th><th>With</th><th>Order</th><th>Last status</th><th></th></tr></thead><tbody>${slice.map((order) => {
        const move = moveByVin.get(String(order.vin || "").toUpperCase());
        const was = move && move.previousEmployee && move.previousEmployee !== order.salesAdvisor ? move.previousEmployee : "";
        return `<tr>
          <td class="rv-vin">${esc(host, order.vin || "—")}</td>
          <td>${esc(host, order.salesAdvisor || "—")}${was ? `<div class="rv-was">was ${esc(host, was)}</div>` : ""}</td>
          <td>${esc(host, order.orderNumber || "—")}</td>
          <td>${esc(host, order.status || "—")}</td>
          <td><span class="rv-move ${order.removed ? "rv-move-removed" : "rv-move-new"}">${order.removed ? "Removed" : "Live"}</span></td>
        </tr>`;
      }).join("")}</tbody></table>
      <div class="rv-pager"><button type="button" data-rv-hist="-1" ${page <= 1 ? "disabled" : ""}>Prev</button><span>${page} / ${pages}</span><button type="button" data-rv-hist="1" ${page >= pages ? "disabled" : ""}>Next</button></div>`
      : `<p class="foot">${data._error || "No VIN assignments on this sheet yet."}</p>`;
  }

  function openStatusWide(host, bucket) {
    const box = $(host, "#rv-status-wide");
    const title = $(host, "#rv-status-wide-title");
    const sub = $(host, "#rv-status-wide-sub");
    const body = $(host, "#rv-status-wide-body");
    if (!box || !body) return;
    const view = host.getView() || {};
    const needle = view.search || "";
    // Temporarily ignore entry chip so the tile shows its full bucket
    const saved = view.entry;
    host.setView({ entry: bucket });
    const rows = liveOnly(filteredOrders(host, needle));
    host.setView({ entry: saved });
    if (title) title.textContent = `${EN[bucket] || bucket} · ${rows.length}`;
    if (sub) sub.textContent = AR[bucket] || "";
    const lastHead = bucket === "cancel" ? "Next order (Q1)" : bucket === "pay" ? "Delivered (V)" : "Time left";
    body.innerHTML = `<div class="rv-ops-scroll"><table><thead><tr>
      <th>VIN</th><th>Car</th><th>Order · Q</th><th>Assigned to</th><th>Customer</th><th>Note</th><th>Updated</th><th>${esc(host, lastHead)}</th>
    </tr></thead><tbody>${rows.map((order) => {
      const q1 = queueAt(host, order, 1);
      const qBit = q1 && q1.orderNumber ? `#${q1.orderNumber}` : "—";
      const who = host.rvUpdatedBy(order);
      const when = order.statusChangedDisplay || "";
      let last = "—";
      if (bucket === "cancel") {
        last = q1 && q1.orderNumber
          ? `#${q1.orderNumber}${q1.salesAdvisor ? " · " + q1.salesAdvisor : ""}`
          : "No Q1";
      } else if (bucket === "pay") {
        const sales = host.findSalesRawDetailForVin ? host.findSalesRawDetailForVin(order.vin) : null;
        const delivered = sales && host.hasDeliveryDate && host.hasDeliveryDate(sales);
        last = delivered ? fmtDate(sales.deliveryDate) : (sales ? "Open" : "—");
      } else {
        last = host.rvRemain(order.deadline) || "—";
      }
      return `<tr>
        <td class="rv-vin">${esc(host, order.vin || "—")}</td>
        <td>${esc(host, order.product || order.vehicle || "—")}</td>
        <td>${esc(host, order.orderNumber || "—")} · ${esc(host, qBit)}</td>
        <td><span class="rv-who"><span class="rv-av" style="--h:${hue(order.salesAdvisor)}">${esc(host, initials(order.salesAdvisor))}</span><span dir="auto">${esc(host, order.salesAdvisor || "—")}</span></span></td>
        <td dir="auto">${esc(host, order.customerName || "—")}</td>
        <td dir="auto">${esc(host, order.statusNote || "—")}</td>
        <td>${esc(host, who ? `${who}${when ? " · " + when : ""}` : "No entry yet")}</td>
        <td>${esc(host, last)}</td>
      </tr>`;
    }).join("") || `<tr><td colspan="8" class="rv-muted">No cars in this status.</td></tr>`}</tbody></table></div>`;
    box.hidden = false;
  }

  function closeStatusWide(host) {
    const box = $(host, "#rv-status-wide");
    if (box) box.hidden = true;
  }

  function paint(needle, host) {
    if (!host || !host.$) return;
    const data = host.getBoard() || {};
    const updated = $(host, "#rv-updated");
    if (updated) updated.textContent = data.updatedAt ? new Date(data.updatedAt).toLocaleString() : "No push yet";
    const dash = $(host, "#rv-dash");
    if (dash) dash.classList.remove("is-snapshot");
    document.querySelectorAll("[data-rv-sheet]").forEach((btn) => {
      btn.classList.toggle("is-on", btn.getAttribute("data-rv-sheet") === host.getSheetMode());
    });
    fillEmpSelect(host);
    paintHint(host);
    const view = host.getView() || {};
    const search = needle != null ? needle : (view.search || "");
    // For overview tiles/hints/team use emp+search but not entry chip
    const savedEntry = view.entry;
    host.setView({ entry: "" });
    const overview = filteredOrders(host, search);
    host.setView({ entry: savedEntry });
    const liveOverview = liveOnly(overview);
    paintCancelHints(host, liveOverview);
    paintTiles(host, liveOverview);
    paintTeam(host, data.orders || []);
    paintChips(host, liveOnly(overview));
    paintLiveTable(host, search);
    paintMarketing(host);
  }

  function bind(host) {
    const root = $(host, "#rv-dash");
    if (!root || root.dataset.rvOpsBound) return;
    root.dataset.rvOpsBound = "1";
    const emp = $(host, "#rv-emp");
    if (emp) {
      emp.addEventListener("change", () => {
        host.setView({ emp: emp.value || "" });
        paint(null, host);
      });
    }
    root.addEventListener("click", (e) => {
      if (e.target === $(host, "#rv-status-wide")) { closeStatusWide(host); return; }
      if (e.target.closest("#rv-status-wide-close")) { closeStatusWide(host); return; }
      const open = e.target.closest("[data-rv-status-open]");
      if (open) { openStatusWide(host, open.getAttribute("data-rv-status-open") || "prog"); return; }
      const pick = e.target.closest("[data-rv-pick-emp]");
      if (pick) {
        const name = pick.getAttribute("data-rv-pick-emp") || "";
        host.setView({ emp: name });
        const sel = $(host, "#rv-emp");
        if (sel) sel.value = name;
        paint(null, host);
        return;
      }
      const chip = e.target.closest("[data-rv-entry-chip]");
      if (chip) {
        host.setView({ entry: chip.getAttribute("data-rv-entry-chip") || "" });
        paint(null, host);
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const box = $(host, "#rv-status-wide");
      if (box && !box.hidden) closeStatusWide(host);
    });
  }

  global.RvDashOps = {
    paint,
    bind,
    statusBucket,
    dailyTarget,
    openStatusWide,
    closeStatusWide,
    COL,
  };
})(window);
