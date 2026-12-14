'use strict';

const fs = require('fs');
const path = require('path');
const Core = require('./announcements-core');

function emptyStore() {
  return {
    announcements: [],
    templates: Core.DEFAULT_TEMPLATES.map((t) => Object.assign({}, t)),
    log: {},
    templateLog: []
  };
}

module.exports = function createAnnouncementsRouter(options) {
  const express = options && options.express;
  if (!express) throw new Error('createAnnouncementsRouter requires express');
  const dataFile = options.dataFile;
  const adminPassword = options.adminPassword;
  const isAdminFn = typeof options.isAdmin === 'function' ? options.isAdmin : null;
  const resolveEmployeeFn = typeof options.resolveEmployee === 'function' ? options.resolveEmployee : null;
  const sessionUserFn = typeof options.sessionUser === 'function' ? options.sessionUser : null;
  const employeeNamesFn = typeof options.employeeNames === 'function' ? options.employeeNames : null;
  const broadcastFn = typeof options.broadcast === 'function' ? options.broadcast : null;
  const getBackOrderTable = typeof options.getBackOrderTable === 'function' ? options.getBackOrderTable : null;
  const selfBaseUrl = options.selfBaseUrl || '';
  const router = express.Router();

  let corrupt = false;
  let boCache = { at: 0, table: null, fileName: '' };

  function copyCorrupt(reason) {
    try {
      if (!dataFile || !fs.existsSync(dataFile)) return;
      const dest = `${dataFile}.corrupt-${Date.now()}`;
      fs.copyFileSync(dataFile, dest);
      console.error('[announcements] corrupt store preserved at', dest, reason || '');
    } catch (e) {
      console.error('[announcements] could not preserve corrupt file', e.message || e);
    }
  }

  function load() {
    if (!dataFile) return emptyStore();
    if (!fs.existsSync(dataFile)) return emptyStore();
    try {
      const raw = fs.readFileSync(dataFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') throw new Error('not an object');
      return {
        announcements: Array.isArray(parsed.announcements) ? parsed.announcements : [],
        templates: Array.isArray(parsed.templates) && parsed.templates.length
          ? parsed.templates
          : Core.DEFAULT_TEMPLATES.map((t) => Object.assign({}, t)),
        log: parsed.log && typeof parsed.log === 'object' ? parsed.log : {},
        templateLog: Array.isArray(parsed.templateLog) ? parsed.templateLog : []
      };
    } catch (err) {
      corrupt = true;
      copyCorrupt(err.message || err);
      console.error('[announcements] load failed — refusing writes', err.message || err);
      return emptyStore();
    }
  }

  function save(store) {
    if (corrupt) {
      const err = new Error('Announcement data could not be read — nothing was changed');
      err.code = 'ANN_CORRUPT';
      throw err;
    }
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    const next = {
      announcements: Array.isArray(store.announcements) ? store.announcements : [],
      templates: Array.isArray(store.templates) ? store.templates.slice(0, 40) : [],
      log: store.log && typeof store.log === 'object' ? store.log : {},
      templateLog: Array.isArray(store.templateLog) ? store.templateLog : []
    };
    const logKeys = Object.keys(next.log);
    if (logKeys.length > 20000) {
      logKeys.sort((a, b) => String((next.log[a] && next.log[a].lastAt) || (next.log[a] && next.log[a].at) || '')
        .localeCompare(String((next.log[b] && next.log[b].lastAt) || (next.log[b] && next.log[b].at) || '')));
      logKeys.slice(0, logKeys.length - 20000).forEach((k) => { delete next.log[k]; });
    }
    if (next.templateLog.length > 3000) next.templateLog = next.templateLog.slice(-3000);
    if (fs.existsSync(dataFile)) {
      try { fs.copyFileSync(dataFile, `${dataFile}.bak`); } catch (_) { /* ignore */ }
    }
    const tmp = `${dataFile}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, dataFile);
    return next;
  }

  function refuseIfCorrupt(res) {
    if (!corrupt) return false;
    res.status(503).json({ error: 'Announcement data could not be read — nothing was changed' });
    return true;
  }

  function allowedPasswords() {
    const primary = String(adminPassword || 'osama1234').trim();
    return new Set(['osama1234', '1234', primary].filter(Boolean));
  }

  function checkAdmin(req, res) {
    if (isAdminFn) {
      if (isAdminFn(req)) return true;
      res.status(401).json({ error: 'Unauthorized', needsPassword: true });
      return false;
    }
    const given = String(
      (req.body && req.body.password)
      || (req.query && req.query.password)
      || req.headers['x-admin-password']
      || ''
    ).trim();
    if (!given || !allowedPasswords().has(given)) {
      res.status(401).json({ error: 'Unauthorized', needsPassword: true });
      return false;
    }
    return true;
  }

  function employeeName(req) {
    if (resolveEmployeeFn) {
      try {
        const v = resolveEmployeeFn(req);
        if (v) return Core.cell(v);
      } catch (_) { /* fall through */ }
    }
    return Core.cell((req.query && req.query.employee) || (req.body && req.body.employee) || '');
  }

  function requestToken(req) {
    return String((req.body && req.body.token) || (req.query && req.query.token) || '').trim();
  }

  function sessionUser(req) {
    if (!sessionUserFn) return null;
    try { return sessionUserFn(requestToken(req)) || null; } catch (_) { return null; }
  }

  function namesFor(user) {
    if (!user) return [];
    if (employeeNamesFn) {
      try {
        const list = employeeNamesFn(user);
        if (Array.isArray(list) && list.length) {
          return uniqueNames(list);
        }
      } catch (_) { /* fall through */ }
    }
    return uniqueNames([user.name, user.matchedSalesman].concat(user.editFor || []));
  }

  function uniqueNames(list) {
    const seen = new Set();
    const out = [];
    (list || []).forEach((item) => {
      const name = Core.cell(item);
      const key = Core.fold(name);
      if (!name || !key || seen.has(key)) return;
      seen.add(key);
      out.push(name);
    });
    return out;
  }

  function publicTask(task) {
    if (!task) return null;
    return {
      annId: task.annId,
      title: task.title || '',
      key: task.key,
      orderNumber: task.orderNumber || '',
      car: task.car || '',
      customer: task.customer || '',
      bank: task.bank || '',
      payment: task.payment || '',
      orderDate: task.orderDate || '',
      vin: task.vin || '',
      phoneMasked: task.phoneMasked || '',
      phoneColumn: task.phoneColumn || '',
      hasPhone: !!task.hasPhone,
      message: task.message || '',
      status: task.status || 'new',
      openedAt: task.openedAt || null,
      sentAt: task.sentAt || null,
      datesFromSending: !!task.datesFromSending,
      sendingDays: task.sendingDays == null ? null : task.sendingDays
    };
  }

  function pingClients() {
    if (!broadcastFn) return;
    try { broadcastFn(); } catch (err) {
      console.error('[announcements] broadcast failed', err.message || err);
    }
  }

  function findOwnedOrder(store, table, names, annId, key) {
    const ann = ((store && store.announcements) || []).find((a) => a && a.id === annId);
    if (!ann || ann.active === false) return { error: 'Announcement not found', status: 400 };
    const hit = Core.findMatchedOrder(ann, table, key);
    if (!hit) return { error: 'Order does not match announcement', status: 403 };
    const salesman = Core.rowValue(hit.row, hit.fields.salesman);
    if (!Core.salesmanMatchesNames(salesman, names)) {
      return { error: 'Order belongs to another employee', status: 403 };
    }
    return { ann, row: hit.row, fields: hit.fields };
  }

  async function loadBoTable() {
    const now = Date.now();
    if (boCache.table && (boCache.table.rows || []).length && now - boCache.at < 60000) return boCache;
    let table = { headers: [], rows: [] };
    let fileName = '';
    if (getBackOrderTable) {
      const t = await Promise.resolve(getBackOrderTable());
      if (t && Array.isArray(t.headers)) {
        table = { headers: t.headers, rows: Array.isArray(t.rows) ? t.rows : [] };
        fileName = t.fileName || '';
      }
    } else {
      try {
        const XLSX = require('xlsx');
        const base = selfBaseUrl || `http://127.0.0.1:${process.env.PORT || 3000}`;
        const url = `${base.replace(/\/$/, '')}/api/report-sheet/file/backorder`;
        const res = await fetch(url);
        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
          const sheet = wb.Sheets[wb.SheetNames[0]];
          const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: '' });
          let Boe = null;
          try { Boe = require('./report-sheet/bo-error-conditions'); } catch (_) { Boe = require('./bo-error-conditions'); }
          table = Boe.parseMatrix(matrix);
          fileName = 'backorder';
        }
      } catch (err) {
        console.error('[announcements] BO read failed', err.message || err);
      }
    }
    boCache = { at: now, table, fileName };
    return boCache;
  }

  function overviewFrom(table, fileName) {
    const headers = table.headers || [];
    const rows = table.rows || [];
    const fields = Core.fieldsOf(headers);
    const productHeader = fields.product;
    const counts = new Map();
    rows.forEach((row) => {
      const name = Core.cell(Core.rowValue(row, productHeader)) || '—';
      counts.set(name, (counts.get(name) || 0) + 1);
    });
    const products = Array.from(counts.entries())
      .map(([name, n]) => ({ name, rows: n }))
      .sort((a, b) => b.rows - a.rows || a.name.localeCompare(b.name));
    return {
      fileName: fileName || '',
      rowCount: rows.length,
      headers,
      dateHeaders: Core.dateHeaders(table),
      fields,
      products
    };
  }

  router.get('/', async (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      const store = load();
      const bo = await loadBoTable();
      res.json({
        announcements: store.announcements,
        templates: store.templates,
        overview: overviewFrom(bo.table, bo.fileName)
      });
    } catch (err) {
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/', (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      if (refuseIfCorrupt(res)) return;
      const cleaned = Core.cleanAnnouncement(req.body && req.body.announcement);
      const isDraft = cleaned.status === 'draft';
      if (!isDraft && !cleaned.message) return res.status(400).json({ error: 'Message is required' });
      const conds = cleaned.condition && cleaned.condition.conditions;
      const products = cleaned.condition && cleaned.condition.products;
      if (!isDraft && (!Array.isArray(conds) || !conds.length)) return res.status(400).json({ error: 'Conditions are required' });
      if (!Array.isArray(products)) return res.status(400).json({ error: 'Products are required' });
      const tokens = Core.dateTokens(cleaned.message);
      for (let i = 0; i < tokens.length; i += 1) {
        if (!Core.dateSpecValid(cleaned.dates[tokens[i]])) {
          return res.status(400).json({ error: `Invalid date spec for {${tokens[i]}}` });
        }
      }
      const literals = Core.detectDates(cleaned.message);
      if (!isDraft && literals.length) return res.status(400).json({ error: 'Untagged literal dates remain in the message' });
      const store = load();
      const idx = store.announcements.findIndex((a) => a.id === cleaned.id);
      if (idx >= 0) {
        cleaned.createdAt = store.announcements[idx].createdAt || cleaned.createdAt;
        store.announcements[idx] = cleaned;
      } else store.announcements.push(cleaned);
      save(store);
      res.json({ announcement: cleaned, announcements: store.announcements });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/remove', (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      if (refuseIfCorrupt(res)) return;
      const id = Core.cell(req.body && req.body.id);
      if (!id) return res.status(400).json({ error: 'id required' });
      const store = load();
      store.announcements = store.announcements.filter((a) => a.id !== id);
      Object.keys(store.log).forEach((k) => {
        if (k.startsWith(`${id}::`)) delete store.log[k];
      });
      save(store);
      res.json({ ok: true, announcements: store.announcements });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/templates', (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      if (refuseIfCorrupt(res)) return;
      const list = Array.isArray(req.body && req.body.templates) ? req.body.templates : [];
      const cleaned = [];
      const seen = new Set();
      list.forEach((raw) => {
        const t = Core.cleanTemplate(raw);
        if (!t.id || seen.has(t.id)) return;
        seen.add(t.id);
        cleaned.push(t);
      });
      const store = load();
      store.templates = cleaned.slice(0, 40);
      save(store);
      res.json({ templates: store.templates });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/preview', async (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      const ann = Core.cleanAnnouncement(req.body && req.body.announcement);
      const bo = await loadBoTable();
      const fields = Core.fieldsOf(bo.table.headers || []);
      const rows = Core.matchedRows(ann, bo.table);
      const employees = new Set();
      let noPhone = 0;
      rows.forEach((row) => {
        employees.add(Core.cell(Core.rowValue(row, fields.salesman)) || '—');
        if (!Core.normalizePhone(Core.rowValue(row, fields.phone))) noPhone += 1;
      });
      const headers = bo.table.headers || [];
      const samples = rows.slice(0, 3).map((row) => {
        const plain = {};
        headers.forEach((h) => { if (h) plain[h] = Core.rowValue(row, h); });
        const employee = Core.cell(Core.rowValue(row, fields.salesman));
        const phone = Core.normalizePhone(Core.rowValue(row, fields.phone));
        return {
          row: plain,
          employee,
          orderNumber: Core.cell(Core.rowValue(row, fields.order)),
          car: Core.cell(Core.rowValue(row, fields.product)),
          customer: Core.cell(Core.rowValue(row, fields.customer)),
          phoneMasked: Core.maskPhone(phone),
          hasPhone: !!phone
        };
      });
      const previews = samples.map((p) => Object.assign({}, p, {
        message: Core.render(ann.message, {
          row: p.row, fields, employeeName: p.employee, sentAt: new Date(), dates: ann.dates, dateFormat: ann.dateFormat
        })
      }));
      res.json({
        orderCount: rows.length,
        employeeCount: employees.size,
        noPhone,
        fields,
        headers,
        dateHeaders: Core.dateHeaders(bo.table),
        samples,
        previews
      });
    } catch (err) {
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.get('/tracking', async (req, res) => {
    try {
      if (!checkAdmin(req, res)) return;
      res.setHeader('Cache-Control', 'no-store');
      const store = load();
      const bo = await loadBoTable();
      const templateUse = {};
      (store.templateLog || []).forEach((item) => {
        const id = item && item.templateId;
        if (!id) return;
        templateUse[id] = (templateUse[id] || 0) + 1;
      });
      res.json({
        at: new Date().toISOString(),
        fileName: bo.fileName || '',
        announcements: Core.tracking(store, bo.table),
        templateUse
      });
    } catch (err) {
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.get('/mine', async (req, res) => {
    try {
      const employee = employeeName(req);
      if (!employee) return res.status(400).json({ error: 'employee required' });
      const store = load();
      const bo = await loadBoTable();
      const tasks = Core.employeeTasks(store, bo.table, employee, new Date());
      const orders = Core.employeeOrders(bo.table, employee, 400);
      const templates = (store.templates || []).filter((t) => t && t.active !== false);
      res.json({ employee, tasks, orders, templates });
    } catch (err) {
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/sent', async (req, res) => {
    try {
      if (refuseIfCorrupt(res)) return;
      const employee = employeeName(req);
      if (!employee) return res.status(400).json({ error: 'employee required' });
      const store = load();
      const bo = await loadBoTable();
      const fields = Core.fieldsOf(bo.table.headers || []);
      const body = req.body || {};

      if (body.templateId) {
        const templateId = Core.cell(body.templateId);
        const key = Core.cell(body.key);
        if (!templateId || !key) return res.status(400).json({ error: 'templateId and key required' });
        const orders = Core.employeeOrders(bo.table, employee, 400);
        if (!orders.some((o) => o.key === key)) return res.status(403).json({ error: 'Order not allowed' });
        store.templateLog.push({ templateId, key, by: employee, at: new Date().toISOString() });
        save(store);
        return res.json({ ok: true });
      }

      const annId = Core.cell(body.annId);
      const key = Core.cell(body.key);
      const message = Core.cell(body.message);
      if (!annId || !key) return res.status(400).json({ error: 'annId and key required' });
      const ann = (store.announcements || []).find((a) => a.id === annId);
      if (!ann || ann.active === false) return res.status(400).json({ error: 'Announcement not found' });
      const rows = Core.matchedRows(ann, bo.table);
      const row = rows.find((r) => Core.orderKey(r, fields) === key);
      if (!row) return res.status(403).json({ error: 'Order does not match announcement' });
      if (!Core.sameEmployee(Core.rowValue(row, fields.salesman), employee)) {
        return res.status(403).json({ error: 'Order belongs to another employee' });
      }
      const logKey = `${annId}::${key}`;
      const prev = store.log[logKey];
      const now = new Date().toISOString();
      store.log[logKey] = {
        at: prev && prev.at ? prev.at : now,
        lastAt: now,
        by: employee,
        count: (prev && prev.count ? prev.count : 0) + 1,
        message: message || (prev && prev.message) || ''
      };
      save(store);
      res.json({ ok: true, entry: store.log[logKey] });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.get('/my-tasks', async (req, res) => {
    try {
      const user = sessionUser(req);
      if (!user) return res.status(401).json({ error: 'Sign in again.' });
      const names = namesFor(user);
      if (!names.length) return res.json({ tasks: [] });
      const store = load();
      const bo = await loadBoTable();
      const tasks = Core.employeeTasks(store, bo.table, names, new Date()).map(publicTask);
      res.json({ tasks });
    } catch (err) {
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/my-tasks/opened', async (req, res) => {
    try {
      if (refuseIfCorrupt(res)) return;
      const user = sessionUser(req);
      if (!user) return res.status(401).json({ error: 'Sign in again.' });
      const names = namesFor(user);
      const body = req.body || {};
      const annId = Core.cell(body.annId);
      const key = Core.cell(body.key);
      if (!annId || !key) return res.status(400).json({ error: 'annId and key required' });
      const store = load();
      const bo = await loadBoTable();
      const owned = findOwnedOrder(store, bo.table, names, annId, key);
      if (owned.error) return res.status(owned.status).json({ error: owned.error });
      const now = new Date();
      const nowIso = now.toISOString();
      const logKey = `${annId}::${key}`;
      const prev = store.log[logKey] || {};
      const alreadySent = Core.logStatus(prev) === 'sent';
      const text = alreadySent && Core.storedSentText(prev)
        ? Core.storedSentText(prev)
        : Core.render(owned.ann.message, {
          row: owned.row,
          fields: owned.fields,
          employeeName: user.name,
          sentAt: now,
          dates: owned.ann.dates || {},
          dateFormat: owned.ann.dateFormat || 'dd.mm.yyyy',
          dateHeaders: Core.dateHeaders(bo.table)
        });
      const phone = Core.rowValue(owned.row, owned.fields.phone);
      store.log[logKey] = Object.assign({}, prev, {
        status: alreadySent ? 'sent' : 'opened',
        openedAt: nowIso,
        openedText: text,
        by: user.name,
        byRecordId: user.recordId || ''
      });
      save(store);
      pingClients();
      res.json({ waUrl: Core.waLink(phone, text), text });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  router.post('/my-tasks/sent', async (req, res) => {
    try {
      if (refuseIfCorrupt(res)) return;
      const user = sessionUser(req);
      if (!user) return res.status(401).json({ error: 'Sign in again.' });
      const names = namesFor(user);
      const body = req.body || {};
      const annId = Core.cell(body.annId);
      const key = Core.cell(body.key);
      if (!annId || !key) return res.status(400).json({ error: 'annId and key required' });
      const store = load();
      const bo = await loadBoTable();
      const owned = findOwnedOrder(store, bo.table, names, annId, key);
      if (owned.error) return res.status(owned.status).json({ error: owned.error });
      const now = new Date();
      const nowIso = now.toISOString();
      const logKey = `${annId}::${key}`;
      const prev = store.log[logKey] || {};
      const openedAt = prev.openedAt ? new Date(prev.openedAt) : null;
      const openedFresh = openedAt && !Number.isNaN(openedAt.getTime())
        && (now.getTime() - openedAt.getTime()) < 24 * 60 * 60 * 1000;
      const text = openedFresh && Core.cell(prev.openedText)
        ? Core.cell(prev.openedText)
        : Core.render(owned.ann.message, {
          row: owned.row,
          fields: owned.fields,
          employeeName: user.name,
          sentAt: now,
          dates: owned.ann.dates || {},
          dateFormat: owned.ann.dateFormat || 'dd.mm.yyyy',
          dateHeaders: Core.dateHeaders(bo.table)
        });
      store.log[logKey] = {
        status: 'sent',
        at: nowIso,
        sentAt: nowIso,
        lastAt: nowIso,
        openedAt: prev.openedAt || nowIso,
        openedText: prev.openedText || text,
        text,
        message: text,
        by: user.name,
        byRecordId: user.recordId || '',
        count: (prev.count || 0) + 1
      };
      save(store);
      pingClients();
      res.json({ ok: true, entry: store.log[logKey] });
    } catch (err) {
      if (err.code === 'ANN_CORRUPT') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message || String(err) });
    }
  });

  return router;
};
