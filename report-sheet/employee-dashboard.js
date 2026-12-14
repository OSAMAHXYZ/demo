/**
 * Personal dashboard for one employee, built from the same pushed files the Sales Report uses.
 *
 * Rules mirror the Sales Report (report-sheet/index.html, salesRawRows / buildSalesReport):
 *   Sales Raw  Col A = salesman, Col P = proforma date, Col V = delivery (invoice) date
 *   Delivered  = Col V date falls in the month
 *   Proforma   = Col P date falls in the month and Col V is blank (open proforma)
 *   Target     = the monthly target admin pushed for that employee (vacation = 0)
 *   Daily target = monthly target / working days (calendar days minus Fridays, Saturdays and the last 7 days),
 *   with any shortfall of earlier working days added to today
 *
 * The employee is matched to Sales Raw rows by employee id when the file has one, otherwise by name.
 */
"use strict";

const YtdHistory = require("./ytd-history");

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const HEADER_MARKERS = ["salesman", "proforma", "invoice", "delivery", "vin", "product", "customer", "status", "order"];

function str(v) {
  return v == null ? "" : String(v).trim();
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function norm(v) {
  return str(v).toLowerCase().replace(/[_./]+/g, " ").replace(/\s+/g, " ").trim();
}

function employeeId(v) {
  return YtdHistory.employeeId(v);
}

function editDistance(a, b) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > 1) return 2;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const keep = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = keep;
    }
  }
  return prev[b.length];
}

function nameTokens(v) {
  return YtdHistory.looseName(v).split(" ").filter(Boolean);
}

function tokenClose(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 5) return false;
  return editDistance(a, b) <= 1;
}

/** Same person written two ways: exact, or every word of the shorter name appears (allowing one typo) in the longer. */
function nameMatches(a, b) {
  const A = nameTokens(a);
  const B = nameTokens(b);
  if (!A.length || !B.length) return false;
  if (A.join(" ") === B.join(" ")) return true;
  const short = A.length <= B.length ? A : B;
  const long = A.length <= B.length ? B : A;
  if (short.length < 2) return false;
  const used = new Set();
  return short.every((token) => {
    const at = long.findIndex((other, i) => !used.has(i) && tokenClose(token, other));
    if (at < 0) return false;
    used.add(at);
    return true;
  });
}

function ymd(y, m, d) {
  if (!(y >= 1990 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return "";
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Excel cell → YYYY-MM-DD (date only), or "" when it is blank / not a date. */
function cellDate(v) {
  if (v == null || v === "") return "";
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return "";
    if (v.getUTCHours() === 0 && v.getUTCMinutes() === 0) return ymd(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
    return ymd(v.getFullYear(), v.getMonth() + 1, v.getDate());
  }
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
  if (!Number.isNaN(t)) {
    const d = new Date(t);
    return ymd(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }
  return "";
}

function colIndex(letter) {
  let n = 0;
  String(letter).toUpperCase().split("").forEach((ch) => { n = n * 26 + (ch.charCodeAt(0) - 64); });
  return n - 1;
}

function looksLikeVin(v) {
  return /^[A-HJ-NPR-Z0-9]{17}$/i.test(str(v).replace(/\s+/g, ""));
}

/** Sales Raw matrix (rows of cells, starting at column A) → compact rows. */
function rowsFromMatrix(matrix) {
  if (!Array.isArray(matrix) || !matrix.length) return [];
  let headerIdx = 0;
  let best = -1;
  const limit = Math.min(matrix.length, 40);
  for (let i = 0; i < limit; i += 1) {
    const cells = (matrix[i] || []).map(norm);
    if (!cells.some(Boolean)) continue;
    const hits = HEADER_MARKERS.filter((m) => cells.some((c) => c === m || c.includes(m))).length;
    if (hits > best) { best = hits; headerIdx = i; }
    if (hits >= 3) break;
  }
  const headers = (matrix[headerIdx] || []).map((h) => norm(h));
  const find = (tests) => headers.findIndex((h) => h && tests.some((t) => t(h)));
  let idxA = colIndex("A");
  const idxV = colIndex("V");
  let idxP = colIndex("P");
  const headerSalesman = find([
    (n) => n === "salesman name",
    (n) => n === "salesman",
    (n) => n === "sales employee" || n === "employee name",
    (n) => n === "advisor" || n === "consultant",
  ]);
  const colA = headers[idxA] || "";
  const colAIsCode = /\b(code|id|number|no|emp)\b/.test(colA) && !/name/.test(colA);
  if (headerSalesman >= 0 && (colAIsCode || (colA && !/salesman|employee|advisor|consultant|name/.test(colA) && headerSalesman !== idxA))) {
    idxA = headerSalesman;
  }
  const headerProforma = find([
    (n) => n.includes("proforma") && n.includes("date"),
    (n) => n === "proforma" || n === "pro forma date",
  ]);
  if (headerProforma >= 0) idxP = headerProforma;
  const idxCode = find([
    (n) => n.includes("salesman code") || n.includes("employee id") || n.includes("emp id") || n === "staff id" || n === "code",
  ]);
  const idxVin = find([(n) => n === "vin" || n.includes("vehicle identification") || n === "chassis"]);
  const idxProduct = find([(n) => n === "product" || n === "product code" || n === "prod" || n === "model" || n === "vehicle model"]);

  const start = best >= 1 || headerSalesman >= 0 ? headerIdx + 1 : 1;
  const rows = [];
  for (let r = start; r < matrix.length; r += 1) {
    const line = matrix[r] || [];
    const name = str(line[idxA]);
    if (!name) continue;
    if (HEADER_MARKERS.filter((m) => line.some((c) => norm(c) === m)).length >= 3) continue;
    let vin = idxVin >= 0 ? str(line[idxVin]).replace(/\s+/g, "").toUpperCase() : "";
    if (!looksLikeVin(vin)) {
      vin = "";
      for (let i = 0; i < line.length; i += 1) {
        if (i === idxA || i === idxP || i === idxV) continue;
        if (looksLikeVin(line[i])) { vin = str(line[i]).replace(/\s+/g, "").toUpperCase(); break; }
      }
    }
    rows.push({
      name,
      id: idxCode >= 0 ? employeeId(line[idxCode]) : "",
      p: cellDate(line[idxP]),
      v: cellDate(line[idxV]),
      vin,
      product: idxProduct >= 0 ? str(line[idxProduct]) : "",
    });
  }
  return rows;
}

/** Read the Sales Raw workbook (same sheet choice as the Sales Report). */
function extractSalesRows(XLSX, buffer) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const names = wb.SheetNames || [];
  if (!names.length) return { rows: [], sheet: "" };
  const sheetName = names.find((n) => /raw\s*data|row\s*data|rowdata/i.test(n)) || names.find((n) => /sales/i.test(n)) || names[0];
  const sheet = wb.Sheets[sheetName];
  if (!sheet || !sheet["!ref"]) return { rows: [], sheet: sheetName };
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  range.s.c = 0;
  range.s.r = 0;
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: true, blankrows: false, range });
  return { rows: rowsFromMatrix(matrix), sheet: sheetName };
}

/** Today in Saudi time, as { y, m, d }. */
function saudiToday(now) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now || new Date());
  const pick = (type) => Number((parts.find((p) => p.type === type) || {}).value);
  return { y: pick("year"), m: pick("month"), d: pick("day") };
}

/**
 * Daily pace with carry-forward: if yesterday needed 5 and got 4, today needs 6.
 * Same rule as computeDailyTargetPace in the Sales Report.
 */
function dailyPace(target, workDays, achievedByDay, todayIndex, onVacation) {
  const todayAchieved = achievedByDay[todayIndex] || 0;
  if (onVacation || target <= 0 || workDays <= 0) {
    return { baseDaily: 0, carry: 0, todayTarget: 0, todayAchieved, onTrack: !!onVacation, workingDay: todayIndex };
  }
  const baseDaily = target / workDays;
  let carry = 0;
  for (let d = 1; d < todayIndex; d += 1) {
    carry = Math.max(0, baseDaily + carry - (achievedByDay[d] || 0));
  }
  const todayTarget = baseDaily + carry;
  return { baseDaily, carry, todayTarget, todayAchieved, onTrack: todayTarget > 0 && todayAchieved >= todayTarget, workingDay: todayIndex };
}

/**
 * Working days of a month for daily targets: calendar days, without Fridays and Saturdays,
 * and without the last 7 days of the month (a buffer week with no daily target).
 */
function calendarPlan(year, month, daysInMonth) {
  const lastWorkingDay = Math.max(1, daysInMonth - 7);
  const isOff = (d) => {
    const wd = new Date(Date.UTC(year, month - 1, d)).getUTCDay();
    return wd === 5 || wd === 6;
  };
  const days = [];
  for (let d = 1; d <= lastWorkingDay; d += 1) if (!isOff(d)) days.push(d);
  return {
    days,
    lastWorkingDay,
    isOff,
    isLastWeek: (d) => d > lastWorkingDay,
    isWorking: (d) => days.includes(d),
    passed: (d) => days.filter((x) => x <= d).length,
  };
}

function round1(n) {
  return Math.round(Number(n) * 10) / 10;
}

function findTarget(user, targets, ytdMonth) {
  const list = Array.isArray(targets) ? targets : [];
  const hits = list.filter((t) => t && nameMatches(user.name, t.name));
  if (hits.length) {
    const exact = hits.find((t) => YtdHistory.looseName(t.name) === YtdHistory.looseName(user.name));
    const hit = exact || hits[0];
    return { target: Math.max(0, Number(hit.target) || 0), vacation: !!hit.vacation, source: "report", name: str(hit.name) };
  }
  const myId = employeeId(user.employeeNumber);
  const entries = ytdMonth && typeof ytdMonth === "object" ? Object.values(ytdMonth) : [];
  const ytd = entries.find((e) => e && ((myId && employeeId(e.id) === myId) || nameMatches(user.name, e.name)));
  if (ytd) return { target: Math.max(0, Number(ytd.target) || 0), vacation: false, source: "ytd", name: str(ytd.name) };
  return { target: 0, vacation: false, source: "none", name: "" };
}

function build(opts) {
  const user = opts.user || {};
  const rows = Array.isArray(opts.rows) ? opts.rows : null;
  const today = saudiToday(opts.now);
  const monthKey = `${today.y}-${pad(today.m)}`;
  const prev = new Date(today.y, today.m - 2, 1);
  const prevKey = `${prev.getFullYear()}-${pad(prev.getMonth() + 1)}`;
  const daysInMonth = new Date(today.y, today.m, 0).getDate();
  const plan = calendarPlan(today.y, today.m, daysInMonth);
  const workDays = Math.max(1, plan.days.length);
  const dayKey = `${monthKey}-${pad(today.d)}`;
  const myId = employeeId(user.employeeNumber);

  const nameCache = new Map();
  const isMine = (row) => {
    if (myId && row.id && row.id === myId) return true;
    if (!nameCache.has(row.name)) nameCache.set(row.name, nameMatches(user.name, row.name));
    return nameCache.get(row.name);
  };

  const t = findTarget(user, opts.targets, opts.ytdTargets && opts.ytdTargets.months && opts.ytdTargets.months[monthKey]);
  const target = t.vacation ? 0 : t.target;

  const base = {
    ok: true,
    employee: { name: str(user.name), employeeNumber: str(user.employeeNumber) },
    month: { key: monthKey, label: `${MONTH_NAMES[today.m - 1]} ${today.y}`, day: today.d, daysInMonth, daysLeft: daysInMonth - today.d, workingDays: workDays, lastWorkingDay: plan.lastWorkingDay },
    sourceAt: opts.sourceAt ? new Date(Number(opts.sourceAt)).toISOString() : "",
    target: { value: target, vacation: t.vacation, found: t.source !== "none", source: t.source },
    hasSalesFile: !!rows,
  };
  if (!rows) {
    return { ...base, matched: false, kpis: null, calendar: null, daily: [], deliveries: [], proformas: [], notes: ["Sales Raw has not been pushed yet. Your numbers will appear after admin pushes it."] };
  }

  const mine = rows.filter(isMine);
  const delivered = [];
  const proformas = [];
  const deliveredByDay = {};
  let deliveredPrev = 0;
  let proformaToday = 0;
  let proformaMonth = 0;
  mine.forEach((row) => {
    if (row.v && row.v.slice(0, 7) === monthKey) {
      delivered.push(row);
      const day = Number(row.v.slice(8, 10));
      deliveredByDay[day] = (deliveredByDay[day] || 0) + 1;
    } else if (row.v && row.v.slice(0, 7) === prevKey) {
      deliveredPrev += 1;
    }
    if (row.p && row.p.slice(0, 7) === monthKey) {
      proformaMonth += 1;
      if (row.p === dayKey) proformaToday += 1;
      if (!row.v) proformas.push(row);
    }
  });

  const deliveredCount = delivered.length;
  const remaining = Math.max(0, target - deliveredCount);
  const ach = target > 0 ? deliveredCount / target : null;
  const workingLeft = plan.days.filter((d) => d >= today.d).length;
  const passedBefore = plan.passed(today.d - 1);
  const workingToday = plan.isWorking(today.d);
  const baseDaily = target > 0 ? target / workDays : 0;
  let deliveredBeforeToday = 0;
  for (let d = 1; d < today.d; d += 1) deliveredBeforeToday += deliveredByDay[d] || 0;
  // Shortfall of earlier working days is added to today. Never ask for more than what is left of the month.
  const carry = workingToday ? Math.max(0, baseDaily * passedBefore - deliveredBeforeToday) : 0;
  const needToday = workingToday && !t.vacation ? Math.min(baseDaily + carry, Math.max(0, target - deliveredBeforeToday)) : 0;
  const offReason = t.vacation ? "You are on vacation this month." : plan.isLastWeek(today.d) ? "Last week of the month · no daily target." : plan.isOff(today.d) ? "Weekend (Friday/Saturday) · no daily target." : "";

  const daily = [];
  let running = 0;
  for (let d = 1; d <= daysInMonth; d += 1) {
    running += deliveredByDay[d] || 0;
    daily.push({ day: d, delivered: deliveredByDay[d] || 0, cumulative: d <= today.d ? running : null, expected: target > 0 ? round1(Math.min(target, baseDaily * plan.passed(d))) : 0 });
  }

  const byDateDesc = (a, b) => String(b.v || b.p).localeCompare(String(a.v || a.p));
  const slim = (row, key) => ({ vin: row.vin, product: row.product, date: row[key] });

  const notes = [];
  if (!mine.length) notes.push("No Sales Raw rows were found under your name yet.");
  if (!base.target.found) notes.push("No monthly target is set for you yet. Ask admin to add your target.");
  if (t.vacation) notes.push("You are marked on vacation this month, so your target is 0.");

  return {
    ...base,
    matched: mine.length > 0,
    kpis: {
      target,
      delivered: deliveredCount,
      achievement: ach,
      remaining,
      deliveredToday: deliveredByDay[today.d] || 0,
      deliveredPrevMonth: deliveredPrev,
      openProformas: proformas.length,
      proformaToday,
      proformaMonth,
      perDayToFinish: target > 0 && workingLeft > 0 ? round1(remaining / workingLeft) : 0,
    },
    calendar: {
      workingDays: workDays,
      workingPassed: plan.passed(today.d),
      workingToday,
      lastWorkingDay: plan.lastWorkingDay,
      baseDaily: round1(baseDaily),
      carry: round1(carry),
      needToday: round1(needToday),
      reason: offReason,
    },
    daily,
    deliveries: delivered.sort(byDateDesc).slice(0, 40).map((row) => slim(row, "v")),
    proformas: proformas.sort(byDateDesc).slice(0, 40).map((row) => slim(row, "p")),
    today: dayKey,
    notes,
  };
}

module.exports = { build, extractSalesRows, rowsFromMatrix, nameMatches, cellDate, dailyPace, calendarPlan };
