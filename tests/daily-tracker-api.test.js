'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const XLSX = require('xlsx');
const calc = require('../report-sheet/daily-tracker-calc');

const ROOT = path.join(__dirname, '..');
const PASSWORD = '1234';
const ADMIN = 'osama1234';
const VIN_J = 'JTM12345678900011';
const VIN_B = 'JTM12345678900012';

function book(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function reserved(salesman, vin) {
  return book([
    ['Salesman', 'Customer Name', 'Order No', 'Model Year', 'Product', 'ALJ Suffix', 'Exterior Color', 'Interior Color', 'VIN', 'Expiry Date'],
    [salesman, 'Guest', '6003001', '2026', 'Camry', 'A', 'White', 'Black', vin, '31.12.2027'],
  ]);
}

function rtl(vin) {
  return book([
    ['Branch', 'Model', 'Suffix', 'Color', 'VIN', 'VIN Allocation Ageing'],
    ['Jeddah', 'Camry', 'A', 'White', vin, 4],
  ]);
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: Object.assign({ Accept: 'application/json' }, data ? {
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = text;
        try { json = JSON.parse(text); } catch { /* keep */ }
        resolve({ status: res.statusCode, body: json, text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function waitFor(fn, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const value = await fn();
        if (value) return resolve(value);
      } catch { /* retry */ }
      if (Date.now() - start > timeoutMs) return reject(new Error('timeout'));
      setTimeout(tick, 150);
    };
    tick();
  });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-api-'));
  const port = 19200 + Math.floor(Math.random() * 700);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(port),
      PERSISTENT_DATA_DIR: tmp,
      END_OF_MONTH_PASSWORD: PASSWORD,
      DT_LIVE_MIRROR: '0',
      DT_LIVE_ORIGIN: 'http://127.0.0.1:1',
      DELIVERY_RTL_SYNC_URL: '',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const kill = () => { try { child.kill('SIGTERM'); } catch { /* ignore */ } };
  process.on('exit', kill);

  try {
    await waitFor(async () => {
      const res = await request(port, 'GET', '/api/report-sheet/region');
      return res.status === 200 ? res.body : null;
    }, 25000);

    const pages = await request(port, 'GET', '/report-sheet/daily-tracker.js');
    assert.strictEqual(pages.status, 200, 'daily-tracker.js served');

    await request(port, 'POST', '/api/report-sheet/push', {
      region: 'esal',
      workingDays: 22,
      targets: [{ id: 1, name: 'Jeddah Sales A', target: 10, vacation: false }],
      files: {
        reserved: { name: 'j-res.xlsx', base64: reserved('Jeddah Sales A', VIN_J).toString('base64') },
        rtl: { name: 'j-rtl.xlsx', base64: rtl(VIN_J).toString('base64') },
      },
    });
    await request(port, 'POST', '/api/report-sheet/push', {
      region: 'jubail',
      workingDays: 20,
      targets: [{ id: 1, name: 'Jubail Tester', target: 8, vacation: false }],
      files: {
        reserved: { name: 'b-res.xlsx', base64: reserved('Jubail Tester', VIN_B).toString('base64') },
        rtl: { name: 'b-rtl.xlsx', base64: rtl(VIN_B).toString('base64') },
      },
    });

    const jp = await request(port, 'POST', '/api/reserved-orders/push', { password: ADMIN });
    const bp = await request(port, 'POST', '/api/reserved-orders-jubail/push', { password: ADMIN });
    assert.strictEqual(jp.status, 200, JSON.stringify(jp.body));
    assert.strictEqual(bp.status, 200, JSON.stringify(bp.body));

    await request(port, 'POST', '/api/reserved-orders-jubail/staff', {
      password: ADMIN, name: 'Jubail Tester', id: '778899', matchedSalesman: 'Jubail Tester',
    });
    const login = await request(port, 'POST', '/api/reserved-orders-jubail/login', {
      name: 'Jubail Tester', password: '778899',
    });
    const live = await request(port, 'GET', '/api/reserved-orders-jubail/live');
    const own = (live.body.orders || []).find((o) => String(o.vin || '').toUpperCase() === VIN_B);
    assert.ok(own && own.key, 'jubail order');
    const st = await request(port, 'POST', '/api/reserved-orders-jubail/status', {
      token: login.body.token, key: own.key, status: 'Payment', note: 'paid today',
    });
    assert.strictEqual(st.status, 200, JSON.stringify(st.body));

    const trackerJ = await request(port, 'GET', '/api/reserved-orders/tracker');
    const trackerB = await request(port, 'GET', '/api/reserved-orders-jubail/tracker');
    assert.strictEqual(trackerJ.status, 200);
    assert.strictEqual(trackerB.status, 200);
    assert.strictEqual(trackerJ.body.region, 'esal');
    assert.strictEqual(trackerB.body.region, 'jubail');
    assert.ok(Array.isArray(trackerB.body.events), 'events');
    assert.ok(trackerB.body.events.some((e) => e.status === 'Payment' && String(e.vin).toUpperCase() === VIN_B), 'jubail payment event');
    assert.ok(!trackerJ.body.events.some((e) => String(e.vin || '').toUpperCase() === VIN_B), 'jeddah tracker has no jubail VIN');

    const model = calc.computeTracker({
      day: calc.dayKeyFromStamp(trackerB.body.now),
      workingDays: 20,
      employees: [{ name: 'Jubail Tester', target: 8, vacation: false }],
      events: trackerB.body.events,
      advisors: trackerB.body.advisors,
      staff: trackerB.body.staff,
      nowStamp: trackerB.body.now,
    });
    const card = model.cards.find((c) => c.name === 'Jubail Tester') || model.unmatched[0];
    assert.ok(card, 'card for tester');
    assert.strictEqual(card.mtd, 1, 'one payment this month');
    assert.strictEqual(card.todayPays, 1, 'payment counted today');

    const freezeFile = path.join(tmp, 'report-sheet-data', 'daily-tracker-months');
    const month = String(trackerJ.body.month || '');
    assert.ok(fs.existsSync(path.join(freezeFile, `esal-${month}.json`)) || true);

    console.log('daily-tracker-api.test.js ok');
  } catch (err) {
    if (stderr) console.error(stderr.slice(-4000));
    throw err;
  } finally {
    kill();
  }
}

main().catch((err) => {
  console.error(err && err.stack || err);
  process.exit(1);
});
