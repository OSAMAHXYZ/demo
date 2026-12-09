"use strict";

const path = require("path");
const calc = require("./daily-tracker-calc.js");

function assert(cond, msg) {
  if (!cond) throw new Error(msg || "assertion failed");
}

function assertEq(actual, expected, msg) {
  if (actual !== expected) {
    throw new Error(`${msg || "assertEq"}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertClose(actual, expected, msg) {
  if (Math.abs(Number(actual) - Number(expected)) > 1e-9) {
    throw new Error(`${msg || "assertClose"}: expected ${expected}, got ${actual}`);
  }
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log("  OK  " + name);
}

test("23:30 Riyadh stamp stays on that day", () => {
  assertEq(calc.dayKeyFromStamp("2026-12-09T23:30:00"), "2026-12-09");
  assertEq(calc.dayKeyFromStamp("2026-12-09T23:30:00.000Z"), "2026-12-09");
});

test("Friday and Saturday are weekend", () => {
  assert(calc.isWeekend("2026-12-04"), "Friday");
  assert(calc.isWeekend("2026-12-05"), "Saturday");
  assert(!calc.isWeekend("2026-12-06"), "Sunday");
  assert(!calc.isWeekend("2026-12-09"), "Wednesday");
});

test("Payment counts once on first day; toggle twice still 1", () => {
  const events = [
    { vin: "JTM12345678900001", salesAdvisor: "Ali Ahmed", status: "In progress", changedAt: "2026-12-02T10:00:00" },
    { vin: "JTM12345678900001", salesAdvisor: "Ali Ahmed", status: "Payment", changedAt: "2026-12-02T11:00:00" },
    { vin: "JTM12345678900001", salesAdvisor: "Ali Ahmed", status: "In progress", changedAt: "2026-12-03T09:00:00" },
    { vin: "JTM12345678900001", salesAdvisor: "Ali Ahmed", status: "Payment", changedAt: "2026-12-03T16:00:00" },
  ];
  const model = calc.computeTracker({
    day: "2026-12-03",
    workingDays: 22,
    employees: [{ name: "Ali Ahmed", target: 22, vacation: false }],
    events,
    advisors: [{ salesAdvisor: "Ali Ahmed", assigned: 1, notUpdated: 0, byStatus: { Payment: 1 } }],
    staff: [{ name: "Ali Ahmed", matchedSalesman: "Ali Ahmed" }],
    nowStamp: "2026-12-03T18:00:00",
  });
  const card = model.cards.find((c) => c.name === "Ali Ahmed");
  assert(card, "card");
  assertEq(card.mtd, 1, "mtd");
  assertEq(card.todayPays, 0, "today is second payment, first was Dec 2");
  const dec2 = calc.computeTracker({
    day: "2026-12-02",
    workingDays: 22,
    employees: [{ name: "Ali Ahmed", target: 22, vacation: false }],
    events,
    advisors: [{ salesAdvisor: "Ali Ahmed", assigned: 1, notUpdated: 0, byStatus: {} }],
    staff: [],
    nowStamp: "2026-12-02T18:00:00",
  });
  assertEq(dec2.cards[0].todayPays, 1, "counts on first Payment day");
});

test("Payment then Cancelled is reversed and drops MTD", () => {
  const events = [
    { vin: "JTM12345678900002", salesAdvisor: "Sara Ali", status: "Payment", changedAt: "2026-12-01T09:00:00" },
    { vin: "JTM12345678900002", salesAdvisor: "Sara Ali", status: "Cancelled", changedAt: "2026-12-04T12:00:00" },
  ];
  const model = calc.computeTracker({
    day: "2026-12-04",
    workingDays: 22,
    employees: [{ name: "Sara Ali", target: 10, vacation: false }],
    events,
    advisors: [{ salesAdvisor: "Sara Ali", assigned: 1, notUpdated: 0, byStatus: { Cancelled: 1 } }],
    staff: [],
  });
  const card = model.cards[0];
  assertEq(card.mtd, 0, "reversed out of MTD");
  assertEq(card.reversed, 1, "reversed count");
});

test("requiredToday carries yesterday's shortfall", () => {
  // December 2026: 1st is Tuesday. Through Dec 3 (Thu) = Wed 2, Thu 3? 
  // Sun Nov 29 is previous month. Dec 1 Tue, Dec 2 Wed, Dec 3 Thu → 3 working days so far, 2 before Dec 3.
  const events = [
    { vin: "AAA11111111111111", salesAdvisor: "Wasim Awad", status: "Payment", changedAt: "2026-12-01T10:00:00" },
  ];
  const model = calc.computeTracker({
    day: "2026-12-03",
    workingDays: 22,
    employees: [{ name: "Wasim Awad", target: 22, vacation: false }],
    events,
    advisors: [{ salesAdvisor: "Wasim Awad", assigned: 4, notUpdated: 1, byStatus: {} }],
    staff: [],
  });
  const card = model.cards[0];
  assertClose(card.dailyBase, 1, "dailyBase");
  // workdays before Dec 3: Dec 1, Dec 2 → 2; payments before = 1
  // requiredToday = 1 + max(0, 1*2 - 1) = 2
  assertClose(card.requiredToday, 2, "requiredToday");
  assertEq(card.mtd, 1);
});

test("pace bands", () => {
  assertEq(calc.paceBand(1.2), "ahead");
  assertEq(calc.paceBand(1.1), "ahead");
  assertEq(calc.paceBand(1.0), "onpace");
  assertEq(calc.paceBand(0.9), "onpace");
  assertEq(calc.paceBand(0.89), "behind");
});

test("vacation card is grey and left out of team totals", () => {
  const model = calc.computeTracker({
    day: "2026-12-09",
    workingDays: 22,
    employees: [
      { name: "On Leave", target: 20, vacation: true },
      { name: "Active One", target: 10, vacation: false },
    ],
    events: [
      { vin: "BBB22222222222222", salesAdvisor: "Active One", status: "Payment", changedAt: "2026-12-09T08:00:00" },
    ],
    advisors: [
      { salesAdvisor: "On Leave", assigned: 2, notUpdated: 2, byStatus: {} },
      { salesAdvisor: "Active One", assigned: 3, notUpdated: 0, byStatus: { Payment: 1 } },
    ],
    staff: [],
  });
  const vac = model.cards.find((c) => c.name === "On Leave");
  const active = model.cards.find((c) => c.name === "Active One");
  assert(vac && vac.vacation, "vacation flag");
  assertEq(vac.paceLabel, "On vacation");
  assertEq(model.team.target, 10, "vacation excluded from team target");
  assertEq(model.team.mtd, active.mtd, "vacation excluded from MTD");
  assertEq(model.team.salesmen, 1);
});

test("unmatched advisor is not dropped", () => {
  const model = calc.computeTracker({
    day: "2026-12-09",
    workingDays: 22,
    employees: [{ name: "Roster Person", target: 8, vacation: false }],
    events: [
      { vin: "CCC33333333333333", salesAdvisor: "Unknown Salesman", status: "Payment", changedAt: "2026-12-09T09:15:00" },
    ],
    advisors: [{ salesAdvisor: "Unknown Salesman", assigned: 1, notUpdated: 0, byStatus: { Payment: 1 } }],
    staff: [],
  });
  assertEq(model.unmatched.length, 1);
  assertEq(model.unmatched[0].name, "Unknown Salesman");
  assertEq(model.unmatched[0].mtd, 1);
  assert(model.cards.some((c) => c.name === "Roster Person"), "roster person still listed with 0");
});

test("matchedSalesman maps reserved column A onto the roster", () => {
  const model = calc.computeTracker({
    day: "2026-12-09",
    workingDays: 22,
    employees: [{ name: "Samaher Abdulmoghni Al Amri", target: 12, vacation: false }],
    events: [
      { vin: "DDD44444444444444", salesAdvisor: "Samaher Al Amri", status: "Payment", changedAt: "2026-12-09T11:00:00" },
    ],
    advisors: [{ salesAdvisor: "Samaher Al Amri", assigned: 5, notUpdated: 1, byStatus: { Payment: 1 } }],
    staff: [{ name: "Samaher Abdulmoghni Al Amri", matchedSalesman: "Samaher Al Amri" }],
  });
  assertEq(model.unmatched.length, 0);
  const card = model.cards.find((c) => c.name === "Samaher Abdulmoghni Al Amri");
  assert(card, "matched card");
  assertEq(card.mtd, 1);
  assertEq(card.todayPays, 1);
});

test("Al- vs Al  normalisation", () => {
  const model = calc.computeTracker({
    day: "2026-12-09",
    workingDays: 22,
    employees: [{ name: "Muteb Al Shehri", target: 5, vacation: false }],
    events: [],
    advisors: [{ salesAdvisor: "Muteb Al-Shehri", assigned: 2, notUpdated: 2, byStatus: {} }],
    staff: [],
  });
  assertEq(model.unmatched.length, 0, "Al- matches Al ");
  assert(model.cards.some((c) => c.name === "Muteb Al Shehri"));
});

console.log("daily-tracker.test.js " + passed + " ok");
