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
