'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { WebSocket } = require('ws');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const PASSWORD = '1234';

function makeWorkbook(advisor) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['Invoice Date', 'Salesman Name', 'Amount', 'VIN'],
    ['15/01/2026', advisor, 120000, 'VIN' + advisor.replace(/\s+/g, '').slice(0, 8)],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Sales');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

let adminToken = '';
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
      }, adminToken ? { 'x-control-token': adminToken } : {}, data ? {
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
        resolve({ status: res.statusCode, headers: res.headers, body: json, buf });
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

function collectWs(port) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const messages = [];
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('WebSocket connect timeout'));
    }, 8000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.on('message', (raw) => {
        try { messages.push(JSON.parse(String(raw))); } catch { /* ignore */ }
      });
      resolve({
        messages,
        has(type) { return messages.some((m) => m && m.type === type); },
        close() { try { ws.close(); } catch { /* ignore */ } },
      });
    });
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function sheetNames(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(sheet, { defval: '' });
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-region-'));
  const port = 19000 + Math.floor(Math.random() * 900);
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

    const jeddahBuf = makeWorkbook('Jeddah Advisor A');
    const jubailBuf = makeWorkbook('Jubail Advisor X');

    // Only Khayri changes users and access, and passwords are never sent.
    const refused = await request(port, 'POST', '/api/report-sheet/viewer-access', { viewerAccess: {} });
    assert.strictEqual(refused.status, 401, 'viewer-access without a sign-in');
    const session = await request(port, 'POST', '/api/report-control/session', { username: 'khayri', password: process.env.CONTROL_PASSWORD || 'khayri' });
    adminToken = session.body.token;
    const accessBefore = await request(port, 'POST', '/api/report-sheet/viewer-access', {
      viewerAccess: {
        mohammed: { view: ['summary', 'salesreport'], push: [] },
        ziyad: { view: ['summary'], push: [] },
      },
    });
    assert.strictEqual(accessBefore.status, 200, 'viewer-access save');
    assert.ok(!/pass/i.test(JSON.stringify(accessBefore.body)), 'no passwords in the answer');

    const pushJeddah = await request(port, 'POST', '/api/report-sheet/push', {
      region: 'esal',
      workingDays: 22,
      accessoriesSettled: 10,
      targets: [{ id: 1, name: 'Jeddah Advisor A', target: 12 }],
      channelTargets: { lexus: 3, telesales: 4, b2c: 5, guest: 6 },
      files: {
        sales: { name: 'jeddah-sales-dummy.xlsx', base64: jeddahBuf.toString('base64') },
        backorder: { name: 'jeddah-bo-dummy.xlsx', base64: jeddahBuf.toString('base64') },
      },
    });
    assert.strictEqual(pushJeddah.status, 200, 'push Jeddah');
    assert.notStrictEqual(pushJeddah.body.live, false);
    assert.ok(pushJeddah.body.ok);
    assert.ok(pushJeddah.body.slots.includes('sales'));

    const sock = await collectWs(port);
    await new Promise((r) => setTimeout(r, 200));
    sock.messages.length = 0;

    const pushJubail = await request(port, 'POST', '/api/report-sheet/push', {
      region: 'jubail',
      workingDays: 17,
      accessoriesSettled: 44,
      targets: [{ id: 1, name: 'Jubail Advisor X', target: 99 }],
      channelTargets: { lexus: 1, telesales: 1, b2c: 1, guest: 1 },
      files: {
        sales: { name: 'jubail-east-sales.xlsx', base64: jubailBuf.toString('base64') },
        backorder: { name: 'jubail-east-bo.xlsx', base64: jubailBuf.toString('base64') },
      },
    });
    assert.strictEqual(pushJubail.status, 200, 'push EAST jubail');
    assert.strictEqual(pushJubail.body.live, false, 'jubail push is not live');
    assert.strictEqual(pushJubail.body.region, 'jubail');
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!sock.has('report_sheet_updated'), 'non-live push must not broadcast report_sheet_updated');

    const liveMeta = await request(port, 'GET', '/api/report-sheet/meta');
    assert.strictEqual(liveMeta.status, 200);
    assert.ok(String(liveMeta.headers['cache-control'] || '').includes('no-store'));
    assert.strictEqual(liveMeta.body.region, 'esal');
    assert.strictEqual(liveMeta.body.live, true);
    assert.strictEqual(liveMeta.body.fileNames.sales, 'jeddah-sales-dummy.xlsx');
    assert.strictEqual(liveMeta.body.workingDays, 22);
    assert.ok(liveMeta.body.targets.some((t) => t.name === 'Jeddah Advisor A'));

    const liveFile = await request(port, 'GET', '/api/report-sheet/file/sales');
    assert.strictEqual(liveFile.status, 200);
    const liveRows = sheetNames(liveFile.buf);
    assert.ok(liveRows.some((r) => String(r['Salesman Name']).includes('Jeddah Advisor A')));
    assert.ok(!liveRows.some((r) => String(r['Salesman Name']).includes('Jubail Advisor X')));

    const jubailMeta = await request(port, 'GET', '/api/report-sheet/meta?region=jubail');
    assert.strictEqual(jubailMeta.body.region, 'jubail');
    assert.strictEqual(jubailMeta.body.live, false);
    assert.strictEqual(jubailMeta.body.source, 'EAST region');
    assert.strictEqual(jubailMeta.body.city, 'Jubail');
    assert.strictEqual(jubailMeta.body.workingDays, 17);
    assert.strictEqual(jubailMeta.body.fileNames.sales, 'jubail-east-sales.xlsx');
    assert.ok(jubailMeta.body.targets.some((t) => t.name === 'Jubail Advisor X'));
    assert.deepStrictEqual(jubailMeta.body.viewerAccess, liveMeta.body.viewerAccess);

    const jubailFile = await request(port, 'GET', '/api/report-sheet/file/sales?region=jubail');
    const jubailRows = sheetNames(jubailFile.buf);
    assert.ok(jubailRows.some((r) => String(r['Salesman Name']).includes('Jubail Advisor X')));

    const list = await request(port, 'GET', '/api/report-sheet/region');
    assert.strictEqual(list.body.region, 'esal');
    const esalRow = list.body.regions.find((r) => r.region === 'esal');
    const jubailRow = list.body.regions.find((r) => r.region === 'jubail');
    assert.ok(esalRow && jubailRow);
    assert.strictEqual(esalRow.fileNames.sales, 'jeddah-sales-dummy.xlsx');
    assert.strictEqual(jubailRow.fileNames.sales, 'jubail-east-sales.xlsx');
    assert.strictEqual(jubailRow.source, 'EAST region');
    assert.strictEqual(esalRow.live, true);
    assert.strictEqual(jubailRow.live, false);

    const badPw = await request(port, 'POST', '/api/report-sheet/region', { region: 'jubail', password: 'nope' });
    assert.strictEqual(badPw.status, 403);

    sock.messages.length = 0;
    const switched = await request(port, 'POST', '/api/report-sheet/region', { region: 'jubail', password: PASSWORD });
    assert.strictEqual(switched.status, 200);
    assert.strictEqual(switched.body.region, 'jubail');
    await waitFor(() => sock.has('report_sheet_region_changed'), 4000);

    const dash = await request(port, 'GET', '/api/report-sheet/meta');
    assert.strictEqual(dash.body.region, 'jubail');
    assert.strictEqual(dash.body.live, true);
    assert.strictEqual(dash.body.source, 'EAST region');
    assert.strictEqual(dash.body.fileNames.sales, 'jubail-east-sales.xlsx');
    const dashFile = await request(port, 'GET', '/api/report-sheet/file/sales');
    const dashRows = sheetNames(dashFile.buf);
    assert.ok(dashRows.some((r) => String(r['Salesman Name']).includes('Jubail Advisor X')));

    const accessAfter = await request(port, 'GET', '/api/report-sheet/viewer-access');
    assert.deepStrictEqual(accessAfter.body.viewerAccess, accessBefore.body.viewerAccess);

    const cleared = await request(port, 'POST', '/api/report-sheet/clear?region=jubail');
    assert.strictEqual(cleared.status, 200);
    const jeddahStill = await request(port, 'GET', '/api/report-sheet/meta?region=esal');
    assert.strictEqual(jeddahStill.body.fileNames.sales, 'jeddah-sales-dummy.xlsx');
    const jeddahFile = await request(port, 'GET', '/api/report-sheet/file/sales?region=esal');
    assert.ok(sheetNames(jeddahFile.buf).some((r) => String(r['Salesman Name']).includes('Jeddah Advisor A')));

    sock.messages.length = 0;
    const back = await request(port, 'POST', '/api/report-sheet/region', { region: 'esal', password: PASSWORD });
    assert.strictEqual(back.status, 200);
    await waitFor(() => sock.has('report_sheet_region_changed'), 4000);
    const restored = await request(port, 'GET', '/api/report-sheet/meta');
    assert.strictEqual(restored.body.region, 'esal');
    assert.strictEqual(restored.body.fileNames.sales, 'jeddah-sales-dummy.xlsx');
    sock.close();

    const esalDisk = path.join(tmp, 'report-sheet-data', 'files', 'sales');
    const jubailDisk = path.join(tmp, 'report-sheet-data', 'regions', 'jubail', 'files', 'sales');
    const jubailMetaDisk = path.join(tmp, 'report-sheet-data', 'regions', 'jubail', 'meta.json');
    assert.ok(fs.existsSync(esalDisk), 'Jeddah files live in report-sheet-data/files');
    assert.ok(fs.existsSync(jubailMetaDisk), 'Jubail meta in regions/jubail');
    if (fs.existsSync(jubailDisk)) {
      const onDisk = sheetNames(fs.readFileSync(jubailDisk));
      assert.ok(!onDisk.some((r) => String(r['Salesman Name']).includes('Jeddah Advisor A')));
    }

    const ytdPath = path.join(tmp, 'report-sheet-data', 'ytd-history.json');
    if (fs.existsSync(ytdPath)) {
      const ytd = fs.readFileSync(ytdPath, 'utf8');
      assert.ok(!ytd.includes('Jubail Advisor X'), 'Jubail rows must never land in ytd-history.json');
    }

    console.log('report-sheet-region.test.js ok');
  } catch (err) {
    console.error(stderr.slice(-2000));
    throw err;
  } finally {
    kill();
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
