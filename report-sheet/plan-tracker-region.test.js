/**
 * Plan Tracker region target: E-Sales = Retail Electronic Sales / RTLESAL, Jubail = BIT Eastern / RTLBEAS.
 * Run: node report-sheet/plan-tracker-region.test.js
 */
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const code = fs.readFileSync(path.join(__dirname, "plan-tracker.js"), "utf8");

function load(region) {
  const store = {};
  if (region) store.report_sheet_data_region_v1 = region;
  const sandbox = {
    console,
    localStorage: { getItem: (k) => (k in store ? store[k] : null) },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "plan-tracker.js" });
  const PT = sandbox.PlanTracker;
  PT.applyRegionTarget();
  return PT;
}

let failed = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failed += 1;
  console.log((ok ? "  OK  " : " FAIL ") + name + (ok ? "" : ` (expected ${expected}, got ${actual})`));
}

const esal = load("esal");
check("esal target label", esal.TARGET_SEARCH_AREA, "Retail Electronic Sales");
check("esal: Retail Electronic Sales is mine", esal.isRES({ searchArea: "Retail Electronic Sales" }), true);
check("esal: RTLESAL is mine", esal.isRES({ searchArea: "RTLESAL" }), true);
check("esal: BIT Eastern is not mine", esal.isRES({ searchArea: "BIT Eastern" }), false);

const none = load("");
check("no region stored defaults to esal", none.TARGET_SEARCH_AREA, "Retail Electronic Sales");

const jub = load("jubail");
check("jubail target label", jub.TARGET_SEARCH_AREA, "BIT Eastern");
check("jubail region id", jub.TARGET_REGION, "jubail");
check("jubail: BIT Eastern is mine", jub.isRES({ searchArea: "BIT Eastern" }), true);
check("jubail: RTLBEAS is mine", jub.isRES({ searchArea: "RTLBEAS" }), true);
check("jubail: string BIT Eastern", jub.isRES("BIT Eastern"), true);
check("jubail: Retail Electronic Sales is not mine", jub.isRES({ searchArea: "Retail Electronic Sales" }), false);
check("jubail: RTLESAL is not mine", jub.isRES({ searchArea: "RTLESAL" }), false);
check("jubail: Retail East is not mine", jub.isRES({ searchArea: "Retail East" }), false);
check("jubail: RTLEAST is not mine", jub.isRES({ searchArea: "RTLEAST" }), false);
check("jubail: BIT Western is not mine", jub.isRES({ searchArea: "BIT Western" }), false);
check("jubail: share level wins when present", jub.isRES({ details: { "Sharing Level": "BIT Eastern" }, searchArea: "Retail Central" }), true);

function loadCustom(region, areas) {
  const store = { report_sheet_data_region_v1: region, report_sheet_work_region_v1: region };
  const sandbox = {
    console,
    localStorage: { getItem: (k) => (k in store ? store[k] : null) },
    sessionStorage: { getItem: (k) => (k in store ? store[k] : null) },
    ReportSheetAuth: {
      readWorkRegion: () => region,
      regionInfo: () => ({ id: region, city: "Riyadh", rtlAreas: areas }),
      REGIONS: { [region]: { id: region } },
    },
    ReportSheetStore: { activeRegion: () => region, DATA_REGION_KEY: "report_sheet_data_region_v1" },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: "plan-tracker.js" });
  sandbox.PlanTracker.applyRegionTarget();
  return sandbox.PlanTracker;
}

const riyadh = loadCustom("riyadh", ["Retail Central", "Retail East"]);
check("riyadh region id", riyadh.TARGET_REGION, "riyadh");
check("riyadh target label", riyadh.TARGET_SEARCH_AREA, "Retail Central");
check("riyadh: Retail Central is mine", riyadh.isRES({ searchArea: "Retail Central" }), true);
check("riyadh: Retail East is mine", riyadh.isRES({ searchArea: "Retail East" }), true);
check("riyadh: Retail Electronic Sales is not mine", riyadh.isRES({ searchArea: "Retail Electronic Sales" }), false);

console.log(failed ? `${failed} failed` : "all region tests passed");
process.exit(failed ? 1 : 0);
