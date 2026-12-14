'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const PASSWORD = '1234';
const ADMIN = 'osama1234';
const JEDDAH_VIN = 'JTM12345678900001';
const JUBAIL_OWN_VIN = 'JTM12345678900002';
const JUBAIL_OTHER_VIN = 'JTM12345678900003';
const STAFF_NAME = 'Jubail Tester';
const STAFF_ID = '778899';
const OTHER_SALESMAN = 'Other Jubail Sales';
const JEDDAH_SALESMAN = 'Jeddah Sales A';
const NEW_STATUS = 'Jubail Hold';

function book(rows) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

function reservedFile(rows) {
  const header = [
    'Salesman', 'Customer Name', 'Order No', 'Model Year', 'Product',
    'ALJ Suffix', 'Exterior Color', 'Interior Color', 'VIN', 'Expiry Date'
  ];
  return book([header].concat(rows));
}

function rtlFile(vins) {
  const header = ['Branch', 'Model', 'Suffix', 'Color', 'VIN', 'VIN Allocation Ageing'];
  return book([header].concat(vins.map((vin, i) => [
    i ? 'Jubail' : 'Jeddah', 'Camry', 'A', 'White', vin, 12
  ])));
}

function salesFile(advisor, vin) {
  return book([
    ['Invoice Date', 'Salesman Name', 'Amount', 'VIN'],
    ['15/01/2026', advisor, 120000, vin],
  ]);
}

function boFile() {
  return book([
    ['Order No', 'Product', 'Suffix', 'Customer'],
    ['6001001', 'Camry', 'A', 'Guest One'],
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
      headers: Object.assign({
        Accept: 'application/json',
      }, data ? {
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { json = text; }
        resolve({ status: res.statusCode, headers: res.headers, body: json, buf, text });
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

function vinsOf(live) {
  return (live && Array.isArray(live.orders) ? live.orders : [])
    .map((row) => String(row.vin || '').toUpperCase().replace(/\s+/g, ''));
}

function namesOf(staff) {
  const people = (staff && staff.people) || [];
  return people.map((p) => String(p.name || ''));
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ro-jubail-'));
  const port = 19100 + Math.floor(Math.random() * 800);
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
  const kill = () => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  };
  process.on('exit', kill);

  try {
    await waitFor(async () => {
      const res = await request(port, 'GET', '/api/report-sheet/region');
      return res.status === 200 ? res.body : null;
    }, 25000);

    const employeePage = await request(port, 'GET', '/reserved-orders-jubail.html');
    const adminPage = await request(port, 'GET', '/reserved-orders-admin-jubail.html');
    const shim = await request(port, 'GET', '/reserved-orders-region.js');
    assert.strictEqual(employeePage.status, 200, 'employee page served');
    assert.ok(String(employeePage.text).includes('Reserved Orders · Jubail Center'));
    assert.ok(String(employeePage.text).includes('reserved-orders-region.js'));
    assert.strictEqual(adminPage.status, 200, 'admin page served');
    assert.ok(String(adminPage.text).includes('Reserved admin · Jubail'));
    assert.strictEqual(shim.status, 200, 'region shim served');
    assert.ok(String(shim.text).includes('/api/reserved-orders-jubail'));

    const jeddahReserved = reservedFile([[
      JEDDAH_SALESMAN, 'Jeddah Guest', '6001001', '2026', 'Camry',
      'A', 'White', 'Black', JEDDAH_VIN, '31.12.2027'
    ]]);
    const jubailReserved = reservedFile([
      [STAFF_NAME, 'Jubail Guest', '6002001', '2026', 'Camry', 'A', 'White', 'Black', JUBAIL_OWN_VIN, '31.12.2027'],
      [OTHER_SALESMAN, 'Other Guest', '6002002', '2026', 'Camry', 'B', 'Black', 'Beige', JUBAIL_OTHER_VIN, '31.12.2027'],
    ]);
    const jeddahRtl = rtlFile([JEDDAH_VIN]);
    const jubailRtl = rtlFile([JUBAIL_OWN_VIN, JUBAIL_OTHER_VIN]);

    const pushJeddah = await request(port, 'POST', '/api/report-sheet/push', {
      region: 'esal',
      workingDays: 22,
      accessoriesSettled: 10,
      files: {
        reserved: { name: 'jeddah-reserved.xlsx', base64: jeddahReserved.toString('base64') },
        rtl: { name: 'jeddah-rtl.xlsx', base64: jeddahRtl.toString('base64') },
        backorder: { name: 'jeddah-bo.xlsx', base64: boFile().toString('base64') },
        sales: { name: 'jeddah-sales.xlsx', base64: salesFile(JEDDAH_SALESMAN, JEDDAH_VIN).toString('base64') },
      },
    });
    assert.strictEqual(pushJeddah.status, 200, 'push Jeddah files');
    assert.ok(pushJeddah.body && pushJeddah.body.ok);

    const pushJubail = await request(port, 'POST', '/api/report-sheet/push', {
      region: 'jubail',
      workingDays: 17,
      accessoriesSettled: 4,
      files: {
        reserved: { name: 'jubail-reserved.xlsx', base64: jubailReserved.toString('base64') },
        rtl: { name: 'jubail-rtl.xlsx', base64: jubailRtl.toString('base64') },
        backorder: { name: 'jubail-bo.xlsx', base64: boFile().toString('base64') },
        sales: { name: 'jubail-sales.xlsx', base64: salesFile(STAFF_NAME, JUBAIL_OWN_VIN).toString('base64') },
      },
    });
    assert.strictEqual(pushJubail.status, 200, 'push EAST jubail files');
    assert.ok(pushJubail.body && pushJubail.body.ok);

    const jubailPush = await request(port, 'POST', '/api/reserved-orders-jubail/push', { password: ADMIN });
    assert.strictEqual(jubailPush.status, 200, `jubail reserved push ${JSON.stringify(jubailPush.body)}`);
    assert.ok(jubailPush.body && jubailPush.body.ok);

    const jeddahPush = await request(port, 'POST', '/api/reserved-orders/push', { password: ADMIN });
    assert.strictEqual(jeddahPush.status, 200, `jeddah reserved push ${JSON.stringify(jeddahPush.body)}`);
    assert.ok(jeddahPush.body && jeddahPush.body.ok);

    const jubailLive = await request(port, 'GET', '/api/reserved-orders-jubail/live');
    const jeddahLive = await request(port, 'GET', '/api/reserved-orders/live');
    assert.strictEqual(jubailLive.status, 200, 'jubail live');
    assert.strictEqual(jeddahLive.status, 200, 'jeddah live');
    const jubailVins = vinsOf(jubailLive.body);
    const jeddahVins = vinsOf(jeddahLive.body);
    assert.ok(jubailVins.includes(JUBAIL_OWN_VIN), `jubail has EAST VIN ${jubailVins.join(',')}`);
    assert.ok(jubailVins.includes(JUBAIL_OTHER_VIN), 'jubail has other EAST VIN');
    assert.ok(!jubailVins.includes(JEDDAH_VIN), 'jubail must not show Jeddah VIN');
    assert.ok(jeddahVins.includes(JEDDAH_VIN), `jeddah has Jeddah VIN ${jeddahVins.join(',')}`);
    assert.ok(!jeddahVins.includes(JUBAIL_OWN_VIN), 'jeddah must not show EAST VIN');
    assert.ok(!jeddahVins.includes(JUBAIL_OTHER_VIN), 'jeddah must not show other EAST VIN');

    const badStaff = await request(port, 'POST', '/api/reserved-orders-jubail/staff', {
      password: 'wrong-password',
      name: STAFF_NAME,
      id: STAFF_ID,
    });
    assert.strictEqual(badStaff.status, 401, 'wrong admin password');

    const addStaff = await request(port, 'POST', '/api/reserved-orders-jubail/staff', {
      password: ADMIN,
      name: STAFF_NAME,
      id: STAFF_ID,
      role: 'employee',
      matchedSalesman: STAFF_NAME,
    });
    assert.strictEqual(addStaff.status, 200, `add jubail staff ${JSON.stringify(addStaff.body)}`);
    assert.ok(addStaff.body && addStaff.body.ok);

    const jubailNames = await request(port, 'GET', '/api/reserved-orders-jubail/staff-names');
    const jeddahNames = await request(port, 'GET', '/api/reserved-orders/staff-names');
    const jNames = namesOf(jubailNames.body);
    const dNames = namesOf(jeddahNames.body);
    assert.ok(jNames.includes(STAFF_NAME), 'jubail staff-names has tester');
    assert.ok(jNames.includes('admin'), 'jubail staff-names has shared admin');
    assert.ok(!dNames.includes(STAFF_NAME), 'jeddah staff-names must not have Jubail tester');
    const extraJubail = jNames.filter((n) => n !== 'admin' && n !== STAFF_NAME);
    assert.deepStrictEqual(extraJubail, [], `jubail staff should be admin + tester only, got ${jNames.join(',')}`);

    const loginJubail = await request(port, 'POST', '/api/reserved-orders-jubail/login', {
      name: STAFF_NAME,
      password: STAFF_ID,
    });
    assert.strictEqual(loginJubail.status, 200, `jubail login ${JSON.stringify(loginJubail.body)}`);
    const token = loginJubail.body && loginJubail.body.token;
    assert.ok(token, 'jubail login token');

    const loginJeddah = await request(port, 'POST', '/api/reserved-orders/login', {
      name: STAFF_NAME,
      password: STAFF_ID,
    });
    assert.strictEqual(loginJeddah.status, 401, 'tester cannot log in on Jeddah');

    const own = (jubailLive.body.orders || []).find((o) => String(o.vin || '').toUpperCase() === JUBAIL_OWN_VIN);
    const other = (jubailLive.body.orders || []).find((o) => String(o.vin || '').toUpperCase() === JUBAIL_OTHER_VIN);
    assert.ok(own && own.key, 'own order key');
    assert.ok(other && other.key, 'other order key');

    const setStatus = await request(port, 'POST', '/api/reserved-orders-jubail/status', {
      token,
      key: own.key,
      status: 'Payment',
      note: 'Paid at Jubail cash desk',
    });
    assert.strictEqual(setStatus.status, 200, `set Payment ${JSON.stringify(setStatus.body)}`);
    assert.strictEqual(setStatus.body.order && setStatus.body.order.status, 'Payment');

    const denyOther = await request(port, 'POST', '/api/reserved-orders-jubail/status', {
      token,
      key: other.key,
      status: 'Payment',
      note: 'should not work',
    });
    assert.strictEqual(denyOther.status, 403, 'cannot update another salesman car');

    const cross = await request(port, 'POST', '/api/reserved-orders/status', {
      token,
      key: own.key,
      status: 'Payment',
      note: 'cross region',
    });
    assert.strictEqual(cross.status, 401, 'Jubail token rejected by Jeddah API');

    const addStatus = await request(port, 'POST', '/api/reserved-orders-jubail/admin/statuses', {
      password: ADMIN,
      action: 'add',
      status: NEW_STATUS,
    });
    assert.strictEqual(addStatus.status, 200, `add status ${JSON.stringify(addStatus.body)}`);
    const jubailStatuses = await request(port, 'GET', '/api/reserved-orders-jubail/statuses');
    const jeddahStatuses = await request(port, 'GET', '/api/reserved-orders/statuses');
    const jStat = (jubailStatuses.body.statuses || []).map((s) => String(s).toLowerCase());
    const dStat = (jeddahStatuses.body.statuses || []).map((s) => String(s).toLowerCase());
    assert.ok(jStat.includes(NEW_STATUS.toLowerCase()), 'Jubail has new status');
    assert.ok(!dStat.includes(NEW_STATUS.toLowerCase()), 'Jeddah must not have Jubail status');

    const switchRegion = await request(port, 'POST', '/api/report-sheet/region', {
      password: PASSWORD,
      region: 'jubail',
    });
    assert.strictEqual(switchRegion.status, 200, 'switch live region to jubail');
    assert.strictEqual(switchRegion.body.region, 'jubail');

    const rePushJeddah = await request(port, 'POST', '/api/report-sheet/push', {
      region: 'esal',
      files: {
        reserved: { name: 'jeddah-reserved-again.xlsx', base64: jeddahReserved.toString('base64') },
      },
    });
    assert.strictEqual(rePushJeddah.status, 200, 're-push Jeddah reserved while live=jubail');

    const jeddahPushAgain = await request(port, 'POST', '/api/reserved-orders/push', { password: ADMIN });
    assert.strictEqual(jeddahPushAgain.status, 200, `jeddah push after live=jubail ${JSON.stringify(jeddahPushAgain.body)}`);

    const jeddahLive2 = await request(port, 'GET', '/api/reserved-orders/live');
    const jubailLive2 = await request(port, 'GET', '/api/reserved-orders-jubail/live');
    const jeddahVins2 = vinsOf(jeddahLive2.body);
    assert.ok(jeddahVins2.includes(JEDDAH_VIN), 'Jeddah live still Jeddah VINs');
    assert.ok(!jeddahVins2.includes(JUBAIL_OWN_VIN), 'Jeddah live still has no EAST VIN');
    const kept = (jubailLive2.body.orders || []).find((o) => String(o.vin || '').toUpperCase() === JUBAIL_OWN_VIN);
    assert.ok(kept, 'Jubail own VIN still present');
    assert.strictEqual(kept.status, 'Payment', 'Jubail status kept');
    assert.ok(String(kept.statusNote || '').includes('Paid at Jubail'), 'Jubail note kept');

    const liveFile = path.join(tmp, 'report-sheet-data', 'regions', 'jubail', 'reserved-orders', 'reserved-orders-live.json');
    const staffFile = path.join(tmp, 'report-sheet-data', 'regions', 'jubail', 'reserved-orders', 'reserved-orders-staff.json');
    assert.ok(fs.existsSync(liveFile), 'jubail live json on disk');
    assert.ok(fs.existsSync(staffFile), 'jubail staff json on disk');
    const jeddahStaffFile = path.join(tmp, 'report-sheet-data', 'reserved-orders-staff.json');
    assert.ok(fs.existsSync(jeddahStaffFile), 'jeddah staff json on disk');
    const jeddahStaff = JSON.parse(fs.readFileSync(jeddahStaffFile, 'utf8'));
    const jeddahPeople = Array.isArray(jeddahStaff) ? jeddahStaff : (jeddahStaff.staff || jeddahStaff.people || []);
    assert.ok(!jeddahPeople.some((p) => String(p.name || '') === STAFF_NAME), 'Jeddah staff file has no Jubail people');

    console.log('reserved-orders-jubail.test.js ok');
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
