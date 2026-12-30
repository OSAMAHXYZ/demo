'use strict';
/**
 * Car matching between regions (Khayri's control room).
 *
 *  1. The back order files of all regions are one queue, sorted by Order Date.
 *  2. The cars come from the RTL files. Each search area is read from the RTL file with the newest cars, so a car that
 *     has already left the newest file is not offered again.
 *  3. Only cars whose secondary status Khayri selected take part.
 *  4. The oldest order chooses first. A car fits an order by the same rule as the Allocation dashboard:
 *     product + suffix + one colour pair (exterior n with interior n). The RTL file writes colours as names
 *     ("NEUTRAL BEIGE 40") and the orders as codes ("40"), so names are turned into codes first: from the stock file,
 *     which has the code of the same car, or from the code at the end of the name.
 *  5. An order takes a car from its own region first. When it takes one whose Search Area Desc belongs somewhere else,
 *     it is a match between regions.
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

/** The dashboards' own files, so one rule decides everywhere. */
function load(name) {
  const box = {}; box.window = box; box.globalThis = box;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'report-sheet', name), 'utf8'), box);
  return box;
}
const Color = load('vin-color-match.js').VinColorMatch;
const Plan = load('allocation-plan-data.js').AllocationPlanData;

const text = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
const upper = (v) => text(v).toUpperCase();
const low = (v) => text(v).toLowerCase();

/* ---------- product and suffix: the same functions as in report-sheet/index.html ---------- */

const compact = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const suffixParts = (sfx) => { const full = upper(sfx); return full ? [...new Set([full, ...full.split(/[/,&]+|\s+\/\s+/).map((s) => s.trim()).filter(Boolean)])] : []; };
function numericAliases(c) {
  if (!/^\d+$/.test(c)) return [c];
  const bare = c.replace(/^0+/, '') || '0';
  return [...new Set([c, bare, bare.padStart(2, '0')])];
}
function coreTokens(raw) {
  const c = compact(raw);
  if (!c) return [];
  const tokens = new Set([c]);
  const bare = c.replace(/(HEV|HYBRID|PHEV)$/i, '');
  if (bare && bare !== c) tokens.add(bare);
  numericAliases(c).forEach((a) => tokens.add(a));
  if (bare) numericAliases(bare).forEach((a) => tokens.add(a));
  return [...tokens];
}
const isFortuner = (product) => compact(product).includes('FORTUNER');
const fortunerKey = (sfx) => compact(sfx).slice(0, 2);
const normalSuffix = (product, sfx) => { const s = text(sfx); return isFortuner(product) ? fortunerKey(s) || s : s; };

function rules(products) {
  const plan = products.map(upper);
  function productFits(bo, other) {
    const b = upper(bo).replace(/^TOYOTA\s+/, ''); const a = upper(other);
    if (!a || !b) return false;
    if (b === a) return true;
    const bC = compact(b); const aC = compact(a);
    if (bC && aC && bC === aC) return true;
    if (aC === 'LC300' && (bC.includes('LANDCRUISER300') || /^LC0*300/.test(bC))) return true;
    if (bC === 'LC300' && aC.includes('LANDCRUISER300')) return true;
    if (!b.startsWith(`${a} `)) return false;
    return !plan.some((o) => o && o !== a && o.length > a.length && (b === o || b.startsWith(`${o} `) || compact(o) === bC));
  }
  function suffixFits(bo, other, product) {
    const b = upper(bo);
    if (!compact(b)) return false;
    if (isFortuner(product)) {
      const k = fortunerKey(b);
      return !!k && (fortunerKey(other) === k || suffixParts(other).some((v) => fortunerKey(v) === k));
    }
    const mine = new Set(coreTokens(b));
    b.split(/[\s/,&._-]+/).forEach((t) => coreTokens(t).forEach((x) => mine.add(x)));
    return suffixParts(other).some((part) => coreTokens(part).some((p) => mine.has(p)));
  }
  const productsEqual = (a, b) => { const x = compact(a); const y = compact(b); return !!x && !!y && (x === y || productFits(a, b) || productFits(b, a)); };
  function suffixesEqual(product, a, b) {
    const x = upper(normalSuffix(product, a)); const y = upper(normalSuffix(product, b));
    return !!x && !!y && (x === y || suffixFits(a, b, product) || suffixFits(b, a, product));
  }
  return (boProduct, boSuffix, carProduct, carSuffix) => productsEqual(boProduct, carProduct)
    && (suffixesEqual(boProduct, normalSuffix(boProduct, boSuffix), normalSuffix(carProduct, carSuffix)) || suffixesEqual(carProduct, normalSuffix(boProduct, boSuffix), normalSuffix(carProduct, carSuffix)));
}

/* ---------- colours ---------- */

const endCode = (name) => { const m = /(?:^|[\s.\-(])([A-Z0-9]{2,3})\)?$/.exec(upper(name)); return m && /\d/.test(m[1]) ? m[1] : ''; };
const isCode = (v) => /^[A-Z0-9]{2,3}$/.test(upper(v));
/** cars get extCode and intCode. known: vin -> { ext, int } codes from the stock files. */
function giveCodes(cars, known) {
  const learned = new Map();
  const teach = (key, code) => { if (!learned.has(key)) learned.set(key, new Set()); learned.get(key).add(code); };
  const one = (key) => { const s = learned.get(key); return s && s.size === 1 ? Array.from(s)[0] : ''; };
  const SIDES = ['ext', 'int'];
  cars.forEach((c) => {
    const k = known.get(upper(c.vin));
    if (k) SIDES.forEach((side) => { if (isCode(k[side]) && c[side]) { teach(`${side}|${compact(c.product)}|${upper(c[side])}`, upper(k[side])); teach(`${side}|${upper(c[side])}`, upper(k[side])); } });
  });
  cars.forEach((c) => {
    const k = known.get(upper(c.vin));
    SIDES.forEach((side) => {
      const name = c[side];
      c[`${side}Code`] = (k && isCode(k[side]) && upper(k[side])) || (isCode(name) && upper(name)) || (name && (one(`${side}|${compact(c.product)}|${upper(name)}`) || endCode(name) || one(`${side}|${upper(name)}`))) || '';
    });
  });
}
function colourFits(car, side, wanted) {
  if (Color.isWildcard(wanted)) return true;
  const code = car[`${side}Code`];
  return code && isCode(wanted) ? code === upper(wanted) : !!car[side] && Color.colorsMatch(car[side], wanted, side);
}

/* ---------- reading ---------- */

/** Column names differ between the regions' exports and move between letters, so every field is found by name. */
const CAR = {
  vin: [/^vin( no\.?)?$/i, /^vehicle identification number$/i], product: [/^product$/i], suffix: [/^(alj )?suffix$/i], year: [/^model year$/i],
  ext: [/^exterior color$/i], int: [/^interior color$/i], age: [/^allocation ageing$/i, /^age$/i], usage: [/^usage( description)?$/i], use: [/^vehicle usage descr/i],
  status: [/^secondary status desc/i], area: [/^search area desc/i, /^sharing levels$/i], code: [/^vehicle search area$/i],
  location: [/^current location$/i, /^gt location$/i, /^location$/i], damage: [/^damage category$/i], primary: [/^primary status desc/i]
};
const ORDER = {
  no: [/^back order number$/i], date: [/^order date$/i], confirm: [/^confirm flag$/i], year: [/^model year$/i], product: [/^product$/i], suffix: [/^(alj )?suffix$/i],
  salesman: [/^salesman name$/i], paid: [/^sales type$/i],
  e1: [/^ext(erior)? color\s*1$/i], e2: [/^ext(erior)? color\s*2$/i], e3: [/^ext(erior)? color\s*3$/i], i1: [/^inter(ior)? color\s*1$/i], i2: [/^inter(ior)? color\s*2$/i], i3: [/^inter(ior)? color\s*3$/i]
};
function reader(columns, fields) {
  const at = {};
  Object.keys(fields).forEach((k) => { for (const re of fields[k]) { const hit = columns.find((c) => re.test(text(c))); if (hit) { at[k] = hit; break; } } });
  return { at, of: (row) => { const out = {}; Object.keys(fields).forEach((k) => { out[k] = at[k] ? text(row[at[k]]) : ''; }); return out; } };
}

const DEFAULTS = { statuses: ['Vehicle allocation completed'], confirmedOnly: true, sameYear: true, skipUsages: [], skipAreas: [] };
function cleanRules(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const list = (v, or) => (Array.isArray(v) ? [...new Set(v.map((x) => text(x).slice(0, 80)).filter(Boolean))].slice(0, 60) : or);
  return { statuses: list(r.statuses, DEFAULTS.statuses), confirmedOnly: r.confirmedOnly !== false, sameYear: r.sameYear !== false, skipUsages: list(r.skipUsages, []), skipAreas: list(r.skipAreas, []) };
}

/**
 * regions: [{ id, city, at, rtlAreas, stockAreas, files, products }]
 * tools: { tableOf(regions, id), dayOf(value), today() } from region-data.js
 */
function match(regions, rawRules, tools) {
  const rule = cleanRules(rawRules);
  const { tableOf, dayOf, today } = tools;
  const now = today();
  const daysTo = (d) => (d ? Math.max(0, Math.round((Date.parse(now) - Date.parse(d)) / 86400000)) : null);
  const idOfCity = Object.fromEntries(regions.map((r) => [r.city, r.id]));
  const ownerOf = (area, code) => {
    const hit = regions.find((r) => (r.rtlAreas || []).some((a) => low(a) === low(area)) || (code && (r.stockAreas || []).some((a) => low(a) === low(code))));
    return hit ? hit.id : '';
  };

  /* cars: every search area from the RTL file with the newest cars */
  const files = regions.map((region) => {
    const row = { id: region.id, city: region.city, at: region.at, rtl: 0, rtlNewest: '', orders: 0, ordersNewest: '', problem: '' };
    if (!region.files.rtl) return row;
    const table = tableOf([region], 'rtl');
    const read = reader(table.columns.map((c) => c.name), CAR);
    const missing = ['vin', 'product', 'suffix', 'status', 'area'].filter((k) => !read.at[k]);
    if (missing.length) { row.problem = `Its RTL file has no column for ${missing.join(', ')}.`; return row; }
    const dates = table.columns.map((c) => c.name).filter((n) => /^(allocation date|transfer date|ndc gr date)$/i.test(text(n)));
    row.cars = table.rows.map(read.of).filter((c) => c.vin && c.product);
    table.rows.forEach((r) => dates.forEach((n) => { const d = dayOf(String(r[n])); if (d && d <= now && d > row.rtlNewest) row.rtlNewest = d; }));
    row.rtl = row.cars.length;
    return row;
  });
  const newest = files.filter((f) => f.cars).sort((a, b) => (a.rtlNewest < b.rtlNewest ? 1 : a.rtlNewest > b.rtlNewest ? -1 : b.at - a.at));
  const areaFrom = new Map(); const vins = new Set(); const cars = [];
  newest.forEach((f) => {
    const here = new Set();
    f.cars.forEach((c) => {
      const k = low(c.area);
      if (areaFrom.has(k) && areaFrom.get(k) !== f.id) return;
      here.add(k);
      if (vins.has(upper(c.vin))) return;
      vins.add(upper(c.vin));
      cars.push(Object.assign(c, { from: f.city, region: ownerOf(c.area, c.code), n: cars.length }));
    });
    here.forEach((k) => areaFrom.set(k, f.id));
  });

  const known = new Map();
  ['stock', 'own_stock', 'display'].forEach((id) => {
    const t = tableOf(regions, id);
    const read = reader(t.columns.map((c) => c.name), { vin: CAR.vin, ext: CAR.ext, int: CAR.int });
    if (read.at.vin && read.at.ext && read.at.int) t.rows.map(read.of).forEach((c) => { if (c.vin && !known.has(upper(c.vin))) known.set(upper(c.vin), c); });
  });
  giveCodes(cars, known);

  const wanted = new Set(rule.statuses.map(low)); const noUsage = new Set(rule.skipUsages.map(low)); const noArea = new Set(rule.skipAreas.map(low));
  const inStatus = cars.filter((c) => wanted.has(low(c.status)));
  const free = inStatus.filter((c) => !noUsage.has(low(c.usage)) && !noArea.has(low(c.area)));
  const count = (list, key) => {
    const m = new Map();
    list.forEach((c) => { const k = low(c[key]); if (!m.has(k)) m.set(k, { name: c[key] || '', cars: 0 }); m.get(k).cars += 1; });
    return Array.from(m.values()).sort((a, b) => b.cars - a.cars);
  };

  /* orders: the files of all regions in one queue */
  const bo = tableOf(regions.filter((r) => r.files.backorder), 'backorder');
  const readBo = reader(bo.columns.map((c) => c.name), ORDER);
  const held = new Set();
  ['reserved', 'stock_reserved'].forEach((id) => {
    const t = tableOf(regions, id);
    const col = t.columns.map((c) => c.name).find((n) => /^order( number| no\.?)?$/i.test(text(n)));
    if (col) t.rows.forEach((r) => { if (/^\d{6,}$/.test(text(r[col]))) held.add(text(r[col])); });
  });
  let alreadyHeld = 0; let notConfirmed = 0;
  const all = bo.rows.map((r) => Object.assign(readBo.of(r), { region: idOfCity[r.Region] || '', city: r.Region })).filter((o) => o.no && o.product);
  all.forEach((o) => {
    const f = files.find((x) => x.id === o.region);
    o.date = dayOf(o.date);
    if (f) { f.orders += 1; if (o.date <= now && o.date > f.ordersNewest) f.ordersNewest = o.date; }
  });
  const isConfirmed = (v) => /^(confirmed|yes|y|x|1|true)$/i.test(v);
  const queue = all.filter((o) => {
    if (held.has(o.no)) { alreadyHeld += 1; return false; }
    o.confirmed = isConfirmed(o.confirm);
    if (!o.confirmed && rule.confirmedOnly) { notConfirmed += 1; return false; }
    return true;
  }).sort((a, b) => ((a.date || '9999') < (b.date || '9999') ? -1 : (a.date || '9999') > (b.date || '9999') ? 1 : a.no < b.no ? -1 : a.no > b.no ? 1 : 0));

  /* the place of every order among the orders for the same car */
  const specs = new Map();
  queue.forEach((o) => {
    o.spec = [compact(o.product), compact(normalSuffix(o.product, o.suffix)), rule.sameYear ? o.year : ''].join('|');
    if (!specs.has(o.spec)) specs.set(o.spec, 0);
    specs.set(o.spec, specs.get(o.spec) + 1);
    o.place = specs.get(o.spec);
    o.pairs = [[o.e1, o.i1], [o.e2, o.i2], [o.e3, o.i3]].map(([ext, int]) => ({ ext, int }));
  });

  /* the oldest order chooses first */
  const fits = rules(regions.flatMap((r) => r.products || []).concat(Plan.buildAllocationPlanRows().filter((r) => r.kind === 'leaf').map((r) => r.product)));
  const kinds = new Map();
  free.forEach((c) => { const k = `${upper(c.product)}|${upper(c.suffix)}`; if (!kinds.has(k)) kinds.set(k, []); kinds.get(k).push(c); });
  const kindsFor = new Map(); const colours = new Map();
  const candidates = (o) => {
    const k = `${upper(o.product)}|${upper(o.suffix)}`;
    if (!kindsFor.has(k)) kindsFor.set(k, Array.from(kinds.values()).filter((list) => fits(o.product, o.suffix, list[0].product, list[0].suffix)));
    return kindsFor.get(k);
  };
  const colourOf = (c, pairs, key) => {
    const k = `${c.ext}|${c.int}|${c.extCode}|${c.intCode}|${key}`;
    if (!colours.has(k)) {
      // The first choice of the customer that this car meets.
      let hit = 0;
      for (let i = 0; i < 3 && !hit; i += 1) if ((pairs[i].ext || pairs[i].int) && colourFits(c, 'ext', pairs[i].ext) && colourFits(c, 'int', pairs[i].int)) hit = i + 1;
      colours.set(k, hit);
    }
    return colours.get(k);
  };
  const isSale = (c) => (/^sa$|sales/i.test(c.usage) ? 0 : 1);
  queue.forEach((o) => {
    const key = o.pairs.map((p) => `${p.ext}/${p.int}`).join(',');
    let best = null;
    candidates(o).forEach((list) => list.forEach((c) => {
      if (c.order || (rule.sameYear && c.year && o.year && c.year !== o.year)) return;
      const choice = colourOf(c, o.pairs, key);
      if (!choice) return;
      const rank = [c.region === o.region ? 0 : 1, choice, isSale(c), -(Number(c.age) || 0), c.n];
      if (!best || rank.some((v, i) => v < best.rank[i] && rank.slice(0, i).every((x, j) => x === best.rank[j]))) best = { c, choice, rank };
    }));
    if (best) { best.c.order = o; o.car = best.c; o.choice = best.choice; }
  });

  const cityOf = Object.fromEntries(regions.map((r) => [r.id, r.city]));
  const orders = queue.map((o) => {
    const c = o.car;
    const out = { no: o.no, region: o.region, date: o.date, days: daysTo(o.date), confirmed: o.confirmed, salesman: o.salesman, product: o.product, suffix: o.suffix, year: o.year,
      colours: o.pairs.filter((p) => p.ext || p.int).map((p) => `${p.ext || '*'} / ${p.int || '*'}`), spec: o.spec, place: o.place, of: specs.get(o.spec), kind: c ? (c.region === o.region ? 'own' : 'between') : 'waiting' };
    if (c) out.car = { vin: c.vin, area: c.area, region: c.region, city: cityOf[c.region] || '', location: c.location, status: c.status, primary: c.primary, usage: c.usage, use: c.use, damage: c.damage, age: Number(c.age) || 0, ext: c.ext, int: c.int, extCode: c.extCode, intCode: c.intCode, year: c.year, choice: o.choice };
    return out;
  });
  const tally = (list) => ({ orders: list.length, between: list.filter((o) => o.kind === 'between').length, own: list.filter((o) => o.kind === 'own').length, waiting: list.filter((o) => o.kind === 'waiting').length });
  return {
    today: now, rules: rule,
    totals: Object.assign(tally(orders), { ordersInFiles: all.length, notConfirmed, alreadyHeld, carsInStatus: inStatus.length, cars: free.length, carsLeft: free.filter((c) => !c.order).length, noColourCode: free.filter((c) => !c.extCode || !c.intCode).length }),
    regions: regions.map((r) => Object.assign({ id: r.id, city: r.city, cars: free.filter((c) => c.region === r.id).length, gives: orders.filter((o) => o.kind === 'between' && o.car.region === r.id).length }, tally(orders.filter((o) => o.region === r.id)))),
    files: files.map(({ cars: _c, ...f }) => Object.assign(f, { areas: Array.from(areaFrom.values()).filter((id) => id === f.id).length })),
    statuses: count(cars, 'status'), usages: count(inStatus, 'usage').map((u) => Object.assign(u, { label: (inStatus.find((c) => c.use && low(c.usage) === low(u.name)) || {}).use || '' })),
    areas: count(inStatus, 'area').map((a) => Object.assign(a, { region: ownerOf(a.name, (inStatus.find((c) => low(c.area) === low(a.name)) || {}).code) })),
    orders
  };
}

module.exports = { match, cleanRules, DEFAULTS, rules, Color };
