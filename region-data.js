'use strict';
/**
 * Reads the pushed Excel files of one or more regions on the server: the combined file of a merge,
 * the numbers for the AI assistant and the numbers of the added dashboards.
 *
 * It never writes to a region's own files. Rows are joined with the same rules as the merged
 * dashboards (region-mix.js mergeRows): a car or order found in two files is counted once.
 *
 * The heavy work runs in one worker thread, so opening a dashboard is never slowed down.
 */
const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const XLSX = require('xlsx');
const RegionMix = require('./region-mix');
const CarMatch = require('./car-match');

/* ---------- the tables ---------- */

const first = (names, ...tests) => {
  for (const t of tests) {
    const hit = names.find((n) => t.test(String(n).trim()));
    if (hit) return hit;
  }
  return '';
};
/** The sheet of each table is found the same way as in the dashboards. */
const TABLES = [
  { id: 'backorder', slot: 'backorder', title: 'Back Orders', key: 'order', sheet: (n) => n[0] },
  { id: 'fleet', slot: 'backorder', title: 'Fleet Back Orders', key: 'whole', sheet: (n) => first(n.slice(1), /fleet/i) },
  { id: 'rtl', slot: 'rtl', title: 'RTL Stock', key: 'vin', areas: true, sheet: (n) => n[0] },
  { id: 'stock', slot: 'central', title: 'Available Stock All Retail', key: 'vin', areas: true,
    sheet: (n) => first(n.filter((x) => /المخزون\s*المتاح/i.test(x)), /retail|all/i) || first(n, /المخزون\s*المتاح/i, /all\s*retail/i) || n[2] || n[0] },
  { id: 'own_stock', slot: 'central', title: 'Available Stock Own Area', key: 'vin', areas: true,
    sheet: (n) => first(n.filter((x) => !/retail|all/i.test(x)), /المتاح/i) },
  { id: 'stock_reserved', slot: 'central', title: 'Reserved in Stock File', key: 'orderVin', sheet: (n) => first(n, /المحجوز/i) },
  { id: 'display', slot: 'central', title: 'Display Cars', key: 'vin', sheet: (n) => first(n, /display\s*central/i, /display/i) },
  { id: 'reserved', slot: 'reserved', title: 'Reserved Orders', key: 'orderVin', sheet: (n) => first(n, /المحجوز/i) || n[0] },
  { id: 'sales', slot: 'sales', title: 'Sales Raw', key: 'sale', sheet: (n) => first(n, /raw\s*data|row\s*data|rowdata/i, /sales/i) || n[0] },
  { id: 'cancelled', slot: 'cancelled', title: 'Cancelled Orders', key: 'whole', sheet: (n) => first(n, /cancel/i, /back\s*order|backorder|bo/i) || n[0] },
  { id: 'accessories', slot: 'accessories', title: 'Accessories Proforma', key: 'whole', sheet: (n) => n.find((x) => !/vsnd/i.test(x)) || '' },
  { id: 'accessories_vsnd', slot: 'accessories', title: 'Accessories VSND', key: 'whole', sheet: (n) => first(n, /vsnd/i) },
  { id: 'gec', slot: 'gec', title: 'GEC', key: 'whole', sheet: (n) => n[0] },
  { id: 'gec_visitors', slot: 'gecVisitors', title: 'GEC Visitors', key: 'whole', sheet: (n) => n[0] },
  { id: 'lexus_b2c', slot: 'lexusB2c', title: 'Lexus B2C', key: 'whole', sheet: (n) => n[0] },
  { id: 'toyota_b2c', slot: 'toyotaB2c', title: 'Toyota B2C', key: 'whole', sheet: (n) => n[0] },
  { id: 'targets', slot: '', title: 'Employee Targets', key: 'whole' }
];
const TABLE = Object.fromEntries(TABLES.map((t) => [t.id, t]));

/* ---------- values ---------- */

const pad = (n) => String(n).padStart(2, '0');
const isoDay = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 && y >= 1990 && y <= 2100 ? `${y}-${pad(m)}-${pad(d)}` : '');
const DAY_FORMS = [
  [/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/, (m) => isoDay(+m[1], +m[2], +m[3])],
  [/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?: .*)?$/, (m) => isoDay(+m[3], +m[2], +m[1])],
  // The SAP export writes slashes as month/day/year.
  [/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?: .*)?$/, (m) => isoDay(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2])]
];
/** "YYYY-MM-DD" for any date the files use, or "". */
function dayOf(v) {
  if (typeof v !== 'string' || v.length < 6 || v.length > 30) return '';
  for (const [re, make] of DAY_FORMS) {
    const m = re.exec(v);
    if (m) return make(m);
  }
  return '';
}
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());
function shiftDay(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function shiftMonth(month, n) {
  const d = new Date(`${month}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 7);
}
const blank = (v) => v == null || v === '' || v === '#';
function numberOf(v) {
  if (typeof v === 'number') return v;
  if (blank(v)) return null;
  const s = String(v).replace(/[,\s]/g, '');
  return /^-?\d+(\.\d+)?%?$/.test(s) ? parseFloat(s) : null;
}
const norm = (s) => String(s == null ? '' : s).toLowerCase().replace(/[\s_.\-/()#]+/g, ' ').trim();

/** The same column has different names in the regions' files. */
const SAME_COLUMN = [
  ['vin', /^(vin|vin no|vehicle identification number|رقم الهيكل)$/],
  ['suffix', /^(alj )?suffix$/],
  ['ext', /^(exterior color|اللون الخارجي)$/],
  ['int', /^(interior color|الداخلي)$/],
  ['age', /^(age|allocation ageing)$/],
  ['searchcode', /^vehicle search area$/]
];
function columnKey(name) {
  const n = norm(name);
  const hit = SAME_COLUMN.find(([, re]) => re.test(n));
  return hit ? hit[0] : n;
}

/** Customer details and staff numbers stay on this server: the assistant and the added dashboards never see them. */
const PRIVATE = /customer name|customer arabic|prospect|sold to|ship to|telephone|\bphone|mobile|contact no|\bbp key|national id|iqama|passport|e ?mail|\baddress|net income|employee number|salesman id|^employee id|^description$|user ?name$|رقم الجوال|اسم العميل|الهوية/i;
const isPrivate = (name) => PRIVATE.test(norm(name)) && !/customer group/i.test(norm(name));
const PHONE = /(?:\+?966|00966|0)?5\d{8}(?!\d)/g;
const hidePhones = (v) => (typeof v === 'string' ? v.replace(PHONE, (m, i, all) => (/\d/.test(all[i - 1] || '') ? m : '•••')) : v);

/* ---------- reading one file ---------- */

function splitText(text) {
  const rows = []; let row = []; let cell = ''; let quoted = false;
  const tab = text.slice(0, 4000).includes('\t') ? '\t' : ',';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false; } else cell += c;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === tab) { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
function textOf(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString('utf16le').slice(1);
  if (buf[0] === 0x50 && buf[1] === 0x4b) return null;               // xlsx
  if (buf[0] === 0xd0 && buf[1] === 0xcf) return null;               // xls
  if (buf[0] === 0xef && buf[1] === 0xbb) return buf.toString('utf8').slice(1);
  const head = buf.slice(0, 2000).toString('utf8');
  return /[\t,]/.test(head) && !/\u0000/.test(head) && !/^\s*</.test(head) ? buf.toString('utf8') : null;
}

function sheetLines(sheet) {
  if (!sheet || !sheet['!ref']) return [];
  const range = XLSX.utils.decode_range(sheet['!ref']);
  const out = [];
  for (let r = range.s.r; r <= range.e.r; r += 1) {
    const line = []; let any = false;
    for (let c = range.s.c; c <= Math.min(range.e.c, 80); c += 1) {
      const cell = sheet[XLSX.utils.encode_cell({ r, c })];
      let v = cell && cell.t !== 'e' && cell.t !== 'z' ? cell.v : '';
      if (cell && cell.t === 'n' && cell.z && XLSX.SSF.is_date(cell.z)) {
        const d = XLSX.SSF.parse_date_code(v);
        if (d && d.y > 1900) v = isoDay(d.y, d.m, d.d) || v;
      }
      if (typeof v === 'string') v = v.trim();
      if (v !== '' && v != null) any = true;
      line.push(v == null ? '' : v);
    }
    if (any) out.push(line);
  }
  return out;
}

/** lines -> { columns: [name], rows: [{ name: value }] }. The header is the line with the most different texts. */
function toTable(lines) {
  let at = 0; let best = 0;
  for (let i = 0; i < Math.min(lines.length, 30); i += 1) {
    const n = new Set(lines[i].filter((v) => typeof v === 'string' && v.trim() && !dayOf(v) && numberOf(v) == null)).size;
    if (n > best) { best = n; at = i; }
  }
  const head = lines[at] || [];
  const body = lines.slice(at + 1);
  const used = new Set();
  const names = head.map((h, i) => {
    let name = String(h).replace(/\s+/g, ' ').trim();
    if (!name) {
      if (!body.some((l) => !blank(l[i]))) return '';
      name = `Column ${i + 1}`;
    }
    let out = name; let n = 2;
    while (used.has(out)) { out = `${name} (${n})`; n += 1; }
    used.add(out);
    return out;
  });
  const rows = body.map((line) => {
    const row = {};
    names.forEach((name, i) => { if (name) row[name] = line[i] == null ? '' : typeof line[i] === 'string' ? line[i].trim() : line[i]; });
    return row;
  }).filter((row) => {
    // The export ends with a "Count: 1788" line. It is not a car or an order.
    const filled = Object.values(row).filter((v) => v !== '');
    return filled.length > 0 && !(filled.length < 5 && filled.some((v) => typeof v === 'string' && /^(count|total|result|overall result|grand total)\s*:?$/i.test(v)));
  });
  return { columns: names.filter(Boolean), rows };
}

const books = new Map();
function tablesOfFile(file) {
  const stamp = fs.statSync(file);
  const sign = `${stamp.mtimeMs}:${stamp.size}`;
  const old = books.get(file);
  if (old && old.sign === sign) return old;
  const buf = fs.readFileSync(file);
  const text = textOf(buf);
  let entry;
  if (text != null) {
    const table = toTable(splitText(text).filter((l) => l.some((v) => String(v).trim())));
    entry = { sign, names: ['Sheet1'], read: () => table };
  } else {
    const names = XLSX.read(buf, { type: 'buffer', bookSheets: true }).SheetNames;
    const done = new Map();
    entry = {
      sign,
      names,
      read(name) {
        if (!done.has(name)) {
          const wb = XLSX.read(buf, { type: 'buffer', sheets: [name], cellNF: true, cellHTML: false, cellFormula: false, cellText: false });
          done.set(name, toTable(sheetLines(wb.Sheets[name])));
        }
        return done.get(name);
      }
    };
  }
  books.set(file, entry);
  return entry;
}

function regionTable(region, table) {
  if (table.id === 'targets') {
    return {
      columns: ['Employee', 'Target', 'Vacation', 'Guest Experience Center'],
      rows: (region.targets || []).filter((t) => t && t.name && !/^employee\s*\d+$/i.test(t.name)).map((t) => ({
        Employee: String(t.name).trim(), Target: t.vacation ? 0 : Number(t.target) || 0, Vacation: t.vacation ? 'Yes' : 'No', 'Guest Experience Center': t.guestExpCenter ? 'Yes' : 'No'
      }))
    };
  }
  const file = region.files[table.slot];
  if (!file) return null;
  const book = tablesOfFile(file);
  const sheet = table.sheet(book.names);
  return sheet ? book.read(sheet) : null;
}

/* ---------- joining regions ---------- */

const joined = new Map();
function signOf(regions, table) {
  return table.id + '|' + regions.map((r) => {
    if (table.id === 'targets') return `${r.id}:${JSON.stringify(r.targets || [])}`;
    const f = r.files[table.slot];
    if (!f) return `${r.id}:-`;
    const s = fs.statSync(f);
    return `${r.id}:${r.city}:${r.at}:${s.mtimeMs}:${s.size}`;
  }).join('|');
}

/** One table for all the regions: { columns: [{ name, type, private }], rows, perRegion } */
function tableOf(regions, id) {
  const table = TABLE[id];
  if (!table) throw new UserError(`There is no file "${id}". Files: ${TABLES.map((t) => t.id).join(', ')}.`);
  const sign = signOf(regions, table);
  if (joined.has(sign)) return joined.get(sign);

  const sides = regions.map((region) => ({ region, t: regionTable(region, table) })).filter((s) => s.t);
  const cols = new Map();   // key -> shown name
  sides.forEach((s) => s.t.columns.forEach((name) => { const k = columnKey(name); if (!cols.has(k)) cols.set(k, name); }));
  const taken = new Set(['Region']);
  cols.forEach((name, k) => { let n = name; while (taken.has(n)) n = `${n} (file)`; taken.add(n); cols.set(k, n); });
  const names = Array.from(cols.values());

  // Rows are copied, so the tag that tells the region never lands on a cached row.
  const kept = RegionMix.mergeRows(sides.map((s) => ({
    region: s.region.id,
    at: s.region.at,
    areas: table.areas ? [].concat(s.region.rtlAreas || [], s.region.stockAreas || []) : null,
    rows: s.t.rows.map((r) => Object.assign({}, r))
  })), table.key);

  const city = Object.fromEntries(regions.map((r) => [r.id, r.city]));
  const lookup = Object.fromEntries(sides.map((s) => [s.region.id, s.t.columns.map((n) => [n, cols.get(columnKey(n))])]));
  const perRegion = {};
  const rows = kept.map((r) => {
    const out = { Region: city[r._rsRegion] };
    names.forEach((n) => { out[n] = ''; });
    lookup[r._rsRegion].forEach(([from, to]) => { if (blank(out[to])) out[to] = r[from]; });
    perRegion[r._rsRegion] = (perRegion[r._rsRegion] || 0) + 1;
    return out;
  });
  const result = {
    rows,
    perRegion,
    columns: ['Region'].concat(names).map((name) => {
      let seen = 0; let days = 0; let nums = 0;
      for (let i = 0; i < rows.length && seen < 300; i += 1) {
        const v = rows[i][name];
        if (blank(v)) continue;
        seen += 1;
        if (dayOf(v)) days += 1; else if (numberOf(v) != null) nums += 1;
      }
      return { name, type: seen && days / seen > 0.8 ? 'date' : seen && nums / seen > 0.8 ? 'number' : 'text', private: isPrivate(name) };
    })
  };
  // Dates are compared as text, so every date column gets one form.
  result.columns.filter((c) => c.type === 'date').forEach((c) => rows.forEach((r) => { r[c.name] = dayOf(r[c.name]) || r[c.name]; }));
  if (joined.size > 60) joined.delete(joined.keys().next().value);
  joined.set(sign, result);
  return result;
}

/* ---------- questions ---------- */

class UserError extends Error {}

function columnOf(table, name) {
  const want = norm(name); const key = columnKey(name);
  const col = table.columns.find((c) => c.name === name) || table.columns.find((c) => norm(c.name) === want) || table.columns.find((c) => columnKey(c.name) === key);
  if (!col) throw new UserError(`There is no column "${name}". Columns: ${table.columns.filter((c) => !c.private).map((c) => c.name).join(', ')}.`);
  if (col.private) throw new UserError(`"${col.name}" holds personal details, so it cannot be used here.`);
  return col;
}

const PERIODS = {
  today: (t) => [t, t],
  yesterday: (t) => [shiftDay(t, -1), shiftDay(t, -1)],
  this_month: (t) => [`${t.slice(0, 7)}-01`, `${t.slice(0, 7)}-31`],
  last_month: (t) => { const m = shiftMonth(t.slice(0, 7), -1); return [`${m}-01`, `${m}-31`]; },
  this_year: (t) => [`${t.slice(0, 4)}-01-01`, `${t.slice(0, 4)}-12-31`],
  last_year: (t) => { const y = Number(t.slice(0, 4)) - 1; return [`${y}-01-01`, `${y}-12-31`]; },
  last_days: (t, n) => [shiftDay(t, 1 - Math.max(1, Math.round(Number(n) || 7))), t],
  next_days: (t, n) => [t, shiftDay(t, Math.max(1, Math.round(Number(n) || 7)) - 1)]
};
const OPS = ['equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'in', 'not_in', 'gt', 'gte', 'lt', 'lte', 'between', 'is_empty', 'not_empty'].concat(Object.keys(PERIODS));
const METRICS = ['count', 'count_unique', 'sum', 'avg', 'min', 'max', 'percent'];
const BUCKETS = ['day', 'week', 'month', 'year'];

const low = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').toLowerCase();
function tester(table, filter) {
  const f = filter && typeof filter === 'object' ? filter : {};
  if (!OPS.includes(f.op)) throw new UserError(`Unknown filter "${f.op}". Use one of: ${OPS.join(', ')}.`);
  const col = columnOf(table, f.column);
  const get = (r) => r[col.name];
  const value = f.value;
  const list = (Array.isArray(value) ? value : [value]).map(low);
  if (PERIODS[f.op]) {
    const [from, to] = PERIODS[f.op](today(), value);
    return (r) => { const d = dayOf(get(r)); return !!d && d >= from && d <= to; };
  }
  // Dates compare with dates, numbers with numbers.
  const side = (v) => {
    const wanted = dayOf(String(v == null ? '' : v));
    if (wanted) return (r) => { const d = dayOf(String(get(r))); return d ? (d < wanted ? -1 : d > wanted ? 1 : 0) : null; };
    const n = numberOf(v);
    if (n == null) throw new UserError(`"${v}" is not a number or a date (YYYY-MM-DD) for ${col.name}.`);
    return (r) => { const x = numberOf(get(r)); return x == null ? null : x - n; };
  };
  const same = (r) => {
    const v = low(get(r)); const d = dayOf(String(get(r)));
    return list.some((w) => v === w || (d && d === dayOf(w)) || (numberOf(w) != null && numberOf(v) === numberOf(w) && !/^0\d/.test(v)));
  };
  switch (f.op) {
    case 'equals': case 'in': return same;
    case 'not_equals': case 'not_in': return (r) => !same(r);
    case 'contains': return (r) => list.some((w) => w && low(get(r)).includes(w));
    case 'not_contains': return (r) => !list.some((w) => w && low(get(r)).includes(w));
    case 'starts_with': return (r) => list.some((w) => w && low(get(r)).startsWith(w));
    case 'is_empty': return (r) => blank(get(r));
    case 'not_empty': return (r) => !blank(get(r));
    case 'between': {
      if (!Array.isArray(value) || value.length !== 2) throw new UserError('"between" needs two values: [from, to].');
      const a = side(value[0]); const b = side(value[1]);
      return (r) => { const x = a(r); const y = b(r); return x != null && y != null && x >= 0 && y <= 0; };
    }
    default: {
      const c = side(value);
      return (r) => { const x = c(r); return x != null && (f.op === 'gt' ? x > 0 : f.op === 'gte' ? x >= 0 : f.op === 'lt' ? x < 0 : x <= 0); };
    }
  }
}
function allOf(table, filters) {
  const tests = (Array.isArray(filters) ? filters : []).map((f) => tester(table, f));
  return (r) => tests.every((t) => t(r));
}

function bucketOf(day, by) {
  if (!day) return '(no date)';
  if (by === 'year') return day.slice(0, 4);
  if (by === 'month') return day.slice(0, 7);
  if (by === 'week') {
    // Weeks start on Sunday, as in Saudi Arabia.
    return shiftDay(day, -new Date(`${day}T00:00:00Z`).getUTCDay());
  }
  return day;
}

function measure(table, metric) {
  const m = metric && typeof metric === 'object' ? metric : { op: 'count' };
  const op = m.op || 'count';
  if (!METRICS.includes(op)) throw new UserError(`Unknown metric "${op}". Use one of: ${METRICS.join(', ')}.`);
  if (op === 'count') return (rows) => rows.length;
  if (op === 'percent') {
    if (!Array.isArray(m.where) || !m.where.length) throw new UserError('"percent" needs "where": the filters that a row must pass to count as a yes.');
    const yes = allOf(table, m.where);
    return (rows) => (rows.length ? Math.round((rows.filter(yes).length / rows.length) * 1000) / 10 : null);
  }
  const col = columnOf(table, m.column);
  if (op === 'count_unique') return (rows) => new Set(rows.map((r) => low(r[col.name])).filter((v) => !blank(v))).size;
  return (rows) => {
    let n = 0; let sum = 0; let lo = Infinity; let hi = -Infinity;
    rows.forEach((r) => { const v = numberOf(r[col.name]); if (v == null) return; n += 1; sum += v; if (v < lo) lo = v; if (v > hi) hi = v; });
    if (!n) return op === 'sum' ? 0 : null;
    const out = op === 'sum' ? sum : op === 'avg' ? sum / n : op === 'min' ? lo : hi;
    return Math.round(out * 100) / 100;
  };
}

/**
 * query: { file, regions?, filters?, group_by?: [{ column, bucket? }], metric?, sort?, limit?, columns? }
 * With "columns" it lists rows, otherwise it counts.
 */
function runQuery(regions, query) {
  const q = query && typeof query === 'object' ? query : {};
  const wanted = Array.isArray(q.regions) && q.regions.length ? q.regions.map(low) : null;
  const use = wanted ? regions.filter((r) => wanted.includes(low(r.id)) || wanted.includes(low(r.city))) : regions;
  if (!use.length) throw new UserError(wanted && regions.length ? `No region here is called ${q.regions.join(', ')}.` : 'No region was chosen.');
  if (!TABLE[q.file]) tableOf(use, q.file);   // says which files exist
  const without = use.filter((r) => q.file !== 'targets' && !r.files[TABLE[q.file].slot]).map((r) => r.city);
  if (without.length === use.length) return { file: q.file, title: TABLE[q.file].title, regions: use.map((r) => r.city), rows_in_file: 0, rows_matched: 0, no_file_for: without, kind: 'none' };
  const table = tableOf(use, q.file);
  const pass = allOf(table, q.filters);
  const rows = table.rows.filter(pass);
  const limit = Math.max(1, Math.min(200, Math.round(Number(q.limit) || 50)));
  const base = { file: q.file, title: TABLE[q.file].title, regions: use.map((r) => r.city), rows_in_file: table.rows.length, rows_matched: rows.length };
  if (without.length) base.no_file_for = without;

  if (Array.isArray(q.columns) && q.columns.length) {
    const cols = q.columns.slice(0, 14).map((c) => columnOf(table, c));
    let list = rows;
    if (q.sort && q.sort.column) {
      const col = columnOf(table, q.sort.column); const dir = q.sort.direction === 'asc' ? 1 : -1;
      const val = (r) => { const v = r[col.name]; return dayOf(String(v)) || (numberOf(v) != null ? numberOf(v) : low(v)); };
      list = rows.slice().sort((a, b) => { const x = val(a); const y = val(b); return (typeof x === typeof y ? (x < y ? -1 : x > y ? 1 : 0) : typeof x === 'number' ? -1 : 1) * dir; });
    }
    return Object.assign(base, { kind: 'rows', columns: cols.map((c) => c.name), types: cols.map((c) => c.type), rows: list.slice(0, limit).map((r) => cols.map((c) => hidePhones(r[c.name]))) });
  }

  const calc = measure(table, q.metric);
  const groups = (Array.isArray(q.group_by) ? q.group_by : q.group_by ? [q.group_by] : []).map((g) => (typeof g === 'string' ? { column: g } : g)).slice(0, 2).map((g) => {
    if (g.bucket && !BUCKETS.includes(g.bucket)) throw new UserError(`Unknown bucket "${g.bucket}". Use one of: ${BUCKETS.join(', ')}.`);
    const col = columnOf(table, g.column);
    return { name: col.name, bucket: g.bucket || '', of: g.bucket ? (r) => bucketOf(dayOf(String(r[col.name])), g.bucket) : (r) => (blank(r[col.name]) ? '(empty)' : hidePhones(String(r[col.name]))) };
  });
  const total = calc(rows);
  if (!groups.length) return Object.assign(base, { kind: 'total', total });

  const map = new Map();
  rows.forEach((r) => {
    // The files write one name in more than one way ("RAV 4", "Rav 4"), so letters' case is ignored.
    const parts = groups.map((g) => g.of(r));
    const key = parts.map(low).join('\u0001');
    if (!map.has(key)) map.set(key, { parts, rows: [] });
    map.get(key).rows.push(r);
  });
  let out = Array.from(map.values()).map((g) => ({ parts: g.parts, value: calc(g.rows), rows: g.rows.length }));
  const how = q.sort && q.sort.by ? q.sort : { by: groups[0].bucket ? 'label' : 'value', direction: groups[0].bucket ? 'asc' : 'desc' };
  const dir = how.direction === 'asc' ? 1 : how.direction === 'desc' ? -1 : how.by === 'label' ? 1 : -1;
  out.sort((a, b) => (how.by === 'label' ? a.parts.join(' ').localeCompare(b.parts.join(' '), 'en', { numeric: true }) : (a.value == null ? -Infinity : a.value) - (b.value == null ? -Infinity : b.value)) * dir);
  const all = out.length;
  // With two groups the limit is on the first one, so no bar loses a part.
  if (groups.length === 2) {
    const sums = new Map();
    out.forEach((g) => sums.set(low(g.parts[0]), (sums.get(low(g.parts[0])) || 0) + (Number(g.value) || 0)));
    const order = Array.from(sums.keys());
    if (how.by !== 'label') order.sort((a, b) => (sums.get(a) - sums.get(b)) * dir);
    const keep = new Set(order.slice(0, Math.min(limit, 60)));
    out = order.filter((k) => keep.has(k)).flatMap((k) => out.filter((g) => low(g.parts[0]) === k));
  } else out = out.slice(0, limit);
  return Object.assign(base, { kind: 'groups', group_by: groups.map((g) => (g.bucket ? `${g.name} (${g.bucket})` : g.name)), total, groups_found: all, groups: out });
}

function describe(regions, id) {
  const table = tableOf(regions, id);
  return {
    file: id,
    title: TABLE[id].title,
    rows: table.rows.length,
    rows_per_region: Object.fromEntries(regions.map((r) => [r.city, table.perRegion[r.id] || 0])),
    columns: table.columns.filter((c) => !c.private).map((c) => {
      const seen = new Map(); let filled = 0; let lo = ''; let hi = '';
      table.rows.forEach((r) => {
        const v = r[c.name];
        if (blank(v)) return;
        filled += 1;
        if (c.type === 'date') { const d = dayOf(v); if (d) { if (!lo || d < lo) lo = d; if (!hi || d > hi) hi = d; } }
        if (seen.size < 400) seen.set(String(v), (seen.get(String(v)) || 0) + 1);
      });
      const out = { name: c.name, type: c.type, filled };
      if (c.type === 'date') { out.from = lo; out.to = hi; }
      else {
        out.examples = Array.from(seen).sort((a, b) => b[1] - a[1]).slice(0, seen.size <= 25 ? 25 : 5).map((x) => hidePhones(x[0]).slice(0, 60));
        if (seen.size > 25) out.different_values = seen.size >= 400 ? '400 or more' : seen.size;
      }
      return out;
    }),
    hidden_personal_columns: table.columns.filter((c) => c.private).length
  };
}

function overview(regions) {
  return TABLES.filter((t) => regions.some((r) => t.id === 'targets' || r.files[t.slot])).map((t) => {
    const table = tableOf(regions, t.id);
    return { file: t.id, title: t.title, rows: table.rows.length, per_region: Object.fromEntries(regions.map((r) => [r.city, table.perRegion[r.id] || 0])) };
  }).filter((t) => t.rows);
}

/**
 * What is worth knowing about the pushed files before trusting them: missing or old files, cars or orders written twice,
 * columns that are nearly empty, and employees that sell but have no target.
 */
const NEWEST = { backorder: 'Order Date', sales: 'Invoice Date', cancelled: '', gec: '', lexus_b2c: '', toyota_b2c: '' };
const ONE_ROW_EACH = { backorder: ['Back Order Number'], rtl: ['VIN'], stock: ['VIN'], display: ['VIN'], sales: ['VIN', 'Sales document'] };
const NEEDED = { backorder: ['Product', 'Confirm Flag', 'Salesman Name', 'Order Date'], sales: ['Sales Employee', 'Product', 'VIN'], rtl: ['VIN', 'Product'], stock: ['VIN', 'Product'] };
function health(regions, slots) {
  return regions.map((region) => {
    const out = { region: region.city, last_push: region.at ? new Date(region.at + 10800000).toISOString().slice(0, 10) : 'never', days_since_push: region.at ? Math.max(0, Math.floor((Date.now() - region.at) / 86400000)) : null, missing_files: slots.filter((s) => !region.files[s]).map((s) => (TABLES.find((t) => t.slot === s) || { title: s }).title), files: [] };
    TABLES.filter((t) => t.slot && region.files[t.slot]).forEach((t) => {
      let table;
      try { table = tableOf([region], t.id); } catch (e) { out.files.push({ file: t.id, problem: `It could not be read: ${e.message}` }); return; }
      if (!table.rows.length) { if (t.id !== 'fleet' && t.id !== 'own_stock' && t.id !== 'stock_reserved' && t.id !== 'display' && t.id !== 'accessories_vsnd') out.files.push({ file: t.id, title: t.title, rows: 0, problem: 'It has no rows.' }); return; }
      const row = { file: t.id, title: t.title, rows: table.rows.length };
      const get = (name) => { try { return columnOf(table, name).name; } catch { return ''; } };
      const dateCol = NEWEST[t.id] && get(NEWEST[t.id]);
      if (dateCol) row.newest_date = { column: dateCol, date: table.rows.reduce((m, r) => { const d = dayOf(String(r[dateCol])); return d > m ? d : m; }, '') };
      const key = (ONE_ROW_EACH[t.id] || []).map(get);
      if (key.length && key.every(Boolean)) {
        const seen = new Map();
        table.rows.forEach((r) => { const k = key.map((c) => low(r[c])); if (k.every((v) => !blank(v))) { const id = k.join('|'); seen.set(id, (seen.get(id) || 0) + 1); } });
        const twice = Array.from(seen).filter((x) => x[1] > 1);
        if (twice.length) row.written_more_than_once = { by: key.join(' + '), count: twice.length, examples: twice.slice(0, 5).map((x) => x[0].toUpperCase()) };
      }
      const empty = {};
      (NEEDED[t.id] || []).map(get).filter(Boolean).forEach((c) => { const n = table.rows.filter((r) => blank(r[c])).length; if (n) empty[c] = n; });
      if (Object.keys(empty).length) row.empty_cells = empty;
      out.files.push(row);
    });
    if (region.files.sales) {
      const table = tableOf([region], 'sales'); const month = today().slice(0, 7);
      try {
        const who = columnOf(table, 'Sales Employee').name; const inv = columnOf(table, 'Invoice Date').name;
        const list = new Set((region.targets || []).filter((t) => t && t.name).map((t) => low(t.name)));
        const count = new Map();
        table.rows.forEach((r) => { if (dayOf(String(r[inv])).startsWith(month) && !blank(r[who]) && !list.has(low(r[who]))) count.set(r[who], (count.get(r[who]) || 0) + 1); });
        if (count.size) out.sold_this_month_but_not_on_target_list = Array.from(count).sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, cars]) => ({ name, cars }));
      } catch { /* the file has no such columns */ }
    }
    return out;
  });
}

/* ---------- the combined file ---------- */

function buildFile(regions, to) {
  const wb = XLSX.utils.book_new();
  const list = [];
  TABLES.forEach((t) => {
    if (!regions.some((r) => t.id === 'targets' || r.files[t.slot])) return;
    const table = tableOf(regions, t.id);
    if (!table.rows.length) return;
    const names = table.columns.map((c) => c.name);
    const dates = new Set(table.columns.filter((c) => c.type === 'date').map((c) => c.name));
    const lines = [names.map((v) => ({ t: 's', v }))].concat(table.rows.map((r) => names.map((n) => {
      const v = r[n];
      if (v === '' || v == null) return null;
      if (dates.has(n) && dayOf(v) === v) return { t: 'n', v: Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8)) / 86400000 + 25569, z: 'dd/mm/yyyy' };
      return typeof v === 'number' ? { t: 'n', v } : { t: 's', v: String(v) };
    })));
    const sheet = XLSX.utils.aoa_to_sheet(lines);
    sheet['!cols'] = names.map((n) => {
      let w = n.length;
      for (let i = 0; i < Math.min(60, table.rows.length); i += 1) w = Math.max(w, String(table.rows[i][n]).length);
      return { wch: Math.min(38, w + 2) };
    });
    sheet['!autofilter'] = { ref: sheet['!ref'] };
    list.push({ id: t.id, title: t.title, sheet, rows: table.rows.length, perRegion: table.perRegion });
  });
  const about = [
    ['Merged file'],
    ['Regions', regions.map((r) => r.city).join(' + ')],
    ['Built', new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'medium', timeStyle: 'short' }).format(new Date())],
    ['Rule', 'A car or order found in more than one region\'s file is kept once, the same as in the merged dashboard.'],
    [],
    ['Sheet'].concat(regions.map((r) => r.city), 'Rows in this file')
  ].concat(list.map((s) => [s.title].concat(regions.map((r) => s.perRegion[r.id] || 0), s.rows)), [[], ['Region', 'Last push']],
    regions.map((r) => [r.city, r.at ? new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(r.at)) : 'No push yet']));
  const front = XLSX.utils.aoa_to_sheet(about);
  front['!cols'] = [{ wch: 30 }].concat(regions.map(() => ({ wch: 24 })), { wch: 18 });
  XLSX.utils.book_append_sheet(wb, front, 'About');
  list.forEach((s) => XLSX.utils.book_append_sheet(wb, s.sheet, s.title.slice(0, 31)));
  fs.mkdirSync(path.dirname(to), { recursive: true });
  const tmp = `${to}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true, bookSST: true }));
  fs.renameSync(tmp, to);
  return { bytes: fs.statSync(to).size, sheets: list.map((s) => ({ id: s.id, title: s.title, rows: s.rows, perRegion: s.perRegion })) };
}

/** Every region's main numbers for Khayri's summary, counted like the dashboards: delivered = Invoice Date this month, pro-forma = Proforma Date this month without an invoice. */
function summary(regions) {
  const now = today(); const month = now.slice(0, 7); const before = shiftMonth(month, -1); const upTo = now.slice(8);
  const colOf = (t, name) => { try { return columnOf(t, name).name; } catch { return ''; } };
  const top = (rows, col, n) => {
    const m = new Map();
    rows.forEach((r) => { if (blank(r[col])) return; const k = low(r[col]); if (!m.has(k)) m.set(k, { name: String(r[col]), n: 0 }); m.get(k).n += 1; });
    return Array.from(m.values()).sort((a, b) => b.n - a.n).slice(0, n);
  };
  // The total is counted from the joined files, so a car or order in two files is counted once.
  const sets = regions.map((r) => ({ id: r.id, city: r.city, list: [r] }));
  if (regions.length > 1) sets.push({ id: '', city: 'All regions', list: regions });
  return sets.map((set) => {
    const out = { id: set.id, city: set.city, sales: null, backorder: null };
    if (set.list.some((r) => r.files.sales)) {
      const t = tableOf(set.list, 'sales'); const inv = colOf(t, 'Invoice Date'); const pro = colOf(t, 'Proforma Date'); const who = colOf(t, 'Sales Employee');
      if (inv && pro) {
        const rows = who ? t.rows.filter((r) => !blank(r[who])) : t.rows;
        const day = (r, c) => dayOf(String(r[c]));
        const done = rows.filter((r) => day(r, inv).startsWith(month) && day(r, inv) <= now);
        const open = rows.filter((r) => blank(r[inv]) && day(r, pro).startsWith(month) && day(r, pro) <= now);
        const days = {};
        done.forEach((r) => { const d = day(r, inv); days[d] = (days[d] || 0) + 1; });
        out.sales = { delivered: done.length, proforma: open.length, lastMonthSameDays: rows.filter((r) => day(r, inv).startsWith(before) && day(r, inv).slice(8) <= upTo).length,
          lastMonth: rows.filter((r) => day(r, inv).startsWith(before)).length, days, people: who ? top(done, who, 6) : [], products: colOf(t, 'Product') ? top(done, colOf(t, 'Product'), 6) : [],
          newest: rows.reduce((m, r) => { const d = day(r, inv); return d <= now && d > m ? d : m; }, '') };
      }
    }
    if (set.list.some((r) => r.files.backorder)) {
      const t = tableOf(set.list, 'backorder'); const c = { flag: colOf(t, 'Confirm Flag'), date: colOf(t, 'Order Date'), product: colOf(t, 'Product'), no: colOf(t, 'Back Order Number') };
      const rows = c.no ? t.rows.filter((r) => !blank(r[c.no])) : t.rows;
      const dates = c.date ? rows.map((r) => dayOf(String(r[c.date]))).filter(Boolean).sort() : [];
      const old = (n) => dates.filter((d) => d <= shiftDay(now, -n)).length;
      out.backorder = { orders: rows.length, confirmed: c.flag ? rows.filter((r) => low(r[c.flag]) === 'confirmed').length : null, oldest: dates[0] || '', newest: dates[dates.length - 1] || '', over30: old(30), over90: old(90), products: c.product ? top(rows, c.product, 6) : [] };
    }
    return out;
  });
}

/** The matches and the whole queue as an Excel file. */
function matchFile(result, city) {
  const kinds = { between: 'Between regions', own: 'Same region', waiting: 'Waiting' };
  const head = ['Queue', 'Back Order Number', 'Region', 'Order Date', 'Days waiting', 'Confirmed', 'Salesman', 'Product', 'Suffix', 'Model Year', 'Colours wanted', 'Place for this car', 'Result', 'VIN', 'Search Area Desc', 'Current location', 'Secondary status', 'Usage', 'Exterior', 'Interior', 'Car age', 'Colour choice'];
  const lines = result.orders.map((o, i) => [i + 1, o.no, city[o.region] || '', o.date, o.days, o.confirmed ? 'Yes' : 'No', o.salesman, o.product, o.suffix, o.year, o.colours.join(', '), `${o.place} of ${o.of}`, kinds[o.kind]].concat(o.car ? [o.car.vin, o.car.area, o.car.location, o.car.status, o.car.usage, o.car.ext, o.car.int, o.car.age, o.car.choice] : []));
  const wb = XLSX.utils.book_new();
  [['Matches', lines.filter((l) => l[12] !== 'Waiting')], ['Whole queue', lines]].forEach(([name, rows]) => {
    const sheet = XLSX.utils.aoa_to_sheet([head].concat(rows.map((r) => r.map((v) => (typeof v === 'string' ? { t: 's', v } : v)))));
    sheet['!cols'] = head.map((h, c) => ({ wch: Math.min(34, Math.max(h.length, ...rows.slice(0, 80).map((r) => String(r[c] == null ? '' : r[c].v || r[c]).length)) + 2) }));
    sheet['!autofilter'] = { ref: sheet['!ref'] };
    XLSX.utils.book_append_sheet(wb, sheet, name);
  });
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
}

const JOBS = {
  query: (m) => runQuery(m.regions, m.query),
  queries: (m) => m.queries.map((q) => { try { return runQuery(m.regions, q); } catch (e) { return { error: e.message }; } }),
  describe: (m) => describe(m.regions, m.file),
  overview: (m) => overview(m.regions),
  health: (m) => health(m.regions, m.slots),
  build: (m) => buildFile(m.regions, m.to),
  summary: (m) => summary(m.regions),
  match: (m) => CarMatch.match(m.regions, m.rules, { tableOf, dayOf, today }),
  matchFile: (m) => matchFile(m.result, m.city)
};

/* ---------- the worker ---------- */

if (!isMainThread && workerData && workerData.regionData) {
  parentPort.on('message', (m) => {
    try { parentPort.postMessage({ id: m.id, ok: JOBS[m.job](m) }); } catch (e) { parentPort.postMessage({ id: m.id, error: e.message || String(e), user: e instanceof UserError }); }
  });
}

let worker = null; let next = 1; let rest = null;
const waiting = new Map();
function stop(err) {
  waiting.forEach((w) => w.no(err || new Error('The data reader stopped.')));
  waiting.clear();
  worker = null;
}
/** Run one job in the worker. It closes after 10 quiet minutes, which frees the memory of the files. */
function ask(job, message) {
  if (!worker) {
    const w = new Worker(__filename, { workerData: { regionData: true } });
    worker = w;
    w.on('message', (m) => {
      const hit = waiting.get(m.id);
      if (!hit) return;
      waiting.delete(m.id);
      if (m.error) hit.no(Object.assign(new Error(m.error), { user: m.user })); else hit.yes(m.ok);
    });
    w.on('error', (e) => { if (worker === w) stop(e); });
    w.on('exit', () => { if (worker === w) stop(); });
    w.unref();
  }
  clearTimeout(rest);
  rest = setTimeout(() => { if (worker && !waiting.size) { const w = worker; worker = null; w.terminate(); } }, 600000);
  rest.unref();
  return new Promise((yes, no) => {
    const id = next;
    next += 1;
    waiting.set(id, { yes, no });
    worker.postMessage(Object.assign({ id, job }, message));
  });
}

module.exports = { TABLES, OPS, METRICS, BUCKETS, JOBS, UserError, ask, today, isPrivate, dayOf };
