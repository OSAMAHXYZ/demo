/**
 * Daily Tracker calculations (pure). Used by the dashboard and the Excel export.
 * Day keys come from localStamp() (Asia/Riyadh), never toISOString().
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.DailyTrackerCalc = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const PROGRESS_STATUS = "Payment";
  const EMPLOYEE_STATUSES = ["Payment", "In progress", "Cancelled"];
  const WEEKEND = { 5: true, 6: true }; // Fri, Sat (UTC date-only weekday)

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function dayKeyFromStamp(value) {
    const text = String(value == null ? "" : value).trim();
    const m = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[1]}-${m[2]}-${m[3]}` : "";
  }

  function monthKeyFromDay(day) {
    return String(day || "").slice(0, 7);
  }

  function shiftMonth(month, delta) {
    const m = String(month || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return "";
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + Number(delta || 0), 1));
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}`;
  }

  function weekdayUtc(day) {
    const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return -1;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay();
  }

  function isWeekend(day) {
    const wd = weekdayUtc(day);
    return wd === 5 || wd === 6;
  }

  function addDays(day, n) {
    const m = String(day || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return "";
    const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + Number(n || 0)));
    return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
  }

  function daysInMonth(month) {
    const m = String(month || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return 0;
    return new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate();
  }

  function monthDays(month) {
    const n = daysInMonth(month);
    const out = [];
    for (let d = 1; d <= n; d += 1) out.push(`${month}-${pad2(d)}`);
    return out;
  }

  function workingDaysThrough(month, throughDay) {
    const cap = throughDay && throughDay.slice(0, 7) === month ? throughDay : `${month}-31`;
    return monthDays(month).filter((day) => day <= cap && !isWeekend(day));
  }

  function lastWorkingDays(throughDay, count) {
    const out = [];
    let day = throughDay;
    let guard = 0;
    while (out.length < count && guard < 60) {
      if (!isWeekend(day)) out.push(day);
      day = addDays(day, -1);
      guard += 1;
      if (!day) break;
    }
    return out.reverse();
  }

  function normalizeMatch(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
      .replace(/\bal[-\s]+/g, "al");
  }

  function vinKey(event) {
    const vin = String((event && event.vin) || "").trim().toUpperCase().replace(/\s+/g, "");
    if (vin && vin !== "VINNOTFOUND" && vin !== "VIN NOT FOUND") return `vin:${vin}`;
    const key = String((event && event.key) || "").trim();
    if (key) return `key:${key}`;
    const order = String((event && event.orderNumber) || "").trim().toLowerCase();
    return order ? `order:${order}` : "";
  }

  function statusName(value) {
    const raw = String(value || "").trim();
    const hit = EMPLOYEE_STATUSES.find((s) => s.toLowerCase() === raw.toLowerCase());
    return hit || raw;
  }

  function isEmployeeStatus(value) {
    return EMPLOYEE_STATUSES.some((s) => s.toLowerCase() === String(value || "").trim().toLowerCase());
  }

  function effectiveTarget(employee) {
    if (!employee || employee.vacation) return 0;
    return Math.max(0, Number(employee.target) || 0);
  }

  function paceBand(ratio) {
    if (!Number.isFinite(ratio)) return "behind";
    if (ratio >= 1.1) return "ahead";
    if (ratio >= 0.9) return "onpace";
    return "behind";
  }

  function paceLabel(band) {
    return band === "ahead" ? "Ahead" : band === "onpace" ? "On pace" : "Behind";
  }

  function monthTitle(month) {
    const m = String(month || "").match(/^(\d{4})-(\d{2})$/);
    if (!m) return month || "";
    const names = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    return `${names[Number(m[2]) - 1] || m[2]} ${m[1]}`;
  }

  function parseHour(stamp) {
    const m = String(stamp || "").match(/T(\d{2}):/);
    return m ? Number(m[1]) : -1;
  }

  function parseMinute(stamp) {
    const m = String(stamp || "").match(/T\d{2}:(\d{2})/);
    return m ? Number(m[1]) : 0;
  }

  function clockLabel(stamp) {
    const hour = parseHour(stamp);
    if (hour < 0) return "";
    const min = pad2(parseMinute(stamp));
    const ap = hour >= 12 ? "PM" : "AM";
    const h = hour % 12 || 12;
    return `${h}:${min} ${ap}`;
  }

  function identityKey(name, resolveIdentity) {
    if (typeof resolveIdentity === "function") {
      try {
        const id = resolveIdentity(name);
        if (id && id.canonical) return normalizeMatch(id.canonical);
      } catch (e) { /* ignore */ }
    }
    return normalizeMatch(name);
  }

  function staffMaps(staff) {
    const byAdvisor = new Map();
    const byName = new Map();
    (staff || []).forEach((person) => {
      if (!person) return;
      if (person.matchedSalesman) byAdvisor.set(normalizeMatch(person.matchedSalesman), person);
      if (person.name) {
        byAdvisor.set(normalizeMatch(person.name), person);
        byName.set(normalizeMatch(person.name), person);
      }
    });
    return { byAdvisor, byName };
  }

  /**
   * First Payment in the month counts once. Latest Cancelled in the same month reverses it.
   */
  function paymentLedger(events, month) {
    const byCar = new Map();
    (events || []).forEach((event) => {
      const day = dayKeyFromStamp(event && event.changedAt);
      if (!day || day.slice(0, 7) !== month) return;
      const status = statusName(event.status);
      if (status !== PROGRESS_STATUS && status !== "Cancelled" && status !== "In progress") return;
      const id = vinKey(event);
      if (!id) return;
      const row = byCar.get(id) || {
        id,
        vin: event.vin || "",
        key: event.key || "",
        orderNumber: event.orderNumber || "",
        salesAdvisor: event.salesAdvisor || "",
        firstPaymentDay: "",
        firstPaymentAt: "",
        latestStatus: "",
        latestAt: "",
        reversed: false,
      };
      if (!row.latestAt || String(event.changedAt) >= row.latestAt) {
        row.latestAt = event.changedAt;
        row.latestStatus = status;
      }
      if (status === PROGRESS_STATUS) {
        if (!row.firstPaymentAt || String(event.changedAt) < row.firstPaymentAt) {
          row.firstPaymentAt = event.changedAt;
          row.firstPaymentDay = day;
          if (!row.salesAdvisor) row.salesAdvisor = event.salesAdvisor || "";
        }
      }
      byCar.set(id, row);
    });
    const cars = Array.from(byCar.values()).filter((row) => row.firstPaymentDay);
    cars.forEach((row) => {
      row.reversed = row.latestStatus === "Cancelled";
    });
    return cars;
  }

  function activityForDay(events, day) {
    const counts = { Payment: 0, "In progress": 0, Cancelled: 0 };
    let first = "";
    let last = "";
    (events || []).forEach((event) => {
      if (dayKeyFromStamp(event && event.changedAt) !== day) return;
      const status = statusName(event.status);
      if (!isEmployeeStatus(status)) return;
      counts[status] += 1;
      const at = event.changedAt;
      if (!first || at < first) first = at;
      if (!last || at > last) last = at;
    });
    return { counts, first, last, firstLabel: clockLabel(first), lastLabel: clockLabel(last) };
  }

  function matchAdvisorToEmployee(advisorName, employees, staff, resolveIdentity) {
    const maps = staffMaps(staff);
    const staffHit = maps.byAdvisor.get(normalizeMatch(advisorName));
    const raw = staffHit && staffHit.matchedSalesman ? staffHit.name : advisorName;
    const key = identityKey(raw, resolveIdentity) || identityKey(advisorName, resolveIdentity);
    const list = employees || [];
    let hit = list.find((e) => identityKey(e.name, resolveIdentity) === key);
    if (!hit) hit = list.find((e) => normalizeMatch(e.name) === normalizeMatch(advisorName));
    if (!hit && staffHit) hit = list.find((e) => normalizeMatch(e.name) === normalizeMatch(staffHit.name));
    return { employee: hit || null, staff: staffHit || null, key, displayName: (hit && hit.name) || (staffHit && staffHit.name) || advisorName };
  }

  function buildCard({
    employee,
    advisor,
    staffPerson,
    unmatched,
    day,
    month,
    workingDays,
    workdaysSoFar,
    workdaysBefore,
    cars,
    events,
    nowStamp,
  }) {
    const vacation = !!(employee && employee.vacation) || (employee && effectiveTarget(employee) === 0 && employee.vacation);
    const target = employee ? effectiveTarget(employee) : 0;
    const name = (employee && employee.name) || (advisor && advisor.salesAdvisor) || "Salesman";
    const center = (staffPerson && staffPerson.center) || (advisor && advisor.center) || "";
    const mine = cars.filter((car) => car);
    const counted = mine.filter((car) => !car.reversed);
    const reversed = mine.filter((car) => car.reversed);
    const todayPays = counted.filter((car) => car.firstPaymentDay === day).length;
    const beforePays = counted.filter((car) => car.firstPaymentDay < day).length;
    const mtd = counted.length;
    const daysCap = Math.max(1, Number(workingDays) || 22);
    const dailyBase = target / daysCap;
    const elapsed = Math.min(daysCap, workdaysSoFar.length);
    const beforeCount = workdaysBefore.length;
    const requiredToday = dailyBase + Math.max(0, dailyBase * beforeCount - beforePays);
    const monthPct = target > 0 ? mtd / target : 0;
    const todayPct = requiredToday > 0 ? todayPays / requiredToday : 0;
    const expectedByNow = dailyBase * elapsed;
    const pace = expectedByNow > 0 ? mtd / expectedByNow : 0;
    const remainingDays = Math.max(0, daysCap - elapsed);
    const neededPerRemainingDay = remainingDays > 0 ? Math.max(0, target - mtd) / remainingDays : Math.max(0, target - mtd);
    const onVacation = !!(employee && employee.vacation) || (employee && Number(employee.target) > 0 === false && employee.vacation);
    const vac = !!(employee && employee.vacation);
    const band = vac ? "vacation" : paceBand(pace);
    const activity = activityForDay(events, day);
    const assigned = advisor ? Number(advisor.assigned) || 0 : 0;
    const notUpdated = advisor ? Number(advisor.notUpdated) || 0 : 0;
    const bars = lastWorkingDays(day, 10).map((d) => ({
      day: d,
      count: counted.filter((car) => car.firstPaymentDay === d).length,
    }));
    const isToday = nowStamp && dayKeyFromStamp(nowStamp) === day;
    const hourNow = nowStamp ? parseHour(nowStamp) : -1;
    const noUpdateToday = !activity.last;
    const alertBehind = !vac && band === "behind" && isToday && noUpdateToday && hourNow >= 13;
    const dayRows = workingDaysThrough(month, day).map((d) => {
      const act = activityForDay(events, d);
      const pay = counted.filter((car) => car.firstPaymentDay === d).length;
      return {
        day: d,
        payment: pay,
        inProgress: act.counts["In progress"],
        cancelled: act.counts.Cancelled,
        first: act.firstLabel,
        last: act.lastLabel,
        dailyPct: requiredToday > 0 ? pay / (dailyBase || requiredToday) : 0,
      };
    });
    let running = 0;
    dayRows.forEach((row) => {
      running += row.payment;
      row.running = running;
      row.dailyPct = dailyBase > 0 ? row.payment / dailyBase : 0;
    });
    return {
      name,
      center,
      unmatched: !!unmatched,
      vacation: vac,
      target,
      dailyBase,
      requiredToday,
      todayPays,
      mtd,
      reversed: reversed.length,
      monthPct,
      todayPct,
      expectedByNow,
      pace,
      band,
      paceLabel: vac ? "On vacation" : paceLabel(band),
      workingDays: daysCap,
      elapsed,
      remainingDays,
      neededPerRemainingDay,
      assigned,
      notUpdated,
      activity,
      bars,
      alertBehind,
      dayRows,
      events: (events || []).slice().sort((a, b) => String(a.changedAt).localeCompare(String(b.changedAt))),
      byStatus: (advisor && advisor.byStatus) || {},
    };
  }

  function computeTracker(input) {
    const day = dayKeyFromStamp(input && input.day) || String((input && input.day) || "");
    const month = monthKeyFromDay(day);
    const workingDays = Math.max(1, Number(input && input.workingDays) || 22);
    const employees = Array.isArray(input && input.employees) ? input.employees : [];
    const events = Array.isArray(input && input.events) ? input.events : [];
    const advisors = Array.isArray(input && input.advisors) ? input.advisors : [];
    const staff = Array.isArray(input && input.staff) ? input.staff : [];
    const resolveIdentity = input && input.resolveIdentity;
    const nowStamp = (input && input.nowStamp) || "";
    const workdaysSoFar = workingDaysThrough(month, day);
    const workdaysBefore = workdaysSoFar.filter((d) => d < day);
    const cars = paymentLedger(events, month);
    const usedEmployees = new Set();
    const cards = [];
    const unmatched = [];

    function eventsForAdvisor(advisorName, staffPerson, employee) {
      const keys = new Set();
      [advisorName, staffPerson && staffPerson.name, staffPerson && staffPerson.matchedSalesman, employee && employee.name]
        .filter(Boolean)
        .forEach((n) => keys.add(normalizeMatch(n)));
      return events.filter((event) => keys.has(normalizeMatch(event.salesAdvisor)));
    }

    function carsForAdvisor(advisorName, staffPerson, employee) {
      const keys = new Set();
      [advisorName, staffPerson && staffPerson.name, staffPerson && staffPerson.matchedSalesman, employee && employee.name]
        .filter(Boolean)
        .forEach((n) => keys.add(normalizeMatch(n)));
      return cars.filter((car) => keys.has(normalizeMatch(car.salesAdvisor)));
    }

    advisors.forEach((advisor) => {
      const name = advisor && advisor.salesAdvisor;
      if (!name || /^(unassigned|not assigned|salesman name)$/i.test(String(name).trim())) return;
      const match = matchAdvisorToEmployee(name, employees, staff, resolveIdentity);
      const ev = eventsForAdvisor(name, match.staff, match.employee);
      const owned = carsForAdvisor(name, match.staff, match.employee);
      if (!match.employee) {
        unmatched.push(buildCard({
          employee: null,
          advisor,
          staffPerson: match.staff,
          unmatched: true,
          day,
          month,
          workingDays,
          workdaysSoFar,
          workdaysBefore,
          cars: owned,
          events: ev,
          nowStamp,
        }));
        return;
      }
      usedEmployees.add(identityKey(match.employee.name, resolveIdentity) || normalizeMatch(match.employee.name));
      cards.push(buildCard({
        employee: match.employee,
        advisor,
        staffPerson: match.staff,
        unmatched: false,
        day,
        month,
        workingDays,
        workdaysSoFar,
        workdaysBefore,
        cars: owned,
        events: ev,
        nowStamp,
      }));
    });

    employees.forEach((employee) => {
      const key = identityKey(employee.name, resolveIdentity) || normalizeMatch(employee.name);
      if (!key || usedEmployees.has(key)) return;
      if (/^not assigned$/i.test(String(employee.name || "").trim())) return;
      if (/^Employee\s*\d+$/i.test(String(employee.name || "").trim())) return;
      const staffPerson = staffMaps(staff).byName.get(normalizeMatch(employee.name)) || null;
      const fakeAdvisor = { salesAdvisor: employee.name, assigned: 0, notUpdated: 0, byStatus: {}, center: staffPerson && staffPerson.center };
      cards.push(buildCard({
        employee,
        advisor: fakeAdvisor,
        staffPerson,
        unmatched: false,
        day,
        month,
        workingDays,
        workdaysSoFar,
        workdaysBefore,
        cars: carsForAdvisor(employee.name, staffPerson, employee),
        events: eventsForAdvisor(employee.name, staffPerson, employee),
        nowStamp,
      }));
    });

    const ranked = cards.filter((c) => !c.vacation);
    const teamTarget = ranked.reduce((s, c) => s + c.target, 0);
    const teamMtd = ranked.reduce((s, c) => s + c.mtd, 0);
    const teamToday = ranked.reduce((s, c) => s + c.todayPays, 0);
    const teamRequired = ranked.reduce((s, c) => s + c.requiredToday, 0);
    const teamAssigned = ranked.reduce((s, c) => s + c.assigned, 0);
    const teamNotUpdated = ranked.reduce((s, c) => s + c.notUpdated, 0);
    const updatedToday = ranked.filter((c) => c.activity && (c.activity.counts.Payment + c.activity.counts["In progress"] + c.activity.counts.Cancelled) > 0).length;
    const onPace = ranked.filter((c) => c.band === "ahead" || c.band === "onpace").length;

    return {
      PROGRESS_STATUS,
      day,
      month,
      monthTitle: monthTitle(month),
      workingDays,
      workdaysSoFar: workdaysSoFar.length,
      cards,
      unmatched,
      team: {
        target: teamTarget,
        mtd: teamMtd,
        today: teamToday,
        requiredToday: teamRequired,
        assigned: teamAssigned,
        notUpdated: teamNotUpdated,
        updatedToday,
        salesmen: ranked.length,
        onPace,
        monthPct: teamTarget > 0 ? teamMtd / teamTarget : 0,
        todayPct: teamRequired > 0 ? teamToday / teamRequired : 0,
      },
    };
  }

  function sortCards(cards, mode) {
    const list = (cards || []).slice();
    if (mode === "best") {
      list.sort((a, b) => (b.monthPct - a.monthPct) || a.name.localeCompare(b.name));
    } else if (mode === "today") {
      list.sort((a, b) => (b.todayPays - a.todayPays) || a.name.localeCompare(b.name));
    } else if (mode === "name") {
      list.sort((a, b) => a.name.localeCompare(b.name));
    } else {
      const rank = { behind: 0, onpace: 1, ahead: 2, vacation: 3 };
      list.sort((a, b) => {
        const d = (rank[a.band] || 0) - (rank[b.band] || 0);
        if (d) return d;
        return (a.monthPct - b.monthPct) || a.name.localeCompare(b.name);
      });
    }
    return list;
  }

  function monthReportRows(model) {
    const people = (model.cards || []).concat(model.unmatched || []);
    return people.map((card, index) => {
      const best = (card.dayRows || []).slice().sort((a, b) => b.payment - a.payment)[0];
      const daysActive = (card.dayRows || []).filter((row) => row.payment || row.inProgress || row.cancelled).length;
      const inProgress = (card.events || []).filter((e) => statusName(e.status) === "In progress" && monthKeyFromDay(dayKeyFromStamp(e.changedAt)) === model.month).length;
      const cancelled = (card.events || []).filter((e) => statusName(e.status) === "Cancelled" && monthKeyFromDay(dayKeyFromStamp(e.changedAt)) === model.month).length;
      let result = "Behind";
      if (card.vacation) result = "Vacation";
      else if (card.unmatched) result = "No target";
      else if (card.band === "ahead") result = "Ahead";
      else if (card.band === "onpace") result = "On target";
      return {
        rank: index + 1,
        name: card.name,
        center: card.center || "",
        target: card.target,
        workingDays: card.workingDays,
        daysActive,
        payments: card.mtd,
        achievement: card.monthPct,
        avgPerDay: card.elapsed ? card.mtd / card.elapsed : 0,
        bestDay: best && best.payment ? `${best.day} (${best.payment})` : "—",
        inProgress,
        cancelled,
        reversed: card.reversed,
        notUpdated: card.notUpdated,
        result,
        band: card.band,
        heatmap: (card.dayRows || []).reduce((map, row) => {
          map[row.day] = row.payment;
          return map;
        }, {}),
      };
    });
  }

  return {
    PROGRESS_STATUS,
    EMPLOYEE_STATUSES,
    dayKeyFromStamp,
    monthKeyFromDay,
    shiftMonth,
    isWeekend,
    addDays,
    daysInMonth,
    monthDays,
    workingDaysThrough,
    lastWorkingDays,
    normalizeMatch,
    effectiveTarget,
    paceBand,
    paceLabel,
    monthTitle,
    clockLabel,
    paymentLedger,
    activityForDay,
    computeTracker,
    sortCards,
    monthReportRows,
  };
});
