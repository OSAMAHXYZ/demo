(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.ContactAchievement = api;
})(typeof window !== "undefined" ? window : globalThis, function () {
  "use strict";

  function text(value) {
    if (value == null || value === "") return "";
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return value.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      if (Math.abs(value - Math.round(value)) < 1e-6) return String(Math.round(value));
      return String(value);
    }
    return String(value).replace(/\s+/g, " ").trim();
  }

  function headerText(value) {
    return text(value).toLowerCase().replace(/[_./#]+/g, " ").replace(/\s+/g, " ").trim();
  }

  function matchKey(value) {
    let key = text(value).replace(/^'/, "").replace(/\.0+$/, "").replace(/\s+/g, "").toUpperCase();
    if (!key) return "";
    if (/^\d+$/.test(key)) key = key.replace(/^0+/, "") || "0";
    return key;
  }

  function personName(value) {
    return text(value).toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/gi, " ").replace(/\s+/g, " ").trim();
  }

  function validLeadKey(value) {
    const key = matchKey(value);
    if (!key || key === "0") return "";
    if (/^(N\/?A|NULL|UNDEFINED|NONE|NAN|-|—)$/.test(key)) return "";
    if (!/[0-9]/.test(key)) return "";
    return key;
  }

  function contactBucket(value) {
    const raw = headerText(value);
    if (!raw) return "unknown";
    if (/^(not[\s-]*contact|no[\s-]*contact|uncontact|did not|not yet|no answer|unsuccessful|failed|لم)/.test(raw) || raw === "no" || raw === "n") {
      return "not_contacted";
    }
    if (/in[\s-]*progress|pending|follow[\s-]*up|open|working|قيد|جاري/.test(raw)) return "in_progress";
    if (/contacted|successful|answered|connected|^yes$|^y$|^done$|تم/.test(raw)) return "contacted";
    return "unknown";
  }

  function rate(part, total) {
    const whole = Number(total) || 0;
    if (!whole) return null;
    return Math.round(((Number(part) || 0) / whole) * 1000) / 10;
  }

  function pickColumn(headers, tests) {
    for (let i = 0; i < headers.length; i += 1) {
      const name = headers[i];
      if (!name) continue;
      if (tests.every((test) => test(name))) return i;
    }
    return -1;
  }

  function locateColumns(headers) {
    const lead = pickColumn(headers, [(name) => /^lead\s*(number|no|id)$/.test(name) || name === "lead number"]);
    const contact = pickColumn(headers, [(name) => /initial contact|first contact/.test(name) && !/date|time/.test(name)]);
    const advisor = pickColumn(headers, [(name) => (
      /employee name|advisor name|sales advisor|salesman|consultant name|assigned to|assigned employee/.test(name)
      || name === "advisor"
      || name === "employee"
      || name === "consultant"
      || name === "owner"
    ) && !/number| no$| id$| code|date|time/.test(name)]);
    if (lead < 0 || contact < 0 || advisor < 0) return null;
    return {
      lead,
      contact,
      advisor,
      employeeNumber: pickColumn(headers, [(name) => /employee (number|no|id|code)|emp (no|number|id)/.test(name)]),
      source: pickColumn(headers, [(name) => /lead source|^source$|channel|مصدر/.test(name)]),
      centre: pickColumn(headers, [(name) => /centre|center|branch|showroom/.test(name) && !/source/.test(name)]),
      leadType: pickColumn(headers, [(name) => /lead type|^type$/.test(name)]),
      crm: pickColumn(headers, [(name) => /crm status|^crm$|matched/.test(name)]),
    };
  }

  function extractLeadRows(matrix) {
    const rows = Array.isArray(matrix) ? matrix : [];
    let found = null;
    const limit = Math.min(rows.length, 25);
    for (let r = 0; r < limit; r += 1) {
      const headers = (rows[r] || []).map(headerText);
      const columns = locateColumns(headers);
      if (!columns) continue;
      found = { headerRow: r, columns };
      break;
    }
    if (!found) return null;
    const columns = found.columns;
    const leads = [];
    for (let r = found.headerRow + 1; r < rows.length; r += 1) {
      const line = rows[r] || [];
      const leadKey = validLeadKey(line[columns.lead]);
      if (!leadKey) continue;
      const advisor = text(line[columns.advisor]);
      leads.push({
        leadKey,
        leadNumber: text(line[columns.lead]),
        advisor,
        advisorKey: personName(advisor) || "unassigned",
        employeeNumber: columns.employeeNumber >= 0 ? matchKey(line[columns.employeeNumber]) : "",
        bucket: contactBucket(line[columns.contact]),
        source: columns.source >= 0 ? text(line[columns.source]) : "",
        centre: columns.centre >= 0 ? text(line[columns.centre]) : "",
        leadType: columns.leadType >= 0 ? text(line[columns.leadType]) : "",
        crm: columns.crm >= 0 ? text(line[columns.crm]) : "",
      });
    }
    return {
      rows: leads,
      fields: {
        source: columns.source >= 0,
        centre: columns.centre >= 0,
        leadType: columns.leadType >= 0,
        crm: columns.crm >= 0,
        employeeNumber: columns.employeeNumber >= 0,
      },
    };
  }

  function sameText(a, b) {
    return headerText(a) === headerText(b);
  }

  function employeeMatches(row, needles) {
    if (!needles || !needles.length) return true;
    return needles.some((needle) => {
      const name = personName(needle);
      const number = matchKey(needle);
      if (name && name === row.advisorKey) return true;
      if (number && row.employeeNumber && number === row.employeeNumber) return true;
      return false;
    });
  }

  function filterLeadRows(rows, filters, fields) {
    const list = rows || [];
    const used = fields || {};
    const active = filters || {};
    return list.filter((row) => {
      if (active.employeeNeedles && !employeeMatches(row, active.employeeNeedles)) return false;
      if (active.contact && row.bucket !== active.contact) return false;
      if (used.source && active.source && !sameText(row.source, active.source)) return false;
      if (used.centre && active.centre && !sameText(row.centre, active.centre)) return false;
      if (used.leadType && active.leadType && !sameText(row.leadType, active.leadType)) return false;
      if (used.crm && active.crm && !sameText(row.crm, active.crm)) return false;
      if (active.q) {
        const blob = [row.leadNumber, row.advisor, row.employeeNumber, row.source, row.centre, row.leadType].join(" ").toLowerCase();
        if (!blob.includes(String(active.q).trim().toLowerCase())) return false;
      }
      return true;
    });
  }

  function collapseLeads(rows) {
    const byLead = new Map();
    (rows || []).forEach((row) => {
      if (!row || !row.leadKey) return;
      const prev = byLead.get(row.leadKey);
      if (!prev) {
        byLead.set(row.leadKey, row);
        return;
      }
      const next = Object.assign({}, prev);
      if (prev.bucket === "unknown" && row.bucket !== "unknown") next.bucket = row.bucket;
      if ((prev.advisorKey === "unassigned" || !prev.advisor) && row.advisorKey !== "unassigned") {
        next.advisor = row.advisor;
        next.advisorKey = row.advisorKey;
      }
      if (!prev.employeeNumber && row.employeeNumber) next.employeeNumber = row.employeeNumber;
      byLead.set(row.leadKey, next);
    });
    return Array.from(byLead.values());
  }

  function emptyCounts() {
    return { contacted: 0, notContacted: 0, inProgress: 0, unknown: 0, total: 0 };
  }

  function addBucket(counts, bucket) {
    if (bucket === "contacted") counts.contacted += 1;
    else if (bucket === "not_contacted") counts.notContacted += 1;
    else if (bucket === "in_progress") counts.inProgress += 1;
    else counts.unknown += 1;
    counts.total += 1;
  }

  function withRates(counts) {
    return Object.assign({}, counts, {
      achPct: rate(counts.contacted, counts.total),
      notContactedPct: rate(counts.notContacted, counts.total),
      inProgressPct: rate(counts.inProgress, counts.total),
      unknownPct: rate(counts.unknown, counts.total),
    });
  }

  function displayName(rows) {
    const named = rows.map((row) => text(row.advisor)).filter((name) => name && !/^unassigned$/i.test(name));
    if (!named.length) return "Unassigned";
    return named.sort((a, b) => b.length - a.length)[0];
  }

  function summarizeAdvisorAchievement(rows) {
    const leads = collapseLeads(rows);
    const groups = new Map();
    const totals = emptyCounts();
    leads.forEach((row) => {
      const key = row.advisorKey || "unassigned";
      if (!groups.has(key)) groups.set(key, { key, rows: [], counts: emptyCounts() });
      const group = groups.get(key);
      group.rows.push(row);
      addBucket(group.counts, row.bucket);
      addBucket(totals, row.bucket);
    });
    const advisors = Array.from(groups.values()).map((group) => Object.assign({
      key: group.key,
      name: displayName(group.rows),
    }, withRates(group.counts)));
    advisors.sort((a, b) => (b.achPct || 0) - (a.achPct || 0) || b.total - a.total || a.name.localeCompare(b.name));
    return { advisors, totals: withRates(totals), leadCount: leads.length };
  }

  return {
    validLeadKey,
    contactBucket,
    extractLeadRows,
    filterLeadRows,
    summarizeAdvisorAchievement,
  };
});
