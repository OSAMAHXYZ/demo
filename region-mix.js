/* Merged view of two report regions. Shared by server.js and the report-sheet pages (no DOM, unit tested in Node).
   A merged view has its own id, "mix_<region>_<region>", and never stores anything: it only reads the two regions.
   Parsing, conditions and equations are not here. Each region's files go through the same parser as before,
   the parsed rows are joined, and the same dashboard code counts them. */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.RegionMix = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    var PREFIX = 'mix_';
    var SLUG = /^[a-z][a-z0-9-]{0,31}$/;
    var READ_ONLY = 'The merged view is read only. Open one region to make this change.';

    function parts(id) {
        var key = String(id == null ? '' : id).trim().toLowerCase();
        if (key.indexOf(PREFIX) !== 0) return [];
        var list = key.slice(PREFIX.length).split('_');
        if (list.length !== 2 || list[0] === list[1]) return [];
        return list.every(function (part) { return SLUG.test(part); }) ? list : [];
    }
    function isMix(id) { return parts(id).length === 2; }

    /** Same two regions always give the same id, whichever was picked first. */
    function idFor(a, b, order) {
        var pair = [String(a || '').toLowerCase(), String(b || '').toLowerCase()];
        var rank = function (id) {
            var i = Array.isArray(order) ? order.indexOf(id) : -1;
            return i < 0 ? 999 : i;
        };
        pair.sort(function (x, y) { return rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0); });
        var id = PREFIX + pair[0] + '_' + pair[1];
        return isMix(id) ? id : '';
    }

    function union(a, b) {
        var seen = Object.create(null);
        return (a || []).concat(b || []).filter(function (v) {
            var key = String(v == null ? '' : v).trim().toLowerCase();
            if (!key || seen[key]) return false;
            seen[key] = 1;
            return true;
        });
    }

    /** Region card for the merged view, built from the two real region rows. */
    function info(id, rowOf) {
        var rows = parts(id).map(rowOf);
        return {
            id: id,
            region: id,
            label: 'Merged view',
            city: rows.map(function (r) { return r.city; }).join(' + '),
            source: rows.map(function (r) { return r.source; }).join(' + '),
            image: '',
            ar: rows.map(function (r) { return String(r.ar || '').split('·')[0].trim(); }).filter(Boolean).join(' + '),
            tag: 'MERGED',
            builtin: false,
            merged: true,
            parts: parts(id),
            rtlAreas: rows.reduce(function (all, r) { return union(all, r.rtlAreas); }, []),
            stockAreas: rows.reduce(function (all, r) { return union(all, r.stockAreas); }, [])
        };
    }

    /* ---------- settings ---------- */

    function num(v) { var n = Number(v); return Number.isFinite(n) ? n : 0; }
    function sumMaps(maps) {
        var out = {};
        maps.forEach(function (map) {
            Object.keys(map || {}).forEach(function (key) { out[key] = num(out[key]) + num(map[key]); });
        });
        return out;
    }
    function nameId(name) { return String(name || '').replace(/\s+/g, ' ').trim().toLowerCase(); }

    /** One employee list. A person on both lists keeps one row, with both targets added. */
    function mergeTargets(lists) {
        var out = [];
        var at = Object.create(null);
        lists.forEach(function (list) {
            (Array.isArray(list) ? list : []).forEach(function (row) {
                var key = nameId(row && row.name);
                if (!key || /^employee\s*\d+$/.test(key)) return;
                if (at[key]) {
                    var hit = at[key];
                    // A vacation target counts as 0 in the dashboard, so only the working side is added.
                    if (hit.vacation && !row.vacation) { hit.target = num(row.target); hit.vacation = false; }
                    else if (!row.vacation || hit.vacation) hit.target = num(hit.target) + num(row.target);
                    hit.guestExpCenter = !!(hit.guestExpCenter || row.guestExpCenter);
                    return;
                }
                at[key] = Object.assign({}, row, { target: num(row.target) });
                out.push(at[key]);
            });
        });
        out.forEach(function (row, i) { row.id = i + 1; });
        return out;
    }

    function mergeCatalog(list) {
        var cats = list.filter(function (c) { return Array.isArray(c) && c.length; });
        if (cats.length < 2) return cats[0] || null;
        var out = JSON.parse(JSON.stringify(cats[0]));
        var same = function (a, b) { return nameId(a) === nameId(b); };
        cats[1].forEach(function (seg) {
            var mySeg = out.find(function (s) { return s.seg === seg.seg; });
            if (!mySeg) { out.push(JSON.parse(JSON.stringify(seg))); return; }
            (seg.products || []).forEach(function (prod) {
                var mine = mySeg.products.find(function (p) { return same(p.name, prod.name); });
                if (!mine) { mySeg.products.push(JSON.parse(JSON.stringify(prod))); return; }
                (prod.items || []).forEach(function (item) {
                    if (!mine.items.some(function (i) { return same(i.sfx, item.sfx); })) mine.items.push(Object.assign({}, item));
                });
            });
        });
        return out;
    }

    /** metas: the two decorated meta objects, in the order of parts(id). */
    function mergeMeta(id, metas, regionInfo) {
        var rules = [];
        var seen = Object.create(null);
        metas.forEach(function (m) {
            (m.boErrorRules || []).forEach(function (rule) {
                var key = JSON.stringify(Object.assign({}, rule, { id: undefined, at: undefined, createdAt: undefined, updatedAt: undefined }));
                if (seen[key]) return;
                seen[key] = 1;
                rules.push(rule);
            });
        });
        var max = function (key) { return Math.max.apply(null, metas.map(function (m) { return num(m[key]); })); };
        var withGec = metas.find(function (m) { return (m.slots || []).indexOf('gec') >= 0; }) || metas[0];
        return {
            at: max('at'),
            targetsAt: max('targetsAt'),
            slots: union(metas[0].slots, metas[1].slots),
            hasSales: metas.some(function (m) { return !!m.hasSales; }),
            hasCancelled: metas.some(function (m) { return !!m.hasCancelled; }),
            targets: mergeTargets(metas.map(function (m) { return m.targets; })),
            accessoriesSettled: num(metas[0].accessoriesSettled) + num(metas[1].accessoriesSettled),
            workingDays: Math.max(1, max('workingDays') || 22),
            channelTargets: sumMaps(metas.map(function (m) { return m.channelTargets; })),
            allocationValues: sumMaps(metas.map(function (m) { return m.allocationValues; })),
            allocationSuffixes: Object.assign({}, metas[1].allocationSuffixes, metas[0].allocationSuffixes),
            allocationCatalog: mergeCatalog(metas.map(function (m) { return m.allocationCatalog; })),
            gecSlaMinutes: withGec.gecSlaMinutes || 5,
            gecControl: withGec.gecControl || null,
            gecControlAt: num(withGec.gecControlAt),
            boErrorRules: rules,
            boErrorRulesAt: max('boErrorRulesAt'),
            fileNames: Object.assign({}, metas[1].fileNames, metas[0].fileNames),
            viewerAccess: metas[0].viewerAccess,
            viewerAccessAt: num(metas[0].viewerAccessAt),
            region: id,
            label: regionInfo.label,
            city: regionInfo.city,
            source: regionInfo.source,
            live: false,
            liveRegion: metas[0].liveRegion,
            merged: true,
            parts: parts(id).map(function (region, i) {
                return {
                    region: region,
                    at: num(metas[i].at),
                    slots: metas[i].slots || [],
                    fileNames: metas[i].fileNames || {}
                };
            })
        };
    }

    /** YTD employee targets: { months: { "YYYY-MM": { key: { name, id, target } } } } */
    function mergeYtdTargets(stores) {
        var months = {};
        stores.forEach(function (store) {
            Object.keys((store && store.months) || {}).forEach(function (month) {
                var dest = months[month] || (months[month] = {});
                Object.keys(store.months[month] || {}).forEach(function (key) {
                    var row = store.months[month][key];
                    if (!dest[key]) { dest[key] = row && typeof row === 'object' ? Object.assign({}, row) : row; return; }
                    if (row && typeof row === 'object' && dest[key] && typeof dest[key] === 'object') {
                        if (row.target != null) dest[key].target = num(dest[key].target) + num(row.target);
                    }
                });
            });
        });
        return { months: months };
    }

    /** YTD pushed months: { months: { "YYYY-MM": { at, fileName, sheet, employees: [{ id, name, target, sales }] } } } */
    function mergeYtdMonths(stores) {
        var months = {};
        var plus = function (a, b) { return a == null ? b : b == null ? a : num(a) + num(b); };
        stores.forEach(function (store) {
            Object.keys((store && store.months) || {}).forEach(function (month) {
                var src = store.months[month] || {};
                var dest = months[month];
                if (!dest) {
                    months[month] = Object.assign({}, src, { employees: (src.employees || []).map(function (e) { return Object.assign({}, e); }) });
                    return;
                }
                (src.employees || []).forEach(function (emp) {
                    var hit = dest.employees.find(function (e) { return (e.id && e.id === emp.id) || nameId(e.name) === nameId(emp.name); });
                    if (!hit) { dest.employees.push(Object.assign({}, emp)); return; }
                    hit.target = plus(hit.target, emp.target);
                    hit.sales = plus(hit.sales, emp.sales);
                });
                dest.at = Math.max(num(dest.at), num(src.at));
                dest.fileName = [dest.fileName, src.fileName].filter(Boolean).join(' + ');
            });
        });
        return { months: months };
    }

    /* ---------- rows ---------- */

    function headerKey(row, tests) {
        var keys = Object.keys(row);
        for (var t = 0; t < tests.length; t += 1) {
            for (var i = 0; i < keys.length; i += 1) if (tests[t].test(keys[i])) return keys[i];
        }
        return '';
    }
    function text(v) { return v == null ? '' : v instanceof Date ? String(v.getTime()) : String(v).trim(); }
    function code(v) { return text(v).toUpperCase().replace(/[^A-Z0-9]/g, ''); }
    function reader(tests) {
        // Headers are the same for every row of one file, so the column is looked up once per shape.
        var cached = Object.create(null);
        return function (row) {
            var shape = Object.keys(row).length + ':' + (Object.keys(row)[1] || '');
            if (!(shape in cached)) cached[shape] = headerKey(row, tests);
            var key = cached[shape];
            if (key && row[key] == null) key = headerKey(row, tests);
            return key ? row[key] : '';
        };
    }
    var VIN = [/^vin$/i, /^vin\b/i, /vehicle identification/i, /chassis/i, /شاسيه/];
    var AREA = [/^search area desc/i, /^sharing levels?$/i, /^vehicle search area( desc)?$/i, /search ?area/i];
    var AREA_CODE = [/^vehicle ?search ?area$/i];
    var ORDER = [/^back order number$/i, /^orderNumber$/, /^bo (number|no)/i, /back order/i];

    function whole(row) {
        var cells = Array.isArray(row.__cells) ? row.__cells : Object.keys(row).map(function (k) { return row[k]; });
        var out = cells.map(text);
        while (out.length && !out[out.length - 1]) out.pop();
        return out.join('\u0001');
    }

    var KEYS = {
        vin: function () { var vin = reader(VIN); return function (r) { return code(vin(r)); }; },
        order: function () { var order = reader(ORDER); return function (r) { return code(order(r)); }; },
        orderVin: function () {
            var vin = reader(VIN); var order = reader(ORDER);
            return function (r) { var k = code(order(r)) + '|' + code(vin(r)); return k === '|' ? '' : k; };
        },
        sale: function () {
            var vin = reader(VIN); var doc = reader([/^sales document$/i, /sales doc/i, /^sales order/i]);
            return function (r) { var v = code(vin(r)); var d = code(doc(r)); return v && d ? v + '|' + d : ''; };
        },
        whole: function () { return whole; }
    };

    function areaTester(areas) {
        var want = (areas || []).map(code).filter(Boolean);
        var name = reader(AREA); var short = reader(AREA_CODE);
        return function (row) {
            var a = code(name(row)); var b = code(short(row));
            return want.some(function (w) { return a === w || b === w; });
        };
    }

    function tag(row, region) {
        // Not enumerable: row details, exports and "read every column" helpers never see it.
        try { Object.defineProperty(row, '_rsRegion', { value: region, configurable: true, enumerable: false }); } catch (e) { /* frozen row */ }
        return row;
    }

    /**
     * Join the rows of two regions. Repeats inside one file are left alone (they are real rows, or a BO error to report).
     * A row that is in BOTH files is counted once:
     *   - anything else keeps the copy of the newer push.
     * Stock files list the whole country, so for cars (areas given) each region's file is the only source
     * for that region's own search areas. The merged count of a region's own cars is the count it has alone.
     * sides: [{ region, rows, at, areas }]
     */
    function mergeRows(sides, keyName) {
        var a = sides[0]; var b = sides[1];
        var rowsA = a.rows || []; var rowsB = b.rows || [];
        rowsA.forEach(function (r) { tag(r, a.region); });
        rowsB.forEach(function (r) { tag(r, b.region); });
        if (!rowsA.length || !rowsB.length) return rowsA.concat(rowsB);
        var keyA = KEYS[keyName](); var keyB = KEYS[keyName]();
        var inA = new Map();
        rowsA.forEach(function (r) { var k = keyA(r); if (k && !inA.has(k)) inA.set(k, r); });
        var ownsA = a.areas ? areaTester(a.areas) : null;
        var ownsB = b.areas ? areaTester(b.areas) : null;
        var newerB = num(b.at) > num(a.at);
        var dropA = new Set(); var dropB = new Set();
        if (ownsA && ownsB) {
            var hasA = rowsA.some(ownsA); var hasB = rowsB.some(ownsB);
            var notMine = function (owns, other, has) { return function (r) { return !(has && other(r) && !owns(r)); }; };
            // Vehicles from the two files can use different column names, so each row is read with its own reader.
            var ownsAinB = areaTester(a.areas); var ownsBinA = areaTester(b.areas);
            rowsA = rowsA.filter(notMine(ownsA, ownsBinA, hasB));
            rowsB = rowsB.filter(notMine(ownsB, ownsAinB, hasA));
            inA = new Map();
            rowsA.forEach(function (r) { var k = keyA(r); if (k && !inA.has(k)) inA.set(k, r); });
        }
        rowsB.forEach(function (r) {
            var k = keyB(r);
            if (!k || !inA.has(k)) return;
            var other = inA.get(k);
            var mineA = ownsA && ownsA(other); var mineB = ownsB && ownsB(r);
            var keepB = mineA !== mineB ? !!mineB : newerB;
            (keepB ? dropA : dropB).add(k);
        });
        return rowsA.filter(function (r) { return !dropA.has(keyA(r)); })
            .concat(rowsB.filter(function (r) { return !dropB.has(keyB(r)); }));
    }

    var SLOT_KEY = {
        backorder: 'order', rtl: 'vin', central: 'vin', reserved: 'orderVin', sales: 'sale',
        cancelled: 'whole', accessories: 'whole', lexusB2c: 'whole', toyotaB2c: 'whole'
    };

    function mergeGec(list) {
        var full = list.filter(function (d) { return d && Array.isArray(d.records) && d.records.length; });
        if (full.length < 2) return full[0] || list.find(Boolean) || null;
        var a = full[0]; var b = full[1];
        var idOf = function (r) { return text(r.id); };
        var seen = new Set(a.records.map(idOf).filter(Boolean));
        var ends = [a.range, b.range].filter(Boolean);
        return Object.assign({}, a, {
            fileName: [a.fileName, b.fileName].filter(Boolean).join(' + '),
            records: a.records.concat(b.records.filter(function (r) { var k = idOf(r); return !k || !seen.has(k); })),
            total: num(a.total) + num(b.total) || undefined,
            warnings: union(a.warnings, b.warnings),
            quality: sumMaps([a.quality, b.quality]),
            range: {
                from: ends.map(function (r) { return r.from; }).filter(Boolean).sort()[0] || '',
                to: ends.map(function (r) { return r.to; }).filter(Boolean).sort().pop() || ''
            }
        });
    }

    /** packs: [{ region, at, rtlAreas, stockAreas, slots }] where slots is what the dashboard parsed for one region. */
    function mergeSlots(packs) {
        var out = {};
        union(Object.keys(packs[0].slots), Object.keys(packs[1].slots)).forEach(function (id) {
            var pair = packs.map(function (p) { return p.slots[id] || { file: null, rows: [], name: '' }; });
            var sides = function (field, owned) {
                return pair.map(function (slot, i) {
                    var p = packs[i];
                    return { region: p.region, at: p.at, rows: slot[field] || [], areas: owned ? union(p.rtlAreas, p.stockAreas) : null };
                });
            };
            var used = pair.filter(function (s) { return s.file; });
            var first = used[0] || pair[0];
            var names = union(used.map(function (s) { return s.name; }), []);
            var slot = Object.assign({}, first, { name: names.join(' + ') });
            if (used.length) slot.file = { name: slot.name, size: used.reduce(function (n, s) { return n + num(s.file.size); }, 0) };
            if (id === 'gec' || id === 'gecVisitors') {
                var field = id === 'gec' ? 'gec' : 'visitors';
                slot[field] = mergeGec(pair.map(function (s) { return s[field]; }));
                slot.rows = (slot[field] && slot[field].records) || [];
            } else {
                slot.rows = mergeRows(sides('rows', id === 'rtl' || id === 'central'), SLOT_KEY[id] || 'whole');
            }
            if (id === 'central') {
                slot.reservedRows = mergeRows(sides('reservedRows'), 'orderVin');
                slot.displayRows = mergeRows(sides('displayRows'), 'vin');
                slot.sheetNames = union(pair[0].sheetNames, pair[1].sheetNames);
            }
            if (id === 'accessories') slot.vsndRows = mergeRows(sides('vsndRows'), 'whole');
            out[id] = slot;
        });
        return out;
    }

    /** YTD invoice rows read from each region's Sales Raw. */
    function mergeInvoices(packs) {
        var key = function (r) {
            return r.vin ? [code(r.vin), nameId(r.name), r.invoice ? new Date(r.invoice).getTime() : ''].join('|') : '';
        };
        var a = packs[0] || []; var b = packs[1] || [];
        var seen = new Set(a.map(key).filter(Boolean));
        return a.concat(b.filter(function (r) { var k = key(r); return !k || !seen.has(k); }));
    }

    /* ---------- daily RTL ---------- */

    function mergeVehicles(aSide, bSide) {
        return mergeRows([aSide, bSide], 'vin');
    }

    /**
     * One RTL file per day for both regions. When only one region has a file on a day, the other region's last file
     * is carried forward, so its cars do not look "moved out" just because nobody uploaded that day.
     */
    function mergeActiveMonth(packs, areasOf) {
        var pair = packs.map(function (p) { return p || { days: {}, activeByDay: {}, timeline: [] }; });
        var side = function (i, entry) {
            return { region: String(i), at: entry ? entry.at : 0, rows: entry ? (entry.vehicles || []).map(function (v) { return Object.assign({}, v); }) : [], areas: areasOf[i] };
        };
        var join = function (ea, eb, freshA, freshB) {
            var lead = freshA ? ea : eb;
            var sa = side(0, ea); var sb = side(1, eb);
            if (!freshA) sa.at = -1;
            if (!freshB) sb.at = -1;
            var vehicles = mergeVehicles(sa, sb);
            return Object.assign({}, lead, {
                id: [ea && ea.id, eb && eb.id].filter(Boolean).join('+'),
                at: Math.max(num(ea && ea.at), num(eb && eb.at)),
                count: vehicles.length,
                age0: vehicles.filter(function (v) {
                    var s = text(v.age);
                    if (!s) return true;
                    var n = Number(s.replace(/[, ]/g, ''));
                    return Number.isFinite(n) ? n === 0 : s === '0';
                }).length,
                fileName: union([ea && freshA && ea.fileName, eb && freshB && eb.fileName].filter(Boolean), []).join(' + '),
                vehicles: vehicles
            });
        };
        var days = {}; var activeByDay = {}; var last = [null, null];
        union(Object.keys(pair[0].days || {}), Object.keys(pair[1].days || {})).sort().forEach(function (day) {
            var now = pair.map(function (p) { return (p.days || {})[day] || null; });
            days[day] = join(now[0] || last[0], now[1] || last[1], !!now[0], !!now[1]);
            activeByDay[day] = days[day].id;
            last = [now[0] || last[0], now[1] || last[1]];
        });
        var byDay = pair.map(function (p) {
            var map = {};
            (p.timeline || []).forEach(function (t) { (map[t.dateKey] = map[t.dateKey] || []).push(t); });
            return map;
        });
        var timeline = []; last = [null, null];
        union(Object.keys(byDay[0]), Object.keys(byDay[1])).sort().forEach(function (day) {
            var lists = [byDay[0][day] || [], byDay[1][day] || []];
            for (var i = 0; i < Math.max(lists[0].length, lists[1].length); i += 1) {
                var now = [lists[0][i] || null, lists[1][i] || null];
                timeline.push(join(now[0] || last[0], now[1] || last[1], !!now[0], !!now[1]));
                last = [now[0] || last[0], now[1] || last[1]];
            }
        });
        return { month: pair[0].month || pair[1].month, days: days, activeByDay: activeByDay, timeline: timeline, merged: true };
    }

    /** Live Reserved Orders boards of two regions. */
    function mergeBoards(boards, regions) {
        var pair = boards.map(function (b) { return b || {}; });
        var list = function (key) {
            return pair.reduce(function (all, b, i) {
                return all.concat((Array.isArray(b[key]) ? b[key] : []).map(function (row) { return Object.assign({}, row, { _region: regions[i] }); }));
            }, []);
        };
        var latest = pair.slice().sort(function (x, y) { return String(y.updatedAt || '').localeCompare(String(x.updatedAt || '')); })[0];
        var report = Object.assign({}, pair[1].report, pair[0].report);
        Object.keys(report).forEach(function (key) {
            var vals = pair.map(function (b) { return (b.report || {})[key]; });
            if (vals.every(function (v) { return typeof v === 'number'; })) report[key] = vals[0] + vals[1];
        });
        var moves = pair.map(function (b) { return b.movement || {}; });
        return Object.assign({}, pair[0], {
            updatedAt: latest.updatedAt || '',
            report: report,
            orders: list('orders'),
            sold: list('sold'),
            requests: list('requests'),
            pushes: list('pushes').sort(function (x, y) { return String(x.at || '').localeCompare(String(y.at || '')); }),
            movement: {
                counts: Object.assign(sumMaps(moves.map(function (m) {
                    var c = Object.assign({}, m.counts); delete c.first; return c;
                })), { first: moves.every(function (m) { return !m.counts || !!m.counts.first; }) }),
                rows: moves.reduce(function (all, m) { return all.concat(m.rows || []); }, [])
            }
        });
    }

    return {
        PREFIX: PREFIX, READ_ONLY: READ_ONLY, parts: parts, isMix: isMix, idFor: idFor, info: info,
        mergeMeta: mergeMeta, mergeTargets: mergeTargets, mergeYtdTargets: mergeYtdTargets, mergeYtdMonths: mergeYtdMonths,
        mergeRows: mergeRows, mergeSlots: mergeSlots, mergeInvoices: mergeInvoices,
        mergeActiveMonth: mergeActiveMonth, mergeBoards: mergeBoards
    };
});
