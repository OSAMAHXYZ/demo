/**
 * Personal dashboard maths.
 * Run: node report-sheet/employee-dashboard.test.js
 */
"use strict";

const assert = require("assert");
const D = require("./employee-dashboard.js");

// --- names ---
assert.ok(D.nameMatches("Moath Khalel Al Hjooj", "Moath Khaled Al Hjouj"), "one-letter spelling differences match");
assert.ok(D.nameMatches("Mohammed Al Fadul", "Mohammed Ahmed Al Fadul"), "extra middle name matches");
assert.ok(!D.nameMatches("Mohammed Al Fadul", "Mohammed Al Ghamdi"), "different surname does not match");
assert.ok(!D.nameMatches("Ahmed", "Ahmed Ali"), "single word never matches");

// --- dates ---
assert.strictEqual(D.cellDate(new Date(Date.UTC(2026, 9, 5))), "2026-10-05");
assert.strictEqual(D.cellDate("26/10/2026"), "2026-10-26");
assert.strictEqual(D.cellDate("2026-10-26 09:00"), "2026-10-26");
assert.strictEqual(D.cellDate(46321), "2026-10-26");
assert.strictEqual(D.cellDate(""), "");

// --- sheet rows: Col A name, Col P proforma, Col V delivery ---
const header = Array.from({ length: 22 }, () => "");
header[0] = "Salesman Name";
header[8] = "VIN";
header[15] = "Proforma Date";
header[21] = "Invoice Date";
const line = (name, vin, p, v) => {
  const r = Array.from({ length: 22 }, () => "");
  r[0] = name; r[8] = vin; r[15] = p; r[21] = v;
  return r;
};
const rows = D.rowsFromMatrix([
  header,
  line("Moath Khaled Al Hjouj", "JTMBB3FV6RD123451", "2026-10-02", "2026-10-05"),
  line("Moath Khaled Al Hjouj", "JTMBB3FV6RD123452", "2026-10-03", "2026-10-26"),
  line("Moath Khaled Al Hjouj", "JTMBB3FV6RD123453", "2026-10-26", ""),
  line("Moath Khaled Al Hjouj", "JTMBB3FV6RD123454", "2026-09-10", "2026-09-20"),
  line("Someone Else", "JTMBB3FV6RD123455", "2026-10-04", "2026-10-06"),
]);
assert.strictEqual(rows.length, 5);
assert.strictEqual(rows[0].vin, "JTMBB3FV6RD123451");

// --- dashboard (26 Oct 2026, Saudi time) ---
const out = D.build({
  user: { name: "Moath Khalel Al Hjooj", employeeNumber: "1234" },
  rows,
  targets: [{ name: "Moath Khalel Al Hjooj", target: 10, vacation: false }, { name: "Someone Else", target: 5 }],
  now: new Date("2026-10-26T09:00:00Z"),
  sourceAt: Date.UTC(2026, 9, 26, 8),
});
assert.strictEqual(out.month.key, "2026-10");
assert.strictEqual(out.kpis.target, 10);
assert.strictEqual(out.kpis.delivered, 2, "two deliveries this month");
assert.strictEqual(out.kpis.remaining, 8);
assert.strictEqual(out.kpis.deliveredPrevMonth, 1);
assert.strictEqual(out.kpis.deliveredToday, 1);
assert.strictEqual(out.kpis.openProformas, 1);
assert.strictEqual(out.kpis.proformaToday, 1, 'col P dated today');
assert.strictEqual(out.kpis.proformaMonth, 3, 'col P dated this month, delivered or not');
assert.ok(Math.abs(out.kpis.achievement - 0.2) < 1e-9);
assert.strictEqual(out.deliveries.length, 2);
assert.strictEqual(out.deliveries[0].date, "2026-10-26", "newest delivery first");
assert.strictEqual(out.daily.length, 31);

// --- calendar daily target: no Fri/Sat, no last 7 days. Oct 2026: days 1-24 minus 8 Fri/Sat = 16 working days ---
const plan = D.calendarPlan(2026, 10, 31);
assert.strictEqual(plan.days.length, 16);
assert.ok(!plan.days.includes(2) && !plan.days.includes(3), "Fri 2 Oct and Sat 3 Oct are off");
assert.ok(plan.days.includes(4) && plan.days.includes(1), "Thu 1 Oct and Sun 4 Oct work");
assert.ok(!plan.days.some((d) => d > 24), "last 7 days are excluded");
assert.strictEqual(out.month.workingDays, 16);
assert.strictEqual(out.calendar.baseDaily, 0.6, "10 / 16 = 0.625 -> 0.6");
assert.strictEqual(out.calendar.workingToday, false, "26 Oct is in the last week");
assert.strictEqual(out.calendar.needToday, 0);
// Sunday 11 Oct 2026, nothing delivered before: six working days passed (1, 4, 5, 6, 7, 8), so the shortfall is added
const sun = D.build({ user: { name: "Moath Khalel Al Hjooj", employeeNumber: "1234" }, rows, targets: [{ name: "Moath Khalel Al Hjooj", target: 16 }], now: new Date("2026-10-11T09:00:00Z") });
assert.strictEqual(sun.calendar.workingToday, true);
assert.strictEqual(sun.calendar.baseDaily, 1);
assert.ok(sun.calendar.needToday >= 1, "need today is at least the daily base");
// Friday: off day
const fri = D.build({ user: { name: "Moath Khalel Al Hjooj", employeeNumber: "1234" }, rows, targets: [{ name: "Moath Khalel Al Hjooj", target: 16 }], now: new Date("2026-10-09T09:00:00Z") });
assert.strictEqual(fri.calendar.workingToday, false);
assert.strictEqual(fri.calendar.needToday, 0);

// --- pace carry-forward: need 5/day, got 4 yesterday => 6 today ---
const p = D.dailyPace(110, 22, { 1: 4 }, 2, false);
assert.strictEqual(p.baseDaily, 5);
assert.strictEqual(p.carry, 1);
assert.strictEqual(p.todayTarget, 6);

// --- no file / no match / vacation ---
assert.strictEqual(D.build({ user: { name: "X Y" }, rows: null, now: new Date("2026-10-26T09:00:00Z") }).hasSalesFile, false);
const none = D.build({ user: { name: "Nobody Here" }, rows, targets: [], now: new Date("2026-10-26T09:00:00Z") });
assert.strictEqual(none.matched, false);
assert.ok(none.notes.length >= 2);
const vac = D.build({ user: { name: "Someone Else" }, rows, targets: [{ name: "Someone Else", target: 5, vacation: true }], now: new Date("2026-10-26T09:00:00Z") });
assert.strictEqual(vac.kpis.target, 0);

console.log("employee-dashboard tests passed");
