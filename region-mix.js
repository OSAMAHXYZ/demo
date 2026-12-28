/* Merged view of two or more report regions. Shared by server.js and the report-sheet pages (no DOM, unit tested in Node).
   A merged view has its own id, "mix_<region>_<region>...", and never changes a region: it only reads them.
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

    var MAX_PARTS = 12;

    function parts(id) {
        var key = String(id == null ? '' : id).trim().toLowerCase();
        if (key.indexOf(PREFIX) !== 0) return [];
        var list = key.slice(PREFIX.length).split('_');
        if (list.length < 2 || list.length > MAX_PARTS) return [];
        if (!list.every(function (part, i) { return SLUG.test(part) && list.indexOf(part) === i; })) return [];
        return list;
    }
    function isMix(id) { return parts(id).length > 1; }

    /** The same regions always give the same id, whichever was picked first. */
    function idForList(ids, order) {
        var rank = function (id) {
            var i = Array.isArray(order) ? order.indexOf(id) : -1;
            return i < 0 ? 999 : i;
        };
        var list = union((ids || []).map(function (x) { return String(x || '').toLowerCase(); }), []);
        list.sort(function (x, y) { return rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0); });
        var id = PREFIX + list.join('_');
        return isMix(id) ? id : '';
    }
    function idFor(a, b, order) { return idForList([a, b], order); }

    function union(a, b) {
        var seen = Object.create(null);
        return (a || []).concat(b || []).filter(function (v) {
            var key = String(v == null ? '' : v).trim().toLowerCase();
            if (!key || seen[key]) return false;
            seen[key] = 1;
            return true;
        });
    }

    function unionAll(lists) { return lists.reduce(function (all, list) { return union(all, list); }, []); }

    /** Region card for the merged view, built from the real region rows. */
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
        if (cats.length > 2) return cats.reduce(function (a, b) { return mergeCatalog([a, b]); });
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

    /** metas: the regions' decorated meta objects, in the order of parts(id). */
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
        var firstWins = function (key) { return Object.assign.apply(null, [{}].concat(metas.map(function (m) { return m[key]; }).reverse())); };
        var withGec = metas.find(function (m) { return (m.slots || []).indexOf('gec') >= 0; }) || metas[0];
        return {
            at: max('at'),
            targetsAt: max('targetsAt'),
            slots: unionAll(metas.map(function (m) { return m.slots; })),
            hasSales: metas.some(function (m) { return !!m.hasSales; }),
            hasCancelled: metas.some(function (m) { return !!m.hasCancelled; }),
            targets: mergeTargets(metas.map(function (m) { return m.targets; })),
            accessoriesSettled: metas.reduce(function (n, m) { return n + num(m.accessoriesSettled); }, 0),
            workingDays: Math.max(1, max('workingDays') || 22),
            channelTargets: sumMaps(metas.map(function (m) { return m.channelTargets; })),
            allocationValues: sumMaps(metas.map(function (m) { return m.allocationValues; })),
            allocationSuffixes: firstWins('allocationSuffixes'),
            allocationCatalog: mergeCatalog(metas.map(function (m) { return m.allocationCatalog; })),
            gecSlaMinutes: withGec.gecSlaMinutes || 5,
            gecControl: withGec.gecControl || null,
            gecControlAt: num(withGec.gecControlAt),
            boErrorRules: rules,
            boErrorRulesAt: max('boErrorRulesAt'),
            fileNames: firstWins('fileNames'),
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
     * Join the rows of several regions. Repeats inside one file are left alone (they are real rows, or a BO error to report).
     * A row that is in more than one file is counted once, and keeps the copy of the newer push.
     * Stock files list the whole country, so for cars (areas given) each region's file is the only source
     * for that region's own search areas. The merged count of a region's own cars is the count it has alone.
     * sides: [{ region, rows, at, areas }]
     */
    function mergeRows(sides, keyName) {
        var all = sides.map(function (side) {
            var rows = side.rows || [];
            rows.forEach(function (r) { tag(r, side.region); });
            return { rows: rows, at: num(side.at), areas: side.areas, key: KEYS[keyName]() };
        });
        var filled = all.filter(function (s) { return s.rows.length; });
        if (filled.length < 2) return filled.length ? filled[0].rows.slice() : [];
        var owned = filled.every(function (s) { return s.areas; });
        if (owned) {
            // Files can use different column names, so every file is read with its own readers.
            filled.forEach(function (s) { s.owns = filled.map(function (o) { return areaTester(o.areas); }); });
            filled.forEach(function (s, i) { s.has = s.rows.some(s.owns[i]); });
            filled.forEach(function (s, i) {
                s.kept = s.rows.filter(function (r) {
                    if (s.owns[i](r)) return true;
                    return !filled.some(function (o, k) { return k !== i && o.has && s.owns[k](r); });
                });
            });
            filled.forEach(function (s) { s.rows = s.kept; });
        }
        // key -> the file whose copy is kept
        var best = new Map();
        filled.forEach(function (s, i) {
            var seen = new Set();
            s.rows.forEach(function (r) {
                var k = s.key(r);
                if (!k || seen.has(k)) return;
                seen.add(k);
                var mine = owned && s.owns[i](r);
                var hit = best.get(k);
                if (!hit || (mine !== hit.mine ? mine : s.at > filled[hit.i].at)) best.set(k, { i: i, mine: mine });
            });
        });
        return filled.reduce(function (out, s, i) {
            s.rows.forEach(function (r) { var k = s.key(r); if (!k || best.get(k).i === i) out.push(r); });
            return out;
        }, []);
    }

    var SLOT_KEY = {
        backorder: 'order', rtl: 'vin', central: 'vin', reserved: 'orderVin', sales: 'sale',
        cancelled: 'whole', accessories: 'whole', lexusB2c: 'whole', toyotaB2c: 'whole'
    };

    function mergeGec(list) {
        var full = list.filter(function (d) { return d && Array.isArray(d.records) && d.records.length; });
        if (full.length < 2) return full[0] || list.find(Boolean) || null;
        if (full.length > 2) return full.reduce(function (x, y) { return mergeGec([x, y]); });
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
        unionAll(packs.map(function (p) { return Object.keys(p.slots); })).forEach(function (id) {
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
                slot.sheetNames = unionAll(pair.map(function (p) { return p.sheetNames; }));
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
        return packs.reduce(function (a, b) {
            var seen = new Set(a.map(key).filter(Boolean));
            return a.concat((b || []).filter(function (r) { var k = key(r); return !k || !seen.has(k); }));
        }, []);
    }

    /* ---------- daily RTL ---------- */

    /**
     * One RTL file per day for all regions. When a region has no file on a day, its last file is carried forward,
     * so its cars do not look "moved out" just because nobody uploaded that day.
     */
    function mergeActiveMonth(packs, areasOf) {
        var all = packs.map(function (p) { return p || { days: {}, activeByDay: {}, timeline: [] }; });
        var join = function (now, last) {
            var used = now.map(function (e, i) { return e || last[i]; });
            var there = used.filter(Boolean);
            var vehicles = mergeRows(used.map(function (e, i) {
                return {
                    region: String(i),
                    at: now[i] ? num(now[i].at) : -1,
                    rows: e ? (e.vehicles || []).map(function (v) { return Object.assign({}, v); }) : [],
                    areas: areasOf[i]
                };
            }), 'vin');
            return Object.assign({}, now.find(Boolean), {
                id: there.map(function (e) { return e.id; }).join('+'),
                at: Math.max.apply(null, there.map(function (e) { return num(e.at); })),
                count: vehicles.length,
                age0: vehicles.filter(function (v) {
                    var s = text(v.age);
                    if (!s) return true;
                    var n = Number(s.replace(/[, ]/g, ''));
                    return Number.isFinite(n) ? n === 0 : s === '0';
                }).length,
                fileName: union(now.filter(Boolean).map(function (e) { return e.fileName; }), []).join(' + '),
                vehicles: vehicles
            });
        };
        var none = function () { return all.map(function () { return null; }); };
        var carry = function (now, last) { return now.map(function (e, i) { return e || last[i]; }); };
        var days = {}; var activeByDay = {}; var last = none();
        unionAll(all.map(function (p) { return Object.keys(p.days || {}); })).sort().forEach(function (day) {
            var now = all.map(function (p) { return (p.days || {})[day] || null; });
            days[day] = join(now, last);
            activeByDay[day] = days[day].id;
            last = carry(now, last);
        });
        var byDay = all.map(function (p) {
            var map = {};
            (p.timeline || []).forEach(function (t) { (map[t.dateKey] = map[t.dateKey] || []).push(t); });
            return map;
        });
        var timeline = []; last = none();
        unionAll(byDay.map(function (m) { return Object.keys(m); })).sort().forEach(function (day) {
            var lists = byDay.map(function (m) { return m[day] || []; });
            var most = Math.max.apply(null, lists.map(function (l) { return l.length; }));
            for (var i = 0; i < most; i += 1) {
                var now = lists.map(function (l) { return l[i] || null; });
                timeline.push(join(now, last));
                last = carry(now, last);
            }
        });
        return { month: (all.find(function (p) { return p.month; }) || {}).month, days: days, activeByDay: activeByDay, timeline: timeline, merged: true };
    }

    /** Live Reserved Orders boards of several regions. */
    function mergeBoards(boards, regions) {
        var pair = boards.map(function (b) { return b || {}; });
        var list = function (key) {
            return pair.reduce(function (all, b, i) {
                return all.concat((Array.isArray(b[key]) ? b[key] : []).map(function (row) { return Object.assign({}, row, { _region: regions[i] }); }));
            }, []);
        };
        var latest = pair.slice().sort(function (x, y) { return String(y.updatedAt || '').localeCompare(String(x.updatedAt || '')); })[0];
        var report = Object.assign.apply(null, [{}].concat(pair.map(function (b) { return b.report; }).reverse()));
        Object.keys(report).forEach(function (key) {
            var vals = pair.map(function (b) { return (b.report || {})[key]; });
            if (vals.every(function (v) { return typeof v === 'number'; })) report[key] = vals.reduce(function (n, v) { return n + v; }, 0);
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
        PREFIX: PREFIX, READ_ONLY: READ_ONLY, parts: parts, isMix: isMix, idFor: idFor, idForList: idForList, info: info, SLOT_KEY: SLOT_KEY,
        mergeMeta: mergeMeta, mergeTargets: mergeTargets, mergeYtdTargets: mergeYtdTargets, mergeYtdMonths: mergeYtdMonths,
        mergeRows: mergeRows, mergeSlots: mergeSlots, mergeInvoices: mergeInvoices,
        mergeActiveMonth: mergeActiveMonth, mergeBoards: mergeBoards
    };
});
