'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const http = require('http');

const Core = require('../announcements-core');
const createAnnouncementsRouter = require('../announcements-server');

function makeTable() {
  const headers = [
    'Product', 'Order Date', 'Salesman Name', 'Customer Name', 'Mobile Number',
    'Back Order Number', 'VIN'
  ];
  const rows = [
    {
      Product: 'FORTUNER',
      'Order Date': '20/11/2026',
      'Salesman Name': 'Ahmed Al Harbi',
      'Customer Name': 'Saad',
      'Mobile Number': '0551234567',
      'Back Order Number': '7022105',
      VIN: 'VINAAA111'
    },
    {
      Product: 'FORTUNER',
      'Order Date': '21/11/2026',
      'Salesman Name': 'Khalid Nasser',
      'Customer Name': 'Omar',
      'Mobile Number': '0500000000',
      'Back Order Number': '7022999',
      VIN: 'VINBBB222'
    }
  ];
  return { headers, rows, fileName: 'dummy-bo.xlsx' };
}

function request(app, method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: url,
        method,
        headers: Object.assign({
          'Content-Type': 'application/json',
          'Content-Length': data ? data.length : 0
        }, headers || {})
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { json = text; }
          server.close(() => resolve({ status: res.statusCode, body: json }));
        });
      });
      req.on('error', (err) => { server.close(() => reject(err)); });
      if (data) req.write(data);
      req.end();
    });
  });
}

async function main() {
  // fieldsOf must not treat Bank Name as the customer
  const boHeaders = [
    'Product', 'Model Year', 'Order Date', 'Salesman Name', 'Back Order Number',
    'VIN', 'Bank Name', 'Sold To Party Name', 'Ship To Party Name',
    'Ship To Party Mobile1', 'Payment Type'
  ];
  const mapped = Core.fieldsOf(boHeaders);
  assert.strictEqual(mapped.customer, 'Sold To Party Name', 'customer must not resolve to Bank Name');
  assert.strictEqual(mapped.bank, 'Bank Name');
  assert.strictEqual(mapped.salesman, 'Salesman Name');
  assert.strictEqual(mapped.order, 'Back Order Number');
  assert.strictEqual(mapped.product, 'Product');
  assert.strictEqual(mapped.phone, 'Ship To Party Mobile1');
  assert.strictEqual(mapped.orderDate, 'Order Date');
  assert.strictEqual(mapped.payment, 'Payment Type');
  assert.strictEqual(mapped.vin, 'VIN');

  const colDate = Core.render('{col:Order Date}', {
    row: { 'Order Date': '2026-08-12' },
    dateFormat: 'dd.mm.yyyy',
    dateHeaders: ['Order Date']
  });
  assert.strictEqual(colDate, '12.08.2026', `ISO col date, got ${colDate}`);
  const serialDate = Core.render('{col:Order Date}', {
    row: { 'Order Date': 45300 },
    dateFormat: 'dd.mm.yyyy',
    dateHeaders: ['Order Date']
  });
  assert.ok(/^\d{2}\.\d{2}\.\d{4}$/.test(serialDate), `Excel serial col date, got ${serialDate}`);

  // detectDates
  const found = Core.detectDates('قبل 25/11/2026 أو 2026-12-01 وليس 7022105');
  assert.strictEqual(found.length, 2, 'detectDates should find 2 dates');

  // normalizePhone
  assert.strictEqual(Core.normalizePhone('0551234567'), '966551234567');

  // sameEmployee
  assert.strictEqual(Core.sameEmployee('Ahmed', 'Ahmed Al Harbi'), false);

  // render with date1 column + date2 sent+4
  const table = makeTable();
  const fields = Core.fieldsOf(table.headers);
  const row = table.rows[0];
  const sentAt = new Date(2026, 10, 25, 12, 0, 0); // 25 Nov 2026
  const msg = Core.render(
    'Order on {date1} follow up {date2}',
    {
      row,
      fields,
      employeeName: 'Ahmed Al Harbi',
      sentAt,
      dates: {
        date1: { source: 'column', column: 'Order Date' },
        date2: { source: 'relative', base: 'sent', days: 4 }
      },
      dateFormat: 'dd/mm/yyyy'
    }
  );
  assert.ok(msg.includes('20/11/2026'), `date1 expected, got: ${msg}`);
  assert.ok(msg.includes('29/11/2026'), `date2 expected, got: ${msg}`);

  // router tests
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-test-'));
  const dataFile = path.join(tmpDir, 'announcements.json');
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/announcements', createAnnouncementsRouter({
    express,
    dataFile,
    adminPassword: 'test-pass',
    getBackOrderTable: () => makeTable()
  }));

  const noAuth = await request(app, 'GET', '/api/announcements/');
  assert.strictEqual(noAuth.status, 401, 'should 401 without password');

  const badDate = await request(app, 'POST', '/api/announcements/', {
    password: 'test-pass',
    announcement: {
      id: 'a1',
      title: 'T',
      message: 'Hi {customerName} {date1}',
      dates: { date1: { source: 'relative', base: 'sent', days: 999 } },
      condition: {
        products: ['FORTUNER'],
        conditions: [{ column: 'Product', op: 'equals', value: 'FORTUNER' }],
        matchMode: 'all'
      },
      active: true
    }
  });
  assert.strictEqual(badDate.status, 400, 'invalid date spec should 400');

  const published = await request(app, 'POST', '/api/announcements/', {
    password: 'test-pass',
    announcement: {
      id: 'a1',
      title: 'Welcome Fortuner',
      message: 'مرحبا {customerName} طلب {orderNumber} سيارة {car} من {employeeName} يوم {date1} ثم {date2}',
      dateFormat: 'dd/mm/yyyy',
      dates: {
        date1: { source: 'column', column: 'Order Date' },
        date2: { source: 'relative', base: 'sent', days: 4 }
      },
      condition: {
        products: ['FORTUNER'],
        conditions: [{ column: 'Product', op: 'equals', value: 'FORTUNER' }],
        matchMode: 'all'
      },
      active: true
    }
  });
  assert.strictEqual(published.status, 200, `publish failed: ${JSON.stringify(published.body)}`);
  assert.ok(published.body.announcement && published.body.announcement.id === 'a1');

  const mine = await request(app, 'GET', '/api/announcements/mine?employee=' + encodeURIComponent('Ahmed Al Harbi'));
  assert.strictEqual(mine.status, 200);
  assert.ok(Array.isArray(mine.body.tasks) && mine.body.tasks.length >= 1);
  mine.body.tasks.forEach((t) => {
    assert.ok(!String(t.message).includes('{'), `unresolved token in: ${t.message}`);
    assert.strictEqual(t.orderNumber, '7022105');
  });
  assert.ok(mine.body.tasks.every((t) => t.customer === 'Saad'));

  const otherSent = await request(app, 'POST', '/api/announcements/sent', {
    employee: 'Khalid Nasser',
    annId: 'a1',
    key: '7022105|VINAAA111',
    message: 'x'
  });
  assert.strictEqual(otherSent.status, 403);

  const okSent = await request(app, 'POST', '/api/announcements/sent', {
    employee: 'Ahmed Al Harbi',
    annId: 'a1',
    key: '7022105|VINAAA111',
    message: mine.body.tasks[0].message
  });
  assert.strictEqual(okSent.status, 200, JSON.stringify(okSent.body));

  const tracking = await request(app, 'GET', '/api/announcements/tracking?password=test-pass');
  assert.strictEqual(tracking.status, 200);
  const annTrack = (tracking.body.announcements || []).find((a) => a.id === 'a1');
  assert.ok(annTrack, 'tracking missing announcement');
  assert.ok(annTrack.sent >= 1, 'tracking should count send');
  const sentEmp = (annTrack.employees || []).find((e) => e.name === 'Ahmed Al Harbi');
  assert.ok(sentEmp && sentEmp.sent >= 1);
  assert.strictEqual(Core.logStatus({ at: '2026-11-25T00:00:00.000Z' }), 'sent');
  const lockedOrder = (sentEmp.orders || []).find((o) => o.orderNumber === '7022105');
  assert.ok(lockedOrder);
  assert.strictEqual(lockedOrder.status, 'sent');
  assert.ok(lockedOrder.text && !String(lockedOrder.text).includes('{date'));

  const sessions = {
    tok1: {
      name: 'Ahmed Al Harbi',
      recordId: 'emp-ahmed',
      matchedSalesman: 'Ahmed Al Harbi',
      editFor: []
    }
  };
  const appTasks = express();
  appTasks.use(express.json({ limit: '2mb' }));
  appTasks.use('/api/announcements', createAnnouncementsRouter({
    express,
    dataFile,
    adminPassword: 'test-pass',
    getBackOrderTable: () => makeTable(),
    sessionUser(token) { return sessions[token] || null; },
    employeeNames(user) { return [user.name, user.matchedSalesman].concat(user.editFor || []); },
    broadcast() { /* no-op */ }
  }));

  const noTok = await request(appTasks, 'GET', '/api/announcements/my-tasks');
  assert.strictEqual(noTok.status, 401);

  const mineTok = await request(appTasks, 'GET', '/api/announcements/my-tasks?token=tok1');
  assert.strictEqual(mineTok.status, 200, JSON.stringify(mineTok.body));
  assert.ok(Array.isArray(mineTok.body.tasks) && mineTok.body.tasks.length >= 1);
  mineTok.body.tasks.forEach((t) => {
    assert.strictEqual(t.phone, undefined);
    assert.ok(!('phone' in t));
    assert.strictEqual(typeof t.hasPhone, 'boolean');
    assert.strictEqual(t.orderNumber, '7022105');
    assert.strictEqual(t.status, 'sent');
  });

  const otherAnn = await request(app, 'POST', '/api/announcements/', {
    password: 'test-pass',
    announcement: {
      id: 'a2',
      title: 'Follow up',
      message: 'Hi {customerName} by {date1}',
      dateFormat: 'dd/mm/yyyy',
      dates: { date1: { source: 'relative', base: 'sent', days: 3 } },
      condition: {
        products: ['FORTUNER'],
        conditions: [{ column: 'Product', operator: 'equals', values: ['FORTUNER'] }],
        matchMode: 'all'
      },
      active: true
    }
  });
  assert.strictEqual(otherAnn.status, 200, JSON.stringify(otherAnn.body));

  const openOther = await request(appTasks, 'POST', '/api/announcements/my-tasks/opened', {
    token: 'tok1',
    annId: 'a2',
    key: '7022999|VINBBB222'
  });
  assert.strictEqual(openOther.status, 403);

  const opened = await request(appTasks, 'POST', '/api/announcements/my-tasks/opened', {
    token: 'tok1',
    annId: 'a2',
    key: '7022105|VINAAA111'
  });
  assert.strictEqual(opened.status, 200, JSON.stringify(opened.body));
  assert.ok(opened.body.waUrl && opened.body.waUrl.indexOf('wa.me/966551234567') >= 0);
  assert.ok(opened.body.text && !String(opened.body.text).includes('{date1}'));

  const marked = await request(appTasks, 'POST', '/api/announcements/my-tasks/sent', {
    token: 'tok1',
    annId: 'a2',
    key: '7022105|VINAAA111'
  });
  assert.strictEqual(marked.status, 200, JSON.stringify(marked.body));
  assert.strictEqual(marked.body.entry.status, 'sent');
  const lockedText = marked.body.entry.text;

  const after = await request(appTasks, 'GET', '/api/announcements/my-tasks?token=tok1');
  const a2 = (after.body.tasks || []).find((t) => t.annId === 'a2');
  assert.ok(a2);
  assert.strictEqual(a2.status, 'sent');
  assert.strictEqual(a2.message, lockedText);
  assert.strictEqual(a2.datesFromSending, true);

  // corrupt file → 503 on writes, original preserved
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-corrupt-'));
  const corruptFile = path.join(corruptDir, 'announcements.json');
  const original = '{not-json';
  fs.writeFileSync(corruptFile, original, 'utf8');
  const app2 = express();
  app2.use(express.json({ limit: '2mb' }));
  app2.use('/api/announcements', createAnnouncementsRouter({
    express,
    dataFile: corruptFile,
    adminPassword: 'test-pass',
    getBackOrderTable: () => makeTable()
  }));
  // trigger load via a write
  const corruptWrite = await request(app2, 'POST', '/api/announcements/', {
    password: 'test-pass',
    announcement: {
      id: 'x',
      title: 'x',
      message: 'hi',
      dates: {},
      condition: {
        products: ['FORTUNER'],
        conditions: [{ column: 'Product', op: 'equals', value: 'FORTUNER' }],
        matchMode: 'all'
      },
      active: true
    }
  });
  assert.strictEqual(corruptWrite.status, 503);
  assert.strictEqual(fs.readFileSync(corruptFile, 'utf8'), original, 'corrupt file must be preserved');

  console.log('announcements.test.js: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
