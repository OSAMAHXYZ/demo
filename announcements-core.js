(function (root, factory) {
  const Boe = (function () {
    if (typeof require === "function") {
      try { return require("./report-sheet/bo-error-conditions"); } catch (_e) {
        try { return require("./bo-error-conditions"); } catch (_e2) { return null; }
      }
    }
    return root.BoeConditions || null;
  }());
  const api = factory(Boe);
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.AnnouncementsCore = api;
})(typeof window !== "undefined" ? window : globalThis, function (Boe) {
  const ARABIC = "٠١٢٣٤٥٦٧٨٩";
  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const DATE_KINDS = [
    { id: "fixed", label: "Fixed date" },
    { id: "bo_column", label: "A BO column" },
    { id: "bo_plus", label: "BO date + N days" },
    { id: "send_plus", label: "Sending date + N days" },
  ];
  const DEFAULT_TEMPLATES = [
    { id: "welcome", name: "Welcome", body: "Hello {customer}, welcome. Your {product} order {order} is with us." },
    { id: "followup", name: "Follow-up", body: "Hello {customer}, following up on your {product} order {order}." },
    { id: "arrived", name: "Car arrived", body: "Hello {customer}, your {product} has arrived. We can arrange delivery." },
    { id: "thanks", name: "Thank you", body: "Hello {customer}, thank you. Your {product} order {order} is confirmed." },
  ];

  function cell(value) {
    if (Boe && typeof Boe === "object" && typeof require === "function") {
      /* BoeConditions does not export cellString; keep a local copy. */
    }
    if (value == null) return "";
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      const dd = String(value.getDate()).padStart(2, "0");
      const mm = String(value.getMonth() + 1).padStart(2, "0");
      return `${dd}/${mm}/${value.getFullYear()}`;
    }
    return String(value).replace(/\u00a0/g, " ").trim();
  }

  function latinDigits(text) {
    return String(text || "").replace(/[٠-٩]/g, (d) => String(ARABIC.indexOf(d)));
  }

  function padDate(y, m, d) {
    const dt = new Date(Number(y), Number(m) - 1, Number(d));
    if (Number.isNaN(dt.getTime())) return "";
    return `${String(dt.getDate()).padStart(2, "0")}/${String(dt.getMonth() + 1).padStart(2, "0")}/${dt.getFullYear()}`;
  }

  function addDays(base, days) {
    const dt = base instanceof Date ? new Date(base.getTime()) : parseLoose(base);
    if (!dt) return "";
    dt.setDate(dt.getDate() + Number(days || 0));
    return padDate(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }

  function parseLoose(text) {
    const raw = latinDigits(cell(text));
    let m = raw.match(/^(\d{1,2})[/.\\-](\d{1,2})[/.\\-](\d{4})$/);
    if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    m = raw.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/);
    if (m) {
      const month = MONTHS[m[2].slice(0, 3).toLowerCase()];
      if (month == null) return null;
      return new Date(Number(m[3]), month, Number(m[1]));
    }
    const dt = new Date(raw);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  function findDates(text) {
    const src = String(text || "");
    const latin = latinDigits(src);
    const hits = [];
    const push = (raw, index) => {
      if (!raw || hits.some((h) => h.index === index && h.raw === raw)) return;
      hits.push({ raw, index, display: cell(raw) });
    };
    latin.replace(/\b(\d{1,2})[/.\\-](\d{1,2})[/.\\-](\d{4})\b/g, (full, _d, _m, _y, idx) => { push(full, idx); return full; });
    latin.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, (full, _y, _m, _d, idx) => { push(full, idx); return full; });
    latin.replace(/\b(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})\b/g, (full, _d, _mon, _y, idx) => { push(full, idx); return full; });
    hits.sort((a, b) => a.index - b.index);
    return hits.map((hit, i) => Object.assign(hit, { token: `{date${i + 1}}` }));
  }

  function tokenizeDates(text) {
    const hits = findDates(text);
    let out = latinDigits(String(text || ""));
    hits.slice().reverse().forEach((hit) => {
      out = out.slice(0, hit.index) + hit.token + out.slice(hit.index + hit.raw.length);
    });
    return { text: out, dates: hits };
  }

  function rowValue(row, header) {
    if (!row || !header) return "";
    if (Object.prototype.hasOwnProperty.call(row, header)) return cell(row[header]);
    const key = Object.keys(row).find((name) => String(name).toLowerCase() === String(header).toLowerCase());
    return key ? cell(row[key]) : "";
  }

  function fillPlaceholders(text, row, slots, sendDate) {
    let out = String(text || "");
    const customer = rowValue(row, findHeader(row, ["Customer name", "Customer", "اسم العميل"]));
    const product = rowValue(row, findHeader(row, ["Product", "Car", "Vehicle"]));
    const order = rowValue(row, findHeader(row, ["Back Order Number", "BO Number", "Order Number", "Order No"]));
    out = out.replace(/\{customer\}/gi, customer || "customer");
    out = out.replace(/\{product\}/gi, product || "car");
    out = out.replace(/\{order\}/gi, order || "");
    (slots || []).forEach((slot) => {
      const token = slot.token || "";
      if (!token) return;
      let value = "";
      if (slot.kind === "fixed") value = slot.fixed || slot.raw || "";
      else if (slot.kind === "bo_column") value = rowValue(row, slot.column);
      else if (slot.kind === "bo_plus") {
        const base = rowValue(row, slot.column);
        value = addDays(base, slot.days);
      } else if (slot.kind === "send_plus") {
        value = addDays(sendDate || new Date(), slot.days);
      }
      out = out.split(token).join(value || slot.raw || token);
    });
    return out;
  }

  function findHeader(rowOrHeaders, aliases) {
    const headers = Array.isArray(rowOrHeaders)
      ? rowOrHeaders
      : (rowOrHeaders && rowOrHeaders.__headers) || Object.keys(rowOrHeaders || {}).filter((k) => !String(k).startsWith("__"));
    if (Boe && typeof Boe.productHeader === "function" && aliases && aliases[0] === "Product") {
      /* keep local finder so this file stays usable without extra exports */
    }
    const wanted = (aliases || []).map((n) => String(n).toLowerCase());
    return headers.find((h) => wanted.includes(String(h).toLowerCase()))
      || headers.find((h) => wanted.some((w) => String(h).toLowerCase().includes(w)))
      || "";
  }

  function phoneOf(row, headers) {
    const header = findHeader(headers || row, ["Phone", "Mobile", "WhatsApp", "Customer Phone", "جوال", "رقم الجوال"])
      || (Array.isArray(headers) && headers[23]) || "";
    return cell(rowValue(row, header)).replace(/[^\d+]/g, "");
  }

  function salesmanOf(row, headers) {
    const header = findHeader(headers || row, ["Salesman Name", "Salesman", "Employee Name", "Employee"]);
    return cell(rowValue(row, header));
  }

  function orderKey(row, headers) {
    const order = rowValue(row, findHeader(headers || row, ["Back Order Number", "BO Number", "Order Number", "Order No"]));
    const vin = rowValue(row, findHeader(headers || row, ["VIN", "Vin", "Chassis"]));
    return [order, vin].filter(Boolean).join("|") || cell(JSON.stringify(row)).slice(0, 40);
  }

  function sameName(a, b) {
    const fold = (s) => String(s || "").toLowerCase().replace(/[.]/g, " ").replace(/\s+/g, " ").trim();
    const x = fold(a);
    const y = fold(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (x.split(" ").sort().join(" ") === y.split(" ").sort().join(" ")) return true;
    return x.includes(y) || y.includes(x);
  }

  return {
    DATE_KINDS,
    DEFAULT_TEMPLATES,
    cell,
    findDates,
    tokenizeDates,
    fillPlaceholders,
    findHeader,
    phoneOf,
    salesmanOf,
    orderKey,
    sameName,
    rowValue,
    addDays,
    Boe,
  };
});
