'use strict';
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AnnouncementCore = api;
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  function getBoe() {
    if (root && root.BoeConditions) return root.BoeConditions;
    try {
      return require('./report-sheet/bo-error-conditions');
    } catch (_) {
      try { return require('./bo-error-conditions'); } catch (e2) {
        try { return require('../report-sheet/bo-error-conditions'); } catch (e3) { return null; }
      }
    }
  }

  const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
  const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const TEMPLATE_CATEGORIES = ['welcome', 'followup', 'delivery', 'payment', 'thanks', 'other'];

  const DEFAULT_TEMPLATES = [
    { id: 'welcome_ar', name: 'ترحيب', category: 'welcome', lang: 'ar', body: 'مرحباً {customerName}، معك {employeeName} من عبداللطيف جميل. بخصوص طلبك {orderNumber} لسيارة {car}. كيف نقدر نخدمك؟', active: true },
    { id: 'welcome_en', name: 'Welcome', category: 'welcome', lang: 'en', body: 'Hello {customerName}, this is {employeeName} from Abdul Latif Jameel regarding your order {orderNumber} for {car}. How can I help?', active: true },
    { id: 'followup_ar', name: 'متابعة', category: 'followup', lang: 'ar', body: 'أهلاً {customerName}، متابعة بخصوص طلب {orderNumber} ({car}). نحتاج تأكيدك لإكمال الإجراءات.', active: true },
    { id: 'arrived_ar', name: 'وصول السيارة', category: 'delivery', lang: 'ar', body: 'عزيزي {customerName}، سيارة {car} لطلبك {orderNumber} جاهزة. تواصل مع {employeeName} للتنسيق.', active: true },
    { id: 'thanks_ar', name: 'شكر', category: 'thanks', lang: 'ar', body: 'شكراً {customerName} على ثقتك. سعداء بخدمتك بخصوص {car} / {orderNumber}. {employeeName}', active: true }
  ];

  function cell(v) {
    if (v == null) return '';
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
      const dd = String(v.getDate()).padStart(2, '0');
      const mm = String(v.getMonth() + 1).padStart(2, '0');
      return `${dd}/${mm}/${v.getFullYear()}`;
    }
    return String(v).replace(/\u00a0/g, ' ').trim();
  }

  function fold(v) {
    return cell(v)
      .replace(/[أإآ]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function arabicIndicToAscii(s) {
    return String(s || '').replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, (d) => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
  }

  function atNoon(y, m, d) {
    if (!y || m < 0 || m > 11 || d < 1 || d > 31) return null;
    const dt = new Date(y, m, d, 12, 0, 0, 0);
    if (dt.getFullYear() !== y || dt.getMonth() !== m || dt.getDate() !== d) return null;
    return dt;
  }

  function parseDate(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date && !Number.isNaN(v.getTime())) {
      return atNoon(v.getFullYear(), v.getMonth(), v.getDate());
    }
    if (typeof v === 'number' && Number.isFinite(v) && v >= 20000 && v <= 80000) {
      const epoch = new Date(Date.UTC(1899, 11, 30));
      const ms = epoch.getTime() + Math.round(v) * 86400000;
      const d = new Date(ms);
      return atNoon(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    let s = arabicIndicToAscii(cell(v));
    if (!s) return null;
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return atNoon(+m[1], +m[2] - 1, +m[3]);
    m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})$/);
    if (m) {
      let y = +m[3];
      if (y < 100) y += y >= 70 ? 1900 : 2000;
      return atNoon(y, +m[2] - 1, +m[1]);
    }
    m = s.match(/^(\d{1,2})\s+([A-Za-z\u0600-\u06FF]+)\s+(\d{4})$/);
    if (m) {
      const mon = m[2];
      let mi = EN_MONTHS.findIndex((x) => x.toLowerCase() === mon.toLowerCase().slice(0, 3));
      if (mi < 0) mi = AR_MONTHS.findIndex((x) => fold(x) === fold(mon) || fold(mon).startsWith(fold(x).slice(0, 3)));
      if (mi >= 0) return atNoon(+m[3], mi, +m[1]);
    }
    return null;
  }

  function formatDate(d, fmt) {
    const dt = d instanceof Date ? d : parseDate(d);
    if (!dt) return '—';
    const dd = String(dt.getDate()).padStart(2, '0');
    const d1 = String(dt.getDate());
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const yyyy = dt.getFullYear();
    const f = fmt || 'dd/mm/yyyy';
    if (f === 'dd.mm.yyyy') return `${dd}.${mm}.${yyyy}`;
    if (f === 'yyyy-mm-dd') return `${yyyy}-${mm}-${dd}`;
    if (f === 'd mmm yyyy') return `${d1} ${EN_MONTHS[dt.getMonth()]} ${yyyy}`;
    if (f === 'ar') return `${d1} ${AR_MONTHS[dt.getMonth()]} ${yyyy}`;
    return `${dd}/${mm}/${yyyy}`;
  }

  function isoDate(d) {
    const dt = d instanceof Date ? d : parseDate(d);
    if (!dt) return '';
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    return `${dt.getFullYear()}-${mm}-${dd}`;
  }

  function addDays(d, n) {
    const dt = d instanceof Date ? new Date(d.getTime()) : parseDate(d);
    if (!dt) return null;
    dt.setDate(dt.getDate() + (Number(n) || 0));
    return atNoon(dt.getFullYear(), dt.getMonth(), dt.getDate());
  }

  function detectDates(text) {
    const s = String(text || '');
    const out = [];
    const re = /(\d{4}-\d{1,2}-\d{1,2})|(\d{1,2}[./-]\d{1,2}[./-]\d{2,4})|(\d{1,2}\s+[A-Za-z\u0600-\u06FF]+\s+\d{4})/g;
    let m;
    while ((m = re.exec(s))) {
      const raw = m[0];
      // Ignore long digit runs (order numbers) that have no date separators/spaces.
      const digits = raw.replace(/\D/g, '');
      if (digits.length >= 7 && !/[./-]/.test(raw) && !/\s/.test(raw)) continue;
      const dt = parseDate(raw);
      if (!dt) continue;
      out.push({ raw, index: m.index, iso: isoDate(dt) });
    }
    return out;
  }

  function dateTokens(text) {
    const found = [];
    const re = /\{date(\d+)\}/gi;
    let m;
    while ((m = re.exec(String(text || '')))) {
      const tok = `date${m[1]}`;
      if (!found.includes(tok)) found.push(tok);
    }
    return found;
  }

  function nextDateToken(text, specs) {
    const used = new Set(dateTokens(text).concat(Object.keys(specs || {})));
    let i = 1;
    while (used.has(`date${i}`)) i += 1;
    return `date${i}`;
  }

  function dateSpecValid(spec) {
    if (!spec || typeof spec !== 'object') return false;
    const src = cell(spec.source);
    if (src === 'fixed') return !!parseDate(spec.fixed);
    if (src === 'column') return !!cell(spec.column);
    if (src === 'relative') {
      const days = Number(spec.days);
      if (!Number.isFinite(days) || days < -365 || days > 365) return false;
      const base = cell(spec.base) || 'sent';
      if (base === 'sent') return true;
      if (base === 'column') return !!cell(spec.column);
    }
    return false;
  }

  function describeDate(spec) {
    if (!dateSpecValid(spec)) return 'Invalid date';
    if (spec.source === 'fixed') return `Fixed ${formatDate(parseDate(spec.fixed))}`;
    if (spec.source === 'column') return `BO column “${cell(spec.column)}”`;
    const days = Number(spec.days) || 0;
    const sign = days >= 0 ? `+ ${days}` : `− ${Math.abs(days)}`;
    if (spec.base === 'column') return `BO “${cell(spec.column)}” ${sign} days`;
    return `Sending date ${sign} days`;
  }

  function resolveDate(spec, ctx) {
    ctx = ctx || {};
    if (!dateSpecValid(spec)) return null;
    if (spec.source === 'fixed') return parseDate(spec.fixed);
    const row = ctx.row || {};
    if (spec.source === 'column') return parseDate(rowValue(row, spec.column));
    const days = Number(spec.days) || 0;
    if (spec.base === 'column') {
      const base = parseDate(rowValue(row, spec.column));
      return base ? addDays(base, days) : null;
    }
    const sent = ctx.sentAt ? (ctx.sentAt instanceof Date ? ctx.sentAt : parseDate(ctx.sentAt) || new Date(ctx.sentAt)) : new Date();
    const base = sent instanceof Date && !Number.isNaN(sent.getTime()) ? sent : new Date();
    return addDays(base, days);
  }

  const HEADER_INCLUDE_SKIP = /bank|ship|model|product|salesman|employee|file|user|بنك/;

  function findHeader(headers, aliases) {
    const list = headers || [];
    const wanted = (aliases || []).map(fold).filter(Boolean);
    const exact = list.find((h) => wanted.includes(fold(h)));
    if (exact) return exact;
    return list.find((h) => {
      const fh = fold(h);
      if (!fh || HEADER_INCLUDE_SKIP.test(fh)) return false;
      return wanted.some((w) => w && w.length >= 5 && fh.includes(w));
    }) || '';
  }

  function fieldsOf(headers) {
    const h = headers || [];
    return {
      salesman: findHeader(h, ['Salesman Name', 'Salesman', 'Employee Name', 'Employee', 'Sales Consultant', 'اسم البائع']) || '',
      customer: findHeader(h, ['Customer Name', 'Sold To Party Name', 'Sold to Party Name', 'اسم العميل']) || '',
      bank: findHeader(h, ['Bank Name', 'Bank', 'Financing Bank', 'اسم البنك', 'البنك']) || '',
      payment: findHeader(h, ['Payment Type', 'Payment Method', 'Payment', 'Financing Type', 'طريقة الدفع']) || '',
      phone: findHeader(h, ['Ship To Party Mobile1', 'Mobile Number', 'Mobile', 'Phone Number', 'Phone', 'Telephone', 'WhatsApp', 'رقم الجوال', 'الجوال']) || '',
      order: findHeader(h, ['Back Order Number', 'BO Number', 'Order Number', 'Order No', 'Order NO.']) || (h[5] || ''),
      product: findHeader(h, ['Product', 'Car', 'Vehicle']) || (h[1] || ''),
      vin: findHeader(h, ['VIN', 'Chassis']) || '',
      orderDate: findHeader(h, ['Order Date', 'BO Date', 'Created On', 'تاريخ الطلب']) || ''
    };
  }

  function rowValue(row, header) {
    if (!row || !header) return '';
    if (Object.prototype.hasOwnProperty.call(row, header)) return row[header];
    const want = fold(header);
    const key = Object.keys(row).find((k) => fold(k) === want);
    return key != null ? row[key] : '';
  }

  function dateHeaders(table) {
    const headers = (table && table.headers) || [];
    const rows = (table && table.rows) || [];
    return headers.filter((h) => {
      if (/date|تاريخ/i.test(cell(h))) return true;
      if (!rows.length) return false;
      let ok = 0;
      const sample = Math.min(rows.length, 40);
      for (let i = 0; i < sample; i += 1) if (parseDate(rowValue(rows[i], h))) ok += 1;
      return ok / sample >= 0.6;
    });
  }

  function orderKey(row, fields) {
    const f = fields || fieldsOf(Object.keys(row || {}));
    const order = cell(rowValue(row, f.order)).replace(/\s+/g, '');
    const vin = cell(rowValue(row, f.vin)).replace(/\s+/g, '');
    return `${order}|${vin}`;
  }

  function sameEmployee(a, b) {
    const fa = fold(a);
    const fb = fold(b);
    if (!fa || !fb) return false;
    if (fa === fb) return true;
    const shorter = fa.length <= fb.length ? fa : fb;
    const longer = fa.length <= fb.length ? fb : fa;
    const words = shorter.split(' ').filter(Boolean);
    if (words.length < 2) return false;
    return longer === shorter || longer.startsWith(shorter + ' ') || longer.includes(' ' + shorter + ' ') || longer.endsWith(' ' + shorter);
  }

  function render(text, ctx) {
    ctx = ctx || {};
    const row = ctx.row || {};
    const fields = ctx.fields || fieldsOf(Object.keys(row));
    const extra = ctx.extra || {};
    const dates = ctx.dates || {};
    const fmt = ctx.dateFormat || 'dd/mm/yyyy';
    const sentAt = ctx.sentAt || new Date();
    const map = {
      customerName: cell(extra.customerName != null ? extra.customerName : rowValue(row, fields.customer)),
      employeeName: cell(ctx.employeeName || extra.employeeName || rowValue(row, fields.salesman)),
      car: cell(extra.car != null ? extra.car : rowValue(row, fields.product)),
      orderNumber: cell(extra.orderNumber != null ? extra.orderNumber : rowValue(row, fields.order)),
      vin: cell(extra.vin != null ? extra.vin : rowValue(row, fields.vin)),
      today: formatDate(new Date(), fmt)
    };
    Object.keys(extra).forEach((k) => {
      if (map[k] == null) map[k] = cell(extra[k]);
    });
    return String(text || '').replace(/\{([^}]+)\}/g, (full, rawTok) => {
      const tok = String(rawTok || '').trim();
      if (Object.prototype.hasOwnProperty.call(map, tok)) return map[tok] || '';
      const dm = tok.match(/^date(\d+)$/i);
      if (dm) {
        const spec = dates[`date${dm[1]}`] || dates[tok];
        const resolved = resolveDate(spec, { row, sentAt });
        return resolved ? formatDate(resolved, fmt) : '—';
      }
      const cm = tok.match(/^col:(.+)$/i);
      if (cm) {
        const header = cm[1].trim();
        const raw = Object.prototype.hasOwnProperty.call(extra, header) ? extra[header] : rowValue(row, header);
        const dateCols = ctx.dateHeaders || [];
        const looksDate = dateCols.some((h) => fold(h) === fold(header)) || /date|تاريخ/i.test(header);
        const parsed = parseDate(raw);
        if (parsed && (looksDate || parsed)) return formatDate(parsed, fmt);
        return cell(raw);
      }
      return full;
    });
  }

  function normalizePhone(raw) {
    let d = arabicIndicToAscii(cell(raw)).replace(/\D/g, '');
    if (!d) return '';
    if (d.startsWith('00')) d = d.slice(2);
    if (d.startsWith('05') && d.length === 10) d = '966' + d.slice(1);
    else if (d.startsWith('5') && d.length === 9) d = '966' + d;
    if (d.length < 9 || d.length > 15) return '';
    return d;
  }

  function maskPhone(raw) {
    const d = normalizePhone(raw);
    if (!d) return '';
    return `•••• ${d.slice(-3)}`;
  }

  function waLink(phone, text) {
    const d = normalizePhone(phone);
    const q = encodeURIComponent(String(text || ''));
    return d ? `https://wa.me/${d}?text=${q}` : `https://wa.me/?text=${q}`;
  }

  function matchedRows(ann, table) {
    const Boe = getBoe();
    const rows = (table && table.rows) || [];
    if (!Boe || typeof Boe.rowMatches !== 'function') return [];
    const rule = (ann && ann.condition) || {};
    return rows.filter((row) => {
      try { return !!(Boe.rowMatches(row, rule) && Boe.rowMatches(row, rule).pass); } catch (_) {
        try {
          const r = Boe.rowMatches(row, { products: rule.products, conditions: rule.conditions, matchMode: rule.matchMode });
          return !!(r && r.pass);
        } catch (e2) { return false; }
      }
    });
  }

  // BoeConditions.rowMatches may return boolean or {pass}
  function rowPass(Boe, row, rule) {
    const r = Boe.rowMatches(row, rule);
    if (r && typeof r === 'object') return !!r.pass;
    return !!r;
  }

  function matchedRowsFixed(ann, table) {
    const Boe = getBoe();
    const rows = (table && table.rows) || [];
    if (!Boe || typeof Boe.rowMatches !== 'function') return rows.slice();
    const rule = (ann && ann.condition) || {};
    return rows.filter((row) => {
      try { return rowPass(Boe, row, rule); } catch (_) { return false; }
    });
  }

  function logStatus(entry) {
    if (!entry || typeof entry !== 'object') return 'new';
    const st = cell(entry.status);
    if (st === 'opened' || st === 'sent' || st === 'new') return st;
    if (entry.at || entry.sentAt) return 'sent';
    if (entry.openedAt) return 'opened';
    return 'new';
  }

  function datesFromSending(ann) {
    const dates = (ann && ann.dates) || {};
    return Object.keys(dates).some((k) => {
      const spec = dates[k];
      return spec && cell(spec.source) === 'relative' && (cell(spec.base) || 'sent') === 'sent';
    });
  }

  function sendingDayOffset(ann) {
    const dates = (ann && ann.dates) || {};
    const keys = Object.keys(dates);
    for (let i = 0; i < keys.length; i += 1) {
      const spec = dates[keys[i]];
      if (spec && cell(spec.source) === 'relative' && (cell(spec.base) || 'sent') === 'sent') {
        return Number(spec.days) || 0;
      }
    }
    return null;
  }

  function storedSentText(entry) {
    return cell((entry && (entry.text || entry.message)) || '');
  }

  function salesmanMatchesNames(salesman, names) {
    return (Array.isArray(names) ? names : [names]).some((name) => sameEmployee(salesman, name));
  }

  function findMatchedOrder(ann, table, key) {
    const fields = fieldsOf((table && table.headers) || []);
    const row = matchedRowsFixed(ann, table).find((r) => orderKey(r, fields) === key);
    return row ? { row, fields } : null;
  }

  function employeeTasks(store, table, employeeName, now) {
    const names = Array.isArray(employeeName) ? employeeName : [employeeName];
    const anns = ((store && store.announcements) || []).filter((a) => a && a.active !== false);
    const headers = (table && table.headers) || [];
    const fields = fieldsOf(headers);
    const log = (store && store.log) || {};
    const at = now || new Date();
    const seen = new Set();
    const out = [];
    anns.forEach((ann) => {
      matchedRowsFixed(ann, table).forEach((row) => {
        const salesman = rowValue(row, fields.salesman);
        if (!salesmanMatchesNames(salesman, names)) return;
        const key = orderKey(row, fields);
        const logKey = `${ann.id}::${key}`;
        if (seen.has(logKey)) return;
        seen.add(logKey);
        const entry = log[logKey];
        const status = logStatus(entry);
        const sentLocked = status === 'sent';
        const locked = storedSentText(entry);
        const renderAt = sentLocked && (entry.at || entry.sentAt)
          ? new Date(entry.at || entry.sentAt)
          : at;
        const phone = normalizePhone(rowValue(row, fields.phone));
        const fmt = ann.dateFormat || 'dd.mm.yyyy';
        const dHeaders = dateHeaders(table);
        const message = sentLocked && locked
          ? locked
          : render(ann.message, {
            row,
            fields,
            employeeName: cell(salesman),
            sentAt: renderAt,
            dates: ann.dates || {},
            dateFormat: fmt,
            dateHeaders: dHeaders
          });
        const orderDateRaw = rowValue(row, fields.orderDate);
        const orderDateParsed = parseDate(orderDateRaw);
        out.push({
          annId: ann.id,
          title: ann.title || '',
          key,
          orderNumber: cell(rowValue(row, fields.order)),
          car: cell(rowValue(row, fields.product)),
          customer: cell(rowValue(row, fields.customer)),
          bank: cell(rowValue(row, fields.bank)),
          payment: cell(rowValue(row, fields.payment)),
          orderDate: orderDateParsed ? formatDate(orderDateParsed, 'dd.mm.yyyy') : cell(orderDateRaw),
          vin: cell(rowValue(row, fields.vin)),
          phone,
          phoneMasked: maskPhone(phone),
          phoneColumn: fields.phone || '',
          hasPhone: !!phone,
          message,
          status,
          openedAt: entry && entry.openedAt ? entry.openedAt : null,
          sentAt: sentLocked ? (entry.at || entry.sentAt || null) : null,
          sentBy: entry && entry.by ? entry.by : '',
          datesFromSending: datesFromSending(ann),
          sendingDays: sendingDayOffset(ann),
          sentCount: entry && entry.count ? entry.count : 0
        });
      });
    });
    return out;
  }

  function employeeOrders(table, employeeName, limit) {
    const headers = (table && table.headers) || [];
    const fields = fieldsOf(headers);
    const rows = (table && table.rows) || [];
    const max = limit == null ? 400 : limit;
    const out = [];
    for (let i = 0; i < rows.length && out.length < max; i += 1) {
      const row = rows[i];
      if (!sameEmployee(rowValue(row, fields.salesman), employeeName)) continue;
      out.push({
        key: orderKey(row, fields),
        orderNumber: cell(rowValue(row, fields.order)),
        car: cell(rowValue(row, fields.product)),
        customer: cell(rowValue(row, fields.customer)),
        phone: normalizePhone(rowValue(row, fields.phone)),
        vin: cell(rowValue(row, fields.vin)),
        row
      });
    }
    return out;
  }

  function tracking(store, table) {
    const anns = (store && store.announcements) || [];
    const headers = (table && table.headers) || [];
    const fields = fieldsOf(headers);
    const log = (store && store.log) || {};
    return anns.map((ann) => {
      const rows = matchedRowsFixed(ann, table);
      const byEmp = new Map();
      let noPhone = 0;
      rows.forEach((row) => {
        const name = cell(rowValue(row, fields.salesman)) || '—';
        const key = orderKey(row, fields);
        const entry = log[`${ann.id}::${key}`];
        const status = logStatus(entry);
        const phone = normalizePhone(rowValue(row, fields.phone));
        if (!phone) noPhone += 1;
        if (!byEmp.has(name)) byEmp.set(name, { name, total: 0, sent: 0, opened: 0, lastAt: '', orders: [] });
        const emp = byEmp.get(name);
        emp.total += 1;
        const sentAt = status === 'sent' ? (entry.at || entry.sentAt || null) : null;
        if (status === 'sent') {
          emp.sent += 1;
          if (sentAt && (!emp.lastAt || String(sentAt) > String(emp.lastAt))) emp.lastAt = sentAt;
        } else if (status === 'opened') {
          emp.opened += 1;
        }
        emp.orders.push({
          key,
          orderNumber: cell(rowValue(row, fields.order)),
          car: cell(rowValue(row, fields.product)),
          customer: cell(rowValue(row, fields.customer)),
          phoneMasked: maskPhone(phone),
          hasPhone: !!phone,
          status,
          openedAt: entry && entry.openedAt ? entry.openedAt : null,
          sentAt,
          sentBy: entry && entry.by ? entry.by : '',
          text: status === 'sent' ? storedSentText(entry) : ''
        });
      });
      const employees = Array.from(byEmp.values()).sort((a, b) => a.name.localeCompare(b.name));
      const total = rows.length;
      const sent = employees.reduce((n, e) => n + e.sent, 0);
      const opened = employees.reduce((n, e) => n + e.opened, 0);
      return {
        id: ann.id,
        title: ann.title || '',
        active: ann.active !== false,
        ruleId: ann.ruleId || '',
        products: (ann.condition && ann.condition.products) || [],
        datesFromSending: datesFromSending(ann),
        total,
        sent,
        opened,
        notSent: Math.max(0, total - sent),
        noPhone,
        employees
      };
    });
  }

  function cleanAnnouncement(raw) {
    const Boe = getBoe();
    const r = raw || {};
    const message = cell(r.message).slice(0, 2000);
    const tokens = dateTokens(message);
    const datesIn = r.dates && typeof r.dates === 'object' ? r.dates : {};
    const dates = {};
    tokens.forEach((t) => {
      const spec = datesIn[t];
      if (dateSpecValid(spec)) {
        dates[t] = {
          source: cell(spec.source),
          fixed: cell(spec.fixed),
          column: cell(spec.column),
          base: cell(spec.base) || 'sent',
          days: Number(spec.days) || 0
        };
      }
    });
    let condition = r.condition && typeof r.condition === 'object' ? r.condition : { products: [], conditions: [], matchMode: 'all' };
    if (Boe && typeof Boe.sanitizeRules === 'function') {
      const cleaned = Boe.sanitizeRules([{
        id: r.ruleId || 'tmp',
        name: r.title || 'ann',
        products: condition.products,
        conditions: condition.conditions,
        matchMode: condition.matchMode
      }]);
      const one = cleaned && cleaned[0];
      if (one) condition = { products: one.products || [], conditions: one.conditions || [], matchMode: one.matchMode || 'all' };
    } else {
      condition = {
        products: Array.isArray(condition.products) ? condition.products.map(cell).filter(Boolean) : [],
        conditions: Array.isArray(condition.conditions) ? condition.conditions : [],
        matchMode: condition.matchMode === 'any' ? 'any' : 'all'
      };
    }
    const now = new Date().toISOString();
    let status = cell(r.status);
    if (status !== 'draft' && status !== 'paused' && status !== 'live') {
      status = r.active === false ? 'paused' : 'live';
    }
    const active = status === 'live';
    return {
      id: cell(r.id) || `a${Date.now().toString(36)}`,
      ruleId: cell(r.ruleId),
      title: cell(r.title).slice(0, 120),
      message,
      dates,
      dateFormat: cell(r.dateFormat) || 'dd/mm/yyyy',
      condition,
      status,
      active,
      createdAt: cell(r.createdAt) || now,
      updatedAt: now
    };
  }

  function cleanTemplate(raw) {
    const r = raw || {};
    const lang = ['ar', 'en', 'both'].includes(r.lang) ? r.lang : 'ar';
    const category = TEMPLATE_CATEGORIES.includes(r.category) ? r.category : 'other';
    return {
      id: cell(r.id) || `t${Date.now().toString(36)}`,
      name: cell(r.name).slice(0, 60),
      category,
      lang,
      body: cell(r.body).slice(0, 1500),
      active: r.active !== false
    };
  }

  return {
    cell, fold, parseDate, formatDate, isoDate, addDays,
    detectDates, dateTokens, nextDateToken,
    resolveDate, dateSpecValid, describeDate,
    fieldsOf, rowValue, dateHeaders, orderKey, sameEmployee,
    render, normalizePhone, maskPhone, waLink,
    matchedRows: matchedRowsFixed,
    logStatus, datesFromSending, sendingDayOffset, storedSentText,
    salesmanMatchesNames, findMatchedOrder,
    employeeTasks, employeeOrders, tracking,
    DEFAULT_TEMPLATES, TEMPLATE_CATEGORIES,
    cleanAnnouncement, cleanTemplate
  };
});
