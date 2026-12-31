'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { AsyncLocalStorage } = require('async_hooks');
const express = require('express');
const { WebSocketServer } = require('ws');
const crypto = require('crypto');
const XLSX = require('xlsx');
const RegionMix = require('./region-mix');
const { compressAnswers, textFiles } = require('./send-fast');

const ROOT = __dirname;
/** Persistent volume root (Railway: mount volume + set PERSISTENT_DATA_DIR=/data). Falls back to app root. */
const PERSISTENT_ROOT = String(
  process.env.PERSISTENT_DATA_DIR
  || process.env.RAILWAY_VOLUME_MOUNT_PATH
  || ''
).trim() || ROOT;
const REPORT_SHEET_DIR = path.join(PERSISTENT_ROOT, 'report-sheet-data');
const REPORT_SHEET_META = path.join(REPORT_SHEET_DIR, 'meta.json');
const REPORT_SHEET_FILES = path.join(REPORT_SHEET_DIR, 'files');
const REPORT_MAIN_REGION = 'esal';
const REPORT_BUILTIN_REGIONS = Object.freeze({
  esal: {
    id: 'esal', label: 'E-Sales', city: 'Jeddah', source: 'E-Sales Jeddah', builtin: true,
    rtlAreas: ['Retail Electronic Sales'], stockAreas: ['RTLESAL'],
    ar: 'جدة · المملكة العربية السعودية', tag: 'E-SALES', image: '../images/regions/jeddah.jpg'
  },
  jubail: {
    id: 'jubail', label: 'Jubail Center', city: 'Jubail', source: 'EAST region', builtin: true,
    rtlAreas: ['BIT Eastern'], stockAreas: ['RTLBEAS'],
    ar: 'الجبيل · المملكة العربية السعودية', tag: 'JUBAIL CENTER', image: '../images/regions/jubail.jpg'
  }
});
let REPORT_REGIONS = { ...REPORT_BUILTIN_REGIONS };
const REPORT_REGION_FILE = path.join(REPORT_SHEET_DIR, 'region.json');
const REPORT_REGION_CATALOG = path.join(REPORT_SHEET_DIR, 'regions-catalog.json');
const REPORT_REGION_COPIES = path.join(REPORT_SHEET_DIR, 'region-copies');
let liveReportRegionCache = null;
/** Append-only RTL historical archive — never cleared by live Push/clear. Jeddah keeps the original folder. */
const rtlRegionAls = new AsyncLocalStorage();
const ytdRegionAls = new AsyncLocalStorage();
function rtlRegionId() {
  return (typeof normReportRegion === 'function' && normReportRegion(rtlRegionAls.getStore())) || REPORT_MAIN_REGION;
}
function ytdRegionId() {
  return (typeof normReportRegion === 'function' && normReportRegion(ytdRegionAls.getStore())) || REPORT_MAIN_REGION;
}
function rtlDailyDir(region) {
  const id = (typeof normReportRegion === 'function' && normReportRegion(region)) || rtlRegionId();
  if (id === REPORT_MAIN_REGION) return path.join(REPORT_SHEET_DIR, 'rtl-daily');
  return path.join(REPORT_SHEET_DIR, 'regions', id, 'rtl-daily');
}
function rtlDailyFilesDir(region) {
  return path.join(rtlDailyDir(region), 'excel');
}
function rtlDailyIndexPath(region) {
  return path.join(rtlDailyDir(region), 'index.json');
}
function ytdRootDir(region) {
  const id = (typeof normReportRegion === 'function' && normReportRegion(region)) || ytdRegionId();
  if (id === REPORT_MAIN_REGION) return REPORT_SHEET_DIR;
  return path.join(REPORT_SHEET_DIR, 'regions', id);
}
function ytdTargetsFile(region) {
  return path.join(ytdRootDir(region), 'ytd-employee-targets.json');
}
function ytdHistoryFile(region) {
  return path.join(ytdRootDir(region), 'ytd-history.json');
}
function ytdMonthsFile(region) {
  return path.join(ytdRootDir(region), 'ytd-months.json');
}
function ytdSnapshotDir(region) {
  return path.join(ytdRootDir(region), 'ytd-snapshots');
}
function ytdSnapshotIndexPath(region) {
  return path.join(ytdSnapshotDir(region), 'index.json');
}
const LEGACY_RTL_DAILY_DIR = path.join(ROOT, 'report-sheet-data', 'rtl-daily');
let mountReservedHubForRegion = function () {};
const reservedRegionHubs = Object.create(null);
const REPORT_SLOT_IDS = Object.freeze([
  'backorder', 'rtl', 'central', 'reserved', 'sales', 'cancelled', 'accessories', 'gec', 'gecVisitors', 'lexusB2c', 'toyotaB2c'
]);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Timestamped snapshot id: 2026-09-09T14-30-05-123-ab12 (or legacy YYYY-MM-DD). */
const RTL_SNAPSHOT_ID_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}-\d{2}-\d{2}-\d{1,3}(?:-[a-z0-9]+)?)?$/i;
const PORT = Number(process.env.PORT) || 3000;
const DELIVERY_TEAM_PASSWORD = process.env.DELIVERY_TEAM_PASSWORD || process.env.DELIVERY_AGENT_PASSWORD || '1234';
const wsClients = new Set();

function regionSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function cleanAreaList(input) {
  const seen = new Set();
  return (Array.isArray(input) ? input : String(input || '').split(/[,|\n]/))
    .map((item) => String(item || '').trim())
    .filter((item) => item && !seen.has(item.toLowerCase()) && (seen.add(item.toLowerCase()) || true))
    .slice(0, 80);
}

function publicRegionRow(row) {
  const src = row && typeof row === 'object' ? row : REPORT_BUILTIN_REGIONS.esal;
  return {
    id: src.id,
    region: src.id,
    label: src.label,
    city: src.city,
    source: src.source,
    builtin: !!src.builtin,
    rtlAreas: Array.isArray(src.rtlAreas) ? src.rtlAreas.slice() : [],
    stockAreas: Array.isArray(src.stockAreas) ? src.stockAreas.slice() : [],
    ar: src.ar || '',
    tag: src.tag || String(src.label || src.id || '').toUpperCase(),
    image: src.image || ''
  };
}

function loadRegionCatalog() {
  const next = {
    esal: { ...REPORT_BUILTIN_REGIONS.esal },
    jubail: { ...REPORT_BUILTIN_REGIONS.jubail }
  };
  try {
    if (fs.existsSync(REPORT_REGION_CATALOG)) {
      const parsed = JSON.parse(fs.readFileSync(REPORT_REGION_CATALOG, 'utf8'));
      const extras = Array.isArray(parsed && parsed.regions) ? parsed.regions : [];
      extras.forEach((raw) => {
        const id = regionSlug(raw && (raw.id || raw.city || raw.label));
        if (!id || next[id] || id === 'esal' || id === 'jubail') return;
        next[id] = {
          id,
          label: String(raw.label || raw.city || id).trim().slice(0, 60) || id,
          city: String(raw.city || raw.label || id).trim().slice(0, 60) || id,
          source: String(raw.source || raw.label || id).trim().slice(0, 80) || id,
          builtin: false,
          rtlAreas: cleanAreaList(raw.rtlAreas),
          stockAreas: cleanAreaList(raw.stockAreas),
          ar: String(raw.ar || '').trim().slice(0, 80),
          tag: String(raw.tag || raw.label || id).trim().slice(0, 40).toUpperCase(),
          image: String(raw.image || '').trim().slice(0, 180)
        };
      });
      ['esal', 'jubail'].forEach((id) => {
        const over = extras.find((row) => regionSlug(row && row.id) === id);
        if (!over) return;
        next[id] = {
          ...next[id],
          label: String(over.label || next[id].label).trim().slice(0, 60) || next[id].label,
          city: String(over.city || next[id].city).trim().slice(0, 60) || next[id].city,
          source: String(over.source || next[id].source).trim().slice(0, 80) || next[id].source,
          rtlAreas: cleanAreaList(over.rtlAreas).length ? cleanAreaList(over.rtlAreas) : next[id].rtlAreas,
          stockAreas: cleanAreaList(over.stockAreas).length ? cleanAreaList(over.stockAreas) : next[id].stockAreas,
          ar: String(over.ar || next[id].ar).trim().slice(0, 80),
          tag: String(over.tag || next[id].tag).trim().slice(0, 40)
        };
      });
    }
  } catch {
    /* keep builtins */
  }
  REPORT_REGIONS = next;
  return REPORT_REGIONS;
}

function saveRegionCatalog() {
  if (!fs.existsSync(REPORT_SHEET_DIR)) fs.mkdirSync(REPORT_SHEET_DIR, { recursive: true });
  const extras = Object.keys(REPORT_REGIONS).map((id) => publicRegionRow(REPORT_REGIONS[id]));
  const tmp = `${REPORT_REGION_CATALOG}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ regions: extras }, null, 2), 'utf8');
  fs.renameSync(tmp, REPORT_REGION_CATALOG);
}

function reportAdminPasswordOk(password) {
  const given = String(password || '');
  return given === (process.env.END_OF_MONTH_PASSWORD || '1234') || given === END_OF_MONTH_PASSWORD;
}

function reportKhayriDeleteOk(body) {
  const user = String((body && (body.username || body.userId || body.user)) || '').trim().toLowerCase();
  const password = String((body && body.password) || '');
  if (user !== 'khayri') return false;
  return password === 'khayri' || reportAdminPasswordOk(password);
}

function htmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function reservedPageFiles(id) {
  return {
    employee: path.join(ROOT, `reserved-orders-${id}.html`),
    admin: path.join(ROOT, `reserved-orders-admin-${id}.html`)
  };
}

function writeReservedPagesForRegion(id) {
  const regionId = normReportRegion(id);
  if (!regionId || regionId === REPORT_MAIN_REGION || regionId === 'jubail') return;
  const info = REPORT_REGIONS[regionId] || {};
  const label = String(info.label || info.city || regionId);
  const source = String(info.source || label);
  const files = reservedPageFiles(regionId);
  const empTpl = path.join(ROOT, 'reserved-orders-jubail.html');
  const adminTpl = path.join(ROOT, 'reserved-orders-admin-jubail.html');
  if (!fs.existsSync(empTpl) || !fs.existsSync(adminTpl)) return;
  const empCfg = `window.RO_CONFIG = { region:${JSON.stringify(regionId)}, api:${JSON.stringify('/api/reserved-orders-' + regionId)}, label:${JSON.stringify(label)}, source:${JSON.stringify(source)}, employeePage:${JSON.stringify('reserved-orders-' + regionId + '.html')}, adminPage:${JSON.stringify('reserved-orders-admin-' + regionId + '.html')}, useAdminPushFiles:true };`;
  const adminCfg = `window.RO_CONFIG = { region:${JSON.stringify(regionId)}, api:${JSON.stringify('/api/reserved-orders-' + regionId)}, label:${JSON.stringify(label)}, source:${JSON.stringify(source)}, employeePage:${JSON.stringify('reserved-orders-' + regionId + '.html')}, adminPage:${JSON.stringify('reserved-orders-admin-' + regionId + '.html')} };`;
  const rewrite = (html, cfg, title) => html
    .replace(/<title>[^<]*<\/title>/, `<title>${htmlEscape(title)}</title>`)
    .replace(/window\.RO_CONFIG = \{[^;]*\};/, cfg)
    .replace(/reserved-orders-admin-jubail\.html/g, `reserved-orders-admin-${regionId}.html`)
    .replace(/reserved-orders-jubail\.html/g, `reserved-orders-${regionId}.html`)
    .replace(/bo-order-lookup-jubail\.html/g, 'hub.html')
    .replace(/bo-data-admin-jubail\.html/g, 'hub.html')
    .replace(/Jubail Center/g, htmlEscape(label))
    .replace(/EAST region/g, htmlEscape(source))
    .replace(/Jubail/g, htmlEscape(info.city || label));
  fs.writeFileSync(files.employee, rewrite(fs.readFileSync(empTpl, 'utf8'), empCfg, `Reserved Orders · ${label}`), 'utf8');
  fs.writeFileSync(files.admin, rewrite(fs.readFileSync(adminTpl, 'utf8'), adminCfg, `Reserved Orders Admin · ${label}`), 'utf8');
}

function deleteReservedPagesForRegion(id) {
  const regionId = String(id || '').trim().toLowerCase();
  if (!regionId || regionId === REPORT_MAIN_REGION || regionId === 'jubail') return;
  const files = reservedPageFiles(regionId);
  [files.employee, files.admin].forEach((fp) => {
    try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch { /* ignore */ }
  });
}

function syncRegionReservedStaff(region, targets) {
  const id = normReportRegion(region);
  if (!id || id === REPORT_MAIN_REGION || id === 'jubail') return;
  const hub = reservedRegionHubs[id];
  if (!hub || typeof hub.syncStaffFromAdminTargets !== 'function') return;
  try { hub.syncStaffFromAdminTargets(targets); } catch (err) {
    console.error('[reserved-orders] staff sync', id, err.message || err);
  }
}

function ensureReportSheetDirs() {
  if (!fs.existsSync(REPORT_SHEET_DIR)) fs.mkdirSync(REPORT_SHEET_DIR, { recursive: true });
  if (!fs.existsSync(REPORT_SHEET_FILES)) fs.mkdirSync(REPORT_SHEET_FILES, { recursive: true });
  loadRegionCatalog();
  Object.keys(REPORT_REGIONS).forEach((id) => {
    if (id === REPORT_MAIN_REGION) return;
    const dir = path.join(REPORT_SHEET_DIR, 'regions', id, 'files');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });
  const liveFiles = reportSheetFilesDir(activeReportRegion());
  if (liveFiles && !fs.existsSync(liveFiles)) fs.mkdirSync(liveFiles, { recursive: true });
}

function normReportRegion(id) {
  const key = String(id == null ? '' : id).trim().toLowerCase();
  return REPORT_REGIONS[key] ? key : '';
}

function isMainReportRegion(id) {
  return (normReportRegion(id) || REPORT_MAIN_REGION) === REPORT_MAIN_REGION;
}

function publicReportRegion(id) {
  const key = normReportRegion(id) || REPORT_MAIN_REGION;
  const row = publicRegionRow(REPORT_REGIONS[key]);
  return {
    region: row.id,
    label: row.label,
    city: row.city,
    source: row.source,
    builtin: row.builtin,
    rtlAreas: row.rtlAreas,
    stockAreas: row.stockAreas,
    ar: row.ar,
    tag: row.tag,
    image: row.image
  };
}

function activeReportRegion() {
  if (liveReportRegionCache && REPORT_REGIONS[liveReportRegionCache]) return liveReportRegionCache;
  try {
    if (fs.existsSync(REPORT_REGION_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(REPORT_REGION_FILE, 'utf8'));
      const id = normReportRegion(parsed && parsed.region);
      if (id) {
        liveReportRegionCache = id;
        return id;
      }
    }
  } catch {
    /* keep default */
  }
  liveReportRegionCache = REPORT_MAIN_REGION;
  return REPORT_MAIN_REGION;
}

function writeLiveReportRegion(id) {
  const region = normReportRegion(id);
  if (!region) return false;
  if (!fs.existsSync(REPORT_SHEET_DIR)) fs.mkdirSync(REPORT_SHEET_DIR, { recursive: true });
  const tmp = `${REPORT_REGION_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ region }, null, 2), 'utf8');
  fs.renameSync(tmp, REPORT_REGION_FILE);
  liveReportRegionCache = region;
  return true;
}

function reportSheetMetaPath(region) {
  const id = normReportRegion(region) || activeReportRegion();
  if (id === REPORT_MAIN_REGION) return REPORT_SHEET_META;
  return path.join(REPORT_SHEET_DIR, 'regions', id, 'meta.json');
}

function reportSheetFilesDir(region) {
  const id = normReportRegion(region) || activeReportRegion();
  if (id === REPORT_MAIN_REGION) return REPORT_SHEET_FILES;
  return path.join(REPORT_SHEET_DIR, 'regions', id, 'files');
}

function reportRegionDir(region) {
  const id = normReportRegion(region) || activeReportRegion();
  if (id === REPORT_MAIN_REGION) return REPORT_SHEET_DIR;
  return path.join(REPORT_SHEET_DIR, 'regions', id);
}

function regionFromReq(req) {
  const body = req && req.body && req.body.region;
  const query = req && req.query && req.query.region;
  return normReportRegion(body || query) || activeReportRegion();
}

function sanitizeAllocationSuffixes(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const out = {};
  Object.keys(input).forEach((key) => {
    const id = String(key || '').trim().slice(0, 80);
    const name = String(input[key] == null ? '' : input[key]).trim().slice(0, 40);
    if (!id || !name) return;
    out[id] = name;
  });
  return out;
}

function sanitizeAllocationCatalog(input) {
  if (!Array.isArray(input)) return null;
  const buckets = { PC: [], CV: [], SUV: [] };
  input.forEach((segment) => {
    const key = String(segment && segment.seg ? segment.seg : '').toUpperCase();
    if (!buckets[key]) return;
    const seen = new Set();
    const products = Array.isArray(segment.products) ? segment.products : [];
    products.slice(0, 40).forEach((prod) => {
      const name = String(prod && prod.name ? prod.name : '').trim().slice(0, 40);
      if (!name) return;
      const nameKey = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if (!nameKey || seen.has(nameKey)) return;
      seen.add(nameKey);
      const sfxSeen = new Set();
      const items = [];
      (Array.isArray(prod.items) ? prod.items : []).slice(0, 40).forEach((item) => {
        const sfx = String(item && item.sfx ? item.sfx : '').trim().slice(0, 40);
        const sfxKey = sfx.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        if (!sfx || !sfxKey || sfxSeen.has(sfxKey)) return;
        sfxSeen.add(sfxKey);
        items.push({
          sfx,
          defaultVal: Math.max(0, Math.round(Number(item.defaultVal) || 0)),
        });
      });
      buckets[key].push({
        name,
        items: items.length ? items : [{ sfx: 'AA', defaultVal: 0 }],
      });
    });
  });
  return [
    { seg: 'PC', products: buckets.PC },
    { seg: 'CV', products: buckets.CV },
    { seg: 'SUV', products: buckets.SUV },
  ];
}

function positiveOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const CHANNEL_TARGET_IDS = ['lexus', 'telesales', 'b2c', 'guest', 'khafji', 'jubail', 'jubail3', 'hafr'];

function sanitizeChannelTargets(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  CHANNEL_TARGET_IDS.forEach((id) => {
    const n = Math.round(Number(src[id]) || 0);
    out[id] = Number.isFinite(n) && n > 0 ? n : 0;
  });
  return out;
}

const REPORT_VIEWER_IDS = ['mohammed', 'ziyad'];
const REPORT_VIEWER_DASHBOARDS = [
  'summary', 'salesreport', 'ytdsales', 'gec', 'contact', 'evaluation', 'delivery', 'lexus', 'b2c',
  'bodashboard', 'boerrors', 'boallocstock', 'plantracker', 'zonetracker', 'reservedvehicles'
];
const REPORT_VIEWER_PUSH_AREAS = [
  'backorder', 'rtl', 'central', 'sales', 'cancelled', 'accessories', 'gec-file', 'gecVisitors',
  'lexusB2c', 'toyotaB2c', 'reserved', 'contact', 'ytd', 'targets', 'allocation', 'gec',
  'bonotifications'
];
const REPORT_USERS_FILE = path.join(REPORT_SHEET_DIR, 'users.json');
const REPORT_BUILTIN_ADMIN = Object.freeze({
  id: 'khayri',
  username: 'khayri',
  password: 'khayri',
  name: 'Khayri',
  role: 'admin',
  title: 'Admin · Full access',
  initial: 'K',
  active: true
});
const DEFAULT_REPORT_VIEWERS = Object.freeze([
  {
    id: 'mohammed', username: 'mohammed', password: 'mohammed',
    name: 'Mohammed Alghamdi', role: 'viewer', title: 'Viewer', initial: 'M', active: true
  },
  {
    id: 'ziyad', username: 'ziyad', password: 'ziyad',
    name: 'Ziyad Al Ghamdi', role: 'viewer', title: 'Viewer', initial: 'Z', active: true
  }
]);

function uniqueAllowedList(list, allowed) {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map((x) => String(x || '').trim())
    .filter((x) => allowed.has(x) && !seen.has(x) && (seen.add(x) || true));
}

function reportUserSlug(name, used) {
  let base = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'user';
  if (base === 'khayri') base = 'viewer';
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

/** Passwords are kept as a scrypt hash ("s1$salt$hash"), never as text. */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `s1$${salt}$${crypto.scryptSync(String(password), salt, 32).toString('hex')}`;
}
function passwordMatches(password, pass) {
  const [kind, salt, hash] = String(pass || '').split('$');
  if (kind !== 's1' || !salt || !hash) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(String(password), salt, 32), Buffer.from(hash, 'hex'));
}

function sanitizeReportViewer(raw, used, fallback) {
  const name = String((raw && (raw.name || raw.username)) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) return null;
  let username = String((raw && raw.username) || name).trim().toLowerCase().replace(/\s+/g, '').slice(0, 40);
  if (!username || username === 'khayri') return null;
  const given = String((raw && raw.password) || (raw && raw.pass ? '' : fallback && fallback.password) || '').slice(0, 80);
  const pass = given ? hashPassword(given) : String((raw && raw.pass) || '');
  if (!pass) return null;
  // The first passwords of a new system are the same as the name. Khayri's page asks to change them.
  const weak = given ? given.toLowerCase() === username || given.length < 6 : !!raw.weak;
  let id = String((raw && raw.id) || '').trim().toLowerCase().slice(0, 80);
  if (!id || used.has(id) || id === 'khayri') id = reportUserSlug(username, used);
  else used.add(id);
  const initial = String((raw && raw.initial) || name).trim().slice(0, 1).toUpperCase() || 'U';
  return {
    id,
    username,
    pass,
    weak,
    name,
    role: 'viewer',
    title: 'Viewer',
    initial,
    active: raw && raw.active === false ? false : true
  };
}

function sanitizeReportViewers(rawList) {
  const used = new Set(['khayri']);
  const seenUser = new Set(['khayri']);
  const out = [];
  const list = Array.isArray(rawList) ? rawList : [];
  const fallbackById = new Map(DEFAULT_REPORT_VIEWERS.map((u) => [u.id, u]));
  list.forEach((item) => {
    const user = sanitizeReportViewer(item, used, fallbackById.get(String((item && item.id) || '')));
    if (!user) return;
    if (seenUser.has(user.username)) return;
    seenUser.add(user.username);
    out.push(user);
  });
  return out;
}

function loadReportViewers() {
  try {
    if (fs.existsSync(REPORT_USERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(REPORT_USERS_FILE, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed && parsed.users);
      if (Array.isArray(list)) {
        // An older file still has the passwords as text. It is saved again with hashes.
        return list.some((u) => u && u.password) ? saveReportViewers(list) : sanitizeReportViewers(list);
      }
    }
  } catch { /* seed defaults */ }
  return saveReportViewers(DEFAULT_REPORT_VIEWERS);
}

function saveReportViewers(list) {
  ensureReportSheetDirs();
  const next = sanitizeReportViewers(list);
  const tmp = `${REPORT_USERS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ users: next }, null, 2), 'utf8');
  fs.renameSync(tmp, REPORT_USERS_FILE);
  return next;
}

function reportViewerIds() {
  const ids = loadReportViewers().filter((u) => u.active !== false).map((u) => u.id);
  return ids.length ? ids : REPORT_VIEWER_IDS.slice();
}

function publicReportUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    title: user.title,
    initial: user.initial
  };
}
/** What Khayri sees: everything except the password. */
const reportUserRow = (user) => ({ ...publicReportUser(user), weak: !!user.weak, active: user.active !== false });

function findReportUser(username) {
  const key = String(username || '').trim().toLowerCase();
  if (!key) return null;
  if (key === REPORT_BUILTIN_ADMIN.username || key === REPORT_BUILTIN_ADMIN.id) return REPORT_BUILTIN_ADMIN;
  return loadReportViewers().find((u) => u.active !== false && (u.username === key || u.id === key)) || null;
}

function sanitizeAccessBlock(raw, viewAllowed, pushAllowed) {
  const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    view: uniqueAllowedList(row.view != null ? row.view : row.dashboards, viewAllowed),
    push: uniqueAllowedList(row.push, pushAllowed)
  };
}

function sanitizeUserAccessRow(raw) {
  const viewAllowed = new Set(REPORT_VIEWER_DASHBOARDS);
  const pushAllowed = new Set(REPORT_VIEWER_PUSH_AREAS);
  const regionAllowed = new Set(Object.keys(REPORT_REGIONS));
  if (Array.isArray(raw)) {
    const view = uniqueAllowedList(raw, viewAllowed);
    const block = { view, push: [] };
    return { regions: ['esal', 'jubail'], view, push: [], esal: { ...block, view: view.slice() }, jubail: { ...block, view: view.slice() } };
  }
  const row = raw && typeof raw === 'object' ? raw : {};
  const view = uniqueAllowedList(row.view != null ? row.view : row.dashboards, viewAllowed);
  const push = uniqueAllowedList(row.push, pushAllowed);
  const esal = sanitizeAccessBlock(row.esal, viewAllowed, pushAllowed);
  const jubail = sanitizeAccessBlock(row.jubail, viewAllowed, pushAllowed);
  const hasLegacy = view.length || push.length;
  if (!row.esal && hasLegacy) {
    esal.view = view.slice();
    esal.push = push.slice();
  }
  if (!row.jubail && hasLegacy) {
    jubail.view = view.slice();
    jubail.push = push.slice();
  }
  let regions = uniqueAllowedList(row.regions, regionAllowed);
  if (!regions.length) {
    if (esal.view.length || esal.push.length) regions.push('esal');
    if (jubail.view.length || jubail.push.length) regions.push('jubail');
    if (!regions.length && hasLegacy) regions = ['esal', 'jubail'];
  }
  const out = { regions, view, push, esal, jubail, merge: row.merge === true };
  Object.keys(REPORT_REGIONS).forEach((id) => {
    if (id === 'esal' || id === 'jubail') return;
    out[id] = sanitizeAccessBlock(row[id], viewAllowed, pushAllowed);
    if ((out[id].view.length || out[id].push.length) && !regions.includes(id)) regions.push(id);
  });
  out.regions = regions;
  return out;
}

function sanitizeViewerAccess(input, ids) {
  const out = {};
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const explicit = Array.isArray(ids);
  const viewerIds = new Set(explicit ? ids : reportViewerIds());
  if (!explicit) {
    Object.keys(src).forEach((id) => {
      const key = String(id || '').trim();
      if (key && key !== 'khayri') viewerIds.add(key);
    });
  }
  viewerIds.forEach((id) => {
    out[id] = sanitizeUserAccessRow(src[id]);
  });
  return out;
}

function defaultReportSheetMeta() {
  return {
    at: 0,
    targetsAt: 0,
    slots: [],
    hasSales: false,
    hasCancelled: false,
    targets: [],
    accessoriesSettled: 0,
    workingDays: 22,
    channelTargets: sanitizeChannelTargets(null),
    allocationValues: {},
    allocationSuffixes: {},
    allocationCatalog: null,
    gecSlaMinutes: 5,
    gecControl: null,
    gecControlAt: 0,
    boErrorRules: [],
    boErrorRulesAt: 0,
    fileNames: {},
    viewerAccess: sanitizeViewerAccess(null),
    viewerAccessAt: 0
  };
}

const GEC_CONTROL_GROUPS = ['visitor', 'lead', 'conversion'];

/** Admin → GEC CONTROL rules: { visitor, lead, conversion: [{ name, enabled }], callOperator } or null when invalid. */
function sanitizeGecControl(input) {
  if (!input || typeof input !== 'object') return null;
  if (!GEC_CONTROL_GROUPS.some((g) => Array.isArray(input[g]))) return null;
  const out = {};
  for (const g of GEC_CONTROL_GROUPS) {
    const seen = new Set();
    out[g] = (Array.isArray(input[g]) ? input[g] : [])
      .map((x) => (typeof x === 'string' ? { name: x, enabled: true } : x))
      .filter((x) => x && typeof x === 'object')
      .map((x) => ({ name: String(x.name == null ? '' : x.name).replace(/\s+/g, ' ').trim().slice(0, 80), enabled: x.enabled !== false }))
      .filter((x) => {
        const k = x.name.toLowerCase();
        if (!k || seen.has(k)) return false;
        seen.add(k);
        return true;
      })
      .slice(0, 80);
  }
  const callOp = String(input.callOperator == null ? '' : input.callOperator).replace(/\s+/g, ' ').trim().slice(0, 80);
  out.callOperator = callOp || 'Ghadeer';
  return out;
}

function broadcastGecControlUpdate(at) {
  const payload = JSON.stringify({ type: 'gec_control_updated', at: at || Date.now() });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch {
        /* ignore */
      }
    }
  }
}

function loadReportSheetMeta(region) {
  ensureReportSheetDirs();
  const fp = reportSheetMetaPath(region);
  try {
    if (!fs.existsSync(fp)) return defaultReportSheetMeta();
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return { ...defaultReportSheetMeta(), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch {
    return defaultReportSheetMeta();
  }
}

function saveReportSheetMeta(meta, region) {
  const id = normReportRegion(region) || (meta && meta.region && normReportRegion(meta.region)) || activeReportRegion();
  const fp = reportSheetMetaPath(id);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}

function reportSlotId(slot) {
  const key = String(slot || '').trim().toLowerCase();
  return REPORT_SLOT_IDS.find((id) => id.toLowerCase() === key) || null;
}

function reportSheetFilePath(slot, region) {
  const id = reportSlotId(slot);
  if (!id) return null;
  const dir = reportSheetFilesDir(region);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, id);
}

const reservedOrdersApi = require('./reserved-orders-core');
let reservedOrdersHub = null;
let reservedOrdersJubailHub = null;
function broadcastReservedOrdersUpdate(updatedAt) {
  const payload = JSON.stringify({ type: 'reserved_orders_updated', updatedAt: updatedAt || '' });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try { client.send(payload); } catch { /* ignore */ }
    }
  }
}
function broadcastReservedJubailUpdate(updatedAt) {
  const payload = JSON.stringify({ type: 'reserved_orders_updated', region: 'jubail', updatedAt: updatedAt || '' });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try { client.send(payload); } catch { /* ignore */ }
    }
  }
}
function broadcastAnnouncementUpdate() {
  const payload = JSON.stringify({ type: 'announcement_updated', at: Date.now() });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try { client.send(payload); } catch { /* ignore */ }
    }
  }
}
function saveReservedFilesToReportSheet(files, region = REPORT_MAIN_REGION) {
  const { esalesBuffer, esalesName, boBuffer, boName, reservedBuffer, reservedName } = files || {};
  ensureReportSheetDirs();
  const id = normReportRegion(region) || REPORT_MAIN_REGION;
  fs.mkdirSync(reportSheetFilesDir(id), { recursive: true });
  const meta = loadReportSheetMeta(id);
  const fileNames = { ...(meta.fileNames || {}) };
  const slots = new Set(Array.isArray(meta.slots) ? meta.slots : []);
  if (esalesBuffer && esalesBuffer.length) {
    fs.writeFileSync(reportSheetFilePath('central', id), esalesBuffer);
    fileNames.central = String(esalesName || fileNames.central || 'Stock E-Sales');
    slots.add('central');
  }
  if (boBuffer && boBuffer.length) {
    fs.writeFileSync(reportSheetFilePath('backorder', id), boBuffer);
    fileNames.backorder = String(boName || fileNames.backorder || 'Back Order');
    slots.add('backorder');
  }
  if (reservedBuffer && reservedBuffer.length) {
    fs.writeFileSync(reportSheetFilePath('reserved', id), reservedBuffer);
    fileNames.reserved = String(reservedName || fileNames.reserved || 'Reserved File');
    slots.add('reserved');
  }
  const at = Date.now();
  const next = {
    ...meta,
    at,
    slots: REPORT_SLOT_IDS.filter((slot) => slots.has(slot)),
    hasSales: slots.has('sales'),
    hasCancelled: slots.has('cancelled'),
    fileNames
  };
  saveReportSheetMeta(next, id);
  if (id === activeReportRegion()) broadcastReportSheetUpdate(at);
  return { at, central: fileNames.central || '', backorder: fileNames.backorder || '', reserved: fileNames.reserved || '' };
}

function refreshReservedOrdersFromAdminPush(fileNames) {
  if (!reservedOrdersHub) return null;
  const esalesPath = reportSheetFilePath('central', REPORT_MAIN_REGION);
  if (!esalesPath || !fs.existsSync(esalesPath)) return null;
  const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
  const rtlPath = reportSheetFilePath('rtl', REPORT_MAIN_REGION);
  const reservedPath = reportSheetFilePath('reserved', REPORT_MAIN_REGION);
  const names = fileNames || {};
  const salesPath = reportSheetFilePath('sales', REPORT_MAIN_REGION);
  return reservedOrdersHub.refreshFromBuffers(
    fs.readFileSync(esalesPath),
    boPath && fs.existsSync(boPath) ? fs.readFileSync(boPath) : null,
    {
      esalesName: names.central || 'E-Sales',
      boName: names.backorder || 'Back Order',
      rtlBuffer: rtlPath && fs.existsSync(rtlPath) ? fs.readFileSync(rtlPath) : null,
      salesBuffer: salesPath && fs.existsSync(salesPath) ? fs.readFileSync(salesPath) : null,
      reservedBuffer: reservedPath && fs.existsSync(reservedPath) ? fs.readFileSync(reservedPath) : null,
      source: 'report-sheet-admin',
      actor: { name: 'Admin · Report Sheet' }
    }
  );
}

function broadcastReportSheetUpdate(at) {
  const payload = JSON.stringify({ type: 'report_sheet_updated', at: at || Date.now() });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch {
        /* ignore */
      }
    }
  }
}

function clearReportSheetFiles(region) {
  ensureReportSheetDirs();
  // Slot files only — NEVER touch rtlDailyDir() historical archive.
  for (const id of REPORT_SLOT_IDS) {
    const fp = reportSheetFilePath(id, region);
    if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
  }
}

function broadcastReportSheetRegionChanged(region) {
  const payload = JSON.stringify({ type: 'report_sheet_region_changed', region: normReportRegion(region) || activeReportRegion() });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch {
        /* ignore */
      }
    }
  }
}

function decorateReportSheetMeta(meta, region) {
  const id = normReportRegion(region) || activeReportRegion();
  const live = activeReportRegion();
  const pub = publicReportRegion(id);
  const esal = loadReportSheetMeta(REPORT_MAIN_REGION);
  return {
    at: meta.at || 0,
    targetsAt: meta.targetsAt || meta.at || 0,
    slots: Array.isArray(meta.slots) ? meta.slots : [],
    hasSales: !!meta.hasSales,
    hasCancelled: !!meta.hasCancelled,
    targets: Array.isArray(meta.targets) ? meta.targets : [],
    accessoriesSettled: Number(meta.accessoriesSettled) || 0,
    workingDays: Math.max(1, Number(meta.workingDays) || 22),
    channelTargets: sanitizeChannelTargets(meta.channelTargets),
    allocationValues: meta.allocationValues && typeof meta.allocationValues === 'object'
      ? meta.allocationValues
      : {},
    allocationSuffixes: sanitizeAllocationSuffixes(meta.allocationSuffixes),
    allocationCatalog: sanitizeAllocationCatalog(meta.allocationCatalog),
    gecSlaMinutes: positiveOr(meta.gecSlaMinutes, 5),
    gecControl: sanitizeGecControl(meta.gecControl),
    gecControlAt: Number(meta.gecControlAt) || 0,
    boErrorRules: Array.isArray(meta.boErrorRules) ? meta.boErrorRules : [],
    boErrorRulesAt: Number(meta.boErrorRulesAt) || 0,
    fileNames: meta.fileNames && typeof meta.fileNames === 'object' ? meta.fileNames : {},
    viewerAccess: sanitizeViewerAccess(esal.viewerAccess),
    viewerAccessAt: Number(esal.viewerAccessAt) || 0,
    region: pub.region,
    label: pub.label,
    city: pub.city,
    source: pub.source,
    live: id === live,
    liveRegion: live
  };
}

function regionStatusRow(id) {
  const pub = publicReportRegion(id);
  const meta = loadReportSheetMeta(id);
  const live = activeReportRegion();
  return {
    ...pub,
    live: id === live,
    at: Number(meta.at) || 0,
    slots: Array.isArray(meta.slots) ? meta.slots : [],
    fileNames: meta.fileNames && typeof meta.fileNames === 'object' ? meta.fileNames : {}
  };
}

function copyDirSync(src, dest) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  fs.readdirSync(src, { withFileTypes: true }).forEach((entry) => {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirSync(from, to);
    else fs.copyFileSync(from, to);
  });
}

function saveRegionCopy(id, reason) {
  const region = normReportRegion(id);
  if (!region) return null;
  if (!fs.existsSync(REPORT_REGION_COPIES)) fs.mkdirSync(REPORT_REGION_COPIES, { recursive: true });
  const copyId = `${region}-${Date.now()}`;
  const dest = path.join(REPORT_REGION_COPIES, copyId);
  fs.mkdirSync(dest, { recursive: true });
  const row = publicRegionRow(REPORT_REGIONS[region]);
  fs.writeFileSync(path.join(dest, 'region.json'), JSON.stringify({ ...row, reason: reason || 'save', savedAt: Date.now() }, null, 2), 'utf8');
  const metaPath = reportSheetMetaPath(region);
  if (fs.existsSync(metaPath)) fs.copyFileSync(metaPath, path.join(dest, 'meta.json'));
  copyDirSync(reportSheetFilesDir(region), path.join(dest, 'files'));
  return { id: copyId, region, label: row.label, city: row.city, savedAt: Date.now(), reason: reason || 'save' };
}

function listRegionCopies() {
  if (!fs.existsSync(REPORT_REGION_COPIES)) return [];
  return fs.readdirSync(REPORT_REGION_COPIES, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fp = path.join(REPORT_REGION_COPIES, entry.name, 'region.json');
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        return {
          id: entry.name,
          region: parsed.id || parsed.region || '',
          label: parsed.label || '',
          city: parsed.city || '',
          savedAt: Number(parsed.savedAt) || 0,
          reason: parsed.reason || 'save',
          builtin: !!parsed.builtin
        };
      } catch {
        return { id: entry.name, region: '', label: entry.name, city: '', savedAt: 0, reason: 'save' };
      }
    })
    .sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
}

let regionAreasCache = { at: 0, data: null };

function collectRegionAreas() {
  if (regionAreasCache.data && Date.now() - regionAreasCache.at < 20000) return regionAreasCache.data;
  const rtl = new Set();
  const stock = new Set();
  Object.keys(REPORT_REGIONS).forEach((regionId) => {
    try {
      rtlRegionAls.run(regionId, () => {
        const index = loadRtlDailyIndex();
        const snaps = Array.isArray(index.snapshots) ? index.snapshots.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)) : [];
        const latest = snaps[0];
        if (!latest || !latest.id) return;
        const fp = path.join(rtlDailyDir(regionId), `${latest.id}.json`);
        if (!fs.existsSync(fp)) return;
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        (Array.isArray(parsed.vehicles) ? parsed.vehicles : []).forEach((row) => {
          const area = String(row.vehicleSearchArea || row.searchAreaDesc || row.searchArea || '').trim();
          const loc = String(row.location || '').trim();
          if (area) rtl.add(area);
          if (loc) stock.add(loc);
        });
      });
    } catch {
      /* ignore scan errors */
    }
  });
  Object.keys(REPORT_REGIONS).forEach((id) => {
    ['rtl', 'central'].forEach((slot) => {
      const fp = reportSheetFilePath(slot, id);
      if (!fp || !fs.existsSync(fp)) return;
      try {
        const wb = XLSX.read(fs.readFileSync(fp), { type: 'buffer' });
        wb.SheetNames.forEach((name) => {
          const raw = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '' });
          let headerAt = raw.findIndex((row) => Array.isArray(row) && row.some((cell) => /search area|location|sharing level/i.test(String(cell || ''))));
          if (headerAt < 0) return;
          const headers = raw[headerAt].map((cell) => String(cell || '').trim());
          const areaIdx = headers.findIndex((h) => /search area desc|vehicle search area|search area/i.test(h));
          const locIdx = headers.findIndex((h) => /^(current location|location|allocated location)$/i.test(h));
          raw.slice(headerAt + 1).forEach((row) => {
            if (!Array.isArray(row)) return;
            if (areaIdx >= 0) {
              const area = String(row[areaIdx] || '').trim();
              if (area) {
                if (slot === 'central') stock.add(area);
                else rtl.add(area);
              }
            }
            if (locIdx >= 0) {
              const loc = String(row[locIdx] || '').trim();
              if (loc) stock.add(loc);
            }
          });
        });
      } catch {
        /* skip unreadable slot */
      }
    });
  });
  const data = {
    rtlAreas: [...rtl].sort((a, b) => a.localeCompare(b)),
    stockAreas: [...stock].sort((a, b) => a.localeCompare(b))
  };
  regionAreasCache = { at: Date.now(), data };
  return data;
}

function upsertCustomRegion(body, existingId) {
  loadRegionCatalog();
  const city = String(body.city || '').trim().slice(0, 60);
  const label = String(body.label || city).trim().slice(0, 60);
  if (!city || !label) {
    const err = new Error('City and name are required');
    err.status = 400;
    throw err;
  }
  let id = existingId ? normReportRegion(existingId) : regionSlug(body.id || city);
  if (!existingId) {
    if (!id) {
      const err = new Error('Could not make a region id from that city');
      err.status = 400;
      throw err;
    }
    if (REPORT_REGIONS[id]) {
      const err = new Error('That region already exists');
      err.status = 409;
      throw err;
    }
  } else if (!id) {
    const err = new Error('Unknown region');
    err.status = 400;
    throw err;
  }
  const prev = REPORT_REGIONS[id] || {};
  REPORT_REGIONS[id] = {
    id,
    label,
    city,
    source: String(body.source || prev.source || label).trim().slice(0, 80) || label,
    builtin: !!prev.builtin,
    rtlAreas: cleanAreaList(body.rtlAreas != null ? body.rtlAreas : prev.rtlAreas),
    stockAreas: cleanAreaList(body.stockAreas != null ? body.stockAreas : prev.stockAreas),
    ar: String(body.ar != null ? body.ar : (prev.ar || '')).trim().slice(0, 80),
    tag: String(body.tag || prev.tag || label).trim().slice(0, 40).toUpperCase(),
    image: String(body.image != null ? body.image : (prev.image || '')).trim().slice(0, 180)
  };
  saveRegionCatalog();
  regionAreasCache = { at: 0, data: null };
  const filesDir = reportSheetFilesDir(id);
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(path.join(reportRegionDir(id), 'rtl-daily', 'excel'), { recursive: true });
  fs.mkdirSync(path.join(reportRegionDir(id), 'rtl-daily', 'by-day'), { recursive: true });
  fs.mkdirSync(path.join(reportRegionDir(id), 'ytd-snapshots'), { recursive: true });
  fs.mkdirSync(path.join(reportRegionDir(id), 'reserved-orders'), { recursive: true });
  const meta = loadReportSheetMeta(id);
  if (!Number(meta.at)) saveReportSheetMeta(meta, id);
  try { mountReservedHubForRegion(id); } catch (err) {
    console.error('[reserved-orders] mount', id, err.message || err);
  }
  try { writeReservedPagesForRegion(id); } catch (err) {
    console.error('[reserved-orders] pages', id, err.message || err);
  }
  try { syncRegionReservedStaff(id, (loadReportSheetMeta(id).targets) || []); } catch (err) {
    console.error('[reserved-orders] staff', id, err.message || err);
  }
  return publicReportRegion(id);
}

/** RTL daily snapshots — isolated from live dashboard push (never clears with report-sheet). */
function ensureRtlDailyDirs() {
  ensureReportSheetDirs();
  if (!fs.existsSync(rtlDailyDir())) fs.mkdirSync(rtlDailyDir(), { recursive: true });
  if (!fs.existsSync(rtlDailyFilesDir())) fs.mkdirSync(rtlDailyFilesDir(), { recursive: true });
  const byDay = path.join(rtlDailyDir(), 'by-day');
  if (!fs.existsSync(byDay)) fs.mkdirSync(byDay, { recursive: true });
}

/** Stable active Excel+pointer for a calendar day (survives like Admin live rtl.xlsx). */
function rtlDailyByDayExcelPath(dateKey) {
  const key = normalizeDateKey(dateKey);
  if (!key) return '';
  return path.join(rtlDailyDir(), 'by-day', `${key}.xlsx`);
}

function rtlDailyByDayMetaPath(dateKey) {
  const key = normalizeDateKey(dateKey);
  if (!key) return '';
  return path.join(rtlDailyDir(), 'by-day', `${key}.json`);
}

function mirrorRtlActiveDayFiles(snap, excelPath) {
  if (!snap || !snap.date) return;
  ensureRtlDailyDirs();
  const metaFp = rtlDailyByDayMetaPath(snap.date);
  const xfp = rtlDailyByDayExcelPath(snap.date);
  if (metaFp) {
    const tmp = `${metaFp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      id: snap.id,
      date: snap.date,
      asOfDate: snap.asOfDate || snap.date,
      at: snap.at,
      count: snap.count,
      age0: snap.age0,
      fileName: snap.fileName || '',
      source: snap.source || '',
      excelSaved: Boolean(snap.excelSaved),
      archiveExcel: snap.excelSaved ? path.basename(rtlDailyExcelPath(snap.id) || '') : ''
    }, null, 2), 'utf8');
    fs.renameSync(tmp, metaFp);
  }
  if (excelPath && xfp && fs.existsSync(excelPath)) {
    const xtmp = `${xfp}.${process.pid}.tmp`;
    fs.copyFileSync(excelPath, xtmp);
    fs.renameSync(xtmp, xfp);
  }
}

/**
 * If index/snapshots were wiped on redeploy but by-day/*.xlsx mirrors remain
 * (same durable folder as Admin live files), rebuild active days from those Excels.
 * Fast path: skip Excel scans when every by-day file already has a live snapshot.
 */
function rehydrateRtlFromByDayMirrors() {
  ensureRtlDailyDirs();
  const byDayDir = path.join(rtlDailyDir(), 'by-day');
  if (!fs.existsSync(byDayDir)) return { restored: 0 };
  let names = [];
  try {
    names = fs.readdirSync(byDayDir);
  } catch {
    return { restored: 0 };
  }
  const index = loadRtlDailyIndex();
  const need = [];

  for (const name of names) {
    const m = /^(\d{4}-\d{2}-\d{2})\.xlsx$/i.exec(String(name || ''));
    if (!m) continue;
    const dateKey = m[1];
    if (!isValidRtlDateKey(dateKey)) continue;
    const activeId = resolveRtlActiveIdForDay(dateKey, index);
    if (activeId) {
      const snapPath = rtlDailySnapshotPath(activeId);
      if (snapPath && fs.existsSync(snapPath)) continue;
    }
    const xfp = rtlDailyByDayExcelPath(dateKey);
    if (!xfp || !fs.existsSync(xfp)) continue;
    need.push(dateKey);
  }

  if (!need.length) return { restored: 0 };

  let restored = 0;
  for (const dateKey of need) {
    const xfp = rtlDailyByDayExcelPath(dateKey);
    if (!xfp || !fs.existsSync(xfp)) continue;
    let meta = null;
    const metaFp = rtlDailyByDayMetaPath(dateKey);
    if (metaFp && fs.existsSync(metaFp)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaFp, 'utf8'));
      } catch {
        meta = null;
      }
    }
    try {
      const buf = fs.readFileSync(xfp);
      const vehicles = scanRtlStockBuffer(buf, { firstSheetOnly: true });
      if (!vehicles.length) continue;
      persistRtlDailySnapshot({
        dateKey,
        vehicles,
        fileName: (meta && meta.fileName) || `${dateKey}.xlsx`,
        source: (meta && meta.source) || 'by-day-rehydrate',
        excelBuffer: buf,
        at: Number(meta && meta.at) || Date.now()
      });
      restored += 1;
    } catch (err) {
      console.error('[rtl-daily] by-day rehydrate failed', dateKey, err);
    }
  }
  return { restored };
}

function normalizeDateKey(value) {
  const s = String(value || '').trim();
  if (DATE_KEY_RE.test(s)) return s;
  return '';
}

function normalizeRtlSnapshotId(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (RTL_SNAPSHOT_ID_RE.test(s)) return s;
  return '';
}

function riyadhDateTimeParts(ms) {
  const d = new Date(Number(ms) || Date.now());
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(d);
  const get = (type) => parts.find((p) => p.type === type)?.value || '00';
  return {
    dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    hh: get('hour'),
    mm: get('minute'),
    ss: get('second'),
    ms: String(d.getMilliseconds()).padStart(3, '0')
  };
}

function makeRtlSnapshotId(at) {
  const t = Number(at) || Date.now();
  const p = riyadhDateTimeParts(t);
  const rand = Math.random().toString(36).slice(2, 6);
  return `${p.dateKey}T${p.hh}-${p.mm}-${p.ss}-${p.ms}-${rand}`;
}

function rtlDailySnapshotPath(idOrDate) {
  const id = normalizeRtlSnapshotId(idOrDate) || normalizeDateKey(idOrDate);
  if (!id) return null;
  return path.join(rtlDailyDir(), `${id}.json`);
}

function rtlDailyExcelPath(id) {
  const key = normalizeRtlSnapshotId(id);
  if (!key) return null;
  return path.join(rtlDailyFilesDir(), `${key}.xlsx`);
}

function migrateLegacyRtlDailyDir() {
  if (rtlRegionId() !== REPORT_MAIN_REGION) return;
  const destDir = rtlDailyDir(REPORT_MAIN_REGION);
  if (!LEGACY_RTL_DAILY_DIR || LEGACY_RTL_DAILY_DIR === destDir) return;
  if (!fs.existsSync(LEGACY_RTL_DAILY_DIR)) return;
  ensureRtlDailyDirs();
  let names = [];
  try {
    names = fs.readdirSync(LEGACY_RTL_DAILY_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name || name.startsWith('.')) continue;
    const src = path.join(LEGACY_RTL_DAILY_DIR, name);
    const dest = path.join(destDir, name);
    try {
      const st = fs.statSync(src);
      if (!st.isFile()) continue;
      if (fs.existsSync(dest)) continue;
      fs.copyFileSync(src, dest);
    } catch {
      /* ignore one file */
    }
  }
}

function readRtlSnapshotFile(fp, fallbackId) {
  if (!fp || !fs.existsSync(fp)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    const vehicles = Array.isArray(parsed.vehicles)
      ? parsed.vehicles.map(sanitizeRtlVehicle).filter(Boolean)
      : [];
    const id = normalizeRtlSnapshotId(parsed.id)
      || normalizeRtlSnapshotId(fallbackId)
      || normalizeDateKey(parsed.date)
      || normalizeDateKey(fallbackId)
      || '';
    if (!id) return null;
    const date = normalizeDateKey(parsed.date) || (DATE_KEY_RE.test(id.slice(0, 10)) ? id.slice(0, 10) : '');
    // Ages in a day file are relative to the schedule day it is assigned to (not upload time).
    const asOfDate = normalizeDateKey(parsed.asOfDate) || date;
    return {
      id,
      date,
      asOfDate,
      at: Number(parsed.at) || 0,
      fileName: String(parsed.fileName || ''),
      source: String(parsed.source || ''),
      excelSaved: Boolean(parsed.excelSaved),
      count: vehicles.length,
      vehicles
    };
  } catch {
    return null;
  }
}

function listRtlSnapshotIdsOnDisk() {
  ensureRtlDailyDirs();
  let names = [];
  try {
    names = fs.readdirSync(rtlDailyDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json') && n !== 'index.json')
    .map((n) => n.replace(/\.json$/i, ''))
    .filter((id) => normalizeRtlSnapshotId(id) || normalizeDateKey(id));
}

/** Newest snapshot id per calendar day (Riyadh date key). */
function deriveRtlActiveByDay(snapshots) {
  const byDay = {};
  const sorted = (Array.isArray(snapshots) ? snapshots : []).slice().sort(
    (a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id))
  );
  for (const s of sorted) {
    const d = normalizeDateKey(s.date) || (DATE_KEY_RE.test(String(s.id || '').slice(0, 10)) ? String(s.id).slice(0, 10) : '');
    if (!d || byDay[d]) continue;
    byDay[d] = s.id;
  }
  return byDay;
}

/**
 * Keep explicit Use-date / last-push pointers when still valid; fill gaps with newest-per-day.
 * Day semantics: one active RTL file per calendar day for schedule usage.
 */
function normalizeRtlActiveByDay(raw, snapshots) {
  const byId = new Map();
  for (const s of snapshots || []) {
    if (s && s.id) byId.set(s.id, s);
  }
  const out = {};
  const rawObj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [date, id] of Object.entries(rawObj)) {
    const dk = normalizeDateKey(date);
    const sid = normalizeRtlSnapshotId(id) || normalizeDateKey(id);
    if (!dk || !sid) continue;
    const snap = byId.get(sid);
    if (!snap) continue;
    const snapDate = normalizeDateKey(snap.date) || (DATE_KEY_RE.test(String(snap.id).slice(0, 10)) ? String(snap.id).slice(0, 10) : '');
    if (snapDate && snapDate !== dk) continue;
    out[dk] = sid;
  }
  const derived = deriveRtlActiveByDay(snapshots);
  for (const [d, id] of Object.entries(derived)) {
    if (!out[d]) out[d] = id;
  }
  return out;
}

function resolveRtlActiveIdForDay(dateKey, index) {
  const dk = normalizeDateKey(dateKey);
  if (!dk) return '';
  const idx = index || loadRtlDailyIndex();
  const pointed = idx.activeByDay && idx.activeByDay[dk];
  if (pointed && (normalizeRtlSnapshotId(pointed) || normalizeDateKey(pointed))) return pointed;
  return deriveRtlActiveByDay(idx.snapshots)[dk] || '';
}

/** Rebuild index from disk so history survives a lost/corrupt index.json. */
function rebuildRtlDailyIndexFromDisk() {
  const snaps = [];
  for (const id of listRtlSnapshotIdsOnDisk()) {
    const snap = readRtlSnapshotFile(rtlDailySnapshotPath(id), id);
    if (!snap) continue;
    snaps.push({
      id: snap.id,
      date: snap.date,
      asOfDate: snap.asOfDate || snap.date,
      at: snap.at,
      count: snap.count,
      fileName: snap.fileName,
      source: snap.source,
      excelSaved: snap.excelSaved
    });
  }
  snaps.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id)));
  const activeByDay = deriveRtlActiveByDay(snaps);
  saveRtlDailyIndex({ snapshots: snaps, activeByDay });
  return { snapshots: snaps, activeByDay };
}

function loadRtlDailyIndex() {
  migrateLegacyRtlDailyDir();
  ensureRtlDailyDirs();
  try {
    if (!fs.existsSync(rtlDailyIndexPath())) {
      return rebuildRtlDailyIndexFromDisk();
    }
    const parsed = JSON.parse(fs.readFileSync(rtlDailyIndexPath(), 'utf8'));
    let snapshots = Array.isArray(parsed?.snapshots) ? parsed.snapshots : [];
    // Normalize legacy entries (date-only) and merge any on-disk files missing from index.
    const byId = new Map();
    for (const s of snapshots) {
      const id = normalizeRtlSnapshotId(s.id) || normalizeDateKey(s.date) || normalizeDateKey(s.id);
      if (!id) continue;
      byId.set(id, {
        id,
        date: normalizeDateKey(s.date) || (DATE_KEY_RE.test(id.slice(0, 10)) ? id.slice(0, 10) : ''),
        asOfDate: normalizeDateKey(s.asOfDate)
          || normalizeDateKey(s.date)
          || (DATE_KEY_RE.test(id.slice(0, 10)) ? id.slice(0, 10) : ''),
        at: Number(s.at) || 0,
        count: Number(s.count) || 0,
        fileName: String(s.fileName || ''),
        source: String(s.source || ''),
        excelSaved: Boolean(s.excelSaved)
      });
    }
    const diskIds = listRtlSnapshotIdsOnDisk();
    let dirty = false;
    for (const id of diskIds) {
      if (byId.has(id)) continue;
      const snap = readRtlSnapshotFile(rtlDailySnapshotPath(id), id);
      if (!snap) continue;
      byId.set(id, {
        id: snap.id,
        date: snap.date,
        asOfDate: snap.asOfDate || snap.date,
        at: snap.at,
        count: snap.count,
        fileName: snap.fileName,
        source: snap.source,
        excelSaved: snap.excelSaved
      });
      dirty = true;
    }
    snapshots = [...byId.values()].sort(
      (a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id))
    );
    const activeByDay = normalizeRtlActiveByDay(parsed?.activeByDay, snapshots);
    const prevActive = parsed?.activeByDay && typeof parsed.activeByDay === 'object'
      ? JSON.stringify(parsed.activeByDay)
      : '';
    if (dirty || prevActive !== JSON.stringify(activeByDay)) {
      saveRtlDailyIndex({ snapshots, activeByDay });
    }
    return { snapshots, activeByDay };
  } catch {
    return rebuildRtlDailyIndexFromDisk();
  }
}

function saveRtlDailyIndex(index) {
  ensureRtlDailyDirs();
  const snapshots = Array.isArray(index?.snapshots) ? index.snapshots : [];
  const payload = {
    snapshots,
    activeByDay: normalizeRtlActiveByDay(index?.activeByDay, snapshots)
  };
  const tmp = `${rtlDailyIndexPath()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, rtlDailyIndexPath());
}

/** Mark a specific snapshot as the active RTL file for a calendar day (Use date).
 * Optional dateOverride reassigns the snapshot to another schedule day.
 * Ages (Col J) are treated as relative to that schedule day.
 */
function setRtlActiveSnapshot(idOrDate, dateOverride) {
  const direct = normalizeRtlSnapshotId(idOrDate);
  const snap = direct
    ? readRtlSnapshotFile(rtlDailySnapshotPath(direct), direct)
    : loadRtlDailySnapshot(idOrDate);
  if (!snap || !snap.id) return null;
  const override = normalizeDateKey(dateOverride);
  const prevDate = normalizeDateKey(snap.date);
  const date = override || prevDate;
  if (!date || !isValidRtlDateKey(date)) return null;

  // Pinning to a schedule day means this Excel is that day's stock extract → ages as-of that day.
  const asOfDate = date;

  if (prevDate !== date || normalizeDateKey(snap.asOfDate) !== asOfDate) {
    snap.date = date;
    snap.asOfDate = asOfDate;
    const fp = rtlDailySnapshotPath(snap.id);
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
    fs.renameSync(tmp, fp);
  }

  const index = loadRtlDailyIndex();
  const snapshots = index.snapshots.map((s) => {
    if (s.id !== snap.id) return s;
    return { ...s, date, asOfDate };
  });
  if (!snapshots.some((s) => s.id === snap.id)) {
    snapshots.push({
      id: snap.id,
      date,
      asOfDate,
      at: snap.at,
      count: snap.count,
      fileName: snap.fileName,
      source: snap.source,
      excelSaved: snap.excelSaved
    });
  }
  const activeByDay = { ...(index.activeByDay || {}) };
  for (const [dk, sid] of Object.entries(activeByDay)) {
    if (sid === snap.id && dk !== date) delete activeByDay[dk];
  }
  activeByDay[date] = snap.id;
  const normalized = normalizeRtlActiveByDay(activeByDay, snapshots);
  normalized[date] = snap.id;
  saveRtlDailyIndex({ snapshots, activeByDay: normalized });
  const archivedExcel = rtlDailyExcelPath(snap.id);
  mirrorRtlActiveDayFiles(
    { ...snap, date, asOfDate, age0: snap.age0 },
    archivedExcel && fs.existsSync(archivedExcel) ? archivedExcel : ''
  );
  return {
    id: snap.id,
    date,
    asOfDate,
    at: snap.at,
    count: snap.count,
    fileName: snap.fileName,
    source: snap.source,
    activeByDay: normalized
  };
}

/** Prefer the full-text "Sharing Level" column (capital L). Never use "Sharing level" codes (AE/RA/RC). */
function rtlSharingLevelFromDetails(detailsIn) {
  if (!detailsIn || typeof detailsIn !== 'object') return '';
  const exact = detailsIn['Sharing Level'];
  if (exact != null && String(exact).trim()) return String(exact).trim();
  for (const [k, v] of Object.entries(detailsIn)) {
    if (String(k || '').trim() === 'Sharing Level') {
      const val = String(v ?? '').trim();
      if (val) return val;
    }
  }
  return '';
}

function sanitizeRtlVehicle(raw) {
  const vin = String(raw?.vin || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!vin || vin.length < 11) return null;
  const detailsIn = raw?.details && typeof raw.details === 'object' ? raw.details : null;
  const details = {};
  const keepName = (key) => {
    const n = String(key || '')
      .trim()
      .toLowerCase()
      .replace(/[\s_\-./\\]+/g, ' ');
    return (
      n.includes('sharing')
      || n.includes('share level')
      || n.includes('search area')
      || n.includes('vehicle search')
      || n.includes('secondary status')
      || n.includes('allocation date')
      || n.includes('supplier model')
      || n.includes('exterior')
      || n.includes('interior')
      || n === 'current location'
      || n === 'usage'
      || n.includes('usage desc')
    );
  };
  if (detailsIn) {
    // Always keep share / search / status columns first so Plan Tracker swapped-in can see them.
    for (const [k, v] of Object.entries(detailsIn)) {
      const key = String(k || '').trim();
      if (!key || key.length > 80 || !keepName(key)) continue;
      const val = String(v ?? '').trim();
      if (!val) continue;
      details[key] = val.slice(0, 240);
    }
    for (const [k, v] of Object.entries(detailsIn)) {
      const key = String(k || '').trim();
      if (!key || key.length > 80 || details[key]) continue;
      const val = String(v ?? '').trim();
      if (!val) continue;
      details[key] = val.slice(0, 240);
      if (Object.keys(details).length >= 80) break;
    }
  }
  const shareFromDetails = rtlSharingLevelFromDetails(detailsIn) || rtlSharingLevelFromDetails(details);
  const sharingLevel = String(raw?.sharingLevel || raw?.shareLevel || shareFromDetails || '').trim();
  const allocationDate = String(
    raw?.allocationDate
    || raw?.allocDate
    || details['Allocation date']
    || details['Allocation Date']
    || ''
  ).trim();
  return {
    vin,
    product: String(raw?.product || '').trim(),
    suffix: String(raw?.suffix || '').trim(),
    year: String(raw?.year || '').trim(),
    ext: String(raw?.ext || '').trim(),
    int: String(raw?.int || '').trim(),
    age: String(raw?.age ?? raw?.ageing ?? '').trim(),
    allocationDate,
    usage: String(raw?.usage || '').trim(),
    status: String(raw?.status || '').trim(),
    secondaryStatus: String(raw?.secondaryStatus || '').trim(),
    location: String(raw?.location || '').trim(),
    vehicleSearchArea: String(raw?.vehicleSearchArea || raw?.searchAreaDesc || '').trim(),
    sharingLevel,
    shareLevel: sharingLevel,
    details
  };
}

/** Sort key from RTL_<day>.<month>[_seq].xlsx — never upload/mtime order. */
function rtlFileChronology(fileName, dateKey, at) {
  const name = String(fileName || '');
  let day = 0;
  let month = 0;
  let seq = 1;
  const m = name.match(/(?:^|[^0-9])(\d{1,2})[.\-/](\d{1,2})(?:_(\d+))?(?=[^0-9]|$)/i)
    || name.match(/(\d{1,2})[.\-/](\d{1,2})(?:_(\d+))?/i);
  if (m) {
    day = Number(m[1]) || 0;
    month = Number(m[2]) || 0;
    seq = m[3] ? (Number(m[3]) || 1) : 1;
  } else {
    const dk = normalizeDateKey(dateKey);
    if (dk) {
      month = Number(dk.slice(5, 7)) || 0;
      day = Number(dk.slice(8, 10)) || 0;
    }
  }
  return {
    month,
    day,
    seq: Math.max(1, seq || 1),
    at: Number(at) || 0,
    name: name.toLowerCase()
  };
}

function compareRtlFileChronology(a, b) {
  const ca = rtlFileChronology(a && a.fileName, a && a.date, a && a.at);
  const cb = rtlFileChronology(b && b.fileName, b && b.date, b && b.at);
  if (ca.month !== cb.month) return ca.month - cb.month;
  if (ca.day !== cb.day) return ca.day - cb.day;
  if (ca.seq !== cb.seq) return ca.seq - cb.seq;
  if (ca.at !== cb.at) return ca.at - cb.at;
  return ca.name.localeCompare(cb.name);
}

function rtlDisplayDayMonth(fileName, dateKey) {
  const c = rtlFileChronology(fileName, dateKey, 0);
  if (c.day && c.month) {
    return c.seq > 1 ? `${c.day}.${c.month}_${c.seq}` : `${c.day}.${c.month}`;
  }
  const dk = normalizeDateKey(dateKey);
  if (dk) return `${Number(dk.slice(8, 10))}.${Number(dk.slice(5, 7))}`;
  return String(dateKey || fileName || '');
}

function rtlNormHeader(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-./\\]+/g, ' ')
    .replace(/[^\w\u0600-\u06ff ]+/g, '')
    .trim();
}

function rtlCellToString(value) {
  if (value == null) return '';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return String(value).trim();
}

function rtlExtractVin(raw) {
  const cleaned = rtlCellToString(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!cleaned) return '';
  const m = cleaned.match(/[A-HJ-NPR-Z0-9]{17}/) || cleaned.match(/[A-Z0-9]{17}/);
  return m ? m[0] : (cleaned.length >= 11 ? cleaned : '');
}

function rtlColLetterToIndex(letter) {
  const s = String(letter || '').toUpperCase().replace(/[^A-Z]/g, '');
  let n = 0;
  for (let i = 0; i < s.length; i += 1) n = n * 26 + (s.charCodeAt(i) - 64);
  return Math.max(0, n - 1);
}

function rtlResolveCol(headers, tests, fallbackLetter) {
  const idx = headers.findIndex((h) => tests.some((t) => t(rtlNormHeader(h))));
  if (idx >= 0) return idx;
  return rtlColLetterToIndex(fallbackLetter);
}

/** Scan RTL workbook buffer → unique VIN rows with location + vehicle search area. */
function scanRtlStockBuffer(buffer, opts) {
  if (!buffer || !buffer.length) return [];
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  } catch {
    return [];
  }
  const names = wb.SheetNames || [];
  if (!names.length) return [];
  // Prefer RawData (same rows as Format). Fall back to Format / first sheet.
  const firstOnly = !!(opts && opts.firstSheetOnly);
  const sheetName = names.find((n) => /^rawdata$/i.test(String(n || '').replace(/\s+/g, '')))
    || names.find((n) => /raw\s*data/i.test(String(n || '')))
    || (!firstOnly && names.find((n) => /rtl/i.test(String(n || ''))))
    || (!firstOnly && names.find((n) => /stock|مخزون|retail/i.test(String(n || ''))))
    || names.find((n) => /^format$/i.test(String(n || '')))
    || names[0];
  const sheet = wb.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  if (!matrix.length) return [];

  let headerIdx = 0;
  let bestHits = -1;
  for (let r = 0; r < Math.min(matrix.length, 25); r += 1) {
    const row = matrix[r] || [];
    let hits = 0;
    for (const cell of row) {
      const n = rtlNormHeader(cell);
      if (!n) continue;
      if (n === 'vin' || n.includes('vin') || n.includes('chassis')) hits += 2;
      if (n === 'product' || n.includes('product')) hits += 1;
      if (n === 'suffix' || n.includes('suffix') || n.includes('sfx')) hits += 1;
      if (n === 'sharing level' || n.includes('sharing level')) hits += 2;
      if (n.includes('search area') || n.includes('vehicle search')) hits += 1;
      if (n.includes('location') || n.includes('allocated')) hits += 1;
    }
    if (hits > bestHits) {
      bestHits = hits;
      headerIdx = r;
    }
    if (hits >= 4) break;
  }

  const headerRow = matrix[headerIdx] || [];
  const width = Math.max(headerRow.length, rtlColLetterToIndex('AI') + 1, 12);
  const headers = [];
  for (let i = 0; i < width; i += 1) {
    headers.push(rtlCellToString(headerRow[i]) || `Column ${i + 1}`);
  }

  // Exact "Sharing Level" (capital L) — not "Sharing level" code column.
  let idxSharingLevel = headers.findIndex((h) => String(h || '').trim() === 'Sharing Level');
  if (idxSharingLevel < 0) {
    idxSharingLevel = headers.findIndex((h) => rtlNormHeader(h) === 'sharing level' && String(h || '').includes('L'));
  }
  const idxSupplier = headers.findIndex((h) => {
    const n = rtlNormHeader(h);
    return n === 'supplier model code description' || n === 'supplier model' || n.includes('supplier model');
  });
  const idxProduct = rtlResolveCol(headers, [
    (n) => n === 'product' || n === 'model' || n === 'vehicle model',
    (n) => n.includes('product')
  ], 'A');
  const idxVin = rtlResolveCol(headers, [
    (n) => n === 'vin' || n === 'chassis' || n === 'chassis no' || n === 'chassis number',
    (n) => n.includes('vin')
  ], 'F');
  const idxSuffix = rtlResolveCol(headers, [
    (n) => n === 'alj suffix' || n === 'suffix' || n === 'sfx' || n === 'grade',
    (n) => n.includes('suffix') || n.includes('sfx')
  ], 'H');
  const idxYear = rtlResolveCol(headers, [
    (n) => n === 'model year' || n === 'year' || n === 'my',
    (n) => n.includes('year')
  ], 'G');
  const idxExt = rtlResolveCol(headers, [
    (n) => n === 'exterior color' || n === 'exterior color 1' || n === 'ext' || n === 'exterior' || n === 'ext color',
    (n) => n.includes('exterior color') || n === 'exterior' || n === 'ext'
  ], 'I');
  const idxInt = rtlResolveCol(headers, [
    (n) => n === 'interior color' || n === 'interior color 1' || n === 'int' || n === 'interior' || n === 'int color',
    (n) => n.includes('interior color') || n === 'interior' || n === 'int'
  ], 'J');
  const idxAllocDate = rtlResolveCol(headers, [
    (n) => n === 'allocation date' || n === 'alloc date' || n === 'ag',
    (n) => n.includes('allocation date') || n === 'alloc date'
  ], 'AI');
  // Prefer Allocation Ageing — never Interior Color / NDC GR Age as the primary age.
  let idxAge = headers.findIndex((h) => {
    const n = rtlNormHeader(h);
    return n === 'allocation ageing' || n === 'vin allocation ageing' || n === 'allocation aging';
  });
  if (idxAge < 0) {
    idxAge = rtlResolveCol(headers, [
      (n) => n === 'ndc gr age' || n === 'stock age' || n === 'ageing' || n === 'aging' || n === 'age',
      (n) => n.includes('allocation age') || (n.includes('age') && !n.includes('date') && !n.includes('color'))
    ], 'K');
  }
  const idxUsage = rtlResolveCol(headers, [
    (n) => n === 'usage' || n === 'usage desc' || n === 'usage description',
    (n) => n.includes('usage')
  ], 'L');
  const idxStatus = rtlResolveCol(headers, [
    (n) => n === 'status' || n === 'primary status' || n === 'vehicle status' || n === 'primary status description',
    (n) => n === 'status' || n.includes('primary status')
  ], 'E');
  const secondaryDescIdx = headers.findIndex((h) => {
    const n = rtlNormHeader(h);
    return n.includes('secondary status') && (n.includes('desc') || n.includes('description'));
  });
  const idxSecondary = secondaryDescIdx >= 0
    ? secondaryDescIdx
    : rtlResolveCol(headers, [
      (n) => n === 'secondary status' || n === 'sec status',
      (n) => n.includes('secondary status')
    ], 'E');
  const idxLocation = rtlResolveCol(headers, [
    (n) => n === 'current location',
    (n) => n === 'allocated location' || n === 'location' || n === 'loc',
    (n) => n.includes('current location') || n.includes('allocated location') || (n.includes('location') && !n.includes('search'))
  ], 'O');
  const idxSearch = rtlResolveCol(headers, [
    (n) => n === 'search area desc' || n === 'vehicle search area' || n === 'search area',
    (n) => n.includes('search area') || n.includes('vehicle search')
  ], 'N');

  const seen = new Set();
  const vehicles = [];
  for (let r = headerIdx + 1; r < matrix.length; r += 1) {
    const line = matrix[r] || [];
    const vin = rtlExtractVin(line[idxVin]);
    if (!vin) continue;
    if (seen.has(vin)) {
      console.warn(`[rtl-daily] duplicate VIN ${vin} in sheet ${sheetName} row ${r + 1} — keeping first`);
      continue;
    }
    seen.add(vin);
    const details = {};
    headers.forEach((h, i) => {
      const val = rtlCellToString(line[i]);
      if (!val) return;
      details[h] = val;
    });
    const sharingLevel = idxSharingLevel >= 0
      ? rtlCellToString(line[idxSharingLevel])
      : rtlSharingLevelFromDetails(details);
    const model = (idxSupplier != null && idxSupplier >= 0 ? rtlCellToString(line[idxSupplier]) : '')
      || rtlCellToString(line[idxProduct]);
    const v = sanitizeRtlVehicle({
      vin,
      product: model,
      suffix: rtlCellToString(line[idxSuffix]),
      year: rtlCellToString(line[idxYear]),
      ext: rtlCellToString(line[idxExt]),
      int: rtlCellToString(line[idxInt]),
      age: rtlCellToString(line[idxAge]),
      allocationDate: idxAllocDate >= 0 ? rtlCellToString(line[idxAllocDate]) : '',
      usage: rtlCellToString(line[idxUsage]),
      status: rtlCellToString(line[idxStatus]),
      secondaryStatus: rtlCellToString(line[idxSecondary]),
      location: rtlCellToString(line[idxLocation]),
      vehicleSearchArea: rtlCellToString(line[idxSearch]),
      sharingLevel,
      shareLevel: sharingLevel,
      details
    });
    if (v) vehicles.push(v);
  }
  return vehicles;
}

/**
 * Append-only snapshot. Never overwrites an existing id.
 * Optional excelBuffer stores the original RTL workbook beside the JSON.
 */
function persistRtlDailySnapshot({ dateKey, vehicles, fileName, source, excelBuffer, at: atIn } = {}) {
  ensureRtlDailyDirs();
  const at = Number(atIn) || Date.now();
  const date = normalizeDateKey(dateKey) || riyadhDateTimeParts(at).dateKey;
  let id = makeRtlSnapshotId(at);
  // Extremely unlikely collision — bump until free.
  while (fs.existsSync(rtlDailySnapshotPath(id))) {
    id = makeRtlSnapshotId(Date.now());
  }

  const seen = new Set();
  const list = [];
  for (const raw of vehicles || []) {
    const v = sanitizeRtlVehicle(raw);
    if (!v || seen.has(v.vin)) continue;
    seen.add(v.vin);
    list.push(v);
  }

  let excelSaved = false;
  let savedExcelPath = '';
  if (excelBuffer && Buffer.isBuffer(excelBuffer) && excelBuffer.length) {
    const xfp = rtlDailyExcelPath(id);
    const xtmp = `${xfp}.${process.pid}.tmp`;
    fs.writeFileSync(xtmp, excelBuffer);
    fs.renameSync(xtmp, xfp);
    excelSaved = true;
    savedExcelPath = xfp;
  }

  const name = String(fileName || '').trim();
  // Schedule day = day chosen in Data Uploader (or today for Admin Push).
  // Col J ages in that Excel are relative to that same schedule day → age 0 = arrivals that day.
  const uploadedOn = riyadhDateTimeParts(at).dateKey;
  const asOfDate = date;
  // Age 0 only — blank age is unknown, not a new car.
  const age0 = list.filter((v) => {
    const a = String(v?.age ?? '').trim();
    if (!a) return false;
    const n = Number(String(a).replace(/[, ]/g, ''));
    return Number.isFinite(n) ? n === 0 : a === '0';
  }).length;
  const snap = {
    id,
    date,
    asOfDate,
    uploadedOn,
    at,
    fileName: name,
    source: String(source || '').trim(),
    excelSaved,
    count: list.length,
    age0,
    vehicles: list
  };
  const fp = rtlDailySnapshotPath(id);
  const tmp = `${fp}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(snap), 'utf8');
  fs.renameSync(tmp, fp);

  const index = loadRtlDailyIndex();
  const entry = {
    id,
    date,
    asOfDate,
    at,
    count: list.length,
    age0,
    fileName: name,
    source: snap.source,
    excelSaved
  };
  // Append — never replace prior snapshots (same calendar day keeps all pushes).
  const rest = index.snapshots.filter((s) => s.id !== id);
  rest.push(entry);
  rest.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id)));
  // Active file for that calendar day = this push/save (last file wins).
  const activeByDay = { ...(index.activeByDay || {}) };
  activeByDay[date] = id;
  saveRtlDailyIndex({ snapshots: rest, activeByDay });
  // Stable by-day Excel mirror (same durability idea as Admin live files/rtl.xlsx).
  mirrorRtlActiveDayFiles(snap, savedExcelPath);
  pruneRtlDailyOutsideCurrentMonth();
  return snap;
}

/** Data Uploader keeps the current Riyadh month only. Last month and older day files are removed. */
function pruneRtlDailyOutsideCurrentMonth() {
  // Append-only archive: never delete prior-month RTL day files or snapshots.
  // Plan Tracker "Swapped in" needs multi-day Sharing Level history; wiping other
  // months on every /active-month refresh zeroed those transitions.
  return { month: todayIsoRiyadh().slice(0, 7), removed: 0 };
}

function loadRtlDailySnapshot(idOrDate) {
  const direct = normalizeRtlSnapshotId(idOrDate);
  if (direct) {
    const snap = readRtlSnapshotFile(rtlDailySnapshotPath(direct), direct);
    if (snap) return snap;
  }
  const dateKey = normalizeDateKey(idOrDate);
  if (!dateKey) return null;
  // Prefer explicit active pointer for the day (Use date / last push).
  const index = loadRtlDailyIndex();
  const activeId = resolveRtlActiveIdForDay(dateKey, index);
  if (activeId) {
    const activeSnap = readRtlSnapshotFile(rtlDailySnapshotPath(activeId), activeId);
    if (activeSnap) return activeSnap;
  }
  // Legacy single-file-per-day
  const legacy = readRtlSnapshotFile(rtlDailySnapshotPath(dateKey), dateKey);
  if (legacy) return legacy;
  // Newest snapshot for that calendar day
  const matches = index.snapshots.filter((s) => s.date === dateKey);
  if (!matches.length) return null;
  matches.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id)));
  const newest = matches[0];
  return readRtlSnapshotFile(rtlDailySnapshotPath(newest.id), newest.id);
}

/** True when YYYY-MM-DD is a real calendar day (local parts, no UTC shift). */
function isValidRtlDateKey(dateKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!y || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const probe = new Date(y, mo - 1, d);
  return probe.getFullYear() === y && probe.getMonth() === mo - 1 && probe.getDate() === d;
}

/**
 * Active RTL snapshot per calendar day for a YYYY-MM month (vehicles included).
 * Schedule day N uses only the active file for that calendar day
 * (last push/save that day, or the file pinned with Use date).
 * Also returns `timeline`: every snapshot in the month sorted by filename
 * chronology (RTL_9.11 before RTL_9.11_2) for Swapped-In VIN history.
 */
function loadRtlActiveMonth(monthKey) {
  const mk = String(monthKey || '').trim();
  if (!/^\d{4}-\d{2}$/.test(mk)) return null;
  const index = loadRtlDailyIndex();
  const days = {};
  const activeByDay = {};
  for (let day = 1; day <= 31; day += 1) {
    const dateKey = `${mk}-${String(day).padStart(2, '0')}`;
    if (!isValidRtlDateKey(dateKey)) continue;
    const id = resolveRtlActiveIdForDay(dateKey, index);
    if (!id) continue;
    const snap = readRtlSnapshotFile(rtlDailySnapshotPath(id), id);
    if (!snap) continue;
    activeByDay[dateKey] = snap.id;
    days[dateKey] = {
      id: snap.id,
      date: snap.date || dateKey,
      asOfDate: snap.asOfDate || snap.date || dateKey,
      at: snap.at,
      count: snap.count,
      age0: Number.isFinite(Number(snap.age0))
        ? Number(snap.age0)
        : (snap.vehicles || []).filter((v) => {
          const a = String(v?.age ?? '').trim();
          if (!a) return true;
          const n = Number(String(a).replace(/[, ]/g, ''));
          return Number.isFinite(n) ? n === 0 : a === '0';
        }).length,
      fileName: snap.fileName,
      source: snap.source,
      excelSaved: snap.excelSaved,
      vehicles: snap.vehicles || []
    };
  }

  // Full month timeline (all uploads) — Swapped-In needs every file, including same-day _2/_3.
  // Prefer re-scanning the archived Excel so Sharing Level (capital L) is correct.
  function vehiclesForTimeline(snap, dateKey) {
    const tryPaths = [];
    if (snap && snap.id) {
      const xfp = rtlDailyExcelPath(snap.id);
      if (xfp) tryPaths.push(xfp);
    }
    const byDay = rtlDailyByDayExcelPath(dateKey);
    if (byDay) tryPaths.push(byDay);
    for (const fp of tryPaths) {
      try {
        if (!fp || !fs.existsSync(fp)) continue;
        const buf = fs.readFileSync(fp);
        const scanned = scanRtlStockBuffer(buf, { firstSheetOnly: true });
        if (scanned && scanned.length) return scanned;
      } catch (err) {
        console.warn('[rtl-daily] timeline rescan failed', fp, err && err.message);
      }
    }
    return (snap && snap.vehicles) || [];
  }

  const monthSnaps = (index.snapshots || [])
    .filter((s) => String(s.date || '').slice(0, 7) === mk)
    .slice()
    .sort(compareRtlFileChronology);
  const timeline = [];
  const seenIds = new Set();
  monthSnaps.forEach((entry) => {
    const id = entry.id || entry.date;
    if (!id || seenIds.has(id)) return;
    const snap = readRtlSnapshotFile(rtlDailySnapshotPath(id), id);
    if (!snap) return;
    seenIds.add(snap.id || id);
    const dateKey = normalizeDateKey(snap.date) || normalizeDateKey(entry.date) || '';
    const fileName = snap.fileName || entry.fileName || '';
    const chrono = rtlFileChronology(fileName, dateKey, snap.at || entry.at);
    const vehicles = vehiclesForTimeline(snap, dateKey);
    timeline.push({
      id: snap.id || id,
      date: dateKey,
      dateKey,
      asOfDate: snap.asOfDate || dateKey,
      at: snap.at || entry.at,
      seq: chrono.seq,
      label: rtlDisplayDayMonth(fileName, dateKey),
      fileName,
      source: snap.source || entry.source || '',
      count: vehicles.length || snap.count || 0,
      vehicles
    });
  });

  // Also pull any by-day Excel mirrors not yet represented in the snapshot index.
  const byDayDir = path.join(rtlDailyDir(), 'by-day');
  if (fs.existsSync(byDayDir)) {
    let names = [];
    try { names = fs.readdirSync(byDayDir); } catch { names = []; }
    names.forEach((name) => {
      const m = /^(\d{4}-\d{2}-\d{2})\.xlsx$/i.exec(String(name || ''));
      if (!m || m[1].slice(0, 7) !== mk) return;
      const dateKey = m[1];
      if (timeline.some((t) => t.dateKey === dateKey)) return;
      const xfp = path.join(byDayDir, name);
      try {
        const buf = fs.readFileSync(xfp);
        const vehicles = scanRtlStockBuffer(buf, { firstSheetOnly: true });
        if (!vehicles.length) return;
        let meta = null;
        const metaFp = rtlDailyByDayMetaPath(dateKey);
        if (metaFp && fs.existsSync(metaFp)) {
          try { meta = JSON.parse(fs.readFileSync(metaFp, 'utf8')); } catch { meta = null; }
        }
        const fileName = (meta && meta.fileName) || name;
        const chrono = rtlFileChronology(fileName, dateKey, (meta && meta.at) || 0);
        timeline.push({
          id: `by-day-${dateKey}`,
          date: dateKey,
          dateKey,
          asOfDate: dateKey,
          at: (meta && meta.at) || 0,
          seq: chrono.seq,
          label: rtlDisplayDayMonth(fileName, dateKey),
          fileName,
          source: (meta && meta.source) || 'by-day',
          count: vehicles.length,
          vehicles
        });
      } catch (err) {
        console.warn('[rtl-daily] by-day timeline failed', dateKey, err && err.message);
      }
    });
    timeline.sort(compareRtlFileChronology);
  }

  return { month: mk, days, activeByDay, timeline };
}

function listRtlSnapshotsNewestFirst() {
  return loadRtlDailyIndex().snapshots.slice().sort(
    (a, b) => (Number(b.at) || 0) - (Number(a.at) || 0) || String(b.id).localeCompare(String(a.id))
  );
}

/** Newest-first last-seen map for every VIN across all historical RTL snapshots. */
function buildRtlDailyLastSeenIndex() {
  const entries = listRtlSnapshotsNewestFirst();
  const lastSeen = {};
  const dates = [];
  const seenDates = new Set();
  for (const entry of entries) {
    const snap = loadRtlDailySnapshot(entry.id || entry.date);
    if (!snap) continue;
    if (snap.date && !seenDates.has(snap.date)) {
      seenDates.add(snap.date);
      dates.push(snap.date);
    }
    for (const v of snap.vehicles || []) {
      if (!v.vin || lastSeen[v.vin]) continue;
      lastSeen[v.vin] = {
        snapshotId: snap.id,
        date: snap.date,
        at: snap.at,
        product: v.product || '',
        suffix: v.suffix || '',
        year: v.year || '',
        location: v.location || '',
        vehicleSearchArea: v.vehicleSearchArea || '',
        status: v.status || '',
        secondaryStatus: v.secondaryStatus || '',
        usage: v.usage || '',
        age: v.age || ''
      };
    }
  }
  return { snapshotCount: entries.length, dates, lastSeen };
}

function compareRtlSnapshots(fromSnap, toSnap) {
  const fromMap = new Map((fromSnap?.vehicles || []).map((v) => [v.vin, v]));
  const toMap = new Map((toSnap?.vehicles || []).map((v) => [v.vin, v]));
  const added = [];
  const removed = [];
  const changed = [];
  const same = [];

  for (const [vin, to] of toMap) {
    const from = fromMap.get(vin);
    if (!from) {
      added.push(to);
      continue;
    }
    if (
      from.product !== to.product
      || from.suffix !== to.suffix
      || from.location !== to.location
      || from.vehicleSearchArea !== to.vehicleSearchArea
    ) {
      changed.push({
        vin,
        fromProduct: from.product,
        fromSuffix: from.suffix,
        fromLocation: from.location,
        fromVehicleSearchArea: from.vehicleSearchArea,
        toProduct: to.product,
        toSuffix: to.suffix,
        toLocation: to.location,
        toVehicleSearchArea: to.vehicleSearchArea
      });
    } else {
      same.push(to);
    }
  }
  for (const [vin, from] of fromMap) {
    if (!toMap.has(vin)) removed.push(from);
  }

  return {
    fromId: fromSnap?.id || '',
    toId: toSnap?.id || '',
    fromDate: fromSnap?.date || '',
    toDate: toSnap?.date || '',
    fromCount: fromSnap?.count || 0,
    toCount: toSnap?.count || 0,
    added,
    removed,
    changed,
    same,
    summary: {
      added: added.length,
      removed: removed.length,
      changed: changed.length,
      same: same.length
    }
  };
}


function todayIsoRiyadh() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

/**
 * When the Riyadh calendar day rolls over:
 * - Prior days keep their last active snapshot (Admin Push / Uploader).
 * - If yesterday has no day file yet but live RTL is on disk, snapshot it as yesterday
 *   so the ended day is locked with that extract (age 0 = that day's arrivals).
 */
function ensureRtlDayRollover() {
  try {
    ensureRtlDailyDirs();
    const today = todayIsoRiyadh();
    const statePath = path.join(rtlDailyDir(), 'rollover.json');
    let prev = '';
    try {
      if (fs.existsSync(statePath)) {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
        prev = normalizeDateKey(parsed && parsed.dateKey) || '';
      }
    } catch {
      prev = '';
    }
    if (prev === today) return { ok: true, today, rolled: false };

    if (prev && prev < today && prev.slice(0, 7) === today.slice(0, 7)) {
      const ended = prev;
      const hasEnded = Boolean(resolveRtlActiveIdForDay(ended));
      if (!hasEnded) {
        const liveRtl = reportSheetFilePath('rtl', rtlRegionId());
        if (liveRtl && fs.existsSync(liveRtl)) {
          try {
            const buf = fs.readFileSync(liveRtl);
            const vehicles = scanRtlStockBuffer(buf);
            if (vehicles.length) {
              persistRtlDailySnapshot({
                dateKey: ended,
                vehicles,
                fileName: 'day-end-rollover.xlsx',
                source: 'day-end-rollover',
                excelBuffer: buf
              });
            }
          } catch (err) {
            console.error('[rtl-daily] day-end rollover snapshot failed', err);
          }
        }
      }
    }

    const tmp = `${statePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ dateKey: today, at: Date.now() }, null, 2), 'utf8');
    fs.renameSync(tmp, statePath);
    return { ok: true, today, rolled: Boolean(prev && prev < today), ended: prev && prev < today ? prev : '' };
  } catch (err) {
    console.error('[rtl-daily] ensureRtlDayRollover', err);
    return { ok: false, error: err.message || String(err) };
  }
}

// ——— HTTP app ———
const app = express();
app.use(compressAnswers);

/**
 * Merged view (?region=mix_<region>_<region>...): several regions read together.
 * Only these GET routes answer it, by reading each region and joining the answers. Every write is refused here,
 * before the region fallback below could send it to the live region.
 */
function readMergedRegions(id, read) {
  return RegionMix.parts(id).map((region) =>
    rtlRegionAls.run(region, () => ytdRegionAls.run(region, () => read(region))));
}
const MERGED_READS = {
  '/api/report-sheet/meta': (id) => RegionMix.mergeMeta(
    id,
    readMergedRegions(id, (region) => decorateReportSheetMeta(loadReportSheetMeta(region), region)),
    RegionMix.info(id, (region) => publicRegionRow(REPORT_REGIONS[region]))
  ),
  '/api/report-sheet/ytd-targets': (id) => RegionMix.mergeYtdTargets(readMergedRegions(id, () => loadYtdTargets())),
  '/api/report-sheet/ytd-months': (id) => RegionMix.mergeYtdMonths(readMergedRegions(id, () => loadYtdMonths())),
  '/api/rtl-daily/active-month': (id, req) => {
    const month = String(req.query.month || '').trim();
    const packs = readMergedRegions(id, () => {
      ensureRtlDayRollover();
      pruneRtlDailyOutsideCurrentMonth();
      rehydrateRtlFromByDayMirrors();
      return loadRtlActiveMonth(month);
    });
    if (packs.some((pack) => !pack)) return null;
    return RegionMix.mergeActiveMonth(packs, RegionMix.parts(id).map((region) => REPORT_REGIONS[region].rtlAreas));
  }
};
let control = { isAdmin: () => false, userOf: () => null };   // set when the control room is mounted
function reportAccessOf(id) {
  return sanitizeViewerAccess(loadReportSheetMeta(REPORT_MAIN_REGION).viewerAccess, [id])[id];
}
function mergedRegionGate(req, res, next) {
  const id = [req.query && req.query.region, req.body && req.body.region]
    .map((value) => String(value == null ? '' : value).trim().toLowerCase())
    .find((value) => value.startsWith(RegionMix.PREFIX));
  if (!id) return next();
  if (!RegionMix.isMix(id) || !RegionMix.parts(id).every((region) => normReportRegion(region))) {
    return res.status(400).json({ error: 'Unknown region' });
  }
  if (!control.isAdmin(req)) {
    const user = control.userOf(req);
    if (!user) return res.status(401).json({ error: 'Sign in again to open merged regions.', signIn: true });
    const access = reportAccessOf(user.id);
    if (!access.merge || !RegionMix.parts(id).every((region) => access.regions.includes(region))) {
      return res.status(403).json({ error: 'Khayri has not allowed you to merge these regions.' });
    }
  }
  const read = MERGED_READS[req.path];
  if (req.method !== 'GET' || !read) return res.status(409).json({ error: RegionMix.READ_ONLY });
  try {
    const data = read(id, req);
    if (!data) return res.status(400).json({ error: 'month query required as YYYY-MM' });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(data);
  } catch (err) {
    console.error('[merged-region]', req.path, err);
    return res.status(500).json({ error: err.message || 'Could not merge the regions' });
  }
}
app.use(mergedRegionGate);

app.use('/api/rtl-daily', (req, _res, next) => {
  rtlRegionAls.run(regionFromReq(req), next);
});
app.use((req, _res, next) => {
  if (String(req.path || '').startsWith('/api/report-sheet/ytd-')) {
    return ytdRegionAls.run(regionFromReq(req), next);
  }
  next();
});

/**
 * Data Uploader / day-box binary save — same disk path family as Admin Push RTL archive.
 * Stores timestamped snapshot + Excel under report-sheet-data/rtl-daily (PERSISTENT_ROOT).
 * Query: date=YYYY-MM-DD&fileName=...&source=uploader-day-box
 */
app.post('/api/rtl-daily/save-file', express.raw({ limit: '80mb', type: '*/*' }), (req, res) => {
  try {
    const buf = req.body && Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buf.length) {
      return res.status(400).json({ error: 'RTL Excel file required' });
    }
    const dateKey = normalizeDateKey(req.query.date) || todayIsoRiyadh();
    if (dateKey.slice(0, 7) !== todayIsoRiyadh().slice(0, 7)) {
      return res.status(400).json({ error: 'Only this month is stored. Last month has been removed.' });
    }
    const fileName = decodeURIComponent(String(
      req.query.fileName || req.headers['x-filename'] || req.headers['x-file-name'] || 'rtl.xlsx'
    ).trim()) || 'rtl.xlsx';
    const source = String(req.query.source || 'uploader-day-box').trim() || 'uploader-day-box';
    let vehicles = [];
    try {
      vehicles = scanRtlStockBuffer(buf, { firstSheetOnly: true });
    } catch (scanErr) {
      console.error('[rtl-daily/save-file] scan failed', scanErr);
      return res.status(400).json({ error: scanErr.message || 'Failed to scan RTL Excel' });
    }
    if (!vehicles.length) {
      return res.status(400).json({ error: 'No VINs found in RTL Excel' });
    }
    const snap = persistRtlDailySnapshot({
      dateKey,
      vehicles,
      fileName,
      source,
      excelBuffer: buf
    });
    return res.json({
      ok: true,
      id: snap.id,
      date: snap.date,
      asOfDate: snap.asOfDate,
      count: snap.count,
      age0: snap.age0,
      at: snap.at,
      excelSaved: snap.excelSaved,
      persistentRoot: PERSISTENT_ROOT,
      byDayExcel: rtlDailyByDayExcelPath(snap.date)
    });
  } catch (err) {
    console.error('[rtl-daily/save-file]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.use(express.json({ limit: '80mb' }));
app.use(mergedRegionGate);

// Delivery Transformation — separate store, users, and API (no link to Delivery Team / hub data)
const { createDeliveryTransformationRouter } = require('./delivery-transformation/lib/routes');
const deliveryTransformation = createDeliveryTransformationRouter({
  dataFile: path.join(PERSISTENT_ROOT, 'delivery-transformation-data.json'),
  password: DELIVERY_TEAM_PASSWORD,
});
app.use('/api/delivery-transformation', deliveryTransformation.router);
// Delivery dashboard of the Sales Report (Jeddah): reads the live copy above, without customer names or phones.
app.use('/api/report-delivery', (req, res, next) => {
  if (control.isAdmin(req)) return next();
  const user = control.userOf(req);
  if (!user) return res.status(401).json({ error: 'Sign in again to see the Delivery data.', signIn: true });
  if (!reportAccessOf(user.id).esal.view.includes('delivery')) return res.status(403).json({ error: 'Khayri has not opened the Delivery dashboard for you.' });
  return next();
});
app.use('/api/report-delivery', require('./delivery-board').createDeliveryBoard(deliveryTransformation));
// Legacy alias used by older BO hub pages — same Live Sheet as employee.html / vin-finder.
app.get('/api/vin-finder', (req, res) => {
  const q = new URLSearchParams({
    q: String((req.query && (req.query.q || req.query.vin || req.query.order)) || '')
  }).toString();
  res.redirect(307, `/api/delivery-transformation/vin-finder?${q}`);
});

/** Shared Sales Report push — same snapshot for every laptop on this server. */
app.get('/api/report-sheet/region', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const live = activeReportRegion();
  res.json({
    region: live,
    ...publicReportRegion(live),
    live,
    regions: Object.keys(REPORT_REGIONS).map(regionStatusRow)
  });
});

app.post('/api/report-sheet/region', (req, res) => {
  try {
    const body = req.body || {};
    const password = String(body.password || '');
    if (password !== (process.env.END_OF_MONTH_PASSWORD || '1234') && password !== END_OF_MONTH_PASSWORD) {
      return res.status(403).json({ error: 'Wrong password' });
    }
    const region = normReportRegion(body.region);
    if (!region) return res.status(400).json({ error: 'Unknown region' });
    writeLiveReportRegion(region);
    const meta = loadReportSheetMeta(region);
    if (!Number(meta.at)) {
      meta.at = Date.now();
      saveReportSheetMeta(meta, region);
    }
    broadcastReportSheetRegionChanged(region);
    broadcastReportSheetUpdate(Number(meta.at) || Date.now());
    return res.json({
      ok: true,
      region,
      ...publicReportRegion(region),
      live: region,
      at: Number(meta.at) || Date.now()
    });
  } catch (err) {
    console.error('[report-sheet/region]', err);
    return res.status(500).json({ error: err.message || 'Could not switch region' });
  }
});

app.get('/api/report-sheet/region-areas', (_req, res) => {
  try {
    loadRegionCatalog();
    res.setHeader('Cache-Control', 'no-store');
    res.json(collectRegionAreas());
  } catch (err) {
    console.error('[report-sheet/region-areas]', err);
    res.status(500).json({ error: err.message || 'Could not load areas' });
  }
});

app.get('/api/report-sheet/region-copies', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ copies: listRegionCopies() });
});

app.post('/api/report-sheet/regions', (req, res) => {
  try {
    const body = req.body || {};
    if (!reportAdminPasswordOk(body.password)) return res.status(403).json({ error: 'Wrong password' });
    const row = upsertCustomRegion(body);
    saveRegionCopy(row.region, 'add');
    return res.json({ ok: true, region: row, regions: Object.keys(REPORT_REGIONS).map(regionStatusRow) });
  } catch (err) {
    console.error('[report-sheet/regions]', err);
    return res.status(err.status || 500).json({ error: err.message || 'Could not add region' });
  }
});

app.put('/api/report-sheet/regions/:id', (req, res) => {
  try {
    const body = req.body || {};
    if (!reportAdminPasswordOk(body.password)) return res.status(403).json({ error: 'Wrong password' });
    const id = normReportRegion(req.params.id);
    if (!id) return res.status(400).json({ error: 'Unknown region' });
    saveRegionCopy(id, 'edit');
    const row = upsertCustomRegion(body, id);
    return res.json({ ok: true, region: row, regions: Object.keys(REPORT_REGIONS).map(regionStatusRow) });
  } catch (err) {
    console.error('[report-sheet/regions/edit]', err);
    return res.status(err.status || 500).json({ error: err.message || 'Could not edit region' });
  }
});

app.delete('/api/report-sheet/regions/:id', (req, res) => {
  try {
    const body = req.body || {};
    if (!reportKhayriDeleteOk(body)) return res.status(403).json({ error: 'Only Khayri can remove a region' });
    loadRegionCatalog();
    const id = normReportRegion(req.params.id);
    if (!id) return res.status(400).json({ error: 'Unknown region' });
    if (REPORT_REGIONS[id] && REPORT_REGIONS[id].builtin) {
      return res.status(400).json({ error: 'Jeddah and Jubail stay in the list' });
    }
    if (activeReportRegion() === id) {
      return res.status(400).json({ error: 'Switch the live region before removing this one' });
    }
    const copy = saveRegionCopy(id, 'remove');
    delete REPORT_REGIONS[id];
    saveRegionCatalog();
    const dir = path.join(REPORT_SHEET_DIR, 'regions', id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    deleteReservedPagesForRegion(id);
    delete reservedRegionHubs[id];
    return res.json({ ok: true, copy, regions: Object.keys(REPORT_REGIONS).map(regionStatusRow) });
  } catch (err) {
    console.error('[report-sheet/regions/remove]', err);
    return res.status(500).json({ error: err.message || 'Could not remove region' });
  }
});

app.post('/api/report-sheet/region-copies/restore', (req, res) => {
  try {
    const body = req.body || {};
    if (!reportAdminPasswordOk(body.password)) return res.status(403).json({ error: 'Wrong password' });
    const copyId = String(body.id || '').trim();
    const src = path.join(REPORT_REGION_COPIES, copyId);
    const metaFile = path.join(src, 'region.json');
    if (!copyId || !fs.existsSync(metaFile)) return res.status(404).json({ error: 'Saved copy not found' });
    const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const id = regionSlug(parsed.id || parsed.region);
    if (!id) return res.status(400).json({ error: 'Saved copy is missing a region id' });
    loadRegionCatalog();
    if (REPORT_REGIONS[id]) saveRegionCopy(id, 'before-restore');
    REPORT_REGIONS[id] = {
      ...(REPORT_BUILTIN_REGIONS[id] || {}),
      id,
      label: String(parsed.label || id).trim().slice(0, 60) || id,
      city: String(parsed.city || id).trim().slice(0, 60) || id,
      source: String(parsed.source || parsed.label || id).trim().slice(0, 80) || id,
      builtin: !!REPORT_BUILTIN_REGIONS[id],
      rtlAreas: cleanAreaList(parsed.rtlAreas),
      stockAreas: cleanAreaList(parsed.stockAreas),
      ar: String(parsed.ar || '').trim().slice(0, 80),
      tag: String(parsed.tag || parsed.label || id).trim().slice(0, 40).toUpperCase(),
      image: String(parsed.image || '').trim().slice(0, 180)
    };
    saveRegionCatalog();
    const destMeta = reportSheetMetaPath(id);
    fs.mkdirSync(path.dirname(destMeta), { recursive: true });
    if (fs.existsSync(path.join(src, 'meta.json'))) fs.copyFileSync(path.join(src, 'meta.json'), destMeta);
    const destFiles = reportSheetFilesDir(id);
    if (fs.existsSync(destFiles)) fs.rmSync(destFiles, { recursive: true, force: true });
    copyDirSync(path.join(src, 'files'), destFiles);
    try { mountReservedHubForRegion(id); } catch (err) {
      console.error('[reserved-orders] restore mount', id, err.message || err);
    }
    try { writeReservedPagesForRegion(id); } catch (err) {
      console.error('[reserved-orders] restore pages', id, err.message || err);
    }
    return res.json({ ok: true, region: publicReportRegion(id), regions: Object.keys(REPORT_REGIONS).map(regionStatusRow) });
  } catch (err) {
    console.error('[report-sheet/region-copies/restore]', err);
    return res.status(500).json({ error: err.message || 'Could not restore saved copy' });
  }
});

app.get('/api/report-sheet/meta', (req, res) => {
  const region = regionFromReq(req);
  const meta = loadReportSheetMeta(region);
  res.setHeader('Cache-Control', 'no-store');
  res.json(decorateReportSheetMeta(meta, region));
});

/** Khayri assigns which dashboards each viewer can open, per region. Always stored on esal. */
const onlyKhayri = (req, res, next) => (control.isAdmin(req) ? next() : res.status(401).json({ error: 'Only Khayri can do this. Sign in as Khayri.', signIn: true }));

function saveViewerAccess(viewerAccess) {
  const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
  const at = Date.now();
  meta.viewerAccess = viewerAccess;
  meta.viewerAccessAt = at;
  saveReportSheetMeta(meta, REPORT_MAIN_REGION);
  return at;
}

/** Khayri reads everyone, a signed-in user reads himself. Passwords are never sent. */
app.get('/api/report-sheet/viewer-access', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const me = control.isAdmin(req) ? null : control.userOf(req);
  if (!me && !control.isAdmin(req)) return res.status(401).json({ error: 'Sign in again.', signIn: true });
  const users = loadReportViewers().filter((u) => !me || u.id === me.id);
  const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
  return res.json({
    viewerAccess: sanitizeViewerAccess(meta.viewerAccess, users.map((u) => u.id)),
    users: users.map(me ? publicReportUser : reportUserRow),
    at: Number(meta.viewerAccessAt) || 0
  });
});

app.post('/api/report-sheet/viewer-access', onlyKhayri, (req, res) => {
  try {
    const body = req.body || {};
    const users = loadReportViewers();
    const viewerAccess = sanitizeViewerAccess(body.viewerAccess, users.map((u) => u.id));
    const at = saveViewerAccess(viewerAccess);
    return res.json({ ok: true, at, viewerAccess, users: users.map(reportUserRow) });
  } catch (err) {
    console.error('[report-sheet/viewer-access]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.post('/api/report-sheet/auth', (req, res) => {
  const body = req.body || {};
  if (control.blocked(req)) return res.status(429).json({ error: 'Too many wrong passwords. Try again in 10 minutes.' });
  const user = findReportUser(body.username);
  const password = String(body.password || '');
  const admin = user === REPORT_BUILTIN_ADMIN;
  if (!user || !(admin ? control.adminPassword(password) : passwordMatches(password, user.pass))) {
    control.failed(req);
    return res.status(401).json({ error: 'Username or password is incorrect.' });
  }
  return res.json({
    ok: true,
    user: publicReportUser(user),
    token: admin ? '' : control.userToken(user),
    viewerAccess: admin ? undefined : { [user.id]: reportAccessOf(user.id) }
  });
});

app.get('/api/report-sheet/controller-users', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const users = loadControllerUsers();
  // Only Khayri's page gets the passwords. The dashboards need the names.
  res.json({ users: control.isAdmin(req) ? users : undefined, public: publicControllerUsers(users) });
});

app.post('/api/report-sheet/controller-users', onlyKhayri, (req, res) => {
  try {
    const saved = saveControllerUsers((req.body && req.body.users) || req.body || {});
    return res.json({ ok: true, users: saved, public: publicControllerUsers(saved) });
  } catch (err) {
    console.error('[report-sheet/controller-users]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.post('/api/report-sheet/controller-login', (req, res) => {
  const slot = String((req.body && req.body.slot) || '').trim();
  if (!B2C_SLOTS[slot]) return res.status(400).json({ error: 'Unknown controller' });
  const name = controllerNormName(req.body && req.body.username);
  const password = String((req.body && req.body.password) || '');
  const users = loadControllerUsers()[slot] || [];
  const user = users.find((item) => item.active !== false && controllerNormName(item.name) === name);
  if (!user || user.password !== password) {
    return res.status(401).json({ error: 'Name or password is wrong' });
  }
  return res.json({ ok: true, slot, user: { id: user.id, name: user.name } });
});

/** Admin → GEC CONTROL: saves status rules only (pushed files and other settings stay untouched). */
app.post('/api/report-sheet/gec-control', (req, res) => {
  try {
    const body = req.body || {};
    const control = body.gecControl == null ? null : sanitizeGecControl(body.gecControl);
    if (body.gecControl != null && !control) {
      return res.status(400).json({ error: 'Invalid GEC CONTROL payload — expected { visitor, lead, conversion } lists' });
    }
    const region = regionFromReq(req);
    const meta = loadReportSheetMeta(region);
    const at = Date.now();
    meta.gecControl = control;
    meta.gecControlAt = at;
    saveReportSheetMeta(meta, region);
    if (region === activeReportRegion()) broadcastGecControlUpdate(at);
    return res.json({ ok: true, at, gecControl: control });
  } catch (err) {
    console.error('[report-sheet/gec-control]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

const BoeConditions = require('./report-sheet/bo-error-conditions');

function reportSheetBoFileInfo(region) {
  const fp = reportSheetFilePath('backorder', region);
  const meta = loadReportSheetMeta(region);
  const fileName = (meta.fileNames && meta.fileNames.backorder) || 'Back Order';
  if (!fp || !fs.existsSync(fp)) {
    return { headers: [], products: [], rowCount: 0, fileName, rows: [] };
  }
  try {
    const XLSX = require('xlsx');
    const wb = XLSX.readFile(fp, { cellDates: true });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
    const parsed = BoeConditions.parseMatrix(matrix);
    const products = BoeConditions.productsFrom(parsed.headers, parsed.rows);
    const prodHead = BoeConditions.productHeader(parsed.headers);
    const productCounts = {};
    (parsed.rows || []).forEach((row) => {
      const name = BoeConditions.rowValue
        ? String(BoeConditions.rowValue(row, prodHead) || '').trim()
        : String((row && row[prodHead]) || '').trim();
      if (!name) return;
      productCounts[name] = (productCounts[name] || 0) + 1;
    });
    return {
      headers: parsed.headers || [],
      products,
      productCounts,
      rowCount: (parsed.rows || []).length,
      fileName,
      rows: parsed.rows || [],
    };
  } catch (err) {
    return { headers: [], products: [], rowCount: 0, fileName, rows: [], error: err.message || 'Could not read Back Order file' };
  }
}

app.get('/api/report-sheet/bo-error-rules', (req, res) => {
  try {
    const region = regionFromReq(req);
    const meta = loadReportSheetMeta(region);
    const file = reportSheetBoFileInfo(region);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      rules: Array.isArray(meta.boErrorRules) ? meta.boErrorRules : [],
      at: Number(meta.boErrorRulesAt) || 0,
      file: {
        headers: file.headers,
        products: file.products,
        productCounts: file.productCounts || {},
        rowCount: file.rowCount,
        fileName: file.fileName,
      },
    });
  } catch (err) {
    console.error('[report-sheet/bo-error-rules]', err);
    return res.status(500).json({ error: err.message || 'Load failed' });
  }
});

app.post('/api/report-sheet/bo-error-rules', (req, res) => {
  try {
    const body = req.body || {};
    const region = regionFromReq(req);
    const rules = BoeConditions.sanitizeRules(body.rules);
    const meta = loadReportSheetMeta(region);
    const at = Date.now();
    meta.boErrorRules = rules;
    meta.boErrorRulesAt = at;
    saveReportSheetMeta(meta, region);
    try {
      if (region !== REPORT_MAIN_REGION) throw new Error('skip-ann');
      const annFile = path.join(REPORT_SHEET_DIR, 'announcements.json');
      if (fs.existsSync(annFile)) {
        const store = JSON.parse(fs.readFileSync(annFile, 'utf8'));
        let dirty = false;
        (store.announcements || []).forEach((ann) => {
          if (!ann || !ann.ruleId) return;
          const rule = rules.find((r) => r && r.id === ann.ruleId);
          if (!rule) return;
          const next = {
            products: rule.products || [],
            conditions: rule.conditions || [],
            matchMode: rule.matchMode === 'any' ? 'any' : 'all'
          };
          if (JSON.stringify(ann.condition || {}) !== JSON.stringify(next)) {
            ann.condition = next;
            dirty = true;
          }
        });
        if (dirty) {
          fs.writeFileSync(annFile, JSON.stringify(store, null, 2), 'utf8');
        }
      }
    } catch (syncErr) {
      if (syncErr && syncErr.message !== 'skip-ann') {
        console.error('[announcements] condition sync', syncErr.message || syncErr);
      }
    }
    if (region === activeReportRegion()) broadcastReportSheetUpdate(at);
    return res.json({ ok: true, at, rules });
  } catch (err) {
    console.error('[report-sheet/bo-error-rules]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.post('/api/report-sheet/bo-error-rules/test', (req, res) => {
  try {
    const rule = (req.body && req.body.rule) || {};
    const file = reportSheetBoFileInfo(regionFromReq(req));
    const result = BoeConditions.testTable({ headers: file.headers, rows: file.rows }, rule);
    return res.json({
      ...result,
      fileName: file.fileName,
      ok: true,
    });
  } catch (err) {
    console.error('[report-sheet/bo-error-rules/test]', err);
    return res.status(500).json({ error: err.message || 'Test failed' });
  }
});

const BOE_BUILTINS_FILE = path.join(REPORT_SHEET_DIR, 'bo-error-builtins.json');

function loadBoeBuiltinsStore() {
  try {
    if (!fs.existsSync(BOE_BUILTINS_FILE)) return { rules: null, at: 0 };
    const parsed = JSON.parse(fs.readFileSync(BOE_BUILTINS_FILE, 'utf8'));
    return {
      rules: Array.isArray(parsed && parsed.rules) ? parsed.rules : null,
      at: Number(parsed && parsed.at) || 0,
    };
  } catch (err) {
    console.error('[report-sheet/bo-error-builtins] load', err.message || err);
    return { rules: null, at: 0 };
  }
}

app.get('/api/report-sheet/bo-error-builtins', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const data = loadBoeBuiltinsStore();
  return res.json({ ok: true, rules: data.rules, at: data.at });
});

app.post('/api/report-sheet/bo-error-builtins', (req, res) => {
  try {
    const rules = Array.isArray(req.body && req.body.rules) ? req.body.rules : [];
    const at = Date.now();
    fs.mkdirSync(REPORT_SHEET_DIR, { recursive: true });
    const tmp = `${BOE_BUILTINS_FILE}.tmp-${process.pid}-${at}`;
    fs.writeFileSync(tmp, JSON.stringify({ rules, at }, null, 2), 'utf8');
    fs.renameSync(tmp, BOE_BUILTINS_FILE);
    broadcastReportSheetUpdate(at);
    return res.json({ ok: true, at, rules });
  } catch (err) {
    console.error('[report-sheet/bo-error-builtins]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

const YTD_TARGETS_FILE = path.join(REPORT_SHEET_DIR, 'ytd-employee-targets.json');
const YtdHistory = require('./report-sheet/ytd-history');
const YTD_HISTORY_FILE = path.join(REPORT_SHEET_DIR, 'ytd-history.json');
const YTD_SNAPSHOT_DIR = path.join(REPORT_SHEET_DIR, 'ytd-snapshots');
const YTD_SNAPSHOT_INDEX = path.join(YTD_SNAPSHOT_DIR, 'index.json');

function loadYtdTargets() {
  try {
    const fp = ytdTargetsFile();
    if (!fs.existsSync(fp)) return { months: {} };
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!data || typeof data !== 'object' || !data.months || typeof data.months !== 'object') return { months: {} };
    return { months: data.months };
  } catch (err) {
    return { months: {} };
  }
}

function saveYtdTargets(store) {
  const fp = ytdTargetsFile();
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(store));
}

/** Employee monthly targets for YTD Sales. Sales Raw uploads never write this file. */
app.get('/api/report-sheet/ytd-targets', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json(loadYtdTargets());
});

app.post('/api/report-sheet/ytd-targets', (req, res) => {
  try {
    const month = String((req.body && req.body.month) || '');
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ error: 'Month must be YYYY-MM' });
    }
    const incoming = req.body && req.body.employees;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
      return res.status(400).json({ error: 'employees object required' });
    }
    const next = {};
    Object.keys(incoming).forEach((key) => {
      const row = incoming[key] || {};
      const target = Number(row.target);
      if (!Number.isFinite(target) || target < 0) return;
      const safeKey = String(key).slice(0, 160);
      if (!safeKey) return;
      next[safeKey] = {
        name: String(row.name || '').slice(0, 160),
        id: String(row.id || '').slice(0, 40),
        target,
      };
    });
    const store = loadYtdTargets();
    store.months[month] = next;
    saveYtdTargets(store);
    broadcastReportSheetUpdate(Date.now());
    return res.json({ ok: true, month, employees: next });
  } catch (err) {
    console.error('[report-sheet/ytd-targets]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

function readJsonFile(fp, fallback) {
  try {
    if (!fs.existsSync(fp)) return fallback;
    return JSON.parse(fs.readFileSync(fp, 'utf8'));
  } catch (err) {
    return fallback;
  }
}

function ytdSheetMatrix(sheet) {
  if (!sheet || !sheet['!ref']) return [];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true, blankrows: false });
  (sheet['!merges'] || []).forEach((merge) => {
    const value = rows[merge.s.r] && rows[merge.s.r][merge.s.c];
    for (let r = merge.s.r; r <= merge.e.r; r += 1) {
      if (!rows[r]) rows[r] = [];
      for (let c = merge.s.c; c <= merge.e.c; c += 1) {
        if (rows[r][c] == null || rows[r][c] === '') rows[r][c] = value == null ? '' : value;
      }
    }
  });
  return rows;
}

function ytdCellDate(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    if (v.getUTCHours() === 0 && v.getUTCMinutes() === 0) return new Date(v.getUTCFullYear(), v.getUTCMonth(), v.getUTCDate());
    return new Date(v.getFullYear(), v.getMonth(), v.getDate());
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  return null;
}

function ytdInvoiceRowsFromBuffer(buf) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const sheetName = (wb.SheetNames || [])[0];
  if (!sheetName) return { rows: [], error: 'Sales Raw has no sheets' };
  const matrix = ytdSheetMatrix(wb.Sheets[sheetName]);
  if (!matrix.length) return { rows: [], error: 'Sales Raw sheet is empty' };
  let headerIdx = 0;
  let best = -1;
  for (let i = 0; i < Math.min(matrix.length, 40); i += 1) {
    const cells = (matrix[i] || []).map((c) => String(c || '').trim().toLowerCase());
    const hits = ['invoice date', 'sales qty', 'sales employee', 'vin'].filter((m) => cells.some((c) => c.includes(m))).length;
    if (hits > best) { best = hits; headerIdx = i; }
  }
  const headers = (matrix[headerIdx] || []).map((h) => String(h || '').trim());
  const find = (re) => headers.findIndex((h) => re.test(String(h).trim().toLowerCase()));
  const invoiceIdx = find(/invoice date|inv date/);
  const qtyIdx = find(/sales qty|sales quantity|^qty$/);
  const nameIdx = find(/sales employee|salesman name|^salesman$|employee name/);
  const idIdx = find(/employee id|emp id|salesman id|salesman code|staff id/);
  const vinIdx = find(/\bvin\b|vin no|chassis/);
  if (invoiceIdx < 0) return { rows: [], error: 'Invoice Date column was not found in Sales Raw' };
  const rows = [];
  for (let r = headerIdx + 1; r < matrix.length; r += 1) {
    const line = matrix[r] || [];
    const name = nameIdx >= 0 ? String(line[nameIdx] || '').trim() : '';
    if (!name) continue;
    const qtyRaw = qtyIdx >= 0 ? line[qtyIdx] : null;
    const qtyNum = qtyRaw == null || String(qtyRaw).trim() === '' ? null : Number(String(qtyRaw).replace(/,/g, ''));
    let reason = '';
    const invoice = ytdCellDate(line[invoiceIdx]);
    if (!invoice) reason = 'Blank or invalid Invoice Date';
    else if (qtyIdx < 0) reason = 'Sales Qty column was not found';
    else if (!Number.isFinite(qtyNum)) reason = 'Missing Sales Qty';
    rows.push({
      name,
      id: idIdx >= 0 ? String(line[idIdx] || '').trim() : '',
      invoice,
      qty: Number.isFinite(qtyNum) ? qtyNum : null,
      reason,
      vin: vinIdx >= 0 ? String(line[vinIdx] || '').trim() : '',
    });
  }
  return { rows, sheet: sheetName, invoiceHeader: headers[invoiceIdx] || '' };
}

function loadYtdHistoryStore() {
  const data = readJsonFile(ytdHistoryFile(), { imports: [] });
  return data && Array.isArray(data.imports) ? data : { imports: [] };
}

function loadYtdSnapshotIndex() {
  const data = readJsonFile(ytdSnapshotIndexPath(), []);
  return Array.isArray(data) ? data : [];
}

function mergeHistoryTargets(parsed) {
  const store = loadYtdTargets();
  Object.keys(parsed.months || {}).forEach((month) => {
    const dest = { ...(store.months[month] || {}) };
    (parsed.months[month].employees || []).forEach((emp) => {
      if (emp.target == null) return;
      const key = emp.id || YtdHistory.looseName(emp.name);
      if (!key || dest[key]) return;
      dest[key] = { name: String(emp.name || '').slice(0, 160), id: String(emp.id || '').slice(0, 40), target: emp.target };
    });
    store.months[month] = dest;
  });
  saveYtdTargets(store);
}

function createYtdSnapshot(buf, fileName, at) {
  const crypto = require('crypto');
  const hash = crypto.createHash('sha1').update(buf).digest('hex');
  fs.mkdirSync(ytdSnapshotDir(), { recursive: true });
  const index = loadYtdSnapshotIndex();
  const prior = index.find((row) => row.hash === hash);
  if (prior) return { ok: true, skipped: true, id: prior.id, at: prior.at };
  const parsed = ytdInvoiceRowsFromBuffer(buf);
  if (parsed.error) return { ok: false, error: parsed.error };
  const history = loadYtdHistoryStore();
  const latest = history.imports.length ? history.imports[history.imports.length - 1] : null;
  const years = new Set();
  parsed.rows.forEach((row) => { if (row.invoice) years.add(row.invoice.getFullYear()); });
  if (latest && latest.asOf) years.add(Number(String(latest.asOf).slice(0, 4)));
  const year = years.size ? Math.max(...years) : new Date(at).getFullYear();
  const agg = YtdHistory.aggregateInvoices(parsed.rows, year);
  const keys = new Set([...Object.keys(agg), ...Object.keys((latest && latest.months) || {})].filter((key) => key.startsWith(`${year}-`)));
  const months = {};
  keys.forEach((key) => {
    const reportEmployees = latest && latest.months[key] ? latest.months[key].employees : [];
    const rawMap = agg[key] ? agg[key].employees : new Map();
    const partial = !!(latest && Array.isArray(latest.partialMonths) && latest.partialMonths.includes(key));
    const employees = YtdHistory.reconcileMonth(reportEmployees, [...rawMap.values()], partial);
    const reportValues = reportEmployees.filter((emp) => emp.sales != null);
    months[key] = {
      raw: agg[key] ? agg[key].raw : null,
      unassigned: agg[key] ? agg[key].unassigned : 0,
      flagged: agg[key] ? agg[key].flagged : 0,
      report: reportValues.length ? reportValues.reduce((sum, emp) => sum + emp.sales, 0) : null,
      partial,
      status: YtdHistory.monthStatus(employees, partial),
      employees,
    };
  });
  const id = `ytd-${at}-${hash.slice(0, 8)}`;
  const body = {
    id, at, fileName: String(fileName || 'Sales Raw').slice(0, 180), hash, year,
    invoiceHeader: parsed.invoiceHeader, sheet: parsed.sheet, historyId: latest ? latest.id : '',
    calculation: 'ytd-history-1', months,
  };
  const fp = path.join(ytdSnapshotDir(), `${id}.json`);
  fs.writeFileSync(fp, JSON.stringify(body));
  index.push({ id, at, fileName: body.fileName, hash, year, historyId: body.historyId });
  fs.writeFileSync(ytdSnapshotIndexPath(), JSON.stringify(index));
  return { ok: true, id, at, year };
}

app.get('/api/report-sheet/ytd-history', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const store = loadYtdHistoryStore();
  const latest = store.imports.length ? store.imports[store.imports.length - 1] : null;
  return res.json({
    count: store.imports.length,
    latest,
    imports: store.imports.map((row) => ({ id: row.id, at: row.at, fileName: row.fileName, asOf: row.asOf, partialMonths: row.partialMonths || [] })),
  });
});

app.post('/api/report-sheet/ytd-history', (req, res) => {
  try {
    const body = req.body || {};
    const givenPassword = String(body.password || '');
    if (givenPassword && givenPassword !== END_OF_MONTH_PASSWORD) return res.status(403).json({ error: 'Wrong password' });
    const buf = Buffer.from(String(body.base64 || ''), 'base64');
    if (!buf.length) return res.status(400).json({ error: 'Upload the Toyota Sales Report workbook' });
    const crypto = require('crypto');
    const hash = crypto.createHash('sha1').update(buf).digest('hex');
    const store = loadYtdHistoryStore();
    const existing = store.imports.find((row) => row.hash === hash);
    if (existing) return res.json({ ok: true, duplicate: true, latest: existing });
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
    const names = wb.SheetNames || [];
    const ordered = [
      ...names.filter((n) => /salesman/i.test(n) && /perform/i.test(n)),
      ...names,
    ];
    let parsed = null;
    let sheetName = '';
    ordered.forEach((name) => {
      if (parsed && parsed.ok) return;
      const attempt = YtdHistory.parsePerformance(ytdSheetMatrix(wb.Sheets[name]), { sheet: name });
      if (attempt.ok) {
        parsed = attempt;
        sheetName = name;
      } else if (!parsed) parsed = attempt;
    });
    if (!parsed || !parsed.ok) {
      return res.status(400).json({
        error: `${(parsed && parsed.error) || 'Could not read the workbook'}. Sheets found: ${names.join(', ') || 'none'}`,
        warnings: parsed && parsed.warnings,
      });
    }
    const at = Date.now();
    const record = {
      id: `hist-${at}-${hash.slice(0, 8)}`,
      at,
      hash,
      fileName: String(body.fileName || 'Toyota Sales Report').slice(0, 180),
      ...parsed,
    };
    store.imports.push(record);
    fs.mkdirSync(ytdRootDir(), { recursive: true });
    fs.writeFileSync(ytdHistoryFile(), JSON.stringify(store));
    mergeHistoryTargets(parsed);
    return res.json({ ok: true, latest: record });
  } catch (err) {
    console.error('[report-sheet/ytd-history]', err);
    return res.status(500).json({ error: err.message || 'Import failed. Nothing was saved.' });
  }
});

const YTD_MONTHS_FILE = path.join(REPORT_SHEET_DIR, 'ytd-months.json');

function loadYtdMonths() {
  const data = readJsonFile(ytdMonthsFile(), { months: {} });
  return data && data.months && typeof data.months === 'object' ? { months: data.months } : { months: {} };
}

function saveYtdMonths(store) {
  const fp = ytdMonthsFile();
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(store));
}

/** YTD past months, pushed one month at a time from the Admin page. Pushing a month replaces only that month. */
app.get('/api/report-sheet/ytd-months', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json(loadYtdMonths());
});

app.post('/api/report-sheet/ytd-months', (req, res) => {
  try {
    const body = req.body || {};
    const givenPassword = String(body.password || '');
    if (givenPassword && givenPassword !== END_OF_MONTH_PASSWORD) return res.status(403).json({ error: 'Wrong password' });
    const month = String(body.month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Choose the month first (YYYY-MM)' });
    const buf = Buffer.from(String(body.base64 || ''), 'base64');
    if (!buf.length) return res.status(400).json({ error: 'Upload the YTD sales file for this month' });
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
    const names = wb.SheetNames || [];
    const ordered = [
      ...names.filter((n) => /salesman/i.test(n) && /perform/i.test(n)),
      ...names,
    ];
    let parsed = null;
    let sheetName = '';
    ordered.forEach((name) => {
      if (parsed && parsed.ok) return;
      const attempt = YtdHistory.parsePerformance(ytdSheetMatrix(wb.Sheets[name]), { sheet: name });
      if (attempt.ok) {
        parsed = attempt;
        sheetName = name;
      } else if (!parsed) parsed = attempt;
    });
    if (!parsed || !parsed.ok) {
      return res.status(400).json({
        error: `${(parsed && parsed.error) || 'Could not read the workbook'}. Sheets found: ${names.join(', ') || 'none'}`,
        warnings: parsed && parsed.warnings,
      });
    }
    const entry = parsed.months && parsed.months[month];
    if (!entry || !Array.isArray(entry.employees) || !entry.employees.length) {
      const available = Object.keys(parsed.months || {}).sort();
      return res.status(400).json({ error: `This file has no data for ${month}. Months found in the file: ${available.join(', ') || 'none'}` });
    }
    const employees = entry.employees.map((emp) => ({
      id: String(emp.id || '').slice(0, 40),
      name: String(emp.name || '').slice(0, 160),
      target: emp.target == null ? null : Number(emp.target),
      sales: emp.sales == null ? null : Number(emp.sales),
    })).filter((emp) => emp.name || emp.id);
    if (!employees.length) return res.status(400).json({ error: `This file has no employee rows for ${month}` });
    const store = loadYtdMonths();
    const at = Date.now();
    store.months[month] = {
      at,
      fileName: String(body.fileName || 'YTD sales').slice(0, 180),
      sheet: sheetName || parsed.sheet || '',
      employees,
    };
    saveYtdMonths(store);
    broadcastReportSheetUpdate(at);
    return res.json({ ok: true, month, at, count: employees.length, months: Object.keys(store.months).sort() });
  } catch (err) {
    console.error('[report-sheet/ytd-months]', err);
    return res.status(500).json({ error: err.message || 'YTD month was not published. Nothing was saved.' });
  }
});

app.post('/api/report-sheet/ytd-months/remove', (req, res) => {
  try {
    const body = req.body || {};
    const givenPassword = String(body.password || '');
    if (givenPassword && givenPassword !== END_OF_MONTH_PASSWORD) return res.status(403).json({ error: 'Wrong password' });
    const month = String(body.month || '');
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Month must be YYYY-MM' });
    const store = loadYtdMonths();
    if (!store.months[month]) return res.status(404).json({ error: `No pushed data for ${month}` });
    delete store.months[month];
    saveYtdMonths(store);
    broadcastReportSheetUpdate(Date.now());
    return res.json({ ok: true, month, months: Object.keys(store.months).sort() });
  } catch (err) {
    console.error('[report-sheet/ytd-months/remove]', err);
    return res.status(500).json({ error: err.message || 'Could not remove the month' });
  }
});

app.get('/api/report-sheet/ytd-snapshots', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ snapshots: loadYtdSnapshotIndex() });
});

app.get('/api/report-sheet/ytd-snapshots/:id', (req, res) => {
  const id = String(req.params.id || '');
  if (!/^ytd-\d+-[a-f0-9]{8}$/.test(id)) return res.status(400).json({ error: 'Unknown snapshot' });
  const fp = path.join(ytdSnapshotDir(), `${id}.json`);
  if (!fs.existsSync(fp)) return res.status(404).json({ error: 'That snapshot could not be loaded.' });
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(fp);
});

app.get('/api/report-sheet/file/:slot', (req, res) => {
  const region = regionFromReq(req);
  const fp = reportSheetFilePath(req.params.slot, region);
  if (!fp || !fs.existsSync(fp)) {
    return res.status(404).json({ error: 'File not found' });
  }
  const meta = loadReportSheetMeta(region);
  const slot = reportSlotId(req.params.slot);
  const name = (meta.fileNames && meta.fileNames[slot]) || `${slot}.xlsx`;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Report-Sheet-Name', encodeURIComponent(name));
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(fp);
});

/**
 * B2C workbooks (Lexus B2C · Toyota B2C) — Details sheet · Order No · Status. Same rules as
 * report-sheet/lexus-control/lexus-core.js and report-sheet/toyotaB2C-control/toyota-b2c-core.js,
 * so row keys match the per-order data in each brand's tracker file.
 */
const B2C_SLOTS = Object.freeze({
  lexusB2c: {
    label: 'Lexus',
    file: path.join(PERSISTENT_ROOT, 'lexus-tracker-data.json'),
    api: '/api/lexus-tracker',
    ws: 'lexus_tracker_updated',
  },
  toyotaB2c: {
    label: 'Toyota',
    file: path.join(PERSISTENT_ROOT, 'toyota-b2c-tracker-data.json'),
    api: '/api/toyota-b2c-tracker',
    ws: 'toyota_b2c_tracker_updated',
  },
});
const B2C_SLOT_IDS = Object.keys(B2C_SLOTS);
const lexusStr = (v) => (v == null ? '' : String(v)).trim();
const lexusNormHeader = (v) => lexusStr(v).toLowerCase().replace(/[_\s]+/g, ' ').replace(/[.:#]+$/g, '').trim();
const LEXUS_ORDER_HEADER = (n) => /^order\s*(no|number|num|#)$/.test(n) || /^order\s*no\b/.test(n) || /\border\s*(no|number)\b/.test(n);

function lexusOrderKey(v) {
  if (v == null || v === '' || v instanceof Date) return '';
  let s;
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v % 1) return '';
    s = String(v);
  } else {
    s = lexusStr(v).replace(/^'/, '').replace(/\.0+$/, '').replace(/\s+/g, '').toUpperCase();
  }
  if (/^\d+$/.test(s)) s = s.replace(/^0+/, '') || '0';
  return s;
}

function lexusCategory(text) {
  const s = lexusStr(text).toLowerCase();
  if (!s) return 'progress';
  if (/cancel/.test(s)) return 'cancelled';
  if (/\bpayment\b|\bpaid\b/.test(s)) return 'delivered';
  if (/\b(not|un|non)[\s-]*deliver/.test(s)) return 'progress';
  if (/deliver/.test(s)) return 'delivered';
  return 'progress';
}

const CONTROLLER_USERS_FILE = path.join(PERSISTENT_ROOT, 'controller-users.json');
const CONTROLLER_LOG_STATUSES = Object.freeze(['Payment', 'Cancelled', 'In progress']);
const DEFAULT_CONTROLLER_USERS = {
  toyotaB2c: [
    { id: 'mohammed-alfadul', name: 'Mohammed Alfadul', password: '1234', active: true },
    { id: 'mohannad-alyoubi', name: 'Mohannad Alyoubi', password: '1234', active: true }
  ],
  lexusB2c: [
    { id: 'hamid-saeed', name: 'Hamid Saeed', password: '1234', active: true }
  ]
};

function controllerNormName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}
function controllerUserId(name, used) {
  let base = controllerNormName(name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'user';
  let id = base;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}
function sanitizeControllerUser(raw, used, fallback) {
  const name = String((raw && raw.name) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) return null;
  const prevPass = fallback && fallback.password ? String(fallback.password) : '';
  const password = String((raw && raw.password) || prevPass || '').slice(0, 80);
  if (!password) return null;
  const id = String((raw && raw.id) || '').trim().slice(0, 80);
  return {
    id: id && !used.has(id) ? (used.add(id), id) : controllerUserId(name, used),
    name,
    password,
    active: raw && raw.active === false ? false : true
  };
}
function sanitizeControllerUsers(raw) {
  const out = { toyotaB2c: [], lexusB2c: [] };
  ['toyotaB2c', 'lexusB2c'].forEach((slot) => {
    const used = new Set();
    const list = Array.isArray(raw && raw[slot]) ? raw[slot] : [];
    const defaults = DEFAULT_CONTROLLER_USERS[slot] || [];
    list.forEach((item, i) => {
      const user = sanitizeControllerUser(item, used, defaults[i]);
      if (user) out[slot].push(user);
    });
  });
  return out;
}
function loadControllerUsers() {
  try {
    if (fs.existsSync(CONTROLLER_USERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONTROLLER_USERS_FILE, 'utf8'));
      const next = sanitizeControllerUsers(parsed);
      if (next.toyotaB2c.length || next.lexusB2c.length) return next;
    }
  } catch { /* seed defaults */ }
  return saveControllerUsers(DEFAULT_CONTROLLER_USERS);
}
function saveControllerUsers(data) {
  fs.mkdirSync(path.dirname(CONTROLLER_USERS_FILE), { recursive: true });
  const next = sanitizeControllerUsers(data);
  const tmp = `${CONTROLLER_USERS_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, CONTROLLER_USERS_FILE);
  return next;
}
function publicControllerUsers(data) {
  const map = (list) => (list || []).filter((u) => u.active !== false).map((u) => ({ id: u.id, name: u.name }));
  return { toyotaB2c: map(data.toyotaB2c), lexusB2c: map(data.lexusB2c) };
}
function normalizeLogStatus(value) {
  const s = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (s === 'payment' || s === 'paid') return 'Payment';
  if (s === 'cancelled' || s === 'canceled' || s === 'cancel') return 'Cancelled';
  if (s === 'in progress' || s === 'progress' || s === 'in-progress') return 'In progress';
  return '';
}
function orderKeyBase(key) {
  return String(key || '').replace(/#\d+$/, '');
}
function rehomeB2cTracker(slot, buf) {
  let book = null;
  try { book = buf ? readLexusB2c(buf) : null; } catch { book = null; }
  if (!book || !book.rows.length) return;
  const data = loadB2cTracker(slot);
  const fileKeys = new Set(book.rows.map((row) => row.key));
  let changed = false;
  book.rows.forEach((row) => {
    if (data.orders[row.key]) return;
    const base = orderKeyBase(row.key);
    const oldKey = Object.keys(data.orders).find((key) => (
      key !== row.key
      && orderKeyBase(key) === base
      && !fileKeys.has(key)
    ));
    if (!oldKey) return;
    data.orders[row.key] = data.orders[oldKey];
    delete data.orders[oldKey];
    changed = true;
  });
  if (!changed) return;
  data.at = Date.now();
  saveB2cTracker(slot, data);
  broadcastB2cTracker(slot, data.at, book.rows.map((row) => row.key).slice(0, 50));
}

function readLexusB2c(buf) {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const names = wb.SheetNames || [];
  const sheetName = names.find((n) => /^\s*details\s*$/i.test(n)) || names.find((n) => /details/i.test(n)) || names[1] || names[0];
  const ws = sheetName && wb.Sheets[sheetName];
  if (!ws || !ws['!ref']) return null;
  const range = XLSX.utils.decode_range(ws['!ref']);
  range.s.c = 0;
  const lines = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', blankrows: false, raw: true, range })
    .filter((l) => Array.isArray(l) && l.some((c) => lexusStr(c) !== ''));

  let headerIdx = -1;
  let orderCol = -1;
  for (let i = 0; i < Math.min(lines.length, 40) && headerIdx < 0; i += 1) {
    const idx = lines[i].findIndex((c) => LEXUS_ORDER_HEADER(lexusNormHeader(c)));
    if (idx >= 0) { headerIdx = i; orderCol = idx; }
  }
  if (headerIdx < 0) return null;

  const headerLine = lines[headerIdx];
  let width = 0;
  for (let i = headerIdx; i < lines.length; i += 1) width = Math.max(width, lines[i].length);
  while (width > 0 && lines.slice(headerIdx).every((l) => lexusStr(l[width - 1]) === '')) width -= 1;
  const seen = {};
  const headers = Array.from({ length: width }, (_, c) => {
    const h = lexusStr(headerLine[c]) || `Column ${XLSX.utils.encode_col(c)}`;
    seen[h] = (seen[h] || 0) + 1;
    return seen[h] > 1 ? `${h} (${seen[h]})` : h;
  });
  const hkeys = headers.map(lexusNormHeader);
  let statusCol = hkeys.findIndex((n) => n === 'status' || n === 'order status');
  if (statusCol < 0) statusCol = hkeys.findIndex((n) => /status/.test(n) && !/date|time/.test(n));

  const rows = [];
  const dup = {};
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const base = lexusOrderKey(line[orderCol]);
    if (!base || lexusNormHeader(line[orderCol]) === hkeys[orderCol]) continue;
    dup[base] = (dup[base] || 0) + 1;
    rows.push({
      key: dup[base] > 1 ? `${base}#${dup[base]}` : base,
      line: Array.from({ length: width }, (_, c) => (line[c] == null ? '' : line[c])),
    });
  }
  return {
    wb,
    sheetName,
    pre: lines.slice(0, headerIdx),
    headerRow: Array.from({ length: width }, (_, c) => (headerLine[c] == null ? '' : headerLine[c])),
    headers,
    hkeys,
    statusCol,
    rows,
  };
}

function writeLexusB2c(parsed, headerRow, lines) {
  parsed.wb.Sheets[parsed.sheetName] = XLSX.utils.aoa_to_sheet([...parsed.pre, headerRow, ...lines]);
  return XLSX.write(parsed.wb, { type: 'buffer', bookType: 'xlsx', compression: true });
}

/**
 * New Lexus/Toyota B2C file + the one already on the server → one file:
 * matching orders take the new values, new orders are added, orders missing from the
 * new file are removed. Tracker edits/notes stay in JSON overlays (not the workbook).
 * Orders closed at End of month are not brought back while the new file still shows them delivered / cancelled.
 */
function mergeLexusB2c(prevBuf, nextBuf, archived, label = 'Lexus') {
  const next = readLexusB2c(nextBuf);
  if (!next) return { error: `No "Order No" column in the new ${label} B2C file · kept the existing data` };
  let prev = null;
  try { prev = prevBuf ? readLexusB2c(prevBuf) : null; } catch { prev = null; }

  const colIndex = new Map(next.hkeys.map((k, c) => [k, c]));
  const headerRow = next.headerRow.slice();
  if (prev) {
    prev.hkeys.forEach((k, c) => {
      if (colIndex.has(k)) return;
      colIndex.set(k, headerRow.length);
      headerRow.push(prev.headers[c]);
    });
  }
  const width = headerRow.length;
  const prevByKey = new Map(prev ? prev.rows.map((r) => [r.key, r]) : []);
  const fillFromPrev = (row, line) => prev.hkeys.forEach((k, c) => { line[colIndex.get(k)] = row.line[c]; });

  const out = [];
  const used = new Set();
  const summary = { added: 0, updated: 0, kept: 0, removed: 0, skipped: 0, total: 0 };
  next.rows.forEach((row) => {
    const old = prevByKey.get(row.key);
    const status = next.statusCol >= 0 ? row.line[next.statusCol] : '';
    if (!old && archived && archived[row.key] && lexusCategory(status) !== 'progress') {
      summary.skipped += 1;
      return;
    }
    const line = new Array(width).fill('');
    if (old) fillFromPrev(old, line);
    row.line.forEach((v, c) => { line[c] = v; });
    out.push(line);
    used.add(row.key);
    summary[old ? 'updated' : 'added'] += 1;
  });
  if (prev) {
    prev.rows.forEach((row) => {
      if (used.has(row.key)) return;
      // Dropped from the new Admin Push file — remove from the live workbook.
      summary.removed += 1;
    });
  }
  summary.total = out.length;
  return { buffer: writeLexusB2c(next, headerRow, out), summary };
}

/** @returns {{ buffer: Buffer, name: string, summary: object|null }} */
function pushLexusB2c(prevBuf, prevName, buf, name, slot = 'lexusB2c') {
  if (prevBuf && prevBuf.equals(buf)) return { buffer: buf, name, summary: null };
  const label = B2C_SLOTS[slot].label;
  const archived = loadB2cTracker(slot).archived;
  if (!prevBuf && !Object.keys(archived).length) return { buffer: buf, name, summary: null };
  let merged;
  try {
    merged = mergeLexusB2c(prevBuf, buf, archived, label);
  } catch (err) {
    console.error(`[report-sheet/push] ${label} B2C merge`, err);
    merged = { error: `Could not read the new ${label} B2C file (${err.message}) · kept the existing data` };
  }
  if (merged.error) {
    return prevBuf
      ? { buffer: prevBuf, name: prevName, summary: { error: merged.error } }
      : { buffer: buf, name, summary: { error: merged.error } };
  }
  return { buffer: merged.buffer, name: name.replace(/\.(csv|xls|xlsx|xlsm)$/i, '') + '.xlsx', summary: merged.summary };
}

app.post('/api/report-sheet/push', async (req, res) => {
  try {
    ensureReportSheetDirs();
    const body = req.body || {};
    const at = Date.now();
    const wanted = body.region != null && String(body.region).trim() !== ''
      ? normReportRegion(body.region)
      : activeReportRegion();
    if (body.region != null && String(body.region).trim() !== '' && !wanted) {
      return res.status(400).json({ error: 'Unknown region' });
    }
    const region = wanted || activeReportRegion();
    return await rtlRegionAls.run(region, () => ytdRegionAls.run(region, () => handleReportSheetPush(req, res, region, at, body)));
  } catch (err) {
    console.error('[report-sheet/push]', err);
    return res.status(500).json({ error: err.message || 'Push failed' });
  }
});

async function handleReportSheetPush(req, res, region, at, body) {
  try {
    ensureRtlDayRollover();
    const live = activeReportRegion();
    const isEsal = region === REPORT_MAIN_REGION;
    const filesIn = body.files && typeof body.files === 'object' ? body.files : {};
    const slots = [];
    const prevMeta = loadReportSheetMeta(region);
    const esalMeta = loadReportSheetMeta(REPORT_MAIN_REGION);
    const pushedControl = sanitizeGecControl(body.gecControl);
    const prevControl = sanitizeGecControl(prevMeta.gecControl);
    const controlChanged = !!pushedControl && JSON.stringify(pushedControl) !== JSON.stringify(prevControl);

    // A Push only replaces the workbooks included in this upload.
    // Files the admin did not send stay on disk, including E-Sales and Back Order.
    const prevFiles = {};
    const b2cMerge = {};
    REPORT_SLOT_IDS.forEach((id) => {
      const fp = reportSheetFilePath(id, region);
      prevFiles[id] = {
        fp,
        buf: fs.existsSync(fp) ? fs.readFileSync(fp) : null,
        name: (prevMeta.fileNames && prevMeta.fileNames[id]) || `${id}.xlsx`,
      };
    });
    B2C_SLOT_IDS.forEach((id) => { b2cMerge[id] = null; });

    const fileNames = { ...(prevMeta.fileNames || {}) };
    let rtlSnapshot = null;
    let ytdPushSnapshot = null;
    let deliveryRtl = null;

    for (const id of REPORT_SLOT_IDS) {
      const entry = filesIn[id];
      if (!entry || !entry.base64) {
        if (prevFiles[id].buf) slots.push(id);
        continue;
      }
      let buf = Buffer.from(String(entry.base64), 'base64');
      if (!buf.length) {
        if (prevFiles[id].buf) slots.push(id);
        continue;
      }
      let name = String(entry.name || `${id}.xlsx`).trim() || `${id}.xlsx`;
      if (B2C_SLOTS[id]) {
        const prev = prevFiles[id];
        const merged = pushLexusB2c(prev.buf, prev.name, buf, name, id);
        buf = merged.buffer;
        name = merged.name;
        b2cMerge[id] = merged.summary;
      }
      const fp = reportSheetFilePath(id, region);
      fs.writeFileSync(fp, buf);
      fileNames[id] = name;
      slots.push(id);
      if (isEsal && B2C_SLOTS[id]) rehomeB2cTracker(id, buf);

      if (id === 'sales') {
        try {
          ytdPushSnapshot = createYtdSnapshot(buf, name, at);
        } catch (snapErr) {
          console.error('[report-sheet/push] YTD snapshot', snapErr);
          ytdPushSnapshot = { ok: false, error: snapErr.message || 'YTD snapshot was not saved' };
        }
      }

      if (id === 'rtl') {
        try {
          const vehicles = scanRtlStockBuffer(buf);
          // Live Push always archives as TODAY (Riyadh) only — past schedule days stay on Data Uploader day files.
          rtlSnapshot = persistRtlDailySnapshot({
            dateKey: todayIsoRiyadh(),
            vehicles,
            fileName: name,
            source: 'admin-push',
            excelBuffer: buf,
            at
          });
        } catch (snapErr) {
          console.error('[report-sheet/push] RTL snapshot', snapErr);
        }
      }

      if (isEsal && id === 'rtl') {
        try {
          deliveryRtl = deliveryTransformation.syncFromRtlPush({
            buffer: buf,
            fileName: name,
            pushId: rtlSnapshot && rtlSnapshot.id,
            at,
            source: 'admin-push',
            fileDate: todayIsoRiyadh(),
          });
        } catch (syncErr) {
          console.error('[report-sheet/push] delivery RTL sync', syncErr);
          deliveryRtl = { ok: false, error: syncErr.message || 'Delivery Transformation sync failed' };
        }
      }
    }

    const remoteUrl = String(process.env.DELIVERY_RTL_SYNC_URL || '').trim();
    const remoteSecret = String(process.env.DELIVERY_RTL_SYNC_SECRET || '').trim();
    if (isEsal && deliveryRtl && deliveryRtl.ok && remoteUrl && remoteSecret && filesIn.rtl && filesIn.rtl.base64) {
      try {
        const remoteRes = await fetch(remoteUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-rtl-sync-secret': remoteSecret,
          },
          body: JSON.stringify({
            base64: filesIn.rtl.base64,
            fileName: fileNames.rtl,
            pushId: rtlSnapshot && rtlSnapshot.id,
            at,
            fileDate: todayIsoRiyadh(),
            source: 'admin-push',
          }),
          signal: AbortSignal.timeout(15000),
        });
        const remoteBody = await remoteRes.json().catch(() => ({}));
        deliveryRtl = {
          ...deliveryRtl,
          remote: remoteRes.ok
            ? { ok: true, status: remoteRes.status, uniqueVins: remoteBody.uniqueVins }
            : { ok: false, status: remoteRes.status, error: remoteBody.error || remoteBody.message || 'Remote sync was not confirmed' },
        };
      } catch (remoteErr) {
        deliveryRtl = {
          ...deliveryRtl,
          remote: { ok: false, error: remoteErr.message || 'Remote RTL sync failed' },
        };
      }
    }

    const meta = {
      at,
      targetsAt: at,
      slots,
      hasSales: slots.includes('sales'),
      hasCancelled: slots.includes('cancelled'),
      targets: Array.isArray(body.targets) ? body.targets : [],
      accessoriesSettled: Math.max(0, Number(body.accessoriesSettled) || 0),
      workingDays: Math.max(1, Number(body.workingDays) || 22),
      channelTargets: body.channelTargets && typeof body.channelTargets === 'object'
        ? sanitizeChannelTargets(body.channelTargets)
        : sanitizeChannelTargets(prevMeta.channelTargets),
      allocationValues: body.allocationValues && typeof body.allocationValues === 'object'
        ? body.allocationValues
        : {},
      allocationSuffixes: body.allocationSuffixes && typeof body.allocationSuffixes === 'object'
        ? sanitizeAllocationSuffixes(body.allocationSuffixes)
        : sanitizeAllocationSuffixes(prevMeta.allocationSuffixes),
      allocationCatalog: body.allocationCatalog != null
        ? sanitizeAllocationCatalog(body.allocationCatalog)
        : sanitizeAllocationCatalog(prevMeta.allocationCatalog),
      gecSlaMinutes: positiveOr(body.gecSlaMinutes, 5),
      gecControl: pushedControl || prevControl,
      gecControlAt: controlChanged ? at : (Number(prevMeta.gecControlAt) || 0),
      fileNames,
      region,
      viewerAccess: sanitizeViewerAccess(esalMeta.viewerAccess),
      viewerAccessAt: Number(esalMeta.viewerAccessAt) || 0
    };
    if (isEsal) {
      meta.viewerAccess = sanitizeViewerAccess(
        body.viewerAccess != null && control.isAdmin(req) ? body.viewerAccess : esalMeta.viewerAccess
      );
      meta.viewerAccessAt = Number(esalMeta.viewerAccessAt) || 0;
    } else {
      delete meta.viewerAccess;
      delete meta.viewerAccessAt;
    }
    saveReportSheetMeta(meta, region);
    syncRegionReservedStaff(region, meta.targets);
    if (region === live) broadcastReportSheetUpdate(at);
    // Do NOT rebuild reserved live VIN rows here (that would wipe statuses/notes).
    // When Back Order is pushed, notify reserved clients so Q1–Q3 recompute from the new BO file.
    if (isEsal && slots.includes('backorder')) {
      try {
        const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
        if (boPath && fs.existsSync(boPath)) {
          const hubDir = path.join(PERSISTENT_ROOT, 'bo-data');
          fs.mkdirSync(hubDir, { recursive: true });
          const hubFile = path.join(hubDir, 'bo-data.json');
          const wb = XLSX.read(fs.readFileSync(boPath), { type: 'buffer' });
          const sheetName = (wb.SheetNames || [])[0] || '';
          const sheet = sheetName ? wb.Sheets[sheetName] : null;
          const matrix = sheet ? XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }) : [];
          const headers = (matrix[0] || []).map((h) => String(h == null ? '' : h).trim());
          const rows = [];
          for (let r = 1; r < matrix.length; r += 1) {
            const line = matrix[r] || [];
            if (!line.some((cell) => String(cell == null ? '' : cell).trim())) continue;
            const obj = {};
            headers.forEach((h, i) => {
              if (!h) return;
              obj[h] = line[i] == null ? '' : line[i];
            });
            rows.push(obj);
          }
          const payload = {
            filename: fileNames.backorder || 'Back Order.xlsx',
            sheetName,
            sheets: wb.SheetNames || [],
            rowCount: rows.length,
            uploadedAt: new Date(at).toISOString(),
            headers,
            rows
          };
          fs.writeFileSync(hubFile, JSON.stringify(payload, null, 2), 'utf8');
        }
      } catch (hubErr) {
        console.error('[report-sheet/push] hub BO mirror failed', hubErr.message || hubErr);
      }
      broadcastReservedOrdersUpdate(at);
    }
    if (region === 'jubail' && (filesIn.backorder || filesIn.reserved || filesIn.rtl)) {
      broadcastReservedJubailUpdate(at);
    }
    return res.json({
      ok: true,
      at,
      slots,
      hasSales: meta.hasSales,
      hasCancelled: meta.hasCancelled,
      region,
      live: region === live,
      lexusB2c: b2cMerge.lexusB2c,
      toyotaB2c: b2cMerge.toyotaB2c,
      ytdSnapshot: ytdPushSnapshot,
      deliveryRtl,
      rtlDaily: rtlSnapshot
        ? {
          id: rtlSnapshot.id,
          date: rtlSnapshot.date,
          count: rtlSnapshot.count,
          at: rtlSnapshot.at,
          excelSaved: rtlSnapshot.excelSaved
        }
        : null
    });
  } catch (err) {
    console.error('[report-sheet/push]', err);
    return res.status(500).json({ error: err.message || 'Push failed' });
  }
}

app.post('/api/report-sheet/clear', (req, res) => {
  try {
    const region = regionFromReq(req);
    clearReportSheetFiles(region);
    const prev = loadReportSheetMeta(region);
    const esal = loadReportSheetMeta(REPORT_MAIN_REGION);
    const meta = defaultReportSheetMeta();
    meta.at = Date.now();
    // GEC CONTROL is configuration, not pushed data — keep it.
    meta.gecControl = sanitizeGecControl(prev.gecControl);
    meta.gecControlAt = Number(prev.gecControlAt) || 0;
    if (region === REPORT_MAIN_REGION) {
      meta.viewerAccess = sanitizeViewerAccess(esal.viewerAccess);
      meta.viewerAccessAt = Number(esal.viewerAccessAt) || 0;
    } else {
      delete meta.viewerAccess;
      delete meta.viewerAccessAt;
    }
    saveReportSheetMeta(meta, region);
    if (region === activeReportRegion()) broadcastReportSheetUpdate(meta.at);
    return res.json({ ok: true, at: meta.at, region, live: region === activeReportRegion() });
  } catch (err) {
    console.error('[report-sheet/clear]', err);
    return res.status(500).json({ error: err.message || 'Clear failed' });
  }
});

/**
 * B2C Controllers (Lexus · Toyota) · per-order user data (cell edits, note, follow-ups, first seen).
 * One file per brand, separate from the pushed files so Admin Push / Clear never overwrite what users entered.
 */
const LEXUS_KEY_RE = /^[A-Z0-9][A-Z0-9\-_/#.]{0,79}$/;

function loadB2cTracker(slot) {
  const file = B2C_SLOTS[slot].file;
  try {
    if (!fs.existsSync(file)) return { at: 0, orders: {}, archived: {} };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      at: Number(parsed && parsed.at) || 0,
      orders: parsed && parsed.orders && typeof parsed.orders === 'object' ? parsed.orders : {},
      archived: parsed && parsed.archived && typeof parsed.archived === 'object' ? parsed.archived : {}
    };
  } catch {
    return { at: 0, orders: {}, archived: {} };
  }
}

function saveB2cTracker(slot, data) {
  const file = B2C_SLOTS[slot].file;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

function broadcastB2cTracker(slot, at, keys) {
  const payload = JSON.stringify({ type: B2C_SLOTS[slot].ws, at, keys });
  for (const client of wsClients) {
    if (client.readyState === 1) {
      try {
        client.send(payload);
      } catch {
        /* ignore */
      }
    }
  }
}

const lexusText = (v, max) => String(v == null ? '' : v).slice(0, max);

B2C_SLOT_IDS.forEach((slot) => {
const { api } = B2C_SLOTS[slot];

app.get(`${api}/state`, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const { at, orders } = loadB2cTracker(slot);
  res.json({ at, orders });
});

/** Orders shown for the first time start their 24 h follow-up clock now (existing ones keep theirs). */
app.post(`${api}/seen`, (req, res) => {
  try {
    const keys = Array.isArray(req.body && req.body.keys) ? req.body.keys : [];
    const data = loadB2cTracker(slot);
    const at = Date.now();
    const added = [];
    for (const raw of keys.slice(0, 20000)) {
      const key = String(raw || '').trim().toUpperCase();
      if (!LEXUS_KEY_RE.test(key)) continue;
      const entry = data.orders[key] || (data.orders[key] = {});
      if (!entry.firstSeenAt) {
        entry.firstSeenAt = at;
        added.push(key);
      }
    }
    if (added.length) {
      data.at = at;
      saveB2cTracker(slot, data);
      broadcastB2cTracker(slot, at, added.slice(0, 50));
    }
    return res.json({ ok: true, at: data.at, added: added.length });
  } catch (err) {
    console.error(`[${api}/seen]`, err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

/**
 * body: { key, by, edits?: { [header]: string|null }, note?: string, status?: string, followUp?: true }
 * A follow-up must come with a status (Payment / Cancelled / In progress) and a note.
 */
app.post(`${api}/order`, (req, res) => {
  try {
    const body = req.body || {};
    const key = String(body.key || '').trim().toUpperCase();
    if (!LEXUS_KEY_RE.test(key)) return res.status(400).json({ error: 'Invalid order key' });
    const by = lexusText(body.by, 60).trim();
    const data = loadB2cTracker(slot);
    const existing = data.orders[key] || {};
    const logStatus = normalizeLogStatus(body.status);
    if (body.followUp === true) {
      const next = body.note === undefined ? '' : lexusText(body.note, 4000).trim();
      if (!logStatus) return res.status(400).json({ error: 'Choose Payment, Cancelled, or In progress' });
      if (!next) return res.status(400).json({ error: 'Write a note before recording a follow-up' });
      const last = Array.isArray(existing.followUps) ? existing.followUps[existing.followUps.length - 1] : null;
      if (last && lexusText(last.note, 4000).trim() === next && normalizeLogStatus(last.status) === logStatus) {
        return res.status(400).json({ error: 'Change the status or the note before saving again' });
      }
    }
    const at = Date.now();
    const entry = data.orders[key] || (data.orders[key] = {});
    if (!entry.firstSeenAt) entry.firstSeenAt = at;

    if (body.edits && typeof body.edits === 'object') {
      const edits = entry.edits && typeof entry.edits === 'object' ? entry.edits : {};
      Object.entries(body.edits).slice(0, 200).forEach(([header, value]) => {
        const h = lexusText(header, 120);
        if (!h) return;
        if (value === null) delete edits[h];
        else edits[h] = lexusText(value, 2000);
      });
      entry.edits = edits;
    }
    if (body.note !== undefined) entry.note = lexusText(body.note, 4000);
    if (logStatus) entry.logStatus = logStatus;
    if (body.followUp === true) {
      const list = Array.isArray(entry.followUps) ? entry.followUps : [];
      list.push({ at, by, note: entry.note || '', status: entry.logStatus || logStatus || '' });
      entry.followUps = list.slice(-200);
    }
    entry.updatedAt = at;
    entry.updatedBy = by;
    data.at = at;
    saveB2cTracker(slot, data);
    broadcastB2cTracker(slot, at, [key]);
    return res.json({ ok: true, at, key, order: entry });
  } catch (err) {
    console.error(`[${api}/order]`, err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});
});

/**
 * Admin → End of month: one workbook with every sheet of every pushed file (+ Lexus notes / follow-ups),
 * saved on the server and returned for download, then Delivered + Cancelled orders leave the Lexus B2C data.
 */
const END_OF_MONTH_PASSWORD = process.env.END_OF_MONTH_PASSWORD || '1234';
const END_OF_MONTH_DIR = path.join(REPORT_SHEET_DIR, 'end-of-month');
const REPORT_SLOT_LABELS = Object.freeze({
  backorder: 'Back Order',
  rtl: 'RTL Stock',
  central: 'E-Sales Stock',
  sales: 'Sales Raw',
  cancelled: 'Cancelled BOs',
  accessories: 'Accessories',
  gec: 'GEC',
  gecVisitors: 'GEC Visitors',
  lexusB2c: 'Lexus B2C',
  toyotaB2c: 'Toyota B2C',
});

function riyadhStamp(ms) {
  const d = new Date(ms + 3 * 3600000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}_${p(d.getUTCHours())}-${p(d.getUTCMinutes())}`;
}

app.post('/api/report-sheet/end-of-month', (req, res) => {
  try {
    const body = req.body || {};
    if (String(body.password || '') !== END_OF_MONTH_PASSWORD) return res.status(403).json({ error: 'Wrong password' });
    ensureReportSheetDirs();
    const at = Date.now();
    const meta = loadReportSheetMeta();
    const fileNames = meta.fileNames || {};

    const out = XLSX.utils.book_new();
    const usedNames = new Set();
    const addSheet = (ws, wanted) => {
      const base = String(wanted).replace(/[\\/?*[\]:]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Sheet';
      let name = base;
      for (let i = 2; usedNames.has(name.toLowerCase()); i += 1) name = `${base.slice(0, 31 - String(i).length - 1)}~${i}`;
      usedNames.add(name.toLowerCase());
      XLSX.utils.book_append_sheet(out, ws, name);
    };

    const files = [];
    const sources = [];
    for (const id of REPORT_SLOT_IDS) {
      const fp = reportSheetFilePath(id);
      if (!fs.existsSync(fp)) continue;
      try {
        const wb = XLSX.read(fs.readFileSync(fp), { type: 'buffer', cellNF: true });
        sources.push({ id, wb });
        files.push([REPORT_SLOT_LABELS[id] || id, fileNames[id] || `${id}.xlsx`, (wb.SheetNames || []).join(', ')]);
      } catch (err) {
        files.push([REPORT_SLOT_LABELS[id] || id, fileNames[id] || `${id}.xlsx`, `Could not read: ${err.message}`]);
      }
    }
    if (!sources.length) return res.status(400).json({ error: 'No pushed files on the server · nothing to export' });

    // Each B2C brand: split into orders that stay (in progress) and orders that close (delivered / cancelled).
    const brands = B2C_SLOT_IDS.map((slot) => {
      const fp = reportSheetFilePath(slot);
      const tracker = loadB2cTracker(slot);
      let book = null;
      const closed = { delivered: [], cancelled: [] };
      const keepLines = [];
      if (fs.existsSync(fp)) {
        try { book = readLexusB2c(fs.readFileSync(fp)); } catch { book = null; }
      }
      if (book) {
        const statusHeader = book.statusCol >= 0 ? book.headers[book.statusCol] : '';
        book.rows.forEach((row) => {
          const edits = (tracker.orders[row.key] && tracker.orders[row.key].edits) || {};
          const status = statusHeader && Object.prototype.hasOwnProperty.call(edits, statusHeader)
            ? edits[statusHeader]
            : (book.statusCol >= 0 ? row.line[book.statusCol] : '');
          const cat = lexusCategory(status);
          if (cat === 'progress') keepLines.push(row.line);
          else closed[cat].push(row.key);
        });
      }
      const closedKeys = [...closed.delivered, ...closed.cancelled];
      return { slot, label: B2C_SLOTS[slot].label, fp, tracker, book, closed, closedKeys, keepLines };
    });

    const summary = [
      ['End of month', riyadhStamp(at).replace('_', ' ')],
      ...brands.flatMap((b) => [
        [],
        [`${b.label} orders removed`, b.closedKeys.length],
        ['· Delivered', b.closed.delivered.length],
        ['· Cancelled', b.closed.cancelled.length],
        [`${b.label} orders kept (in progress)`, b.keepLines.length],
      ]),
      [],
      ['Slot', 'File', 'Sheets'],
      ...files,
    ];
    addSheet(XLSX.utils.aoa_to_sheet(summary), 'Summary');
    sources.forEach(({ id, wb }) => {
      (wb.SheetNames || []).forEach((sn) => addSheet(wb.Sheets[sn], `${REPORT_SLOT_LABELS[id] || id} - ${sn}`));
    });

    const fmt = (ms) => (ms ? riyadhStamp(Number(ms)).replace('_', ' ').replace(/-(\d\d)$/, ':$1') : '');
    brands.forEach(({ label, tracker, closed, closedKeys }) => {
      const closedSet = new Set(closedKeys);
      const notes = [['Order', 'Closed now', 'Note', 'Follow-ups', 'Last follow-up', 'Last by', 'Follow-up history', 'Edited cells', 'First seen', 'Updated by', 'Updated']];
      Object.entries(tracker.orders).forEach(([key, o]) => {
        const followUps = Array.isArray(o.followUps) ? o.followUps : [];
        const edits = o.edits && typeof o.edits === 'object' ? Object.entries(o.edits) : [];
        if (!o.note && !followUps.length && !edits.length) return;
        const last = followUps[followUps.length - 1] || {};
        notes.push([
          key,
          closedSet.has(key) ? (closed.delivered.includes(key) ? 'Delivered' : 'Cancelled') : '',
          o.note || '',
          followUps.length,
          fmt(last.at),
          last.by || '',
          followUps.map((f) => `${fmt(f.at)} ${f.by || ''}${f.note ? ` · ${f.note}` : ''}`).join('\n').slice(0, 32000),
          edits.map(([h, v]) => `${h}: ${v}`).join('\n').slice(0, 32000),
          fmt(o.firstSeenAt),
          o.updatedBy || '',
          fmt(o.updatedAt),
        ]);
      });
      if (notes.length > 1) addSheet(XLSX.utils.aoa_to_sheet(notes), `${label} notes & follow-ups`);
    });

    const archive = XLSX.write(out, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fileName = `End-of-month_${riyadhStamp(at)}.xlsx`;
    fs.mkdirSync(END_OF_MONTH_DIR, { recursive: true });
    fs.writeFileSync(path.join(END_OF_MONTH_DIR, fileName), archive);

    const changed = brands.filter((b) => b.book && b.closedKeys.length);
    changed.forEach(({ slot, fp, tracker, book, closedKeys, keepLines }) => {
      fs.writeFileSync(fp, writeLexusB2c(book, book.headerRow, keepLines));
      closedKeys.forEach((key) => {
        delete tracker.orders[key];
        tracker.archived[key] = at;
      });
      tracker.at = at;
      saveB2cTracker(slot, tracker);
    });
    if (changed.length) {
      meta.at = at;
      saveReportSheetMeta(meta);
      broadcastReportSheetUpdate(at);
      changed.forEach(({ slot, closedKeys }) => broadcastB2cTracker(slot, at, closedKeys.slice(0, 50)));
    }

    const brandInfo = {};
    brands.forEach((b) => {
      brandInfo[b.slot] = {
        label: b.label,
        hasFile: !!b.book,
        removed: b.closedKeys.length,
        delivered: b.closed.delivered.length,
        cancelled: b.closed.cancelled.length,
        kept: b.keepLines.length,
      };
    });
    const lexusInfo = brandInfo.lexusB2c;
    const info = {
      at,
      removed: lexusInfo.removed,
      delivered: lexusInfo.delivered,
      cancelled: lexusInfo.cancelled,
      kept: lexusInfo.kept,
      brands: brandInfo,
      sheets: out.SheetNames.length,
      files: sources.length,
    };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('X-File-Name', encodeURIComponent(fileName));
    res.setHeader('X-End-Of-Month', encodeURIComponent(JSON.stringify(info)));
    res.setHeader('Cache-Control', 'no-store');
    return res.send(archive);
  } catch (err) {
    console.error('[report-sheet/end-of-month]', err);
    return res.status(500).json({ error: err.message || 'End of month failed' });
  }
});

/** RTL daily VIN/product/suffix archive — does not touch live dashboard slots. */
app.get('/api/rtl-daily/meta', (_req, res) => {
  try {
    ensureRtlDayRollover();
    const pruned = pruneRtlDailyOutsideCurrentMonth();
    const hydrated = rehydrateRtlFromByDayMirrors();
    const index = loadRtlDailyIndex();
    const activeByDay = index.activeByDay || {};
    const snapshots = listRtlSnapshotsNewestFirst().map((s) => ({
      ...s,
      active: Boolean(s.date && activeByDay[s.date] === s.id)
    }));
    return res.json({
      snapshots,
      activeByDay,
      today: todayIsoRiyadh(),
      persistentRoot: PERSISTENT_ROOT,
      archiveDir: rtlDailyDir(),
      byDayDir: path.join(rtlDailyDir(), 'by-day'),
      rehydratedDays: Number(hydrated && hydrated.restored) || 0,
      storedMonth: todayIsoRiyadh().slice(0, 7),
      prunedDays: Number(pruned && pruned.removed) || 0
    });
  } catch (err) {
    console.error('[rtl-daily/meta]', err);
    return res.status(500).json({ error: err.message || 'Failed to load RTL daily index' });
  }
});

/** Download the stable by-day Excel mirror (Admin-style durable file). */
app.get('/api/rtl-daily/by-day/:date/excel', (req, res) => {
  try {
    const dateKey = normalizeDateKey(req.params.date);
    if (!dateKey || !isValidRtlDateKey(dateKey)) {
      return res.status(400).json({ error: 'Invalid date' });
    }
    const xfp = rtlDailyByDayExcelPath(dateKey);
    if (!xfp || !fs.existsSync(xfp)) {
      return res.status(404).json({ error: `No by-day Excel for ${dateKey}` });
    }
    let fileName = `${dateKey}.xlsx`;
    const metaFp = rtlDailyByDayMetaPath(dateKey);
    if (metaFp && fs.existsSync(metaFp)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaFp, 'utf8'));
        if (meta && meta.fileName) fileName = String(meta.fileName);
      } catch { /* ignore */ }
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"`);
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(xfp);
  } catch (err) {
    console.error('[rtl-daily/by-day/excel]', err);
    return res.status(500).json({ error: err.message || 'Download failed' });
  }
});

/** One active RTL file per calendar day for a month (schedule day columns). */
app.get('/api/rtl-daily/active-month', (req, res) => {
  try {
    ensureRtlDayRollover();
    pruneRtlDailyOutsideCurrentMonth();
    rehydrateRtlFromByDayMirrors();
    const month = String(req.query.month || '').trim();
    const pack = loadRtlActiveMonth(month);
    if (!pack) {
      return res.status(400).json({ error: 'month query required as YYYY-MM' });
    }
    return res.json(pack);
  } catch (err) {
    console.error('[rtl-daily/active-month]', err);
    return res.status(500).json({ error: err.message || 'Failed to load active month' });
  }
});

/**
 * Use date: pin a specific snapshot as the active RTL file for its calendar day.
 * Schedule day N for that date then uses only this file (not every push that day).
 */
app.post('/api/rtl-daily/use', (req, res) => {
  try {
    const body = req.body || {};
    const id = String(body.id || '').trim();
    const dateField = String(body.date || '').trim();
    const ref = id || dateField;
    if (!ref) {
      return res.status(400).json({ error: 'id (snapshot id) is required' });
    }
    let dateOverride = String(body.scheduleDate || body.targetDate || body.dateKey || '').trim();
    // When id is present and date is YYYY-MM-DD, treat date as the schedule day to pin.
    if (!dateOverride && id && /^\d{4}-\d{2}-\d{2}$/.test(dateField)) {
      dateOverride = dateField;
    }
    const result = setRtlActiveSnapshot(ref, dateOverride);
    if (!result) return res.status(404).json({ error: 'Snapshot not found or invalid schedule date' });
    return res.json({
      ok: true,
      id: result.id,
      date: result.date,
      asOfDate: result.asOfDate,
      count: result.count,
      at: result.at,
      fileName: result.fileName,
      source: result.source,
      activeByDay: result.activeByDay
    });
  } catch (err) {
    console.error('[rtl-daily/use]', err);
    return res.status(500).json({ error: err.message || 'Use date failed' });
  }
});

app.get('/api/rtl-daily/compare', (req, res) => {
  try {
    const fromRef = String(req.query.from || '').trim();
    const toRef = String(req.query.to || '').trim();
    if (!fromRef || !toRef) {
      return res.status(400).json({ error: 'from and to (snapshot id or YYYY-MM-DD) are required' });
    }
    const fromSnap = loadRtlDailySnapshot(fromRef);
    const toSnap = loadRtlDailySnapshot(toRef);
    if (!fromSnap) return res.status(404).json({ error: `No snapshot for ${fromRef}` });
    if (!toSnap) return res.status(404).json({ error: `No snapshot for ${toRef}` });
    return res.json(compareRtlSnapshots(fromSnap, toSnap));
  } catch (err) {
    console.error('[rtl-daily/compare]', err);
    return res.status(500).json({ error: err.message || 'Compare failed' });
  }
});

app.get('/api/rtl-daily/last-seen', (_req, res) => {
  try {
    const pack = buildRtlDailyLastSeenIndex();
    return res.json(pack);
  } catch (err) {
    console.error('[rtl-daily/last-seen]', err);
    return res.status(500).json({ error: err.message || 'Failed to build last-seen index' });
  }
});

app.get('/api/rtl-daily/vin/:vin', (req, res) => {
  try {
    const vin = String(req.params.vin || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '');
    if (!vin || vin.length < 11) {
      return res.status(400).json({ error: 'Invalid VIN' });
    }
    const history = [];
    for (const entry of listRtlSnapshotsNewestFirst()) {
      const snap = loadRtlDailySnapshot(entry.id || entry.date);
      if (!snap) continue;
      const hit = (snap.vehicles || []).find((v) => v.vin === vin);
      if (!hit) continue;
      history.push({
        snapshotId: snap.id,
        date: snap.date,
        at: snap.at,
        product: hit.product || '',
        suffix: hit.suffix || '',
        location: hit.location || '',
        vehicleSearchArea: hit.vehicleSearchArea || ''
      });
    }
    return res.json({
      vin,
      count: history.length,
      last: history[0] || null,
      history
    });
  } catch (err) {
    console.error('[rtl-daily/vin]', err);
    return res.status(500).json({ error: err.message || 'VIN lookup failed' });
  }
});

app.get('/api/rtl-daily/:id', (req, res) => {
  try {
    const ref = String(req.params.id || '').trim();
    if (!normalizeRtlSnapshotId(ref) && !normalizeDateKey(ref)) {
      return res.status(400).json({ error: 'Invalid snapshot id' });
    }
    const snap = loadRtlDailySnapshot(ref);
    if (!snap) return res.status(404).json({ error: 'Snapshot not found' });
    return res.json(snap);
  } catch (err) {
    console.error('[rtl-daily/get]', err);
    return res.status(500).json({ error: err.message || 'Failed to load snapshot' });
  }
});

app.post('/api/rtl-daily/save', (req, res) => {
  try {
    const body = req.body || {};
    const dateKey = normalizeDateKey(body.date) || todayIsoRiyadh();
    if (dateKey.slice(0, 7) !== todayIsoRiyadh().slice(0, 7)) {
      return res.status(400).json({ error: 'Only this month is stored. Last month has been removed.' });
    }
    const vehiclesIn = Array.isArray(body.vehicles) ? body.vehicles : [];
    const source = String(body.source || 'uploader').trim() || 'uploader';
    let excelBuffer = null;
    if (body.excelBase64) {
      try {
        excelBuffer = Buffer.from(String(body.excelBase64), 'base64');
      } catch {
        excelBuffer = null;
      }
    }
    // Uploader must store the Excel on disk like Admin Push (survives across deploys on the volume).
    if (/^uploader/i.test(source) && (!excelBuffer || !excelBuffer.length)) {
      return res.status(400).json({
        error: 'Excel file required. Drop/select the RTL file again so it is stored on the server (same archive as Admin Push).'
      });
    }
    // Prefer server-side Col J scan from the Excel so age 0 / RES match Admin Push.
    let vehicles = vehiclesIn;
    if (excelBuffer && excelBuffer.length) {
      try {
        const scanned = scanRtlStockBuffer(excelBuffer, { firstSheetOnly: true });
        if (scanned.length) vehicles = scanned;
      } catch (scanErr) {
        console.error('[rtl-daily/save] excel rescan failed, using client vehicles', scanErr);
      }
    }
    const snap = persistRtlDailySnapshot({
      dateKey,
      vehicles,
      fileName: body.fileName,
      source,
      excelBuffer
    });
    const age0 = (snap.vehicles || []).filter((v) => {
      const a = String(v?.age ?? '').trim();
      if (!a) return false;
      const n = Number(String(a).replace(/[, ]/g, ''));
      return Number.isFinite(n) ? n === 0 : a === '0';
    }).length;
    return res.json({
      ok: true,
      id: snap.id,
      date: snap.date,
      asOfDate: snap.asOfDate,
      count: snap.count,
      age0: snap.age0 != null ? snap.age0 : age0,
      at: snap.at,
      excelSaved: snap.excelSaved,
      byDayExcel: rtlDailyByDayExcelPath(snap.date)
    });
  } catch (err) {
    console.error('[rtl-daily/save]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.delete('/api/rtl-daily/:id', (req, res) => {
  try {
    const id = normalizeRtlSnapshotId(req.params.id);
    if (!id || (DATE_KEY_RE.test(id) && !String(id).includes('T'))) {
      return res.status(400).json({
        error: 'Delete requires a full timestamped snapshot id. Calendar-date mass delete is disabled to protect history.'
      });
    }
    const fp = rtlDailySnapshotPath(id);
    if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
    const xfp = rtlDailyExcelPath(id);
    if (xfp && fs.existsSync(xfp)) fs.unlinkSync(xfp);
    const index = loadRtlDailyIndex();
    const removed = index.snapshots.find((s) => s.id === id);
    const snapshots = index.snapshots.filter((s) => s.id !== id);
    const activeByDay = { ...(index.activeByDay || {}) };
    if (removed && removed.date && activeByDay[removed.date] === id) {
      delete activeByDay[removed.date];
    }
    // Re-derive missing days from remaining newest (last file per day).
    const normalized = normalizeRtlActiveByDay(activeByDay, snapshots);
    saveRtlDailyIndex({ snapshots, activeByDay: normalized });
    return res.json({ ok: true, id, activeByDay: normalized });
  } catch (err) {
    console.error('[rtl-daily/delete]', err);
    return res.status(500).json({ error: err.message || 'Delete failed' });
  }
});

// Khayri's control room: merged file, AI assistant (region-control.js)
control = require('./region-control').mount(app, {
  root: PERSISTENT_ROOT,
  appRoot: ROOT,
  dir: REPORT_SHEET_DIR,
  slots: REPORT_SLOT_IDS,
  channels: CHANNEL_TARGET_IDS,
  admin: REPORT_BUILTIN_ADMIN,
  regions: () => { loadRegionCatalog(); return Object.keys(REPORT_REGIONS).map((id) => publicRegionRow(REPORT_REGIONS[id])); },
  liveRegion: activeReportRegion,
  loadMeta: loadReportSheetMeta,
  saveMeta: saveReportSheetMeta,
  filePath: reportSheetFilePath,
  setLive(region) {
    writeLiveReportRegion(region);
    broadcastReportSheetRegionChanged(region);
    broadcastReportSheetUpdate(Number(loadReportSheetMeta(region).at) || Date.now());
  },
  updated: broadcastReportSheetUpdate,
  people: {
    dashboards: REPORT_VIEWER_DASHBOARDS,
    find: (id) => loadReportViewers().find((u) => u.id === id) || null,
    list() {
      const users = loadReportViewers();
      const access = sanitizeViewerAccess(loadReportSheetMeta(REPORT_MAIN_REGION).viewerAccess, users.map((u) => u.id));
      return users.map((u) => ({ ...reportUserRow(u), access: access[u.id] }));
    },
    /** row: { id?, name, username, password?, active, access } */
    accessOf: reportAccessOf,
    save(row) {
      const users = loadReportViewers();
      const old = row.id ? users.find((u) => u.id === row.id) : null;
      if (row.id && !old) return 'This user does not exist any more.';
      const username = String(row.username || '').trim().toLowerCase().replace(/\s+/g, '').slice(0, 40);
      if (!String(row.name || '').trim()) return 'Write the name.';
      if (!username) return 'Write the username.';
      if (username === 'khayri' || users.some((u) => u !== old && u.username === username)) return `The username "${username}" is already used.`;
      if (!old && !row.password) return 'Give the new user a password.';
      if (row.password && (String(row.password).length < 6 || String(row.password).toLowerCase() === username)) return 'The password needs at least 6 characters, and it cannot be the username.';
      const next = { ...(old || {}), name: row.name, initial: '', username, active: row.active !== false };
      if (row.password) { next.password = String(row.password); delete next.pass; }
      const list = old ? users.map((u) => (u === old ? next : u)) : users.concat(next);
      const saved = saveReportViewers(list);
      const me = saved.find((u) => u.username === username);
      const access = sanitizeViewerAccess(loadReportSheetMeta(REPORT_MAIN_REGION).viewerAccess, saved.map((u) => u.id));
      if (row.access) access[me.id] = sanitizeUserAccessRow(row.access);
      saveViewerAccess(access);
      return { ...reportUserRow(me), access: access[me.id] };
    },
    remove(id) {
      const users = loadReportViewers();
      if (!users.some((u) => u.id === id)) return false;
      const saved = saveReportViewers(users.filter((u) => u.id !== id));
      saveViewerAccess(sanitizeViewerAccess(loadReportSheetMeta(REPORT_MAIN_REGION).viewerAccess, saved.map((u) => u.id)));
      return true;
    }
  }
});

// Static files (hub UI + assets)
app.use(textFiles(ROOT));
app.use(express.static(ROOT, {
  dotfiles: 'ignore',   // never .git, .env or other hidden folders
  extensions: ['html'],
  setHeaders(res, filePath) {
    // HTML must never stick in the browser — admin filter UI changes were invisible under cache.
    if (/\.html?$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      return;
    }
    if (/\.(js|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    // Pictures do not change between pushes, so they are not asked for again on every page.
    if (/\.(png|jpe?g|webp|gif|ico|woff2?)$/i.test(filePath)) res.setHeader('Cache-Control', 'public, max-age=86400');
  }
}));

app.get('/', (_req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});



/**
 * Toyota Back Order file uploaded on bo-hub/bo-data-admin.html (stored by bo-data-api as bo-data/bo-data.json).
 * Reserved Orders reads it for the queue position; the Report Sheet's own Back Order slot is only the fallback.
 */
function readBoHubToyota() {
  try {
    const file = path.join(PERSISTENT_ROOT, 'bo-data', 'bo-data.json');
    if (!fs.existsSync(file)) return null;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.rows) || !data.rows.length) return null;
    return {
      headers: Array.isArray(data.headers) ? data.headers : [],
      rows: data.rows,
      sheetName: data.sheetName || '',
      fileName: data.filename || '',
      updatedAt: data.uploadedAt || ''
    };
  } catch {
    return null;
  }
}

// Seed persistent report-sheet / reserved-orders files BEFORE attaching the reserved-orders
// API so ensureStaff never boots against an empty volume and then overwrites real rights.
try {
  seedReportSheetFromGitBackup();
} catch (err) {
  console.error('[report-sheet] early git seed failed', err);
}

// Announcement feature (own store only — never writes reserved/BO live files).
const announcementHooks = {
  sessionUser: null,
  employeeNames: null,
  broadcast: null,
};
try {
  const createAnnouncementsRouter = require('./announcements-server');
  app.use('/api/announcements', createAnnouncementsRouter({
    express,
    dataFile: path.join(REPORT_SHEET_DIR, 'announcements.json'),
    adminPassword: process.env.RESERVED_ORDERS_ADMIN_PASSWORD || 'osama1234',
    sessionUser(token) {
      return typeof announcementHooks.sessionUser === 'function'
        ? announcementHooks.sessionUser(token)
        : null;
    },
    employeeNames(user) {
      return typeof announcementHooks.employeeNames === 'function'
        ? announcementHooks.employeeNames(user)
        : [user && user.name, user && user.matchedSalesman].concat((user && user.editFor) || []);
    },
    broadcast() {
      if (typeof announcementHooks.broadcast === 'function') announcementHooks.broadcast();
    },
    getBackOrderTable() {
      const empty = { headers: [], rows: [], fileName: '' };
      try {
        const boPath = typeof reportSheetFilePath === 'function' ? reportSheetFilePath('backorder', REPORT_MAIN_REGION) : null;
        if (boPath && fs.existsSync(boPath)) {
          const table = reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
          if ((table.rows || []).length) {
            const meta = typeof loadReportSheetMeta === 'function' ? loadReportSheetMeta(REPORT_MAIN_REGION) : {};
            return {
              headers: table.headers || [],
              rows: table.rows,
              fileName: (meta.fileNames && meta.fileNames.backorder) || 'Back Order'
            };
          }
        }
      } catch (err) {
        console.error('[announcements] BO table', err.message || err);
      }
      try {
        const hub = typeof readBoHubToyota === 'function' ? readBoHubToyota() : null;
        if (hub && (hub.rows || []).length) {
          return {
            headers: hub.headers || [],
            rows: hub.rows,
            fileName: hub.fileName || 'BO hub (Toyota)'
          };
        }
      } catch (_) { /* use empty */ }
      return empty;
    }
  }));
} catch (annErr) {
  console.error('[announcements] router mount failed', annErr.message || annErr);
}

reservedOrdersHub = reservedOrdersApi.attachReservedOrders(app, {
  storeDir: REPORT_SHEET_DIR,
  // Reserved Orders admin gate password (shared "admin" user). Staff admins still use name + employee ID.
  adminPassword: process.env.RESERVED_ORDERS_ADMIN_PASSWORD || 'osama1234',
  broadcast: broadcastReservedOrdersUpdate,
  readStoredBackOrder() {
    const hub = readBoHubToyota();
    if (hub) return { headers: hub.headers, rows: hub.rows };
    const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
    if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
    return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
  },
  readReportSheetBackOrder() {
    const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
    if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
    try {
      return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
    } catch {
      return { headers: [], rows: [] };
    }
  },
  readStoredReserved() {
    const reservedPath = reportSheetFilePath('reserved', REPORT_MAIN_REGION);
    if (!reservedPath || !fs.existsSync(reservedPath)) return null;
    return fs.readFileSync(reservedPath);
  },
  readStoredRtl() {
    const rtlPath = reportSheetFilePath('rtl', REPORT_MAIN_REGION);
    if (!rtlPath || !fs.existsSync(rtlPath)) return null;
    return fs.readFileSync(rtlPath);
  },
  readStoredSales() {
    const salesPath = reportSheetFilePath('sales', REPORT_MAIN_REGION);
    if (!salesPath || !fs.existsSync(salesPath)) return null;
    return fs.readFileSync(salesPath);
  },
  onSourceFiles(files) {
    return saveReservedFilesToReportSheet(files || {});
  },
  readAnalysisBackOrder() {
    const hub = readBoHubToyota();
    if (hub) return hub;
    const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
    if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [], fileName: '', updatedAt: '', sheetName: '' };
    const stat = fs.statSync(boPath);
    const table = reservedOrdersApi.firstWorksheetTableFromBuffer(fs.readFileSync(boPath));
    return {
      headers: table.headers,
      rows: table.rows,
      sheetName: table.sheetName || '',
      fileName: path.basename(boPath),
      updatedAt: stat.mtime.toISOString()
    };
  }
});

try {
  const RESERVED_JUBAIL_DIR = path.join(reportRegionDir('jubail'), 'reserved-orders');
  fs.mkdirSync(RESERVED_JUBAIL_DIR, { recursive: true });
  ['reserved-orders-statuses.json', 'reserved-orders-sheet-layout.json'].forEach((name) => {
    const dest = path.join(RESERVED_JUBAIL_DIR, name);
    const src = path.join(REPORT_SHEET_DIR, name);
    if (!fs.existsSync(dest) && fs.existsSync(src)) fs.copyFileSync(src, dest);
  });
  reservedOrdersJubailHub = reservedOrdersApi.attachReservedOrders(app, {
    apiBase: '/api/reserved-orders-jubail',
    storeDir: RESERVED_JUBAIL_DIR,
    storedBoLabel: 'Back Order · Jubail (Admin Push)',
    seedEmployees: false,
    adminPassword: process.env.RESERVED_ORDERS_JUBAIL_ADMIN_PASSWORD || process.env.RESERVED_ORDERS_ADMIN_PASSWORD || 'osama1234',
    broadcast: broadcastReservedJubailUpdate,
    readStoredBackOrder() {
      const boPath = reportSheetFilePath('backorder', 'jubail');
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
      try {
        return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
      } catch {
        return { headers: [], rows: [] };
      }
    },
    readReportSheetBackOrder() {
      const boPath = reportSheetFilePath('backorder', 'jubail');
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
      try {
        return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
      } catch {
        return { headers: [], rows: [] };
      }
    },
    readStoredReserved() {
      const reservedPath = reportSheetFilePath('reserved', 'jubail');
      if (!reservedPath || !fs.existsSync(reservedPath)) return null;
      return fs.readFileSync(reservedPath);
    },
    readStoredRtl() {
      const rtlPath = reportSheetFilePath('rtl', 'jubail');
      if (!rtlPath || !fs.existsSync(rtlPath)) return null;
      return fs.readFileSync(rtlPath);
    },
    readStoredSales() {
      const salesPath = reportSheetFilePath('sales', 'jubail');
      if (!salesPath || !fs.existsSync(salesPath)) return null;
      return fs.readFileSync(salesPath);
    },
    onSourceFiles(files) {
      return saveReservedFilesToReportSheet(files || {}, 'jubail');
    },
    readAnalysisBackOrder() {
      const boPath = reportSheetFilePath('backorder', 'jubail');
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [], fileName: '', updatedAt: '', sheetName: '' };
      const stat = fs.statSync(boPath);
      const table = reservedOrdersApi.firstWorksheetTableFromBuffer(fs.readFileSync(boPath));
      const meta = loadReportSheetMeta('jubail');
      return {
        headers: table.headers,
        rows: table.rows,
        sheetName: table.sheetName || '',
        fileName: (meta.fileNames && meta.fileNames.backorder) || path.basename(boPath),
        updatedAt: stat.mtime.toISOString()
      };
    }
  });
} catch (jubailRoErr) {
  console.error('[reserved-orders-jubail] hub mount failed', jubailRoErr.message || jubailRoErr);
}

mountReservedHubForRegion = function mountReservedHubForRegion(id) {
  const region = normReportRegion(id);
  if (!region || region === REPORT_MAIN_REGION || region === 'jubail' || reservedRegionHubs[region]) return reservedRegionHubs[region] || null;
  const storeDir = path.join(reportRegionDir(region), 'reserved-orders');
  fs.mkdirSync(storeDir, { recursive: true });
  reservedRegionHubs[region] = reservedOrdersApi.attachReservedOrders(app, {
    apiBase: `/api/reserved-orders-${region}`,
    storeDir,
    storedBoLabel: `Back Order · ${region} (Admin Push)`,
    seedEmployees: false,
    adminPassword: process.env.RESERVED_ORDERS_ADMIN_PASSWORD || 'osama1234',
    broadcast() {},
    readStoredBackOrder() {
      const boPath = reportSheetFilePath('backorder', region);
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
      try {
        return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
      } catch {
        return { headers: [], rows: [] };
      }
    },
    readReportSheetBackOrder() {
      const boPath = reportSheetFilePath('backorder', region);
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [] };
      try {
        return reservedOrdersApi.backOrderTableFromBuffer(fs.readFileSync(boPath));
      } catch {
        return { headers: [], rows: [] };
      }
    },
    readStoredReserved() {
      const reservedPath = reportSheetFilePath('reserved', region);
      if (!reservedPath || !fs.existsSync(reservedPath)) return null;
      return fs.readFileSync(reservedPath);
    },
    readStoredRtl() {
      const rtlPath = reportSheetFilePath('rtl', region);
      if (!rtlPath || !fs.existsSync(rtlPath)) return null;
      return fs.readFileSync(rtlPath);
    },
    readStoredSales() {
      const salesPath = reportSheetFilePath('sales', region);
      if (!salesPath || !fs.existsSync(salesPath)) return null;
      return fs.readFileSync(salesPath);
    },
    onSourceFiles(files) {
      return saveReservedFilesToReportSheet(files || {}, region);
    },
    readAnalysisBackOrder() {
      const boPath = reportSheetFilePath('backorder', region);
      if (!boPath || !fs.existsSync(boPath)) return { headers: [], rows: [], fileName: '', updatedAt: '', sheetName: '' };
      const stat = fs.statSync(boPath);
      const table = reservedOrdersApi.firstWorksheetTableFromBuffer(fs.readFileSync(boPath));
      const meta = loadReportSheetMeta(region);
      return {
        headers: table.headers,
        rows: table.rows,
        sheetName: table.sheetName || '',
        fileName: (meta.fileNames && meta.fileNames.backorder) || path.basename(boPath),
        updatedAt: stat.mtime.toISOString()
      };
    }
  });
  return reservedRegionHubs[region];
};
try {
  loadRegionCatalog();
  Object.keys(REPORT_REGIONS).forEach((id) => {
    if (id === REPORT_MAIN_REGION || id === 'jubail') return;
    mountReservedHubForRegion(id);
    writeReservedPagesForRegion(id);
    syncRegionReservedStaff(id, (loadReportSheetMeta(id).targets) || []);
  });
} catch (customRoErr) {
  console.error('[reserved-orders] custom region mount failed', customRoErr.message || customRoErr);
}

// Look up · Jubail: same BO lookup as Jeddah, but isolated. It reads ONLY the Back Order file
// pushed for the Jubail region (Admin Push → Working in Jubail) and keeps its own stats folder.
try {
  const boDataApi = require('./bo-data-api');
  let jubailBoCache = null;
  boDataApi.attachBoDataApi(app, {
    XLSX,
    express,
    apiBase: '/api/bo-data-jubail',
    dir: path.join(reportRegionDir('jubail'), 'bo-data'),
    password: process.env.BO_DATA_JUBAIL_PASSWORD || END_OF_MONTH_PASSWORD,
    // Upload on bo-data-admin-jubail.html lands in the Jubail region's Back Order slot, so the
    // Jubail look up AND the Jubail reserved orders both read the same file (Jeddah is untouched).
    onToyotaUploaded(req, extra) {
      try {
        const buf = extra && Buffer.isBuffer(extra.buffer) ? extra.buffer : null;
        const name = (extra && extra.filename) || 'Back Order.xlsx';
        if (buf && buf.length) saveReservedFilesToReportSheet({ boBuffer: buf, boName: name }, 'jubail');
      } catch (syncErr) {
        console.error('[bo-data-jubail] report-sheet BO sync failed', syncErr.message || syncErr);
      }
      if (reservedOrdersJubailHub && typeof reservedOrdersJubailHub.reanalyzeActive === 'function') {
        reservedOrdersJubailHub.reanalyzeActive(req);
      }
      broadcastReservedJubailUpdate(Date.now());
    },
    dataProvider() {
      const boPath = reportSheetFilePath('backorder', 'jubail');
      if (!boPath || !fs.existsSync(boPath)) return null;
      const stat = fs.statSync(boPath);
      if (jubailBoCache && jubailBoCache.mtimeMs === stat.mtimeMs && jubailBoCache.size === stat.size) {
        return jubailBoCache.payload;
      }
      try {
        const meta = loadReportSheetMeta('jubail');
        const name = (meta.fileNames && meta.fileNames.backorder) || 'Back Order.xlsx';
        const parsed = boDataApi.payloadFromWorkbook(XLSX, XLSX.read(fs.readFileSync(boPath), { type: 'buffer' }), name, 'Back Order.xlsx');
        parsed.payload.uploadedAt = new Date(Number(meta.at) || stat.mtimeMs).toISOString();
        // Jubail look up never shows Ship To Party details (name, Arabic name, mobile).
        const isShipToParty = (key) => /ship\s*to\s*party/i.test(String(key || ''));
        parsed.payload.headers = (parsed.payload.headers || []).filter((h) => !isShipToParty(h));
        parsed.payload.rows = (parsed.payload.rows || []).map((row) => {
          const clean = {};
          Object.keys(row).forEach((k) => { if (!isShipToParty(k)) clean[k] = row[k]; });
          return clean;
        });
        jubailBoCache = { mtimeMs: stat.mtimeMs, size: stat.size, payload: parsed.payload };
        return parsed.payload;
      } catch (err) {
        console.error('[bo-data-jubail] could not read Jubail Back Order', err.message || err);
        return null;
      }
    }
  });
} catch (jubailBoErr) {
  console.error('[bo-data-jubail] mount failed', jubailBoErr.message || jubailBoErr);
}

if (reservedOrdersHub) {
  announcementHooks.sessionUser = (token) => (
    typeof reservedOrdersHub.sessionUser === 'function'
      ? reservedOrdersHub.sessionUser(token)
      : null
  );
  announcementHooks.employeeNames = (user) => (
    typeof reservedOrdersHub.staffEditNames === 'function'
      ? reservedOrdersHub.staffEditNames(user)
      : [user && user.name, user && user.matchedSalesman].concat((user && user.editFor) || [])
  );
  announcementHooks.broadcast = () => {
    broadcastReservedOrdersUpdate(Date.now());
    broadcastAnnouncementUpdate();
  };
}

let jeddahBoCache = null;
require('./bo-data-api').attachBoDataApi(app, {
  XLSX,
  express,
  dir: path.join(PERSISTENT_ROOT, 'bo-data'),
  password: END_OF_MONTH_PASSWORD,
  // The look up keeps its own copy (bo-data/bo-data.json). When that copy is missing, read the
  // Back Order file already pushed for Jeddah, so the tool never goes empty while the file is here.
  dataProvider() {
    if (fs.existsSync(path.join(PERSISTENT_ROOT, 'bo-data', 'bo-data.json'))) return null;
    const boPath = reportSheetFilePath('backorder', REPORT_MAIN_REGION);
    if (!boPath || !fs.existsSync(boPath)) return null;
    const stat = fs.statSync(boPath);
    if (jeddahBoCache && jeddahBoCache.mtimeMs === stat.mtimeMs && jeddahBoCache.size === stat.size) return jeddahBoCache.payload;
    try {
      const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
      const name = (meta.fileNames && meta.fileNames.backorder) || 'Back Order.xlsx';
      const parsed = require('./bo-data-api').payloadFromWorkbook(XLSX, XLSX.read(fs.readFileSync(boPath), { type: 'buffer' }), name, 'Back Order.xlsx');
      parsed.payload.uploadedAt = new Date(Number(meta.at) || stat.mtimeMs).toISOString();
      jeddahBoCache = { mtimeMs: stat.mtimeMs, size: stat.size, payload: parsed.payload };
      return parsed.payload;
    } catch (err) {
      console.error('[bo-hub] could not read the Jeddah Back Order', err.message || err);
      return null;
    }
  },
  onToyotaUploaded(req, extra) {
    // Keep report-sheet Back Order in sync so reserved Q1–Q3 refresh from the same file.
    try {
      const buf = extra && Buffer.isBuffer(extra.buffer) ? extra.buffer : null;
      const name = (extra && extra.filename) || 'Back Order.xlsx';
      if (buf && buf.length) {
        saveReservedFilesToReportSheet({ boBuffer: buf, boName: name });
      }
    } catch (syncErr) {
      console.error('[bo-hub] report-sheet BO sync failed', syncErr.message || syncErr);
    }
    if (reservedOrdersHub && typeof reservedOrdersHub.reanalyzeActive === 'function') {
      reservedOrdersHub.reanalyzeActive(req);
    }
    broadcastReservedOrdersUpdate(Date.now());
  }
});

require('./lease-calculator-api').attachLeaseCalculatorApi(app, {
  password: process.env.LEASE_CALCULATOR_PASSWORD || '1234'
});

require('./contact-performance-api').attachContactPerformance(app, {
  dir: path.join(PERSISTENT_ROOT, 'contact-performance'),
  password: END_OF_MONTH_PASSWORD,
  XLSX,
  broadcast(at) {
    const payload = JSON.stringify({ type: 'contact_performance_updated', at: at || Date.now() });
    for (const client of wsClients) {
      if (client.readyState === 1) {
        try { client.send(payload); } catch { /* ignore */ }
      }
    }
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (socket) => {
  wsClients.add(socket);
  socket.send(JSON.stringify({ type: 'delivery_hub_updated', at: Date.now() }));
  socket.on('close', () => wsClients.delete(socket));
  socket.on('error', () => wsClients.delete(socket));
});

function copyFileIfMissing(src, dest) {
  if (!src || !dest || !fs.existsSync(src) || fs.existsSync(dest)) return false;
  try {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return true;
  } catch {
    return false;
  }
}

function copyDirFilesIfMissing(srcDir, destDir) {
  if (!srcDir || !destDir || !fs.existsSync(srcDir)) return 0;
  let n = 0;
  let names = [];
  try {
    names = fs.readdirSync(srcDir);
  } catch {
    return 0;
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of names) {
    if (!name || name.startsWith('.')) continue;
    const src = path.join(srcDir, name);
    let st;
    try {
      st = fs.statSync(src);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      n += copyDirFilesIfMissing(src, path.join(destDir, name));
      continue;
    }
    if (!st.isFile()) continue;
    if (copyFileIfMissing(src, path.join(destDir, name))) n++;
  }
  return n;
}

/** Git snapshot of Admin Push + Data Uploader files. Copies only when the volume is empty. */
function seedReportSheetFromGitBackup() {
  ensureReportSheetDirs();
  ensureRtlDailyDirs();
  const seedRoot = path.join(ROOT, 'data-backups', 'applied-now');
  let copied = 0;
  const seedFiles = path.join(seedRoot, 'files');
  if (fs.existsSync(seedFiles)) {
    for (const id of REPORT_SLOT_IDS) {
      const dest = reportSheetFilePath(id, REPORT_MAIN_REGION);
      const candidates = [
        path.join(seedFiles, id),
        path.join(seedFiles, `${id}.xlsx`),
        path.join(seedFiles, `${id}.xlsm`),
        path.join(seedFiles, `${id}.xls`),
        path.join(seedFiles, `${id}.bin`),
        path.join(seedFiles, `${id}.csv`)
      ];
      const src = candidates.find((p) => fs.existsSync(p));
      if (src && copyFileIfMissing(src, dest)) copied++;
    }
  }
  const seedMeta = path.join(seedRoot, 'api', 'report-sheet-meta.json');
  if (fs.existsSync(seedMeta) && !fs.existsSync(reportSheetMetaPath(REPORT_MAIN_REGION))) {
    try {
      const parsed = JSON.parse(fs.readFileSync(seedMeta, 'utf8'));
      saveReportSheetMeta({ ...defaultReportSheetMeta(), ...(parsed && typeof parsed === 'object' ? parsed : {}) }, REPORT_MAIN_REGION);
      copied++;
    } catch {
      /* ignore corrupt seed meta */
    }
  }
  const ytdPairs = [
    [path.join(seedRoot, 'api', 'report-sheet-ytd-targets.json'), YTD_TARGETS_FILE],
    [path.join(seedRoot, 'api', 'report-sheet-ytd-history.json'), YTD_HISTORY_FILE],
    [path.join(seedRoot, 'api', 'report-sheet-ytd-months.json'), YTD_MONTHS_FILE]
  ];
  for (const [src, dest] of ytdPairs) {
    if (copyFileIfMissing(src, dest)) copied++;
  }
  const snapSeed = path.join(seedRoot, 'api', 'report-sheet-ytd-snapshots.json');
  if (fs.existsSync(snapSeed) && !fs.existsSync(YTD_SNAPSHOT_INDEX)) {
    try {
      fs.mkdirSync(YTD_SNAPSHOT_DIR, { recursive: true });
      fs.copyFileSync(snapSeed, YTD_SNAPSHOT_INDEX);
      copied++;
    } catch {
      /* ignore */
    }
  }
  copied += copyDirFilesIfMissing(
    path.join(seedRoot, 'rtl-daily', 'by-day'),
    path.join(rtlDailyDir(REPORT_MAIN_REGION), 'by-day')
  );
  copied += copyDirFilesIfMissing(
    path.join(ROOT, 'rtl-daily-seed', 'by-day'),
    path.join(rtlDailyDir(REPORT_MAIN_REGION), 'by-day')
  );
  const trackerPairs = [
    [path.join(seedRoot, 'api', 'toyota-b2c-tracker.json'), path.join(PERSISTENT_ROOT, 'toyota-b2c-tracker-data.json')],
    [path.join(seedRoot, 'api', 'lexus-tracker.json'), path.join(PERSISTENT_ROOT, 'lexus-tracker-data.json')]
  ];
  for (const [src, dest] of trackerPairs) {
    if (copyFileIfMissing(src, dest)) copied++;
  }
  const reservedPairs = [
    [path.join(seedRoot, 'api', 'reserved-orders-live.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-live.json')],
    [path.join(seedRoot, 'api', 'reserved-orders-staff.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-staff.json')],
    [path.join(seedRoot, 'api', 'reserved-orders-sheet-layout.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-sheet-layout.json')],
    [path.join(seedRoot, 'api', 'reserved-orders-statuses.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-statuses.json')],
    [path.join(seedRoot, 'api', 'reserved-orders-alerts.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-alerts.json')],
    [path.join(seedRoot, 'api', 'reserved-orders-marketing.json'), path.join(REPORT_SHEET_DIR, 'reserved-orders-marketing.json')]
  ];
  for (const [src, dest] of reservedPairs) {
    if (copyFileIfMissing(src, dest)) copied++;
  }
  // If staff exists but has no edit rights, merge non-empty editFor/matchedSalesman from the git seed
  // without wiping anything the live file already has.
  try {
    const liveStaffPath = path.join(REPORT_SHEET_DIR, 'reserved-orders-staff.json');
    const seedStaffPath = path.join(seedRoot, 'api', 'reserved-orders-staff.json');
    if (fs.existsSync(liveStaffPath) && fs.existsSync(seedStaffPath)) {
      const liveStaff = JSON.parse(fs.readFileSync(liveStaffPath, 'utf8'));
      const seedStaff = JSON.parse(fs.readFileSync(seedStaffPath, 'utf8'));
      if (Array.isArray(liveStaff) && Array.isArray(seedStaff) && seedStaff.length) {
        const byId = new Map(liveStaff.map((person) => [person && person.recordId, person]));
        let mergedRights = 0;
        seedStaff.forEach((seed) => {
          if (!seed || !seed.recordId) return;
          const cur = byId.get(seed.recordId);
          if (!cur) return;
          const curEdit = Array.isArray(cur.editFor) ? cur.editFor.filter(Boolean) : [];
          const seedEdit = Array.isArray(seed.editFor) ? seed.editFor.filter(Boolean) : [];
          if (!curEdit.length && seedEdit.length) {
            cur.editFor = seedEdit;
            mergedRights += 1;
          }
          if (!String(cur.matchedSalesman || '').trim() && String(seed.matchedSalesman || '').trim()) {
            cur.matchedSalesman = seed.matchedSalesman;
            mergedRights += 1;
          }
          if (seed.canEditOrdersStartingWith5 && !cur.canEditOrdersStartingWith5) {
            cur.canEditOrdersStartingWith5 = true;
            mergedRights += 1;
          }
        });
        if (mergedRights) {
          fs.writeFileSync(liveStaffPath, JSON.stringify(Array.from(byId.values()), null, 2), 'utf8');
          copied += 1;
        }
      }
    }
  } catch (err) {
    console.error('[report-sheet] staff rights seed merge failed', err);
  }
  return { seeded: copied > 0, copied };
}

server.listen(PORT, () => {
  try {
    const seeded = seedReportSheetFromGitBackup();
    if (seeded && seeded.copied) {
      console.log(`[report-sheet] seeded ${seeded.copied} missing file(s) from data-backups/applied-now`);
    }
  } catch (err) {
    console.error('[report-sheet] git seed failed', err);
  }
  migrateLegacyRtlDailyDir();
  try {
    loadRtlDailyIndex();
    pruneRtlDailyOutsideCurrentMonth();
    const hydrated = rehydrateRtlFromByDayMirrors();
    if (hydrated && hydrated.restored) {
      console.log(`[rtl-daily] rehydrated ${hydrated.restored} day(s) from by-day Excel mirrors`);
    }
  } catch (err) {
    console.error('[rtl-daily] index rebuild failed', err);
  }
  console.log(`[app] listening on http://localhost:${PORT}`);
  console.log(`[app] persistent root: ${PERSISTENT_ROOT}`);
  console.log(`[app] RTL archive (append-only): ${rtlDailyDir(REPORT_MAIN_REGION)}`);
  console.log(`[app] RTL by-day mirrors: ${path.join(rtlDailyDir(REPORT_MAIN_REGION), 'by-day')}`);
});
