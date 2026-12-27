'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { AsyncLocalStorage } = require('async_hooks');
const express = require('express');
const { WebSocketServer } = require('ws');
const XLSX = require('xlsx');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');

const ROOT = __dirname;
/** Persistent volume root (Railway: mount volume + set PERSISTENT_DATA_DIR=/data). Falls back to app root. */
const PERSISTENT_ROOT = String(
  process.env.PERSISTENT_DATA_DIR
  || process.env.RAILWAY_VOLUME_MOUNT_PATH
  || ''
).trim() || ROOT;
const DATA_FILE = path.join(PERSISTENT_ROOT, 'delivery-inventory-data.json');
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
const REPORT_SLOT_IDS = Object.freeze([
  'backorder', 'rtl', 'central', 'reserved', 'sales', 'cancelled', 'accessories', 'gec', 'gecVisitors', 'lexusB2c', 'toyotaB2c'
]);
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Timestamped snapshot id: 2026-09-09T14-30-05-123-ab12 (or legacy YYYY-MM-DD). */
const RTL_SNAPSHOT_ID_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}-\d{2}-\d{2}-\d{1,3}(?:-[a-z0-9]+)?)?$/i;
const TEMPLATE_FILE = path.join(ROOT, 'templates', 'delivery_note_template.docx');
const DELIVERY_CHECK_TEMPLATE_FILE = path.join(ROOT, 'delivery_check_note.docx');
const DELIVERY_CHECK_PDF_FILE = path.join(ROOT, 'delivery_check_note.pdf');
const DELIVERY_CHECK_PREVIEW_IMAGE = path.join(ROOT, 'images', 'delivery-check-note-form.png');
const PORT = Number(process.env.PORT) || 3000;
const DELIVERY_TEAM_PASSWORD = process.env.DELIVERY_TEAM_PASSWORD || process.env.DELIVERY_AGENT_PASSWORD || '1234';
const DELIVERY_TEAM_DATA = path.join(PERSISTENT_ROOT, 'delivery-team-data.json');
const {
  mapCarrierToCoordinatorCompany,
  mapCoordinatorCompanyToCarrier,
} = require('./deliveryteam/lib/constants');
/** Late-bound hooks — filled after hub store helpers exist (router is created early). */
const deliveryTeamHooks = {
  onCarrierAssigned: null,
  onRawUploaded: null,
  onEnsureDraftCarriers: null,
  onEnsureHubRawOnLiveSheet: null,
  onSalesRawUpload: null,
  getHubRawStatus: null,
  getHubTransferStats: null,
  getHubVehicle: null,
};
const { createDeliveryTeamRouter } = require('./deliveryteam/lib/routes');
const deliveryTeam = createDeliveryTeamRouter({
  filePath: DELIVERY_TEAM_DATA,
  password: DELIVERY_TEAM_PASSWORD,
  onCarrierAssigned: (items) => (
    typeof deliveryTeamHooks.onCarrierAssigned === 'function'
      ? deliveryTeamHooks.onCarrierAssigned(items)
      : null
  ),
  onRawUploaded: (payload) => (
    typeof deliveryTeamHooks.onRawUploaded === 'function'
      ? deliveryTeamHooks.onRawUploaded(payload)
      : null
  ),
  onEnsureDraftCarriers: () => (
    typeof deliveryTeamHooks.onEnsureDraftCarriers === 'function'
      ? deliveryTeamHooks.onEnsureDraftCarriers()
      : null
  ),
  onEnsureHubRawOnLiveSheet: () => (
    typeof deliveryTeamHooks.onEnsureHubRawOnLiveSheet === 'function'
      ? deliveryTeamHooks.onEnsureHubRawOnLiveSheet()
      : null
  ),
  onSalesRawUpload: (payload) => (
    typeof deliveryTeamHooks.onSalesRawUpload === 'function'
      ? deliveryTeamHooks.onSalesRawUpload(payload)
      : null
  ),
  getHubRawStatus: () => (
    typeof deliveryTeamHooks.getHubRawStatus === 'function'
      ? deliveryTeamHooks.getHubRawStatus()
      : null
  ),
  getHubTransferStats: () => (
    typeof deliveryTeamHooks.getHubTransferStats === 'function'
      ? deliveryTeamHooks.getHubTransferStats()
      : null
  ),
  getHubVehicle: (vin) => (
    typeof deliveryTeamHooks.getHubVehicle === 'function'
      ? deliveryTeamHooks.getHubVehicle(vin)
      : null
  ),
});
const deliveryTeamRouter = deliveryTeam.router;
const deliveryTeamUpload = deliveryTeam.uploadHandler;
const deliveryTeamSalesRawUpload = deliveryTeam.salesRawUploadHandler;
const deliveryTeamStore = deliveryTeam.store;

const AGENTS = new Set(['ياسين', 'الفاضل', 'البراء', 'مستودع', 'warehouse', 'showroom admin', 'سيارات العرض']);
const AGENT_PASSWORD = process.env.DELIVERY_AGENT_PASSWORD || '1234';
const USER_ROLES = Object.freeze({
  ياسين: 'showroom',
  الفاضل: 'agent',
  البراء: 'agent',
  مستودع: 'warehouse',
  warehouse: 'warehouse',
  'showroom admin': 'showroom_admin',
  'سيارات العرض': 'showroom_admin'
});
const SHOWROOM_ADMIN_AGENT = 'showroom admin';
const SHOWROOM_PARKING_SLOTS = Object.freeze(['SR-1', 'SR-2', 'SR-3', 'SR-4', 'SR-5', 'SR-6', 'SR-7']);
const SHOWROOM_PARKING_LABEL = 'Showroom Cars';
/** Yassin Automall / guest parking — 10 slots. */
const YASSIN_PARKING_SLOTS = Object.freeze([
  'YS-1', 'YS-2', 'YS-3', 'YS-4', 'YS-5',
  'YS-6', 'YS-7', 'YS-8', 'YS-9', 'YS-10'
]);
const YASSIN_PARKING_LABEL = 'موقف ياسين · اوتومول';
const WAREHOUSE_ZONE_CONFIG = Object.freeze({
  A: { total: 40, labelAr: 'استلام' },
  B: { total: 40, labelAr: 'جاهز للتسليم' },
  C: { total: 24, labelAr: 'غسيل وتجهيز' },
  D: { total: 24, labelAr: 'انتظار الفحص' },
  E: { total: 18, labelAr: 'حجز العملاء' },
  F: { total: 12, labelAr: 'التحميل والخروج' }
});
const WAREHOUSE_ZONES = Object.freeze(Object.keys(WAREHOUSE_ZONE_CONFIG));
const MAX_DRAFTS = 2000;

const {
  MUTHAKARA_BRANCH_OPTIONS: DEFAULT_CITIES
} = require('./scripts/muthakara-branch-options.js');
const {
  MUTHAKARA_CUSTOMER_OPTIONS: DEFAULT_COMPANIES
} = require('./scripts/muthakara-customer-options.js');

function normalizeOptionName(name) {
  return String(name || '').trim().replace(/\s+/g, ' ');
}

function uniqueSorted(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const name = normalizeOptionName(raw);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out.sort((a, b) => a.localeCompare(b, 'ar'));
}

function defaultOptions() {
  return {
    companies: uniqueSorted(DEFAULT_COMPANIES),
    cities: uniqueSorted(DEFAULT_CITIES),
    companyPhones: {}
  };
}

const emptyStore = () => ({
  raw: null,
  vehicles: [],
  queue: [],
  drafts: [],
  manualVehicles: [],
  warehouseStock: [],
  showroomParking: [],
  yassinParking: [],
  options: defaultOptions(),
  meta: {
    filename: '',
    sheetName: '',
    uploadedAt: null,
    nextDeliveryNoteSeq: 1
  }
});

/** Fixed delivery branch per agent (no manual selection). */
const AGENT_AUTO_BRANCH = Object.freeze({
  الفاضل: 'جدة',
  البراء: 'الرياض'
});

let store = emptyStore();
const wsClients = new Set();

function ensureOptions() {
  if (!store.options || typeof store.options !== 'object') {
    store.options = defaultOptions();
    return;
  }
  if (!Array.isArray(store.options.companies) || !store.options.companies.length) {
    store.options.companies = uniqueSorted(DEFAULT_COMPANIES);
  } else {
    store.options.companies = uniqueSorted(store.options.companies);
  }
  if (!Array.isArray(store.options.cities) || !store.options.cities.length) {
    store.options.cities = uniqueSorted(DEFAULT_CITIES);
  } else {
    store.options.cities = uniqueSorted(store.options.cities);
  }
  if (!store.options.companyPhones || typeof store.options.companyPhones !== 'object') {
    store.options.companyPhones = {};
  }
  // Ensure Automall city aliases exist for agents + Yassin board
  const citySet = new Set((store.options.cities || []).map((c) => companyNameKey(c)));
  ['اوتومول', 'الاوتومول'].forEach((c) => {
    if (!citySet.has(companyNameKey(c))) {
      store.options.cities = uniqueSorted([...(store.options.cities || []), c]);
      citySet.add(companyNameKey(c));
    }
  });
}

function normalizeCompanyPhone(raw) {
  let digits = String(raw || '').replace(/[^\d+]/g, '').trim();
  if (!digits) return '';
  if (digits.startsWith('+')) digits = digits.slice(1);
  digits = digits.replace(/\D/g, '');
  if (!digits) return '';
  // Saudi local 05xxxxxxxx → 9665xxxxxxxx
  if (digits.length === 10 && digits.startsWith('05')) digits = `966${digits.slice(1)}`;
  else if (digits.length === 9 && digits.startsWith('5')) digits = `966${digits}`;
  return digits;
}

function companyPhoneKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getCompanyPhone(name) {
  ensureOptions();
  const key = companyPhoneKey(name);
  if (!key) return '';
  const map = store.options.companyPhones || {};
  if (map[key]) return String(map[key]);
  // Exact / case-insensitive name lookup
  for (const [k, v] of Object.entries(map)) {
    if (companyPhoneKey(k) === key) return String(v || '');
  }
  return '';
}

function setCompanyPhone(name, phone) {
  ensureOptions();
  const company = normalizeOptionName(name) || String(name || '').trim();
  if (!company) return { ok: false, error: 'اسم الشركة مطلوب' };
  const key = companyPhoneKey(company);
  const normalized = normalizeCompanyPhone(phone);
  if (!store.options.companyPhones || typeof store.options.companyPhones !== 'object') {
    store.options.companyPhones = {};
  }
  // Drop stale keys for same company
  for (const k of Object.keys(store.options.companyPhones)) {
    if (companyPhoneKey(k) === key) delete store.options.companyPhones[k];
  }
  if (normalized) store.options.companyPhones[key] = normalized;
  return { ok: true, company, phone: normalized || '' };
}

function loadStore() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      store = emptyStore();
      return;
    }
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    store = {
      raw: parsed.raw ?? null,
      vehicles: Array.isArray(parsed.vehicles) ? parsed.vehicles : [],
      queue: Array.isArray(parsed.queue) ? parsed.queue : [],
      drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
      manualVehicles: Array.isArray(parsed.manualVehicles) ? parsed.manualVehicles : [],
      warehouseStock: Array.isArray(parsed.warehouseStock) ? parsed.warehouseStock : [],
      showroomParking: Array.isArray(parsed.showroomParking) ? parsed.showroomParking : [],
      yassinParking: Array.isArray(parsed.yassinParking) ? parsed.yassinParking : [],
      options: parsed.options && typeof parsed.options === 'object'
        ? {
            companies: Array.isArray(parsed.options.companies) ? parsed.options.companies : [],
            cities: Array.isArray(parsed.options.cities) ? parsed.options.cities : [],
            companyPhones:
              parsed.options.companyPhones && typeof parsed.options.companyPhones === 'object'
                ? parsed.options.companyPhones
                : {}
          }
        : defaultOptions(),
      meta: {
        filename: parsed.meta?.filename || parsed.filename || '',
        sheetName: parsed.meta?.sheetName || parsed.sheetName || '',
        uploadedAt: parsed.meta?.uploadedAt || parsed.uploadedAt || null,
        nextDeliveryNoteSeq: Number(parsed.meta?.nextDeliveryNoteSeq) || 1
      }
    };
    ensureOptions();
    if (migrateDeliveryNoteFields()) {
      try {
        saveStore();
      } catch (e) {
        console.error('[delivery] migrate save failed:', e.message);
      }
    }
  } catch (err) {
    console.error('[delivery] failed to load store:', err.message);
    store = emptyStore();
  }
}

function saveStore() {
  const tmp = `${DATA_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}

function broadcastHubUpdate() {
  const payload = JSON.stringify({ type: 'delivery_hub_updated', at: Date.now() });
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

function sanitizeReportViewer(raw, used, fallback) {
  const name = String((raw && (raw.name || raw.username)) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) return null;
  let username = String((raw && raw.username) || name).trim().toLowerCase().replace(/\s+/g, '').slice(0, 40);
  if (!username || username === 'khayri') return null;
  const prevPass = fallback && fallback.password ? String(fallback.password) : '';
  const password = String((raw && raw.password) || prevPass || '').slice(0, 80);
  if (!password) return null;
  let id = String((raw && raw.id) || '').trim().toLowerCase().slice(0, 80);
  if (!id || used.has(id) || id === 'khayri') id = reportUserSlug(username, used);
  else used.add(id);
  const initial = String((raw && raw.initial) || name).trim().slice(0, 1).toUpperCase() || 'U';
  return {
    id,
    username,
    password,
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
      const next = sanitizeReportViewers(list);
      if (next.length) return next;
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
  const out = { regions, view, push, esal, jubail };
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
  const explicit = Array.isArray(ids) && ids.length;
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

function persistAndBroadcast() {
  saveStore();
  broadcastHubUpdate();
}

/** Resolve Delivery Team الناقل → existing coordinator company board name. */
function resolveCoordinatorCompanyFromCarrier(carrier) {
  const mapped = mapCarrierToCoordinatorCompany(carrier);
  if (!mapped) return '';
  ensureOptions();
  const key = companyNameKey(mapped);
  const companies = store.options.companies || [];
  const exact = companies.find((c) => companyNameKey(c) === key);
  if (exact) return exact;
  const compact = key.replace(/^شركه?\s+/, '').replace(/^ال/, '');
  const fuzzy = companies.find((c) => {
    const ck = companyNameKey(c).replace(/^شركه?\s+/, '').replace(/^ال/, '');
    return ck === compact || (compact.length >= 3 && (ck.includes(compact) || compact.includes(ck)));
  });
  return fuzzy || mapped;
}

/** الناقل / carrier text from a Delivery Team vehicle (ops first, then raw). */
function teamVehicleCarrier(teamVehicle) {
  const ops = (teamVehicle && teamVehicle.ops) || {};
  const raw = (teamVehicle && teamVehicle.raw) || {};
  return String(
    teamVehicle.carrier
    || ops.carrier
    || raw.carrier
    || raw.transporter
    || ''
  ).trim();
}

function teamVehicleTransferCity(teamVehicle) {
  const ops = (teamVehicle && teamVehicle.ops) || {};
  const raw = (teamVehicle && teamVehicle.raw) || {};
  return String(
    teamVehicle.transferCity
    || ops.transferCity
    || raw.transferCity
    || ''
  ).trim();
}

function upsertHubVehicleFromTeamVehicle(teamVehicle) {
  const vin = normVin(teamVehicle && (teamVehicle.vin || (teamVehicle.raw && teamVehicle.raw.vin)));
  if (!vin) return null;
  const raw = (teamVehicle && teamVehicle.raw) || {};
  const next = {
    vin,
    product: String(raw.product || '').trim(),
    model: String(raw.product || '').trim(),
    gt: String(raw.gtLocation || '').trim(),
    location: String(raw.vehicleLocation || '').trim(),
    plate: '',
    customerName: String(raw.userName || '').trim(),
    phone: String(raw.phone || '').trim(),
    imageUrl: '',
    suffix: '',
    proformaDate: String(raw.proformaDate || '').trim(),
    invoiceDate: '',
    deliveryNoteDate: String(raw.deliveryDate || '').trim(),
  };
  if (!Array.isArray(store.vehicles)) store.vehicles = [];
  const idx = store.vehicles.findIndex((v) => normVin(v.vin) === vin);
  if (idx >= 0) {
    const prev = store.vehicles[idx];
    store.vehicles[idx] = {
      ...prev,
      ...next,
      product: next.product || prev.product || '',
      model: next.model || prev.model || prev.product || '',
      gt: next.gt || prev.gt || '',
      location: next.location || prev.location || '',
      customerName: next.customerName || prev.customerName || '',
      phone: next.phone || prev.phone || '',
      proformaDate: next.proformaDate || prev.proformaDate || '',
      deliveryNoteDate: next.deliveryNoteDate || prev.deliveryNoteDate || '',
    };
    return store.vehicles[idx];
  }
  store.vehicles.push(next);
  return next;
}

/** Resolve Delivery Team مدينة الترحيل → coordinator branch/city option. */
function resolveCoordinatorCityFromTeam(city) {
  const name = String(city || '').trim();
  if (!name) return '';
  ensureOptions();
  const key = companyNameKey(name);
  const cities = store.options.cities || [];
  const exact = cities.find((c) => companyNameKey(c) === key);
  if (exact) return exact;
  const compact = key.replace(/^ال/, '');
  const fuzzy = cities.find((c) => {
    const ck = companyNameKey(c).replace(/^ال/, '');
    return ck === compact || (compact.length >= 2 && (ck.includes(compact) || compact.includes(ck)));
  });
  if (fuzzy) return fuzzy;
  store.options.cities = uniqueSorted([...cities, name]);
  return name;
}

function applyTeamCityToQueueItem(item, transferCity) {
  if (!item) return false;
  const city = resolveCoordinatorCityFromTeam(transferCity);
  if (!city) return false;
  if (String(item.plannedBranch || '').trim() === city) return false;
  item.plannedBranch = city;
  return true;
}

/**
 * When Hanouf / Rasha (or any team user) sets الناقل and/or مدينة الترحيل,
 * push VIN onto that company board and stamp plannedBranch for لوحة الترحيل.
 * Also re-assigns queue rows that are still «بدون شركة» when الناقل is already on the sheet.
 */
function syncTeamCarriersToCoordinator(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { added: 0, reassigned: 0, skipped: 0, same: 0, cityUpdated: 0, claimed: 0 };
  ensureOptions();
  store.queue = dedupeQueue(store.queue || []);
  const now = new Date().toISOString();
  let added = 0;
  let reassigned = 0;
  let skipped = 0;
  let same = 0;
  let cityUpdated = 0;
  let claimed = 0;

  function claimForAgent(queueItem, assignTo) {
    const agent = String(assignTo || '').trim();
    if (!agent || !queueItem) return false;
    const prev = String(queueItem.assignedTo || '').trim();
    if (prev === agent && queueItem.status === 'claimed') return false;
    queueItem.status = 'claimed';
    queueItem.assignedTo = agent;
    queueItem.agentStatus = queueItem.agentStatus || 'in_stock';
    queueItem.assignedAt = queueItem.assignedAt || now;
    return true;
  }

  for (const item of list) {
    const vin = normVin(item.vin || (item.raw && item.raw.vin) || (item.vehicle && item.vehicle.vin));
    const carrier = teamVehicleCarrier(item.vehicle ? { ...item, ...item.vehicle, ops: item.ops || item.vehicle.ops, raw: item.raw || item.vehicle.raw } : item);
    const transferCity = teamVehicleTransferCity(item.vehicle ? { ...item, ...item.vehicle, ops: item.ops || item.vehicle.ops, raw: item.raw || item.vehicle.raw } : item);
    const assignTo = String(item.assignTo || '').trim();
    if (!vin) {
      skipped += 1;
      continue;
    }

    // City-only update when VIN already on a board
    if (!carrier) {
      const existingOnly = findQueueItem(vin);
      if (existingOnly && transferCity && applyTeamCityToQueueItem(existingOnly, transferCity)) {
        cityUpdated += 1;
      } else {
        skipped += 1;
      }
      continue;
    }

    const deliveryCompany = resolveCoordinatorCompanyFromCarrier(carrier);
    if (!deliveryCompany) {
      skipped += 1;
      continue;
    }
    const existsOpt = (store.options.companies || []).some(
      (x) => companyNameKey(x) === companyNameKey(deliveryCompany)
    );
    if (!existsOpt) {
      store.options.companies = uniqueSorted([...(store.options.companies || []), deliveryCompany]);
    }

    const hubVeh = upsertHubVehicleFromTeamVehicle(item.vehicle || item);
    const existingItem = findQueueItem(vin);
    if (existingItem) {
      const prevCompany = String(existingItem.deliveryCompany || existingItem.company || '').trim();
      const wasUnassigned = isUnassignedDeliveryCompany(existingItem);
      const sameCompany = !wasUnassigned
        && prevCompany
        && companyNameKey(prevCompany) === companyNameKey(deliveryCompany);

      if (sameCompany) {
        if (transferCity && applyTeamCityToQueueItem(existingItem, transferCity)) cityUpdated += 1;
        if (claimForAgent(existingItem, assignTo)) claimed += 1;
        else same += 1;
        continue;
      }

      // بدون شركة / empty / different company → apply الناقل from Delivery Team sheet
      existingItem.deliveryCompany = deliveryCompany;
      existingItem.company = deliveryCompany;
      existingItem.plannedDeliveryMode = 'memo';
      if (transferCity && applyTeamCityToQueueItem(existingItem, transferCity)) cityUpdated += 1;
      if (hubVeh) Object.assign(existingItem, enrichFromVehicle(existingItem, hubVeh));
      // keep deliveryCompany after enrich (enrich does not clear it, but be explicit)
      existingItem.deliveryCompany = deliveryCompany;
      existingItem.company = deliveryCompany;
      if (claimForAgent(existingItem, assignTo)) claimed += 1;
      reassigned += 1;
      continue;
    }

    const base = {
      vin,
      status: assignTo ? 'claimed' : 'available',
      agentStatus: assignTo ? 'in_stock' : '',
      assignedTo: assignTo || '',
      addedAt: now,
      assignedAt: assignTo ? now : '',
      deliveryCompany,
      plannedDeliveryMode: 'memo',
      company: deliveryCompany,
      plannedBranch: transferCity ? resolveCoordinatorCityFromTeam(transferCity) : '',
      source: 'delivery-team',
      sourceBy: item.by || '',
    };
    store.queue.push(enrichFromVehicle(base, hubVeh));
    added += 1;
    if (assignTo) claimed += 1;
  }

  if (added || reassigned || cityUpdated || claimed) persistAndBroadcast();
  return { added, reassigned, skipped, same, cityUpdated, claimed };
}

/** Merge all Delivery Team vehicles into hub inventory + sync carriers to boards. */
function syncTeamRawToHubInventory(teamStore) {
  const src = teamStore || deliveryTeamStore;
  if (!src || typeof src.allVehicles !== 'function') {
    return { upserted: 0, carriers: null };
  }
  const all = src.allVehicles() || [];
  let upserted = 0;
  for (const v of all) {
    if (upsertHubVehicleFromTeamVehicle(v)) upserted += 1;
  }
  const carrierItems = all
    .filter((v) => v && (teamVehicleCarrier(v) || teamVehicleTransferCity(v)))
    .map((v) => ({
      vin: v.vin,
      carrier: teamVehicleCarrier(v),
      transferCity: teamVehicleTransferCity(v),
      raw: v.raw,
      ops: v.ops,
      by: 'delivery-team-sync',
    }));
  const carriers = syncTeamCarriersToCoordinator(carrierItems);
  if (upserted && !(carriers.added || carriers.reassigned || carriers.cityUpdated)) persistAndBroadcast();
  return { upserted, carriers };
}

/** Push hub Sales Raw vehicles into Delivery Team store (preserve ops).
 * Overwrites mapped raw fields from the latest Sales Raw so Live Sheet / dashboards stay current.
 */
function syncHubVehiclesToDeliveryTeam(vehicles) {
  if (!deliveryTeamStore || typeof deliveryTeamStore.upsertVehicle !== 'function') {
    return { upserted: 0, created: 0, updated: 0 };
  }
  const list = Array.isArray(vehicles) ? vehicles : [];
  let upserted = 0;
  let created = 0;
  let updated = 0;
  const now = new Date().toISOString();

  for (const veh of list) {
    const vin = normVin(veh && veh.vin);
    if (!vin) continue;
    const rawPatch = {
      vin,
      product: String(veh.product || veh.model || '').trim(),
      userName: String(veh.customerName || veh.userName || '').trim(),
      phone: String(veh.phone || '').trim(),
      gtLocation: String(veh.gt || veh.gtLocation || '').trim(),
      vehicleLocation: String(veh.location || veh.vehicleLocation || '').trim(),
      proformaDate: String(veh.proformaDate || '').trim(),
      deliveryDate: String(veh.deliveryNoteDate || veh.deliveryDate || '').trim(),
      salesOrder: String(veh.salesOrder || '').trim(),
      salesType: String(veh.salesType || '').trim(),
      invoiceOwner: String(veh.invoiceOwner || '').trim(),
      salesAdvisor: String(veh.salesAdvisor || '').trim(),
      pic: String(veh.pic || '').trim(),
      status: String(veh.status || '').trim(),
      traffic: String(veh.traffic || '').trim(),
      trafficFees: String(veh.trafficFees || '').trim(),
      insurance: String(veh.insurance || '').trim(),
      registrationDate: String(veh.registrationDate || '').trim(),
      date: String(veh.date || veh.invoiceDate || '').trim(),
      year: String(veh.year || '').trim(),
    };
    // Keys that Sales Raw owns — always apply (including clear when blank in new file)
    const forceKeys = [
      'product', 'userName', 'phone', 'gtLocation', 'vehicleLocation',
      'proformaDate', 'deliveryDate', 'salesOrder', 'salesType', 'invoiceOwner',
      'salesAdvisor', 'pic', 'status', 'traffic', 'trafficFees', 'insurance',
      'registrationDate', 'date', 'year',
    ];
    const existing = deliveryTeamStore.getVehicle(vin);
    if (!existing) {
      const emptyOps = {
        guestSentDate: '', signatureReceivedDate: '', accountsSentDate: '', accountsApprovalDate: '',
        vin1502: '', opsStatus: '', trafficFile: '', trafficFeesOps: '', insuranceOps: '',
        registrationIssueDate: '', transferCity: '', carrier: '', notes: '',
        assignedEmployeeId: '', assignedEmployeeName: '', assignedBy: '', assignedAt: '',
        guestCenter: '', guestCollectAt: '', guestCollected: '', guestCollectNote: '',
        updatedBy: '', updatedAt: '',
      };
      deliveryTeamStore.upsertVehicle(vin, {
        vin,
        raw: rawPatch,
        ops: emptyOps,
        createdAt: now,
        rawUpdatedAt: now,
        lastUploadId: 'hub-sales-raw',
      });
      created += 1;
    } else {
      const merged = { ...(existing.raw || {}), vin };
      let dirty = false;
      forceKeys.forEach((k) => {
        const next = rawPatch[k] == null ? '' : String(rawPatch[k]);
        const prev = merged[k] == null ? '' : String(merged[k]);
        // Fill-only: Order / Sales Type / Owner / S/A — never wipe a known value with blank
        const fillOnly = ['salesOrder', 'salesType', 'invoiceOwner', 'salesAdvisor', 'pic'].includes(k);
        const alwaysRefresh = [
          'product', 'userName', 'phone', 'gtLocation', 'vehicleLocation',
          'proformaDate', 'deliveryDate',
        ].includes(k);
        if (fillOnly) {
          if (next && prev !== next) {
            merged[k] = next;
            dirty = true;
          }
        } else if (alwaysRefresh) {
          if (prev !== next) {
            merged[k] = next;
            dirty = true;
          }
        } else if (next && prev !== next) {
          merged[k] = next;
          dirty = true;
        }
      });
      existing.raw = merged;
      existing.rawUpdatedAt = now;
      existing.lastUploadId = 'hub-sales-raw';
      deliveryTeamStore.upsertVehicle(vin, existing);
      if (dirty) updated += 1;
    }
    upserted += 1;
  }
  if (upserted) deliveryTeamStore.save();
  return { upserted, created, updated };
}

/**
 * VIN → company name from Print Drafts (Company Name / company_rep).
 * Unassigned / empty companies are omitted (caller leaves الناقل empty).
 */
function buildCompanyByVinFromDrafts(drafts) {
  const map = new Map();
  for (const d of Array.isArray(drafts) ? drafts : []) {
    const payload = d.payload || {};
    let company = String(payload.company_rep || d.customerName || '').trim();
    if (isShowroomDraftPayload(payload) || d.showroomDisplay) {
      company = company || SHOWROOM_SPECIAL_NAME || '';
    } else if (payload.deliveryMode === 'warehouse' || payload.warehouse_group) {
      company = 'مستودع الهاتفية';
    }
    if (!company || isUnassignedDeliveryCompany({ company, deliveryCompany: company })) {
      // Explicitly mark as empty so Live Sheet clears الناقل
      const vins = collectDraftVins(payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
      vins.forEach((vin) => {
        if (vin && !map.has(vin)) map.set(vin, '');
      });
      continue;
    }
    const vins = collectDraftVins(payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
    vins.forEach((vin) => {
      if (!vin) return;
      map.set(vin, company);
    });
  }
  return map;
}

/**
 * Stamp Delivery Team Live Sheet الناقل from Print Drafts when a VIN is on a draft.
 * Never clears an existing الناقل — Hanouf / البراء manual picks must stay until
 * a draft (or coordinator assign) explicitly maps the VIN to a company.
 */
function syncPrintDraftCompaniesToDeliveryTeam(drafts) {
  if (!deliveryTeamStore || typeof deliveryTeamStore.allVehicles !== 'function') {
    return { updated: 0, cleared: 0, matched: 0, scanned: 0, draftVins: 0 };
  }
  const byVin = buildCompanyByVinFromDrafts(
    drafts != null ? drafts : (store.drafts || [])
  );
  const all = deliveryTeamStore.allVehicles() || [];
  const now = new Date().toISOString();
  let updated = 0;
  let cleared = 0;
  let matched = 0;
  let scanned = 0;

  for (const v of all) {
    const vin = normVin(v && v.vin);
    if (!vin) continue;
    scanned += 1;
    if (!byVin.has(vin)) continue;
    const company = String(byVin.get(vin) || '').trim();
    const carrier = company ? mapCoordinatorCompanyToCarrier(company) : '';
    // Draft with no mappable company — leave existing الناقل alone
    if (!carrier) continue;
    if (!v.ops) v.ops = {};
    const prev = String(v.ops.carrier || '').trim();
    const next = String(carrier || '').trim();
    if (prev === next) {
      matched += 1;
      continue;
    }
    v.ops.carrier = next;
    v.ops.updatedAt = now;
    v.ops.updatedBy = 'print-drafts';
    deliveryTeamStore.upsertVehicle(vin, v);
    updated += 1;
    matched += 1;
  }

  if (updated) deliveryTeamStore.save();
  return {
    updated,
    cleared,
    matched,
    scanned,
    draftVins: byVin.size,
  };
}

deliveryTeamHooks.onCarrierAssigned = (items) => syncTeamCarriersToCoordinator(items);
deliveryTeamHooks.onRawUploaded = (payload) => {
  const hub = syncTeamRawToHubInventory(payload && payload.store);
  // After Delivery sheet upload, stamp الناقل from Print Drafts when archive drafts exist
  const draftCarriers = (store.drafts && store.drafts.length)
    ? syncPrintDraftCompaniesToDeliveryTeam(store.drafts)
    : null;
  return { ...hub, draftCarriers };
};
let lastDraftCarrierSyncAt = 0;
deliveryTeamHooks.onEnsureDraftCarriers = () => {
  if (!store.drafts || !store.drafts.length) return null;
  const now = Date.now();
  // Throttle — Live Sheet polls often; still heals within ~45s after deploy / archive restore
  if (now - lastDraftCarrierSyncAt < 45_000) return null;
  lastDraftCarrierSyncAt = now;
  return syncPrintDraftCompaniesToDeliveryTeam(store.drafts);
};

/** Push latest Sales Raw fields onto Delivery Team Live Sheet rows (preserve ops). */
let lastHubRawLiveSyncAt = 0;
deliveryTeamHooks.onEnsureHubRawOnLiveSheet = () => {
  if (!Array.isArray(store.vehicles) || !store.vehicles.length) return null;
  const now = Date.now();
  if (now - lastHubRawLiveSyncAt < 30_000) return null;
  lastHubRawLiveSyncAt = now;
  return syncHubVehiclesToDeliveryTeam(store.vehicles);
};

/**
 * When coordinator assigns / reassigns company (or city), stamp Delivery Team الناقل + مدينة الترحيل.
 * Creates a team row from hub raw when the VIN is not yet on the Live Sheet.
 */
function syncCoordinatorAssignmentsToDeliveryTeam(items, { by = 'coordinator' } = {}) {
  if (!deliveryTeamStore || typeof deliveryTeamStore.upsertVehicle !== 'function') {
    return { updated: 0, created: 0, skipped: 0 };
  }
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { updated: 0, created: 0, skipped: 0 };
  const byVin = vehicleIndex();
  const now = new Date().toISOString();
  let updated = 0;
  let created = 0;
  let skipped = 0;

  for (const entry of list) {
    const vin = normVin(entry && (entry.vin || entry));
    if (!vin) {
      skipped += 1;
      continue;
    }
    const company = String(
      (entry && (entry.deliveryCompany || entry.company)) || ''
    ).trim();
    const plannedBranch = String(
      (entry && (entry.plannedBranch || entry.branch || entry.city)) || ''
    ).trim();
    const carrier = company ? mapCoordinatorCompanyToCarrier(company) : '';
    const hubVeh = byVin.get(vin) || null;
    let v = deliveryTeamStore.getVehicle(vin);
    if (!v) {
      const rawPatch = hubVeh
        ? {
          vin,
          product: String(hubVeh.product || hubVeh.model || '').trim(),
          userName: String(hubVeh.customerName || '').trim(),
          phone: String(hubVeh.phone || '').trim(),
          gtLocation: String(hubVeh.gt || '').trim(),
          vehicleLocation: String(hubVeh.location || '').trim(),
          proformaDate: String(hubVeh.proformaDate || '').trim(),
          deliveryDate: String(hubVeh.deliveryNoteDate || '').trim(),
          salesOrder: String(hubVeh.salesOrder || '').trim(),
          salesType: String(hubVeh.salesType || '').trim(),
          invoiceOwner: String(hubVeh.invoiceOwner || '').trim(),
          salesAdvisor: String(hubVeh.salesAdvisor || '').trim(),
          pic: '',
          status: '',
          traffic: '',
          trafficFees: '',
          insurance: '',
          registrationDate: '',
          date: '',
          year: '',
        }
        : { vin, product: '', userName: '', phone: '', gtLocation: '', vehicleLocation: '', proformaDate: '', deliveryDate: '', salesOrder: '', salesType: '', invoiceOwner: '', salesAdvisor: '', pic: '', status: '', traffic: '', trafficFees: '', insurance: '', registrationDate: '', date: '', year: '' };
      v = {
        vin,
        raw: rawPatch,
        ops: {
          guestSentDate: '', signatureReceivedDate: '', accountsSentDate: '', accountsApprovalDate: '',
          vin1502: '', opsStatus: '', trafficFile: '', trafficFeesOps: '', insuranceOps: '',
          registrationIssueDate: '', transferCity: '', carrier: '', notes: '',
          assignedEmployeeId: '', assignedEmployeeName: '', assignedBy: '', assignedAt: '',
          guestCenter: '', guestCollectAt: '', guestCollected: '', guestCollectNote: '',
          updatedBy: '', updatedAt: '',
        },
        createdAt: now,
        rawUpdatedAt: now,
        lastUploadId: 'coordinator-sync',
      };
      created += 1;
    }
    if (!v.ops) v.ops = {};
    let dirty = false;
    if (carrier && String(v.ops.carrier || '').trim() !== carrier) {
      v.ops.carrier = carrier;
      dirty = true;
    }
    if (plannedBranch && String(v.ops.transferCity || '').trim() !== plannedBranch) {
      v.ops.transferCity = plannedBranch;
      dirty = true;
    }
    if (hubVeh) {
      const raw = { ...(v.raw || {}) };
      const patches = {
        product: String(hubVeh.product || hubVeh.model || '').trim(),
        userName: String(hubVeh.customerName || '').trim(),
        phone: String(hubVeh.phone || '').trim(),
        gtLocation: String(hubVeh.gt || '').trim(),
        vehicleLocation: String(hubVeh.location || '').trim(),
        proformaDate: String(hubVeh.proformaDate || '').trim(),
        deliveryDate: String(hubVeh.deliveryNoteDate || '').trim(),
        salesOrder: String(hubVeh.salesOrder || '').trim(),
        salesType: String(hubVeh.salesType || '').trim(),
        invoiceOwner: String(hubVeh.invoiceOwner || '').trim(),
        salesAdvisor: String(hubVeh.salesAdvisor || '').trim(),
      };
      Object.keys(patches).forEach((k) => {
        if (patches[k] && raw[k] !== patches[k]) {
          raw[k] = patches[k];
          dirty = true;
        }
      });
      v.raw = raw;
      v.rawUpdatedAt = now;
    }
    if (dirty || created) {
      v.ops.updatedAt = now;
      v.ops.updatedBy = by;
      deliveryTeamStore.upsertVehicle(vin, v);
      if (!created) updated += 1;
    } else {
      skipped += 1;
    }
  }
  if (updated || created) deliveryTeamStore.save();
  return { updated, created, skipped };
}

function recordQueueCompanyChange(item, nextCompany) {
  if (!item) return false;
  const to = String(nextCompany || '').trim();
  if (!to) return false;
  const from = String(item.deliveryCompany || item.company || '').trim();
  const fromUnassigned = isUnassignedDeliveryCompany(item);
  if (from && !fromUnassigned && !sameCompanyName(from, to)) {
    item.companyChangedFrom = from;
    item.companyChangedTo = to;
    item.companyChangedAt = new Date().toISOString();
    return true;
  }
  return false;
}

/** Hub + team transfer KPIs for Delivery Team admin (الناقل / cities / company changes). */
function getHubTransferStats() {
  const byCarrier = {};
  const cityTally = new Map();
  const companyChangeMap = new Map();
  const companyCityMap = new Map(); // company -> { total, cities: Map(city -> count), cityVins: Map(city -> vins[]) }

  if (deliveryTeamStore && typeof deliveryTeamStore.allVehicles === 'function') {
    for (const v of deliveryTeamStore.allVehicles() || []) {
      const carrier = String((v.ops && v.ops.carrier) || '').trim();
      if (carrier) byCarrier[carrier] = (byCarrier[carrier] || 0) + 1;
    }
  }

  function bumpCompanyCity(company, city, vins) {
    const cName = String(company || '').trim();
    const cityName = String(city || '').trim();
    if (!cName || !cityName || cName === '-' || cityName === '-' || cityName === 'المستودع') return;
    if (cName.startsWith('—') || cityName.startsWith('—')) return;
    if (!companyCityMap.has(cName)) {
      companyCityMap.set(cName, { total: 0, cities: new Map(), cityVins: new Map() });
    }
    const entry = companyCityMap.get(cName);
    const list = Array.isArray(vins) ? vins.filter(Boolean) : [];
    const weight = list.length > 0 ? list.length : 1;
    entry.total += weight;
    entry.cities.set(cityName, (entry.cities.get(cityName) || 0) + weight);
    if (!entry.cityVins.has(cityName)) entry.cityVins.set(cityName, []);
    const vinArr = entry.cityVins.get(cityName);
    list.forEach((vin) => {
      if (vin && !vinArr.includes(vin)) vinArr.push(vin);
    });
  }

  // Cities — same source as admin-Delivery-pdf (Print Drafts branch_to), plus coordinator plannedBranch
  for (const d of store.drafts || []) {
    const p = d.payload || {};
    if (p.deliveryMode === 'warehouse' || p.warehouse_group || d.showroomDisplay || isShowroomDraftPayload(p)) {
      continue;
    }
    const city = String(p.branch_to || d.location || '').trim();
    if (city) cityTally.set(city, (cityTally.get(city) || 0) + 1);
    const company = String(p.company_rep || p.customer_name || d.customerName || '').trim();
    const vins = collectDraftVins(p, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
    bumpCompanyCity(company, city, vins);
    const from = String(d.companyChangedFrom || p.company_changed_from || '').trim();
    const to = String(d.companyChangedTo || p.company_changed_to || '').trim();
    if (from && to && !sameCompanyName(from, to)) {
      vins.forEach((vin) => {
        if (!vin || companyChangeMap.has(vin)) return;
        companyChangeMap.set(vin, {
          vin,
          from,
          to,
          at: d.companyChangedAt || p.company_changed_at || d.createdAt || '',
          product: '',
          source: 'draft',
        });
      });
    }
  }

  for (const item of store.queue || []) {
    const city = String(item.plannedBranch || '').trim();
    if (city && !cityTally.has(city)) {
      // Include coordinator-only cities not yet printed
      cityTally.set(city, (cityTally.get(city) || 0) + 1);
    } else if (city) {
      // already counted from drafts — leave draft-based tally
    }
    const company = String(item.deliveryCompany || item.company || '').trim();
    const vin = normVin(item.vin);
    // Only add queue company→city when not already covered by a draft VIN for that pair
    if (company && city && vin) {
      const existing = companyCityMap.get(company);
      const already = existing && existing.cityVins.get(city) && existing.cityVins.get(city).includes(vin);
      if (!already) bumpCompanyCity(company, city, [vin]);
    }
    const from = String(item.companyChangedFrom || '').trim();
    const to = String(item.companyChangedTo || '').trim();
    if (from && to && vin && !sameCompanyName(from, to)) {
      companyChangeMap.set(vin, {
        vin,
        from,
        to,
        at: item.companyChangedAt || '',
        product: item.product || item.model || '',
        source: 'queue',
      });
    }
  }

  const companyChanges = [...companyChangeMap.values()].sort((a, b) =>
    String(b.at || '').localeCompare(String(a.at || ''))
  );
  const carrierList = Object.entries(byCarrier)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ar'));
  const cityList = [...cityTally.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ar'));

  const companyByCity = [...companyCityMap.entries()]
    .map(([company, info]) => ({
      company,
      total: info.total,
      cities: [...info.cities.entries()]
        .map(([city, count]) => ({ city, count }))
        .sort((a, b) => b.count - a.count || a.city.localeCompare(b.city, 'ar')),
      cityVins: Object.fromEntries(
        [...info.cityVins.entries()].map(([city, vins]) => [city, vins])
      ),
    }))
    .sort((a, b) => b.total - a.total || a.company.localeCompare(b.company, 'ar'));

  // Carrier VIN lists for drill-down
  const carrierVins = {};
  if (deliveryTeamStore && typeof deliveryTeamStore.allVehicles === 'function') {
    for (const v of deliveryTeamStore.allVehicles() || []) {
      const carrier = String((v.ops && v.ops.carrier) || '').trim();
      if (!carrier) continue;
      if (!carrierVins[carrier]) carrierVins[carrier] = [];
      carrierVins[carrier].push(normVin(v.vin));
    }
  }

  const cityVins = {};
  for (const d of store.drafts || []) {
    const p = d.payload || {};
    if (p.deliveryMode === 'warehouse' || p.warehouse_group || d.showroomDisplay || isShowroomDraftPayload(p)) {
      continue;
    }
    const city = String(p.branch_to || d.location || '').trim();
    if (!city) continue;
    if (!cityVins[city]) cityVins[city] = [];
    collectDraftVins(p, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]).forEach((vin) => {
      if (vin && !cityVins[city].includes(vin)) cityVins[city].push(vin);
    });
  }
  for (const item of store.queue || []) {
    const city = String(item.plannedBranch || '').trim();
    const vin = normVin(item.vin);
    if (!city || !vin) continue;
    if (!cityVins[city]) cityVins[city] = [];
    if (!cityVins[city].includes(vin)) cityVins[city].push(vin);
  }

  return {
    byCarrier: carrierList,
    byCity: cityList,
    companyByCity,
    carrierVins,
    cityVins,
    carrierTotal: carrierList.reduce((s, r) => s + r.count, 0),
    cityCount: cityList.length,
    cityTotal: cityList.reduce((s, r) => s + r.count, 0),
    companyCityPairs: companyByCity.reduce((s, r) => s + r.cities.length, 0),
    companyChanges,
    companyChangeTotal: companyChanges.length,
  };
}

function getHubRawStatus() {
  const uploadedAt = store.meta?.uploadedAt || null;
  return {
    uploaded: Boolean((store.vehicles && store.vehicles.length) || uploadedAt),
    uploadedAt,
    uploadedBy: store.meta?.uploadedBy || '',
    uploadedByName: store.meta?.uploadedByName || '',
    filename: store.meta?.filename || '',
    sheetName: store.meta?.sheetName || '',
    vehicleCount: Array.isArray(store.vehicles) ? store.vehicles.length : 0,
  };
}

deliveryTeamHooks.getHubRawStatus = () => getHubRawStatus();
deliveryTeamHooks.getHubTransferStats = () => getHubTransferStats();
deliveryTeamHooks.getHubVehicle = (vin) => {
  const key = normVin(vin);
  if (!key) return null;
  return vehicleIndex().get(key) || null;
};

/** Resolve VIN from Sales Raw or Delivery Team store for coordinator submit. */
function resolveVehicleForSubmit(vin) {
  const key = normVin(vin);
  if (!key) return null;
  const hub = vehicleIndex().get(key);
  if (hub) return hub;
  if (!deliveryTeamStore || typeof deliveryTeamStore.getVehicle !== 'function') return null;
  const team = deliveryTeamStore.getVehicle(key);
  if (!team) return null;
  return upsertHubVehicleFromTeamVehicle(team);
}

/** Hanouf / Ruba / Admin — upload Sales Raw once; hub + Delivery Team all see the same timestamp. */
deliveryTeamHooks.onSalesRawUpload = ({ buffer, filename, byUser } = {}) => {
  if (!buffer || !Buffer.isBuffer(buffer) || !buffer.length) {
    const err = new Error('Invalid file — empty upload');
    err.status = 400;
    throw err;
  }
  const name = String(filename || 'Sales Raw Data.xlsx').trim() || 'Sales Raw Data.xlsx';
  const parsed = parseSalesWorkbook(buffer, name, { preferSalesRaw: true });
  if (!parsed.vehicles.length) {
    const err = new Error('لم يتم العثور على أرقام شاسيه في الملف');
    err.status = 400;
    throw err;
  }
  const byId = String((byUser && (byUser.userId || byUser.id)) || '').trim();
  const byName = String((byUser && byUser.name) || '').trim();
  const hasDrafts = Array.isArray(parsed.drafts) && parsed.drafts.length > 0;
  const hasQueue = Array.isArray(parsed.queue) && parsed.queue.length > 0;
  const refresh = applyParsedInventory(parsed, {
    replaceDrafts: Boolean(parsed.isExport && hasDrafts),
    replaceQueue: Boolean(parsed.isExport && hasQueue),
    uploadedBy: byId,
    uploadedByName: byName,
  });
  const teamSync = syncHubVehiclesToDeliveryTeam(parsed.vehicles || []);
  // Ensure Live Sheet الناقل stays aligned with Print Drafts after raw refresh
  let draftCarriers = null;
  if (Array.isArray(store.drafts) && store.drafts.length) {
    draftCarriers = syncPrintDraftCompaniesToDeliveryTeam(store.drafts);
    lastDraftCarrierSyncAt = Date.now();
  }
  lastHubRawLiveSyncAt = 0;
  persistAndBroadcast();
  return {
    ok: true,
    imported: parsed.vehicles.length,
    sheetName: parsed.sheetName,
    filename: parsed.filename || name,
    queueRefreshed: refresh.total,
    matchedUpdated: refresh.matched,
    notInNewFile: refresh.missing,
    companiesFromDrafts: refresh.draftsApplied?.assigned || 0,
    teamCarriersFromDrafts: draftCarriers || refresh.teamDraftCarriers || null,
    deliveryTeamSync: teamSync,
    rawStatus: getHubRawStatus(),
  };
};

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

function companyNameKey(name) {
  return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function sameCompanyName(a, b) {
  const ka = companyNameKey(a);
  const kb = companyNameKey(b);
  return Boolean(ka && kb && ka === kb);
}

/** Automall destination city (اوتومول / الاوتومول / …). */
function isAutomallCity(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return false;
  s = s.replace(/\s+/g, '').replace(/[ـ_]/g, '');
  // strip leading ال
  if (s.startsWith('ال')) s = s.slice(2);
  if (s === 'اوتومول' || s === 'أوتومول' || s === 'اوتمول' || s === 'automall' || s === 'auto mall') {
    return true;
  }
  return s.includes('اوتومول') || s.includes('أوتومول') || s.includes('automall');
}

const AUTOMALL_CITY_LABEL = 'اوتومول';

/**
 * When an agent prints with a different company than the coordinator assigned,
 * move the VIN to the new company and record from → to for admin/coordinator labels.
 * `assignedHint` is the company stamped when the note was opened (client-side).
 */
function applyAgentCompanyChange(vins, typedCompany, {
  warehouseDelivery = false,
  showroomDisplay = false,
  assignedHint = '',
} = {}) {
  const to = String(typedCompany || '').trim();
  if (!to || warehouseDelivery || showroomDisplay) return [];
  const hint = String(assignedHint || '').trim();
  const changes = [];
  const nowIso = new Date().toISOString();
  for (const vin of vins) {
    const item = findQueueItem(vin);
    if (!item) continue;
    const queueFrom = String(item.deliveryCompany || item.company || '').trim();
    const fromUnassigned = isUnassignedDeliveryCompany(item);
    const from = (!fromUnassigned && queueFrom) ? queueFrom : hint;
    if (from && !sameCompanyName(from, to)) {
      item.companyChangedFrom = from;
      item.companyChangedTo = to;
      item.companyChangedAt = nowIso;
      changes.push({ vin: item.vin || vin, from, to });
    }
    item.deliveryCompany = to;
    item.company = to;
  }
  return changes;
}

function agentAutoBranch(username) {
  return AGENT_AUTO_BRANCH[String(username || '').trim()] || '';
}

function formatDeliveryNoteNumber(seq) {
  return `DN-${String(Math.max(1, Number(seq) || 1)).padStart(6, '0')}`;
}

function normalizeVehicleStatus(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'display' || v === 'عرض' || v === 'showroom') return 'display';
  if (v === 'delivery' || v === 'تسليم' || v === 'memo' || v === 'delivered') return 'delivery';
  return '';
}

function normalizeIsoDateOnly(raw, fallback) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  if (fallback) {
    const f = String(fallback).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(f)) return f.slice(0, 10);
    const dt = new Date(f);
    if (!Number.isNaN(dt.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Riyadh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(dt);
    }
  }
  return todayIsoRiyadh();
}

/** Scan drafts and bump next seq so new DN numbers never collide. */
function syncNextDeliveryNoteSeq() {
  if (!store.meta || typeof store.meta !== 'object') store.meta = {};
  let next = Number(store.meta.nextDeliveryNoteSeq) || 1;
  if (next < 1) next = 1;
  for (const d of store.drafts || []) {
    const n = String(d.deliveryNoteNumber || (d.payload && d.payload.deliveryNoteNumber) || '').trim();
    const m = n.match(/^DN-(\d+)$/i);
    if (m) next = Math.max(next, Number(m[1]) + 1);
  }
  store.meta.nextDeliveryNoteSeq = next;
  return next;
}

function allocateDeliveryNoteNumber() {
  syncNextDeliveryNoteSeq();
  const used = new Set();
  for (const d of store.drafts || []) {
    const n = String(d.deliveryNoteNumber || (d.payload && d.payload.deliveryNoteNumber) || '').trim();
    if (n) used.add(n);
  }
  let seq = Number(store.meta.nextDeliveryNoteSeq) || 1;
  let num;
  do {
    num = formatDeliveryNoteNumber(seq);
    seq += 1;
  } while (used.has(num));
  store.meta.nextDeliveryNoteSeq = seq;
  return num;
}

/**
 * Attach unique deliveryNoteNumber + normalized deliveryNoteDate (and optional
 * manual-entry fields) onto a draft. Does not use VIN as the note identity.
 */
function attachDeliveryNoteMeta(draft, extras = {}) {
  if (!draft || typeof draft !== 'object') return draft;
  if (!draft.payload || typeof draft.payload !== 'object') draft.payload = {};

  const existingNum = String(
    draft.deliveryNoteNumber || draft.payload.deliveryNoteNumber || extras.deliveryNoteNumber || ''
  ).trim();
  const deliveryNoteNumber = existingNum || allocateDeliveryNoteNumber();
  const deliveryNoteDate = normalizeIsoDateOnly(
    extras.deliveryNoteDate
      || draft.printedAt
      || extras.printedAt
      || draft.deliveryNoteDate
      || draft.payload.deliveryNoteDate
      || draft.payload.doc_date
      || draft.payload.transfer_date,
    draft.printedAt || extras.printedAt
  );

  draft.deliveryNoteNumber = deliveryNoteNumber;
  draft.deliveryNoteDate = deliveryNoteDate;
  draft.payload.deliveryNoteNumber = deliveryNoteNumber;
  draft.payload.deliveryNoteDate = deliveryNoteDate;

  const branchEntry = extras.branchEntryDate != null
    ? extras.branchEntryDate
    : (draft.branchEntryDate != null ? draft.branchEntryDate : draft.payload.branchEntryDate);
  if (branchEntry != null && String(branchEntry).trim()) {
    draft.branchEntryDate = normalizeIsoDateOnly(branchEntry, deliveryNoteDate);
    draft.payload.branchEntryDate = draft.branchEntryDate;
  }

  const status = normalizeVehicleStatus(
    extras.vehicleStatus != null
      ? extras.vehicleStatus
      : (draft.vehicleStatus != null ? draft.vehicleStatus : draft.payload.vehicleStatus)
  );
  if (status) {
    draft.vehicleStatus = status;
    draft.payload.vehicleStatus = status;
  }

  const entryAgent = extras.entryAgent != null
    ? extras.entryAgent
    : (draft.entryAgent != null ? draft.entryAgent : draft.assignedTo);
  if (entryAgent != null && String(entryAgent).trim()) {
    draft.entryAgent = String(entryAgent).trim();
    draft.payload.entryAgent = draft.entryAgent;
  }

  const manual = extras.manualEntry != null
    ? Boolean(extras.manualEntry)
    : (draft.manualEntry === true || draft.payload.manualEntry === true);
  if (manual) {
    draft.manualEntry = true;
    draft.payload.manualEntry = true;
  }

  return draft;
}

/** Backfill DN numbers/dates for existing drafts (one-time on load). */
function migrateDeliveryNoteFields() {
  if (!Array.isArray(store.drafts)) store.drafts = [];
  if (!Array.isArray(store.manualVehicles)) store.manualVehicles = [];
  if (!store.meta || typeof store.meta !== 'object') store.meta = {};

  // Ensure auto-branch cities exist in options
  const cities = store.options?.cities || [];
  const needCities = ['جدة', 'الرياض', 'جده'];
  let optionsDirty = false;
  for (const c of needCities) {
    if (!cities.some((x) => normalizeOptionName(x) === c)) {
      cities.push(c);
      optionsDirty = true;
    }
  }
  if (optionsDirty) {
    store.options.cities = uniqueSorted(cities);
  }

  syncNextDeliveryNoteSeq();
  let dirty = optionsDirty;

  // Prefer printedAt for deliveryNoteDate so monthly filters don't mis-bucket old notes
  for (const d of store.drafts || []) {
    if (!d.printedAt) continue;
    const fromPrint = normalizeIsoDateOnly(d.printedAt, d.printedAt);
    if (!fromPrint) continue;
    const current = String(d.deliveryNoteDate || (d.payload && d.payload.deliveryNoteDate) || '').trim().slice(0, 10);
    if (current !== fromPrint) {
      d.deliveryNoteDate = fromPrint;
      if (!d.payload || typeof d.payload !== 'object') d.payload = {};
      d.payload.deliveryNoteDate = fromPrint;
      dirty = true;
    }
  }

  const missing = store.drafts.filter(
    (d) => !String(d.deliveryNoteNumber || (d.payload && d.payload.deliveryNoteNumber) || '').trim()
      || !String(d.deliveryNoteDate || (d.payload && d.payload.deliveryNoteDate) || '').trim()
  );
  if (!missing.length && !dirty) return false;

  missing
    .slice()
    .sort((a, b) => {
      const ta = a.printedAt ? new Date(a.printedAt).getTime() : 0;
      const tb = b.printedAt ? new Date(b.printedAt).getTime() : 0;
      return ta - tb;
    })
    .forEach((d) => attachDeliveryNoteMeta(d));

  return true;
}

function draftMonthKey(draft) {
  const iso = String(
    draft?.deliveryNoteDate
      || (draft?.payload && draft.payload.deliveryNoteDate)
      || ''
  ).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(iso)) return iso.slice(0, 7);
  if (draft?.printedAt) {
    const dt = new Date(draft.printedAt);
    if (!Number.isNaN(dt.getTime())) {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Riyadh',
        year: 'numeric',
        month: '2-digit'
      }).format(dt);
    }
  }
  return '';
}

function computeDeliveryNoteStats(drafts) {
  const list = Array.isArray(drafts) ? drafts : [];
  const vinSet = new Set();
  const stats = {
    deliveryNotes: list.length,
    uniqueVins: 0,
    display: 0,
    delivery: 0,
    warehouse: 0,
    memo: 0,
    showroom: 0,
    byMonth: {}
  };
  for (const d of list) {
    collectDraftVins(d.payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]).forEach((v) => vinSet.add(v));
    const status = normalizeVehicleStatus(d.vehicleStatus || (d.payload && d.payload.vehicleStatus));
    const isSh = Boolean(d.showroomDisplay) || isShowroomDraftPayload(d.payload) || status === 'display';
    const isWh = !isSh && isWarehouseDraftPayload(d.payload);

    if (status === 'display' || (isSh && status !== 'delivery')) stats.display += 1;
    else stats.delivery += 1;

    if (isSh) stats.showroom += 1;
    else if (isWh) stats.warehouse += 1;
    else stats.memo += 1;

    const mk = draftMonthKey(d);
    if (mk) stats.byMonth[mk] = (stats.byMonth[mk] || 0) + 1;
  }
  stats.uniqueVins = vinSet.size;

  const now = todayIsoRiyadh();
  const thisMonth = now.slice(0, 7);
  const [y, m] = thisMonth.split('-').map(Number);
  const last = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
  stats.thisMonth = stats.byMonth[thisMonth] || 0;
  stats.lastMonth = stats.byMonth[last] || 0;
  return stats;
}

function normVin(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function vehicleIndex() {
  const map = new Map();
  for (const v of store.vehicles) {
    const vin = normVin(v.vin);
    if (vin) map.set(vin, v);
  }
  return map;
}

function statusLabelFor(item) {
  const vStatus = normalizeVehicleStatus(item.vehicleStatus);
  if (item.agentStatus === 'display' || vStatus === 'display') {
    if (item.agentStatus !== 'delivered') return 'عرض';
  }
  if (item.agentStatus === 'delivered') {
    if (vStatus === 'display' || item.showroomDisplay || item.deliveryMode === 'showroom') {
      return 'عرض الصالة';
    }
    return item.deliveryMode === 'warehouse'
      ? 'تم التسليم في المستودع'
      : 'تم الترحيل';
  }
  const wh = findWarehouseInStock(item.vin);
  if (wh) {
    return `في المستودع · ${wh.slot}`;
  }
  // Added by coordinator — waiting until agent creates the delivery note
  if (item.status === 'available' || !item.agentStatus) {
    return 'Waiting for delivery';
  }
  if (item.agentStatus === 'out_of_delivery') return 'Out for delivery';
  if (item.agentStatus === 'ready_for_delivery') return 'Ready';
  if (item.agentStatus === 'in_stock') {
    return item.assignedTo
      ? `Waiting for delivery · مع ${item.assignedTo}`
      : 'Waiting for delivery';
  }
  return item.assignedTo
    ? `Waiting for delivery · مع ${item.assignedTo}`
    : 'Waiting for delivery';
}

function ensureWarehouseStock() {
  if (!Array.isArray(store.warehouseStock)) store.warehouseStock = [];
}

function ensureShowroomParking() {
  if (!Array.isArray(store.showroomParking)) store.showroomParking = [];
}

function findShowroomParkingInStock(vin) {
  ensureShowroomParking();
  const key = normVin(vin);
  if (!key) return null;
  return store.showroomParking.find((e) => normVin(e.vin) === key && e.status === 'in') || null;
}

function normalizeShowroomParkingSlot(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return '';
  if (SHOWROOM_PARKING_SLOTS.includes(s)) return s;
  const m = s.match(/^(?:SR-?)?([1-7])$/);
  if (m) return `SR-${m[1]}`;
  return '';
}

function enrichShowroomParkingEntry(entry) {
  const vin = normVin(entry.vin);
  const veh = vehicleIndex().get(vin);
  const queueItem = findQueueItem(vin);
  return {
    ...entry,
    vin,
    product: entry.product || veh?.product || veh?.model || queueItem?.product || '',
    plate: entry.plate || veh?.plate || queueItem?.plate || '',
    model: entry.model || veh?.model || entry.product || '',
    label: SHOWROOM_PARKING_LABEL,
    section: 'showroom'
  };
}

function showroomParkingOccupancy() {
  ensureShowroomParking();
  const used = new Map(
    store.showroomParking
      .filter((e) => e.status === 'in')
      .map((e) => [String(e.slot || '').toUpperCase(), enrichShowroomParkingEntry(e)])
  );
  const slots = SHOWROOM_PARKING_SLOTS.map((slot) => ({
    slot,
    free: !used.has(slot),
    entry: used.get(slot) || null
  }));
  return {
    total: SHOWROOM_PARKING_SLOTS.length,
    used: slots.filter((s) => !s.free).length,
    free: slots.filter((s) => s.free).length,
    slots,
    label: SHOWROOM_PARKING_LABEL
  };
}

function ensureYassinParking() {
  if (!Array.isArray(store.yassinParking)) store.yassinParking = [];
}

function findYassinParkingInStock(vin) {
  ensureYassinParking();
  const key = normVin(vin);
  if (!key) return null;
  return store.yassinParking.find((e) => normVin(e.vin) === key && e.status === 'in') || null;
}

function normalizeYassinParkingSlot(raw) {
  const s = String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!s) return '';
  if (YASSIN_PARKING_SLOTS.includes(s)) return s;
  const m = s.match(/^(?:YS-?)?([1-9]|10)$/);
  if (m) return `YS-${m[1]}`;
  return '';
}

function guestInfoFromRaw(vin) {
  const key = normVin(vin);
  const veh = vehicleIndex().get(key) || {};
  const guestName = String(veh.guestName || veh.customerName || '').trim();
  const guestPhone = String(veh.guestPhone || veh.phone || '').trim();
  return {
    vin: key,
    guestName: guestName === '#' ? '' : guestName,
    guestPhone: guestPhone === '#' ? '' : guestPhone,
    product: veh.product || veh.model || '',
    model: veh.model || veh.product || '',
    plate: veh.plate || '',
    inRaw: Boolean(key && vehicleIndex().has(key))
  };
}

function enrichYassinParkingEntry(entry) {
  const vin = normVin(entry.vin);
  const guest = guestInfoFromRaw(vin);
  const queueItem = findQueueItem(vin);
  return {
    ...entry,
    vin,
    product: entry.product || guest.product || queueItem?.product || '',
    model: entry.model || guest.model || '',
    plate: entry.plate || guest.plate || queueItem?.plate || '',
    guestName: entry.guestName || guest.guestName || '',
    guestPhone: entry.guestPhone || guest.guestPhone || '',
    carType: normalizeVehicleStatus(entry.carType) || entry.carType || '',
    guestArrivalTime: entry.guestArrivalTime || '',
    label: YASSIN_PARKING_LABEL,
    section: 'yassin'
  };
}

function yassinParkingOccupancy() {
  ensureYassinParking();
  const used = new Map(
    store.yassinParking
      .filter((e) => e.status === 'in')
      .map((e) => [String(e.slot || '').toUpperCase(), enrichYassinParkingEntry(e)])
  );
  const slots = YASSIN_PARKING_SLOTS.map((slot) => ({
    slot,
    free: !used.has(slot),
    entry: used.get(slot) || null
  }));
  return {
    total: YASSIN_PARKING_SLOTS.length,
    used: slots.filter((s) => !s.free).length,
    free: slots.filter((s) => s.free).length,
    slots,
    label: YASSIN_PARKING_LABEL
  };
}

/** Cars Yassin owns / manages for parking board. */
function buildYassinCarsList() {
  const seen = new Set();
  const cars = [];
  const pushCar = (base) => {
    const vin = normVin(base.vin);
    if (!vin || seen.has(vin)) return;
    seen.add(vin);
    const guest = guestInfoFromRaw(vin);
    const parked = findYassinParkingInStock(vin)
      || (store.yassinParking || []).find((e) => normVin(e.vin) === vin && e.status === 'display')
      || null;
    cars.push({
      vin,
      product: base.product || guest.product || '',
      company: String(base.deliveryCompany || base.company || '').trim(),
      assignedTo: base.assignedTo || '',
      agentStatus: base.agentStatus || '',
      status: base.status || '',
      guestName: guest.guestName,
      guestPhone: guest.guestPhone,
      inRaw: guest.inRaw,
      parked: Boolean(parked && parked.status === 'in'),
      isDisplayOnly: Boolean(parked && parked.status === 'display'),
      parkingSlot: parked?.slot || '',
      carType: parked?.carType || base.vehicleStatus || '',
      guestArrivalTime: parked?.guestArrivalTime || ''
    });
  };

  for (const q of store.queue || []) {
    if (String(q.assignedTo || '').trim() === SHOWROOM_AGENT) {
      pushCar(enrichQueueItem(q));
    }
  }
  for (const e of store.yassinParking || []) {
    if (e.status === 'in' || e.status === 'display') {
      pushCar({
        vin: e.vin,
        product: e.product,
        assignedTo: e.stockedInBy || SHOWROOM_AGENT,
        agentStatus: e.carType || '',
        deliveryCompany: '',
        vehicleStatus: e.carType
      });
    }
  }
  cars.sort((a, b) => {
    if (a.parked !== b.parked) return a.parked ? -1 : 1;
    return String(a.vin).localeCompare(String(b.vin));
  });
  return cars;
}

function findWarehouseInStock(vin) {
  ensureWarehouseStock();
  const key = normVin(vin);
  if (!key) return null;
  return store.warehouseStock.find((e) => normVin(e.vin) === key && e.status === 'in') || null;
}

function warehouseOccupancy() {
  ensureWarehouseStock();
  const used = new Set(
    store.warehouseStock.filter((e) => e.status === 'in').map((e) => String(e.slot || '').toUpperCase())
  );
  const zones = {};
  for (const zone of WAREHOUSE_ZONES) {
    const cfg = WAREHOUSE_ZONE_CONFIG[zone] || { total: 40, labelAr: zone };
    const slots = [];
    for (let i = 1; i <= cfg.total; i += 1) {
      const slot = `${zone}-${i}`;
      slots.push({ slot, free: !used.has(slot) });
    }
    zones[zone] = {
      total: cfg.total,
      labelAr: cfg.labelAr,
      used: slots.filter((s) => !s.free).length,
      free: slots.filter((s) => s.free).length,
      nextSlot: (slots.find((s) => s.free) || {}).slot || null,
      slots
    };
  }
  return zones;
}

function nextFreeSlot(zone) {
  const z = String(zone || '').trim().toUpperCase();
  if (!WAREHOUSE_ZONES.includes(z)) return null;
  const occ = warehouseOccupancy();
  return occ[z]?.nextSlot || null;
}

function enrichWarehouseEntry(entry) {
  const vin = normVin(entry.vin);
  const veh = vehicleIndex().get(vin);
  const queueItem = findQueueItem(vin);
  return {
    ...entry,
    vin,
    product: entry.product || veh?.product || veh?.model || queueItem?.product || '',
    plate: entry.plate || veh?.plate || queueItem?.plate || '',
    inCoordinatorQueue: Boolean(queueItem),
    coordinatorAssignee: queueItem?.assignedTo || '',
    plannedDeliveryMode: queueItem
      ? normalizePlannedDeliveryMode(queueItem.plannedDeliveryMode || queueItem.deliveryType || '')
      : ''
  };
}

function vehicleStatusPaperLabel(status) {
  const s = normalizeVehicleStatus(status);
  if (s === 'display') return 'عرض';
  if (s === 'delivery') return 'تسليم';
  return '';
}

/** Month key YYYY-MM from ISO timestamp (Asia/Riyadh). */
function isoToMonthKey(iso) {
  if (!iso) return '';
  const s = String(iso).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 7);
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit'
  }).format(dt);
}

/**
 * Coordinator hides تم الترحيل from previous months once the calendar
 * rolls (from the 1st of the new month onward). Current-month deliveries stay.
 * Display / showroom cars are never month-archived this way.
 */
function queueItemDeliveredMonth(item) {
  if (!item) return '';
  const direct = isoToMonthKey(item.deliveredAt || item.assignedAt || item.addedAt);
  if (direct) return direct;
  // Fall back to newest delivery-note draft for this VIN
  const vin = normVin(item.vin);
  if (!vin) return '';
  let best = '';
  for (const d of store.drafts || []) {
    const vins = collectDraftVins(d.payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
    if (!vins.includes(vin)) continue;
    if (normalizeVehicleStatus(d.vehicleStatus || d.payload?.vehicleStatus) === 'display') continue;
    if (d.showroomDisplay || isShowroomDraftPayload(d.payload)) continue;
    const mk = draftMonthKey(d) || isoToMonthKey(d.printedAt || d.deliveryNoteDate);
    if (mk && mk > best) best = mk;
  }
  return best;
}

function isPriorMonthDelivered(item) {
  if (!item || item.agentStatus !== 'delivered') return false;
  if (normalizeVehicleStatus(item.vehicleStatus) === 'display') return false;
  if (item.showroomDisplay || item.deliveryMode === 'showroom') return false;
  const current = todayIsoRiyadh().slice(0, 7);
  const deliveredMonth = queueItemDeliveredMonth(item);
  // Undated delivered cars: treat as prior once we are past day 1 of a month
  // only if they have no current-month signal — keep visible in current month if unknown
  if (!deliveredMonth) return false;
  return deliveredMonth < current;
}

const NOTES_ARCHIVE_DIR = path.join(ROOT, 'delivery-notes-archive');

function ensureNotesArchiveDir() {
  if (!fs.existsSync(NOTES_ARCHIVE_DIR)) {
    fs.mkdirSync(NOTES_ARCHIVE_DIR, { recursive: true });
  }
}

/** Persist delivery note as DOCX archive (printable document kept forever). */
function archiveDeliveryNoteFile(draft) {
  if (!draft || typeof draft !== 'object') return null;
  try {
    ensureNotesArchiveDir();
    const num = String(draft.deliveryNoteNumber || draft.id || `draft_${Date.now()}`).replace(/[^\w.-]+/g, '_');
    const payload = { ...(draft.payload || {}) };
    if (draft.deliveryNoteNumber) payload.deliveryNoteNumber = draft.deliveryNoteNumber;
    if (draft.vehicleStatus) {
      payload.vehicleStatus = draft.vehicleStatus;
      payload.attachments = [
        String(payload.attachments || '').trim(),
        `الحالة / Status: ${vehicleStatusPaperLabel(draft.vehicleStatus)}`
      ].filter(Boolean).join('\n');
    }
    const buf = generateDocx(payload);
    const filename = `${num}.docx`;
    const abs = path.join(NOTES_ARCHIVE_DIR, filename);
    fs.writeFileSync(abs, buf);
    draft.archiveFile = filename;
    draft.archivePath = `delivery-notes-archive/${filename}`;
    draft.archiveSavedAt = new Date().toISOString();
    draft.pdfSaved = true; // archived printable document (DOCX) for admin
    return draft.archivePath;
  } catch (err) {
    console.error('[archive-note]', err.message);
    return null;
  }
}

const SHOWROOM_SPECIAL_NAME = 'سيارات عرض الصالة';
const SHOWROOM_AGENT = 'ياسين';

function isShowroomDraftPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.showroom_display === true || payload.showroom_group === true) return true;
  if (payload.deliveryMode === 'showroom') return true;
  if (normalizeVehicleStatus(payload.vehicleStatus) === 'display') return true;
  return false;
}

function isWarehouseDraftPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (isShowroomDraftPayload(payload)) return false;
  if (payload.deliveryMode === 'warehouse' || payload.warehouse_group === true) return true;
  const branch = String(payload.branch_to || '').trim();
  if (branch === 'المستودع' || branch === 'في المستودع') return true;
  const company = String(payload.company_rep || '').trim();
  if (company.includes('مستودع') && company !== SHOWROOM_SPECIAL_NAME) return true;
  // Do not treat leftover owner/print fields alone as warehouse — memo forms share those inputs.
  return false;
}

function isWarehouseExportRow(row) {
  const deliveryType = String(pickCol(row, [
    'delivery type', 'delivery mode', 'نوع التسليم', 'section', 'القسم'
  ]) || '').trim().toLowerCase();
  if (deliveryType === 'showroom' || deliveryType.includes('عرض')) return false;
  if (deliveryType === 'warehouse' || deliveryType.includes('مستودع') || deliveryType.includes('warehouse')) {
    return true;
  }
  const companyName = String(pickCol(row, ['company name', 'company', 'اسم الشركة', 'الشركة']) || '').trim();
  if (companyName === 'سيارات عرض الصالة') return false;
  if (companyName === 'مستودع الهاتفية' || (companyName.includes('مستودع') && !companyName.includes('عرض'))) return true;
  const branchTo = String(pickCol(row, ['branch to', 'branch', 'الفرع', 'إلى فرع']) || '').trim();
  if (branchTo === 'المستودع' || branchTo === 'في المستودع') return true;
  const classification = String(pickCol(row, ['classification', 'status label']) || '');
  if (classification.includes('المستودع')) return true;
  return false;
}

/** Collect unique VINs from draft payload cars / vins arrays (+ optional extras). */
function collectDraftVins(draftPayload, extra = []) {
  const fromCars = Array.isArray(draftPayload?.cars)
    ? draftPayload.cars.map((c) => c?.chassis || c?.vin || '')
    : [];
  const fromPayloadVins = Array.isArray(draftPayload?.vins) ? draftPayload.vins : [];
  const fromExtra = Array.isArray(extra) ? extra : [extra];
  return [...new Set(
    [...fromExtra, ...fromPayloadVins, ...fromCars]
      .map((v) => normVin(v))
      .filter(Boolean)
  )];
}

/**
 * Mark VINs as delivered on the coordinator queue (creates queue rows if missing).
 * Shared by agent complete-print and admin draft edit.
 * display status → stays pickable by agents for a later delivery note.
 */
function markVinsDelivered(vins, {
  assignedTo = 'admin',
  warehouseDelivery = false,
  showroomDisplay = false,
  vehicleStatus = '',
  forceAssign = true,
  carMetaByVin = null
} = {}) {
  const byVehicle = vehicleIndex();
  const deliveredItems = [];
  const blocked = [];
  const status = normalizeVehicleStatus(vehicleStatus)
    || (showroomDisplay ? 'display' : 'delivery');
  const isDisplay = status === 'display' || showroomDisplay;
  const nowIso = new Date().toISOString();

  for (const vin of vins) {
    const meta = (carMetaByVin && carMetaByVin.get(vin)) || {};
    let item = findQueueItem(vin);
    if (!item) {
      const veh = byVehicle.get(vin);
      item = enrichFromVehicle({
        vin,
        // Display cars stay available so agents can pick them for a new delivery note
        status: isDisplay ? 'available' : 'claimed',
        agentStatus: isDisplay ? 'display' : 'delivered',
        deliveryMode: isDisplay ? 'showroom' : (warehouseDelivery ? 'warehouse' : ''),
        showroomDisplay: Boolean(isDisplay),
        vehicleStatus: status,
        assignedTo: isDisplay ? '' : (assignedTo || 'admin'),
        assignedAt: nowIso,
        deliveredAt: isDisplay ? '' : nowIso,
        addedAt: nowIso,
        product: meta.product || '',
        model: meta.model || meta.product || '',
        plate: meta.plate || '',
        entryAgent: assignedTo || ''
      }, veh || {});
      store.queue.push(item);
    } else {
      if (
        !forceAssign
        && item.assignedTo
        && assignedTo
        && item.assignedTo !== assignedTo
        && item.agentStatus !== 'delivered'
        && item.agentStatus !== 'display'
      ) {
        blocked.push({ vin, assignedTo: item.assignedTo });
        continue;
      }
      if (isDisplay) {
        item.status = 'available';
        item.agentStatus = 'display';
        item.deliveryMode = 'showroom';
        item.showroomDisplay = true;
        item.vehicleStatus = 'display';
        item.assignedTo = '';
        item.deliveredAt = '';
      } else {
        item.status = 'claimed';
        item.agentStatus = 'delivered';
        item.deliveryMode = warehouseDelivery ? 'warehouse' : '';
        item.showroomDisplay = false;
        item.vehicleStatus = 'delivery';
        if (assignedTo) item.assignedTo = assignedTo;
        item.deliveredAt = nowIso;
      }
      item.assignedAt = nowIso;
      if (meta.product && !item.product) item.product = meta.product;
      if (meta.model && !item.model) item.model = meta.model;
      if (meta.plate && !item.plate) item.plate = meta.plate;
      if (assignedTo) item.entryAgent = assignedTo;
    }
    deliveredItems.push(enrichQueueItem(item));
  }

  return { deliveredItems, blocked };
}

function normalizePlannedDeliveryMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'warehouse' || v === 'مستودع' || v === 'wh') return 'warehouse';
  if (v === 'memo' || v === 'delivery' || v === 'ترحيل' || v === 'transfer') return 'memo';
  return '';
}

/** True when queue item has no real delivery company (needs coordinator assign). */
function isUnassignedDeliveryCompany(item) {
  const c = String(item?.deliveryCompany || item?.company || '').trim();
  if (!c) return true;
  const key = c.toLowerCase().replace(/\s+/g, ' ');
  return key === 'بدون شركة'
    || key === 'بدون الشركه'
    || key === 'unassigned'
    || key === 'no company'
    || key === 'none'
    || key === '-';
}

function enrichQueueItem(item) {
  const vin = normVin(item.vin);
  const veh = vehicleIndex().get(vin);
  const deliveredMonth = queueItemDeliveredMonth(item);
  const archivedFromCoordinator = isPriorMonthDelivered(item);
  const wh = findWarehouseInStock(vin);
  const enriched = {
    ...item,
    vin,
    product: item.product || veh?.product || veh?.model || '',
    model: item.model || veh?.model || veh?.product || '',
    gt: item.gt || veh?.gt || '',
    location: item.location || veh?.location || '',
    plate: item.plate || veh?.plate || '',
    imageUrl: item.imageUrl || veh?.imageUrl || '',
    customerName: item.customerName || veh?.customerName || '',
    phone: item.phone || veh?.phone || '',
    guestName: item.guestName || veh?.guestName || veh?.customerName || '',
    guestPhone: item.guestPhone || veh?.guestPhone || veh?.phone || '',
    deliveryCompany: item.deliveryCompany || item.company || '',
    company: item.deliveryCompany || item.company || '',
    companyChangedFrom: item.companyChangedFrom || '',
    companyChangedTo: item.companyChangedTo || '',
    companyChangedAt: item.companyChangedAt || '',
    plannedBranch: item.plannedBranch || '',
    deliveryCity: item.deliveryCity || '',
    plannedDeliveryMode: normalizePlannedDeliveryMode(item.plannedDeliveryMode || item.deliveryType || '')
      || (item.deliveryMode === 'warehouse' && item.agentStatus !== 'delivered' ? 'warehouse' : '')
      || '',
    vehicleStatus: normalizeVehicleStatus(item.vehicleStatus) || item.vehicleStatus || '',
    deliveredMonth,
    archivedFromCoordinator,
    warehouseInStock: Boolean(wh),
    warehouseSlot: wh?.slot || '',
    warehouseZone: wh?.zone || '',
    warehouseStockedInAt: wh?.stockedInAt || '',
    statusLabel: statusLabelFor(item)
  };
  return enriched;
}

function computeStats() {
  const stats = {
    total: store.queue.length,
    available: 0,
    in_stock: 0,
    ready_for_delivery: 0,
    out_of_delivery: 0,
    delivered: 0,
    drafts: store.drafts.length
  };
  for (const item of store.queue) {
    if (item.status === 'available') {
      stats.available += 1;
      continue;
    }
    const st = item.agentStatus || '';
    if (st === 'in_stock') stats.in_stock += 1;
    else if (st === 'ready_for_delivery') stats.ready_for_delivery += 1;
    else if (st === 'out_of_delivery') stats.out_of_delivery += 1;
    else if (st === 'delivered') stats.delivered += 1;
  }
  return stats;
}

function buildDashboard() {
  const productCounts = new Map();
  for (const v of store.vehicles) {
    const p = String(v.product || v.model || '').trim() || '—';
    productCounts.set(p, (productCounts.get(p) || 0) + 1);
  }
  const topProducts = [...productCounts.entries()]
    .map(([product, count]) => ({ product, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 40);

  return {
    totalVehicles: store.vehicles.length,
    uniqueProducts: productCounts.size,
    uploadedAt: store.meta.uploadedAt,
    uploadedBy: store.meta.uploadedBy || '',
    uploadedByName: store.meta.uploadedByName || '',
    filename: store.meta.filename,
    sheetName: store.meta.sheetName,
    topProducts
  };
}

function authenticateAgent(username, password) {
  let user = String(username || '').trim();
  const lower = user.toLowerCase();
  if (lower === 'warehouse' || lower === 'wh') user = 'warehouse';
  if (user === 'مستودع' || lower === 'mustawda') user = 'مستودع';
  if (lower === 'showroom admin' || lower === 'showroomadmin' || lower === 'showroom cars' || user === 'سيارات العرض') {
    user = SHOWROOM_ADMIN_AGENT;
  }
  if (!AGENTS.has(user)) return { ok: false, error: 'اسم المستخدم غير معروف' };
  const pass = String(password || '').trim();
  if (pass !== String(AGENT_PASSWORD).trim()) {
    return { ok: false, error: 'كلمة المرور غير صحيحة' };
  }
  const role = USER_ROLES[user] || 'agent';
  return { ok: true, username: user, role };
}

function findQueueItem(vin) {
  const key = normVin(vin);
  return store.queue.find((q) => normVin(q.vin) === key) || null;
}

function normalizeHeader(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickCol(row, aliases) {
  const keys = Object.keys(row || {});
  const entries = keys.map((k) => ({ orig: k, norm: normalizeHeader(k) }));

  // 1) Exact normalized header match
  for (const alias of aliases) {
    const a = normalizeHeader(alias);
    if (!a) continue;
    const hit = entries.find((e) => e.norm === a);
    if (hit && row[hit.orig] != null && String(row[hit.orig]).trim() !== '') {
      return String(row[hit.orig]).trim();
    }
  }

  // 2) Starts-with / contains (token-aware) — supports "VIN No.", "GT Location", etc.
  // Never let 1–2 letter aliases (sa, so) prefix-match "sales order" / "sales type".
  for (const alias of aliases) {
    const a = normalizeHeader(alias);
    if (!a) continue;
    const hit = entries.find((e) => {
      if (!e.norm || e.norm === a) return false;
      if (e.norm.startsWith(`${a} `) || e.norm.endsWith(` ${a}`) || e.norm.includes(` ${a} `)) return true;
      if (a.length <= 2) return false;
      if (a.length === 3) return e.norm.startsWith(`${a} `);
      return e.norm.includes(a);
    });
    if (hit && row[hit.orig] != null && String(row[hit.orig]).trim() !== '') {
      return String(row[hit.orig]).trim();
    }
  }
  return '';
}

function enrichFromVehicle(item, veh) {
  if (!veh) {
    return {
      ...item,
      product: '',
      model: '',
      gt: '',
      location: '',
      plate: item.plate || '',
      imageUrl: item.imageUrl || '',
      customerName: item.customerName || '',
      phone: item.phone || ''
    };
  }
  return {
    ...item,
    product: veh.product || '',
    model: veh.model || veh.product || '',
    gt: veh.gt || '',
    location: veh.location || '',
    plate: veh.plate || item.plate || '',
    imageUrl: veh.imageUrl || item.imageUrl || '',
    customerName: veh.customerName || item.customerName || '',
    phone: veh.phone || item.phone || ''
  };
}

function queuePriority(item) {
  if (item.agentStatus === 'delivered') return 5;
  if (item.agentStatus === 'out_of_delivery') return 4;
  if (item.agentStatus === 'ready_for_delivery') return 3;
  if (item.agentStatus === 'in_stock') return 2;
  if (item.status === 'claimed') return 1;
  return 0;
}

/** Keep one row per VIN (prefer active assignment over available). */
function dedupeQueue(queue) {
  const best = new Map();
  for (const raw of queue || []) {
    const vin = normVin(raw.vin);
    if (!vin) continue;
    const item = { ...raw, vin };
    const prev = best.get(vin);
    if (!prev || queuePriority(item) > queuePriority(prev)) {
      best.set(vin, item);
    }
  }
  return Array.from(best.values());
}

function refreshQueueFromVehicles() {
  const byVin = vehicleIndex();
  let matched = 0;
  let missing = 0;
  store.queue = dedupeQueue(store.queue).map((item) => {
    const veh = byVin.get(normVin(item.vin));
    if (veh) matched += 1;
    else missing += 1;
    return enrichFromVehicle(item, veh);
  });
  return { matched, missing, total: store.queue.length };
}

function parseDataUrl(fileData) {
  const raw = String(fileData || '');
  const m = raw.match(/^data:[^;]+;base64,(.+)$/i);
  const b64 = m ? m[1] : raw;
  return Buffer.from(b64, 'base64');
}

function sheetRows(wb, name) {
  const sheet = wb.Sheets[name];
  if (!sheet) return [];
  return XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
}

function findSheetName(wb, aliases) {
  const names = wb.SheetNames || [];
  for (const alias of aliases) {
    const a = normalizeHeader(alias);
    const hit = names.find((n) => normalizeHeader(n) === a || normalizeHeader(n).includes(a));
    if (hit) return hit;
  }
  return '';
}

function normalizeExcelDate(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  const s = String(value || '').trim();
  if (!s || s === '#' || /^n\/?a$/i.test(s)) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const mdy = s.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (mdy) {
    let y = Number(mdy[3]);
    if (y < 100) y += 2000;
    const month = String(Number(mdy[1])).padStart(2, '0');
    const day = String(Number(mdy[2])).padStart(2, '0');
    if (Number(month) > 12 && Number(day) <= 12) {
      // D/M/YYYY fallback
      return `${y}-${String(Number(mdy[2])).padStart(2, '0')}-${String(Number(mdy[1])).padStart(2, '0')}`;
    }
    return `${y}-${month}-${day}`;
  }
  const dt = new Date(s);
  if (!Number.isNaN(dt.getTime())) return dt.toISOString().slice(0, 10);
  return '';
}

function pickExactishCol(row, aliases) {
  // Prefer exact / starts-with matches; avoid grabbing "* Date" columns for short keys like plate
  const keys = Object.keys(row || {});
  const entries = keys.map((k) => ({ orig: k, norm: normalizeHeader(k) }));
  for (const alias of aliases) {
    const a = normalizeHeader(alias);
    if (!a) continue;
    const hit = entries.find((e) => e.norm === a);
    if (hit && row[hit.orig] != null && String(row[hit.orig]).trim() !== '') {
      return String(row[hit.orig]).trim();
    }
  }
  for (const alias of aliases) {
    const a = normalizeHeader(alias);
    if (!a || a.length < 4) continue;
    const hit = entries.find((e) => {
      if (!e.norm || e.norm === a) return false;
      if (/\bdate\b|تاريخ/.test(e.norm) && !/\bdate\b|تاريخ/.test(a)) return false;
      return e.norm.startsWith(`${a} `) || e.norm.endsWith(` ${a}`) || e.norm.includes(` ${a} `);
    });
    if (hit && row[hit.orig] != null && String(row[hit.orig]).trim() !== '') {
      return String(row[hit.orig]).trim();
    }
  }
  return '';
}

const VIN_ALIASES = [
    'vin no', 'vin no.', 'vin number', 'vin#', 'vin',
    'chassis', 'chassis / vin', 'chassis/vin', 'chassis no', 'chassis no.',
    'chassis number', 'شاسيه', 'رقم الشاسيه', 'frame', 'frame no'
  ];

function rowToVehicle(row) {
  const vin = normVin(pickCol(row, VIN_ALIASES));
  if (!vin || vin.length < 5) return null;
  if (!/[A-HJ-NPR-Z0-9]/i.test(vin)) return null;

  const product = pickCol(row, ['product', 'product name', 'وصف', 'المنتج', 'الطراز']);
  // Exact "Model" only — never "Model Year"
  const modelExact = (() => {
    const keys = Object.keys(row || {});
    for (const k of keys) {
      if (normalizeHeader(k) === 'model' && row[k] != null && String(row[k]).trim() !== '') {
        return String(row[k]).trim();
      }
    }
    return '';
  })();
  const model = modelExact || product;
      const gt = pickCol(row, ['gt location', 'gt status', 'gt code', 'gtcode', 'gt_code', 'gt']);
      const location = pickCol(row, [
        'vehicle location', 'veh location', 'veh loc', 'stock location', 'storage location',
        'location', 'warehouse', 'yard', 'الموقع', 'المستودع', 'موقع المركبة'
      ]);
  const plate = pickExactishCol(row, ['plate', 'plate no', 'plate number', 'veh plate', 'لوحة', 'رقم اللوحة']);
      const customerName = pickCol(row, ['customer name', 'customer', 'اسم العميل', 'العميل']);
  const phone = pickCol(row, [
    'contact no', 'contact no.', 'contact number', 'contact',
    'phone', 'phone no', 'phone number', 'mobile', 'mobile no', 'mobile number',
    'tel', 'telephone', 'هاتف', 'جوال', 'رقم الجوال', 'رقم الهاتف'
  ]);
      const imageUrl = pickCol(row, ['image', 'image url', 'imageurl', 'photo', 'صورة']);
      const suffix = pickCol(row, ['suffix', 'ext', 'color', 'model year']);
  const proformaDate = normalizeExcelDate(pickCol(row, [
    'proforma date', 'proforma', 'pro forma date', 'تاريخ البروفورما', 'تاريخ العرض'
  ]));
  const invoiceDate = normalizeExcelDate(pickCol(row, [
    'invoice date', 'inv date', 'billing date', 'تاريخ الفاتورة', 'تاريخ الفاتوره'
  ]));
  const deliveryNoteDate = normalizeExcelDate(pickCol(row, [
    'delivery note date', 'delivery date', 'dn date', 'muthakara date',
    'transfer date', 'تاريخ المذكرة', 'تاريخ مذكرة الترحيل', 'تاريخ الترحيل'
  ]));
  const salesOrder = pickCol(row, [
    'sales order no', 'sales order', 'sales order number', 'order number', 'order no', 'so',
    'رقم الطلب', 'sales order no رقم الطلب',
  ]);
  const salesTypeRaw = pickCol(row, ['sales type', 'نوع البيع', 'طريقة البيع']);
  const salesType = looksLikeDateValue(salesTypeRaw) ? '' : salesTypeRaw;
  const invoiceOwner = pickCol(row, ['invoice owner', 'مالك الفاتورة']);
  const salesAdvisor = pickCol(row, [
    's/a', 's a', 'sa', 'sales advisor', 'salesman name', 'salesman',
    'sales employee', 'advisor', 'consultant', 'مستشار المبيعات',
  ]);
  const pic = pickCol(row, ['pic', 'p.i.c', 'assigned', 'assigned to', 'assignee', 'employee', 'المسؤول', 'مسؤول']);
  const status = pickCol(row, ['status', 'الحالة', 'الحالة status']);
  const traffic = pickCol(row, ['traffic', 'المرور', 'ملف المرور']);
  const trafficFees = pickCol(row, ['traffic fees', 'رسوم المرور', 'السداد traffic fees', 'السداد']);
  const insurance = pickCol(row, ['insurance', 'التأمين', 'التأمين insurance']);
  const registrationDate = normalizeExcelDate(pickCol(row, [
    'registration date', 'تاريخ الاستمارة',
    'تاريخ اصدار الاستماره registration date', 'تاريخ اصدار الاستماره',
  ]));
  const date = normalizeExcelDate(pickCol(row, ['date', 'تاريخ', 'تاريخ ']));
  const year = pickCol(row, ['year', 'model year', 'السنة']);

  return {
    vin,
    product: product || model,
    model: model || product,
    gt,
    location,
    plate: plate === '#' ? '' : plate,
    customerName,
    phone: phone === '#' ? '' : phone,
    imageUrl,
    suffix,
    proformaDate,
    invoiceDate,
    deliveryNoteDate,
    salesOrder,
    salesType,
    invoiceOwner,
    salesAdvisor,
    pic,
    status,
    traffic,
    trafficFees,
    insurance,
    registrationDate,
    date,
    year,
  };
}

/** Admin export workbook (Vehicle Inventory / Print Drafts / Coordinator Queue). */
function isDeliveryExportWorkbook(wb, filename) {
  const names = (wb.SheetNames || []).map((n) => normalizeHeader(n));
  const fileHint = normalizeHeader(filename || '');
  if (/delivery[\s_-]*export|admin[\s_-]*export|تصدير|archive|أرشيف/i.test(fileHint)) return true;
  return names.some((n) =>
    n.includes('vehicle inventory')
    || n.includes('print draft')
    || n.includes('coordinator queue')
    || (n.includes('سجل') && n.includes('مركبات'))
    || n.includes('مسودات')
    || (n.includes('قائمة') && (n.includes('شاس') || n.includes('coordinator')))
  );
}

function finishRestoreExport(buffer, filename, res) {
  const parsed = parseSalesWorkbook(buffer, filename || 'delivery_export.xlsx');
  const fileLooksExport = /delivery[\s_-]*export|admin[\s_-]*export|تصدير|archive|أرشيف/i.test(String(filename || ''));
  const hasDrafts = Array.isArray(parsed.drafts) && parsed.drafts.length > 0;
  const hasQueue = Array.isArray(parsed.queue) && parsed.queue.length > 0;
  const fullArchive = Boolean(parsed.isExport || fileLooksExport || hasDrafts || hasQueue);

  if (!parsed.vehicles.length && !hasDrafts) {
    return res.status(400).json({
      error: 'الملف لا يحتوي على مركبات أو مسودات. استخدم delivery_export_….xlsx من تصدير اللوحة، أو ارفع Sales Raw من زر «رفع Sales Raw».'
    });
  }

  if (!fullArchive && !fileLooksExport) {
    const refresh = applyParsedInventory(parsed, { replaceDrafts: false, replaceQueue: false });
    const teamSync = syncHubVehiclesToDeliveryTeam(parsed.vehicles || []);
    lastHubRawLiveSyncAt = 0;
    persistAndBroadcast();
    return res.json({
      ok: true,
      mode: 'inventory_only',
      imported: parsed.vehicles.length,
      draftsImported: (parsed.drafts || []).length,
      queueImported: (parsed.queue || []).length,
      sheetName: parsed.sheetName,
      filename: parsed.filename,
      queueRefreshed: refresh.total,
      deliveryTeamSync: teamSync,
      note: 'تم استيراد المركبات فقط — لاستيراد المسودات والقائمة استخدم ملف delivery_export'
    });
  }

  const refresh = applyParsedInventory(parsed, { replaceDrafts: true, replaceQueue: true });
  const teamSync = syncHubVehiclesToDeliveryTeam(parsed.vehicles || []);
  lastHubRawLiveSyncAt = 0;
  persistAndBroadcast();
  return res.json({
    ok: true,
    mode: 'full',
    imported: parsed.vehicles.length,
    draftsImported: (parsed.drafts || []).length,
    queueImported: (parsed.queue || []).length,
    companiesFromDrafts: refresh.draftsApplied?.assigned || 0,
    draftsByCompany: refresh.draftsApplied?.byCompany || computeDraftsByCompany(),
    teamCarriersFromDrafts: refresh.teamDraftCarriers || null,
    sheetName: parsed.sheetName,
    filename: parsed.filename,
    queueRefreshed: refresh.total,
    deliveryTeamSync: teamSync,
  });
}

function parseVehiclesFromRows(rows) {
  const found = [];
  const seen = new Set();
  for (const row of rows || []) {
    const veh = rowToVehicle(row);
    if (!veh) continue;
    if (seen.has(veh.vin)) continue;
    seen.add(veh.vin);
    found.push(veh);
  }
  return found;
}

/** Sales Raw column P (0-based index 15) = Proforma Date when header name is missing. */
function extractVinFromArrayLine(headerRow, line) {
  const headers = Array.isArray(headerRow) ? headerRow : [];
  const cells = Array.isArray(line) ? line : [];
  // Sales Raw: column C (index 2) is VIN
  const fromC = normVin(String(cells[2] || ''));
  if (fromC && fromC.length >= 5 && /[A-HJ-NPR-Z0-9]/i.test(fromC)) return fromC;
  for (let i = 0; i < headers.length; i++) {
    const h = normalizeHeader(String(headers[i] || ''));
    if (!h) continue;
    const isVinCol = VIN_ALIASES.some((a) => {
      const alias = normalizeHeader(a);
      return alias && (h === alias || h.includes(alias) || alias.includes(h));
    });
    if (isVinCol) {
      const v = normVin(String(cells[i] || ''));
      if (v) return v;
    }
  }
  for (const cell of cells) {
    const v = normVin(String(cell || ''));
    if (v && v.length >= 11) return v;
  }
  return '';
}

function backfillProformaColumnP(wb, sheetName, vehicles) {
  const sheet = wb && wb.Sheets ? wb.Sheets[sheetName] : null;
  if (!sheet || !Array.isArray(vehicles) || !vehicles.length) return;
  const rowsArr = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  if (!rowsArr.length) return;
  const headerRow = rowsArr[0] || [];
  const byVin = new Map(vehicles.map((v) => [normVin(v.vin), v]));
  const COL_P = 15;
  for (let i = 1; i < rowsArr.length; i++) {
    const line = rowsArr[i];
    const vin = extractVinFromArrayLine(headerRow, line);
    if (!vin) continue;
    const veh = byVin.get(vin);
    if (!veh || veh.proformaDate) continue;
    const raw = line[COL_P];
    if (raw != null && String(raw).trim() !== '') {
      veh.proformaDate = normalizeExcelDate(raw);
    }
  }
}

/** True when sheet is classic Sales Raw / Rowdata (Col A = S/A), not Vehicle Inventory. */
function sheetLooksLikeSalesRaw(headerRow, sheetName) {
  const name = String(sheetName || '');
  if (/vehicle\s*inventory|print\s*draft|coordinator\s*queue|مسودات|سجل\s*المركبات/i.test(name)) {
    return false;
  }
  if (/sales\s*raw|row\s*data|rowdata|^raw$/i.test(name)) return true;
  const headers = Array.isArray(headerRow) ? headerRow : [];
  const h0 = normalizeHeader(headers[0] || '');
  // Vehicle Inventory export starts with Chassis / VIN in Col A — never stamp A as S/A
  if (
    h0 === 'vin'
    || h0 === 'chassis'
    || (h0.includes('chassis') && h0.includes('vin'))
    || h0.includes('شاس')
  ) {
    return false;
  }
  if (/salesman|advisor|s a|^sa$|consultant|employee|مستشار/.test(h0)) return true;
  const h2 = normalizeHeader(headers[2] || '');
  if (h2.includes('vin') || h2.includes('chassis') || h2.includes('شاس')) return true;
  return /raw/i.test(name);
}

function looksLikeDateValue(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return false;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return true;
  if (/^\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}$/.test(s)) return true;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return true;
  if (typeof value === 'number' && Number.isFinite(value) && value > 20000 && value < 80000) return true;
  return false;
}

/**
 * Sales Raw fixed Excel letters (0-based):
 *   A → S/A · B → Product · C → VIN · K → Sales Type · N → Owner
 * Also stamps D/F/G when present. Never runs on Vehicle Inventory.
 * @param {{ force?: boolean }} [opts] force=true when upload is explicitly Sales Raw
 */
function backfillSalesRawFixedColumns(wb, sheetName, vehicles, opts = {}) {
  const sheet = wb && wb.Sheets ? wb.Sheets[sheetName] : null;
  if (!sheet || !Array.isArray(vehicles) || !vehicles.length) return { updated: 0 };
  const rowsArr = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  if (!rowsArr.length) return { updated: 0 };
  const headerRow = rowsArr[0] || [];
  if (!opts.force && !sheetLooksLikeSalesRaw(headerRow, sheetName)) return { updated: 0 };

  const byVin = new Map(vehicles.map((v) => [normVin(v.vin), v]));
  // A=0 S/A · B=1 Product · C=2 VIN · K=10 Sales Type · N=13 Owner
  const COL = {
    A_SA: 0,
    B_PRODUCT: 1,
    C_VIN: 2,
    D_ORDER: 3,
    F_GT: 5,
    G_VEH: 6,
    K_SALES_TYPE: 10,
    N_OWNER: 13,
  };
  let updated = 0;
  for (let i = 1; i < rowsArr.length; i++) {
    const line = rowsArr[i];
    let vin = normVin(line[COL.C_VIN]);
    if (!vin || vin.length < 5) vin = extractVinFromArrayLine(headerRow, line);
    if (!vin) continue;
    const veh = byVin.get(vin);
    if (!veh) continue;
    const cell = (idx) => {
      const v = line[idx];
      const s = v != null ? String(v).trim() : '';
      return s === '#' ? '' : s;
    };

    const sa = cell(COL.A_SA);
    const product = cell(COL.B_PRODUCT);
    const order = cell(COL.D_ORDER);
    const gt = cell(COL.F_GT);
    const vehLoc = cell(COL.G_VEH);
    let salesType = cell(COL.K_SALES_TYPE);
    const owner = cell(COL.N_OWNER);
    // K must be Sales Type text — never a date
    if (looksLikeDateValue(salesType)) salesType = '';

    let dirty = false;
    // A → S/A (skip if Col A accidentally holds this row's VIN)
    if (sa && normVin(sa) !== vin && veh.salesAdvisor !== sa) {
      veh.salesAdvisor = sa;
      dirty = true;
    }
    // B → Product
    if (product && (veh.product !== product || veh.model !== product)) {
      veh.product = product;
      if (!veh.model) veh.model = product;
      dirty = true;
    }
    // K → Sales Type (always overwrite header/date leftovers)
    if (veh.salesType !== salesType) {
      veh.salesType = salesType;
      dirty = true;
    }
    // N → Owner
    if (veh.invoiceOwner !== owner) {
      veh.invoiceOwner = owner;
      dirty = true;
    }
    if (order && normVin(order) !== vin && veh.salesOrder !== order) {
      veh.salesOrder = order;
      dirty = true;
    }
    if (veh.gt !== gt) { veh.gt = gt; dirty = true; }
    if (veh.location !== vehLoc) { veh.location = vehLoc; dirty = true; }
    if (dirty) updated += 1;
  }
  return { updated };
}

/**
 * Sales Raw: column O (index 14) = guest / customer name,
 * column Y (index 24) = phone — used by Yassin parking board.
 */
function backfillGuestColumnsOY(wb, sheetName, vehicles) {
  const sheet = wb && wb.Sheets ? wb.Sheets[sheetName] : null;
  if (!sheet || !Array.isArray(vehicles) || !vehicles.length) return;
  const rowsArr = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  if (!rowsArr.length) return;
  const headerRow = rowsArr[0] || [];
  const byVin = new Map(vehicles.map((v) => [normVin(v.vin), v]));
  const COL_O = 14; // guest name
  const COL_Y = 24; // phone
  for (let i = 1; i < rowsArr.length; i++) {
    const line = rowsArr[i];
    const vin = extractVinFromArrayLine(headerRow, line);
    if (!vin) continue;
    const veh = byVin.get(vin);
    if (!veh) continue;
    const guestRaw = line[COL_O];
    const phoneRaw = line[COL_Y];
    const guest = guestRaw != null ? String(guestRaw).trim() : '';
    const phone = phoneRaw != null ? String(phoneRaw).trim() : '';
    if (guest && guest !== '#') {
      veh.guestName = guest;
      if (!veh.customerName) veh.customerName = guest;
    }
    if (phone && phone !== '#') {
      veh.guestPhone = phone;
      if (!veh.phone) veh.phone = phone;
    }
  }
}

function isShowroomExportRow(row) {
  const deliveryType = String(pickCol(row, [
    'delivery type', 'delivery mode', 'نوع التسليم', 'section', 'القسم', 'flag'
  ]) || '').trim().toLowerCase();
  if (deliveryType === 'showroom' || deliveryType.includes('عرض')) return true;
  const companyName = String(pickCol(row, ['company name', 'company', 'اسم الشركة', 'الشركة']) || '').trim();
  if (companyName === 'سيارات عرض الصالة') return true;
  return false;
}

function buildDraftPayloadFromExportRow(row, veh) {
  const today = new Date().toISOString().slice(0, 10);
  // Export maps: Company Name ← payload.company_rep, Company Rep ← payload.customer_name
  // Warehouse exports use Company Name = مستودع الهاتفية, Branch To = في المستودع
  // Showroom exports use Company Name = سيارات عرض الصالة
  const companyName = pickCol(row, ['company name', 'company', 'اسم الشركة', 'الشركة']);
  const companyRep = pickCol(row, ['company rep', 'rep', 'مندوب الشركة', 'المندوب']);
  const branchTo = pickCol(row, ['branch to', 'branch', 'الفرع', 'إلى فرع']);
  const plate = pickCol(row, ['plate', 'plate no', 'لوحة']) || (veh && veh.plate) || '';
  const product = pickCol(row, ['product', 'model']) || (veh && (veh.product || veh.model)) || '';
  const vin = normVin(pickCol(row, VIN_ALIASES) || (veh && veh.vin));
  const printedAt = pickCol(row, ['printed at', 'printed', 'تاريخ الطباعة']);
  const docDate = printedAt && /^\d{4}-\d{2}-\d{2}/.test(printedAt)
    ? printedAt.slice(0, 10)
    : today;
  const isSh = isShowroomExportRow(row);
  const isWh = !isSh && isWarehouseExportRow(row);

  const cars = Array.from({ length: 10 }, () => emptyCarSlot());
  cars[0] = {
    model: product,
    chassis: vin,
    plate: plate === '#' ? '' : plate,
    remarks: pickCol(row, ['remarks', 'notes', 'ملاحظات']) || ''
  };

  const payload = {
    doc_date: docDate,
    invoice_number: '',
    dep_hour: '',
    dep_minute: '',
    customer_name: companyRep || '',
    company_rep: isSh ? (companyRep || companyName) : (isWh ? 'مستودع الهاتفية' : companyName),
    transfer_date: docDate,
    corresponding_date: docDate,
    day_name: arabicWeekdayName(docDate),
    trailer_number: '',
    car_count: vin ? '1' : '',
    branch_to: isWh ? 'المستودع' : branchTo,
    attachments: '',
    cars
  };

  if (isSh) {
    payload.deliveryMode = 'showroom';
    payload.showroom_display = true;
    payload.showroom_group = true;
    payload.showroom_label = SHOWROOM_SPECIAL_NAME;
    payload.typed_company = companyRep || companyName || '';
  } else if (isWh) {
    payload.deliveryMode = 'warehouse';
    payload.warehouse_group = true;
    payload.warehouse = {
      owner_name: companyRep || companyName || '',
      user_phone: pickCol(row, ['phone', 'هاتف']) || ''
    };
  }

  return payload;
}

function parsePrintDraftsFromRows(rows) {
  const drafts = [];
  for (const row of rows || []) {
    const product = pickCol(row, ['product', 'model']);
    const assignedTo = pickCol(row, ['assigned to', 'agent', 'المسؤول']) || 'admin';
    const companyName = pickCol(row, ['company name', 'company', 'اسم الشركة', 'الشركة']);
    const idRaw = pickCol(row, ['draft id', 'id', 'draft']);
    const id = idRaw || `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const printedAt = pickCol(row, ['printed at', 'printed']) || new Date().toISOString();
    const allVinsRaw = pickCol(row, ['all vins', 'all vin', 'vins', 'chassis list', 'كل الشاسيه']);
    const primary = normVin(pickCol(row, VIN_ALIASES));
    const fromAll = String(allVinsRaw || '')
      .split(/[,;\s]+/)
      .map((v) => normVin(v))
      .filter(Boolean);
    const uniqueVins = [...new Set([primary, ...fromAll].filter(Boolean))];
    if (!uniqueVins.length) continue;
    const vin = uniqueVins[0];
    const payload = buildDraftPayloadFromExportRow(row, {
      vin,
      product,
      plate: pickCol(row, ['plate']),
    });
    // Ensure every VIN from «All VINs» is on the payload cars list
    if (Array.isArray(payload.cars)) {
      uniqueVins.forEach((v, idx) => {
        if (!payload.cars[idx]) payload.cars[idx] = emptyCarSlot();
        if (!payload.cars[idx].chassis) {
          payload.cars[idx] = {
            model: product || '',
            chassis: v,
            plate: pickCol(row, ['plate']) || '',
            remarks: '',
          };
        }
      });
      payload.car_count = String(uniqueVins.length);
    }
    if (!payload.company_rep && companyName) payload.company_rep = companyName;
    drafts.push({
      id,
      printedAt,
      vin,
      vins: uniqueVins,
      product,
      model: product,
      assignedTo: isShowroomDraftPayload(payload) ? (assignedTo || SHOWROOM_AGENT) : assignedTo,
      customerName: companyName || pickCol(row, ['company rep', 'customer']) || '',
      plate: pickCol(row, ['plate']) || '',
      gt: pickCol(row, ['gt']) || '',
      location: pickCol(row, ['location']) || '',
      showroomDisplay: isShowroomDraftPayload(payload),
      deliveryNoteNumber: pickCol(row, ['delivery note number', 'dn', 'رقم المذكرة']) || '',
      deliveryNoteDate: pickCol(row, ['delivery note date', 'تاريخ المذكرة']) || '',
      payload,
    });
  }
  return drafts;
}

function parseQueueFromRows(rows) {
  const queue = [];
  const seen = new Set();
  for (const row of rows || []) {
    const vin = normVin(pickCol(row, VIN_ALIASES));
    if (!vin || seen.has(vin)) continue;
    seen.add(vin);
    const status = pickCol(row, ['status']) || 'available';
    const agentStatus = pickCol(row, ['agent status']) || '';
    const assignedTo = pickCol(row, ['assigned to']) || '';
    const deliveryModeRaw = String(pickCol(row, ['delivery mode', 'delivery type']) || '').trim().toLowerCase();
    const isWh = deliveryModeRaw === 'warehouse'
      || isWarehouseExportRow(row);
    const companyName = String(pickCol(row, [
      'company name', 'company', 'delivery company', 'اسم الشركة', 'الشركة', 'الناقل'
    ]) || '').trim();
    queue.push({
      vin,
      status: status === 'claimed' || assignedTo ? 'claimed' : 'available',
      agentStatus,
      deliveryMode: isWh ? 'warehouse' : (deliveryModeRaw === 'memo' ? '' : ''),
      assignedTo,
      addedAt: pickCol(row, ['added at']) || new Date().toISOString(),
      assignedAt: pickCol(row, ['assigned at']) || '',
      product: pickCol(row, ['product', 'model']) || '',
      model: pickCol(row, ['model', 'product']) || '',
      gt: pickCol(row, ['gt']) || '',
      location: pickCol(row, ['location']) || '',
      plate: pickCol(row, ['plate']) || '',
      customerName: pickCol(row, ['customer', 'customer name']) || '',
      deliveryCompany: companyName,
      company: companyName,
      plannedDeliveryMode: isWh ? 'warehouse' : (companyName ? 'memo' : ''),
      imageUrl: '',
    });
  }
  return queue;
}

function parseSalesFromWorkbook(wb, filename, opts = {}) {
  // Prefer Sales Raw / Rowdata when Hanouf uploads Sales Raw; otherwise inventory first for archives
  const preferSalesRaw = Boolean(opts.preferSalesRaw)
    || /sales\s*raw|row\s*data|rowdata/i.test(String(filename || ''));
  const inventorySheet = findSheetName(wb, ['vehicle inventory', 'inventory', 'vehicles']);
  const salesRawSheets = [
    ...wb.SheetNames.filter((n) => /sales\s*raw/i.test(n)),
    ...wb.SheetNames.filter((n) => /row\s*data|rowdata/i.test(n)),
    ...wb.SheetNames.filter((n) => /raw/i.test(n) && !/sales\s*raw/i.test(n)),
  ];
  const otherSheets = wb.SheetNames.filter((n) => {
    const norm = normalizeHeader(n);
    return !/raw|row\s*data|rowdata/i.test(n)
      && norm !== normalizeHeader(inventorySheet)
      && !norm.includes('print draft')
      && !norm.includes('coordinator queue')
      && norm !== 'products'
      && norm !== 'summary';
  });
  const sheetOrder = preferSalesRaw
    ? [...salesRawSheets, ...(inventorySheet ? [inventorySheet] : []), ...otherSheets]
    : [
      ...(inventorySheet ? [inventorySheet] : []),
      ...salesRawSheets,
      ...otherSheets,
    ];
  const sheets = [...new Set(sheetOrder.length ? sheetOrder : wb.SheetNames)];
  if (!sheets.length) throw new Error('لا توجد أوراق في الملف');

  let preferred = sheets[0];
  let rows = [];
  let vehicles = [];
  let headers = [];

  for (const name of sheets) {
    if (preferSalesRaw && /vehicle\s*inventory|print\s*draft|coordinator\s*queue/i.test(name)) {
      continue;
    }
    const sheetRowsData = sheetRows(wb, name);
    if (!sheetRowsData.length) continue;
    const found = parseVehiclesFromRows(sheetRowsData);
    if (found.length) {
      preferred = name;
      rows = sheetRowsData;
      vehicles = found;
      backfillProformaColumnP(wb, name, vehicles);
      backfillGuestColumnsOY(wb, name, vehicles);
      backfillSalesRawFixedColumns(wb, name, vehicles, { force: preferSalesRaw });
      // Clear any leftover date-like Sales Type that header matching left behind
      vehicles.forEach((v) => {
        if (v && looksLikeDateValue(v.salesType)) v.salesType = '';
      });
      headers = Object.keys(sheetRowsData[0] || {});
      break;
    }
    if (!headers.length && sheetRowsData[0]) headers = Object.keys(sheetRowsData[0]);
  }

  if (!vehicles.length) {
    if (isDeliveryExportWorkbook(wb, filename)) {
      for (const name of wb.SheetNames || []) {
        const sheetRowsData = sheetRows(wb, name);
        if (!sheetRowsData.length) continue;
        const found = parseVehiclesFromRows(sheetRowsData);
        if (found.length) {
          preferred = name;
          rows = sheetRowsData;
          vehicles = found;
          backfillProformaColumnP(wb, name, vehicles);
          backfillGuestColumnsOY(wb, name, vehicles);
          backfillSalesRawFixedColumns(wb, name, vehicles);
          headers = Object.keys(sheetRowsData[0] || {});
          break;
        }
      }
    }
  }

  if (!vehicles.length) {
    const headerHint = headers.length ? ` · الأعمدة: ${headers.slice(0, 12).join(' | ')}` : '';
    throw new Error(`لم يتم العثور على أرقام شاسيه في الملف${headerHint}`);
  }

  const result = {
    vehicles,
    sheetName: preferred,
    filename: filename || '',
    rawRows: rows.slice(0, 5000),
    drafts: [],
    queue: [],
    isExport: isDeliveryExportWorkbook(wb, filename)
  };

  if (result.isExport) {
    const draftsSheet = findSheetName(wb, [
      'print drafts', 'print draft', 'drafts', 'مسودات الطباعة', 'مسودات', 'print'
    ]);
    const queueSheet = findSheetName(wb, [
      'coordinator queue', 'queue', 'قائمة الشاسيه', 'القائمة', 'coordinator'
    ]);
    if (draftsSheet) result.drafts = parsePrintDraftsFromRows(sheetRows(wb, draftsSheet));
    if (queueSheet) result.queue = parseQueueFromRows(sheetRows(wb, queueSheet));
  } else {
    // Always try «Print Drafts» sheet when present (archive / delivery_export / mixed workbooks)
    const draftsSheet = findSheetName(wb, [
      'print drafts', 'print draft', 'drafts', 'مسودات الطباعة', 'مسودات'
    ]);
    if (draftsSheet) {
      result.drafts = parsePrintDraftsFromRows(sheetRows(wb, draftsSheet));
      if (result.drafts.length) result.isExport = true;
    }
    // Pasted Print Drafts grid (single sheet with Draft ID / Company Name columns)
    const headerKeys = Object.keys(rows[0] || {}).map((h) => normalizeHeader(h));
    const looksLikeDrafts = headerKeys.some((h) => h.includes('draft id') || h === 'company name' || h.includes('branch to'));
    if (looksLikeDrafts && headerKeys.some((h) => h.includes('chassis') || h.includes('vin'))) {
      result.drafts = parsePrintDraftsFromRows(rows);
      result.isExport = true;
    }
  }

  return result;
}

function parseSalesWorkbook(buffer, filename, opts = {}) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  return parseSalesFromWorkbook(wb, filename, opts);
}

/** Paste from Excel clipboard (TSV) or CSV text → same vehicle structure as file upload. */
function parseSalesText(text, filename, opts = {}) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) throw new Error('الصق بيانات Excel أولاً');

  const firstLine = raw.split(/\r?\n/)[0] || '';
  const tabCount = (firstLine.match(/\t/g) || []).length;
  const commaCount = (firstLine.match(/,/g) || []).length;
  const FS = tabCount >= 1 && tabCount >= commaCount ? '\t' : ',';
  const wb = XLSX.read(raw, { type: 'string', FS, cellDates: true });
  return parseSalesFromWorkbook(wb, filename || 'pasted-excel.tsv', opts);
}

/**
 * Assign coordinator queue companies from Print Drafts (مسودات الطباعة).
 * Each draft's Company Name / company_rep stamps every VIN on that memo.
 * @param {object[]} drafts
 * @param {{ onlyUnassigned?: boolean }} [opts] — when true, only fill بدون شركة (no overwrite / no create)
 */
function applyCompaniesFromPrintDrafts(drafts, { onlyUnassigned = false } = {}) {
  ensureOptions();
  const list = Array.isArray(drafts) ? drafts : [];
  let assigned = 0;
  let created = 0;
  const byCompany = new Map();
  const now = new Date().toISOString();
  const byVehicle = vehicleIndex();

  for (const d of list) {
    const payload = d.payload || {};
    let company = String(payload.company_rep || d.customerName || '').trim();
    if (isShowroomDraftPayload(payload) || d.showroomDisplay) {
      company = company || SHOWROOM_SPECIAL_NAME || 'سيارات عرض الصالة';
    } else if (payload.deliveryMode === 'warehouse' || payload.warehouse_group) {
      company = 'مستودع الهاتفية';
    }
    if (!company || isUnassignedDeliveryCompany({ company, deliveryCompany: company })) {
      continue;
    }

    const existsOpt = (store.options.companies || []).some(
      (x) => companyNameKey(x) === companyNameKey(company)
    );
    if (!existsOpt && company !== 'مستودع الهاتفية' && company !== (SHOWROOM_SPECIAL_NAME || '')) {
      store.options.companies = uniqueSorted([...(store.options.companies || []), company]);
    }

    const vins = collectDraftVins(payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
    byCompany.set(company, (byCompany.get(company) || 0) + vins.length);

    for (const vin of vins) {
      if (!vin) continue;
      let item = findQueueItem(vin);
      const veh = byVehicle.get(vin);
      const isWh = company === 'مستودع الهاتفية' || payload.deliveryMode === 'warehouse';
      if (!item) {
        if (onlyUnassigned) continue;
        item = enrichFromVehicle({
          vin,
          status: 'claimed',
          agentStatus: 'delivered',
          assignedTo: d.assignedTo || d.entryAgent || 'admin',
          addedAt: d.printedAt || now,
          assignedAt: d.printedAt || now,
          deliveredAt: d.printedAt || now,
          deliveryCompany: company,
          company,
          plannedDeliveryMode: isWh ? 'warehouse' : 'memo',
          plannedBranch: String(payload.branch_to || '').trim(),
          source: 'print-drafts',
          product: d.product || '',
          model: d.model || d.product || '',
        }, veh || {});
        store.queue.push(item);
        created += 1;
        assigned += 1;
        continue;
      }

      const wasUnassigned = isUnassignedDeliveryCompany(item);
      const prev = String(item.deliveryCompany || item.company || '').trim();
      if (onlyUnassigned && !wasUnassigned && prev) continue;
      if (wasUnassigned || !prev || (!onlyUnassigned && companyNameKey(prev) !== companyNameKey(company))) {
        item.deliveryCompany = company;
        item.company = company;
        item.plannedDeliveryMode = isWh
          ? 'warehouse'
          : (item.plannedDeliveryMode || 'memo');
        if (payload.branch_to && !item.plannedBranch) {
          item.plannedBranch = String(payload.branch_to).trim();
        }
        // Printed draft ⇒ تم الترحيل
        if (!item.agentStatus || item.agentStatus === 'available') {
          item.status = 'claimed';
          item.agentStatus = 'delivered';
          item.deliveredAt = item.deliveredAt || d.printedAt || now;
        }
        assigned += 1;
      }
    }
  }

  store.queue = dedupeQueue(store.queue || []);
  return {
    assigned,
    created,
    companies: [...byCompany.keys()],
    byCompany: Object.fromEntries(byCompany),
    draftCount: list.length,
  };
}

/** VIN counts per company from Print Drafts (for Coordinator boards). */
function computeDraftsByCompany() {
  const map = Object.create(null);
  for (const d of store.drafts || []) {
    const payload = d.payload || {};
    let company = String(payload.company_rep || d.customerName || '').trim();
    if (isShowroomDraftPayload(payload) || d.showroomDisplay) {
      company = company || SHOWROOM_SPECIAL_NAME || 'سيارات عرض الصالة';
    } else if (payload.deliveryMode === 'warehouse' || payload.warehouse_group) {
      company = 'مستودع الهاتفية';
    }
    if (!company) company = 'بدون شركة';
    const vins = collectDraftVins(payload, [d.vin, ...(Array.isArray(d.vins) ? d.vins : [])]);
    const n = Math.max(1, vins.length);
    map[company] = (map[company] || 0) + n;
  }
  return map;
}

function applyParsedInventory(parsed, {
  replaceDrafts = false,
  replaceQueue = false,
  uploadedBy = '',
  uploadedByName = '',
} = {}) {
  store.vehicles = parsed.vehicles;
  store.raw = {
    filename: parsed.filename,
    sheetName: parsed.sheetName,
    rowCount: parsed.rawRows.length,
    sample: parsed.rawRows.slice(0, 20)
  };
  store.meta = {
    filename: parsed.filename,
    sheetName: parsed.sheetName,
    uploadedAt: new Date().toISOString(),
    uploadedBy: String(uploadedBy || '').trim() || store.meta?.uploadedBy || '',
    uploadedByName: String(uploadedByName || '').trim() || store.meta?.uploadedByName || '',
    nextDeliveryNoteSeq: Number(store.meta?.nextDeliveryNoteSeq) || 1
  };

  let draftsApplied = null;
  if (replaceDrafts || (Array.isArray(parsed.drafts) && parsed.drafts.length)) {
    store.drafts = Array.isArray(parsed.drafts) ? parsed.drafts.slice(0, MAX_DRAFTS) : [];
    migrateDeliveryNoteFields();
    draftsApplied = applyCompaniesFromPrintDrafts(store.drafts);
  }
  if (replaceQueue || (Array.isArray(parsed.queue) && parsed.queue.length)) {
    store.queue = Array.isArray(parsed.queue) ? dedupeQueue(parsed.queue) : [];
    // Queue sheet may lack company — backfill from drafts when present
    if (store.drafts && store.drafts.length) {
      const again = applyCompaniesFromPrintDrafts(store.drafts);
      draftsApplied = draftsApplied
        ? {
            assigned: (draftsApplied.assigned || 0) + (again.assigned || 0),
            created: (draftsApplied.created || 0) + (again.created || 0),
            companies: [...new Set([...(draftsApplied.companies || []), ...(again.companies || [])])],
            byCompany: { ...(draftsApplied.byCompany || {}), ...(again.byCompany || {}) },
            draftCount: draftsApplied.draftCount || again.draftCount,
          }
        : again;
    }
  } else if (draftsApplied && draftsApplied.assigned) {
    // drafts alone already updated queue
  }

  const refresh = refreshQueueFromVehicles();
  let teamDraftCarriers = null;
  if (Array.isArray(store.drafts) && store.drafts.length) {
    teamDraftCarriers = syncPrintDraftCompaniesToDeliveryTeam(store.drafts);
    lastDraftCarrierSyncAt = Date.now();
  }
  return { ...refresh, draftsApplied, teamDraftCarriers };
}

function arabicWeekdayName(isoDate) {
  const names = ['الأحد', 'الإثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];
  const dt = new Date(`${String(isoDate).trim()}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return '';
  return names[dt.getDay()] || '';
}

function emptyCarSlot() {
  return { model: '', chassis: '', plate: '', remarks: '' };
}

/** Build print drafts from inventory vehicles (group by customer, max 10 cars / memo). */
function createPdfDraftsFromVehicles(vehicles, { assignedTo = 'admin' } = {}) {
  const list = (vehicles || []).filter((v) => normVin(v.vin));
  if (!list.length) throw new Error('لا توجد مركبات لتوليد PDF');

  const groups = new Map();
  for (const v of list) {
    const company = String(v.customerName || '').trim();
    const key = company || `__solo_${normVin(v.vin)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(v);
  }

  const today = new Date().toISOString().slice(0, 10);
  const dayName = arabicWeekdayName(today);
  const created = [];

  for (const [, cars] of groups) {
    for (let offset = 0; offset < cars.length; offset += 10) {
      const chunk = cars.slice(offset, offset + 10);
      const company = String(chunk[0].customerName || '').trim();
      const carRows = chunk.map((c) => ({
        model: c.product || c.model || '',
        chassis: normVin(c.vin),
        plate: c.plate || '',
        remarks: ''
      }));
      while (carRows.length < 10) carRows.push(emptyCarSlot());

      const payload = {
        doc_date: today,
        invoice_number: '',
        dep_hour: '',
        dep_minute: '',
        customer_name: '',
        company_rep: company,
        transfer_date: today,
        corresponding_date: today,
        day_name: dayName,
        trailer_number: '',
        car_count: String(chunk.length),
        branch_to: '',
        attachments: '',
        cars: carRows
      };

      const id = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const draft = {
        id,
        printedAt: new Date().toISOString(),
        vin: normVin(chunk[0].vin),
        vins: chunk.map((c) => normVin(c.vin)).filter(Boolean),
        product: chunk[0].product || '',
        model: chunk[0].model || chunk[0].product || '',
        assignedTo,
        customerName: company,
        plate: chunk[0].plate || '',
        gt: chunk[0].gt || '',
        location: chunk[0].location || '',
        payload
      };
      attachDeliveryNoteMeta(draft, {
        entryAgent: assignedTo,
        vehicleStatus: 'delivery'
      });
      archiveDeliveryNoteFile(draft);
      store.drafts.unshift(draft);
      created.push({
        id: draft.id,
        vin: draft.vin,
        deliveryNoteNumber: draft.deliveryNoteNumber,
        carCount: chunk.length,
        company: company || '—'
      });
    }
  }

  if (store.drafts.length > MAX_DRAFTS) store.drafts.length = MAX_DRAFTS;
  return created;
}

function splitIsoDate(iso) {
  const s = String(iso || '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { d: '', m: '', y: '' };
  return { d: m[3], m: m[2], y: m[1] };
}

function toHijriParts(isoDate) {
  try {
    if (!isoDate) return { d: '', m: '', y: '' };
    const dt = new Date(`${String(isoDate).trim()}T00:00:00`);
    if (Number.isNaN(dt.getTime())) return { d: '', m: '', y: '' };
    const fmt = new Intl.DateTimeFormat('ar-SA-u-ca-islamic', {
      day: 'numeric',
      month: 'numeric',
      year: 'numeric',
      numberingSystem: 'latn'
    });
    const parts = fmt.formatToParts(dt) || [];
    const get = (type) => parts.find((p) => p.type === type)?.value || '';
    return {
      d: String(get('day')).padStart(2, '0'),
      m: String(get('month')).padStart(2, '0'),
      y: String(get('year'))
    };
  } catch {
    return { d: '', m: '', y: '' };
  }
}

function flattenDeliveryNote(payload) {
  const p = payload || {};
  const doc = splitIsoDate(p.doc_date);
  const transfer = splitIsoDate(p.transfer_date || p.doc_date);
  const corresponding = toHijriParts(p.corresponding_date || p.transfer_date || p.doc_date);
  const cars = Array.isArray(p.cars) ? p.cars : [];
  const data = {
    date_d: doc.d,
    date_m: doc.m,
    date_y: doc.y,
    memo_number: p.invoice_number || '',
    dep_hour: p.dep_hour || '',
    dep_minute: p.dep_minute || '',
    customer_name: p.customer_name || '',
    company_rep: p.company_rep || '',
    transfer_d: transfer.d,
    transfer_m: transfer.m,
    transfer_y: transfer.y,
    corresponding_d: corresponding.d,
    corresponding_m: corresponding.m,
    corresponding_y: corresponding.y,
    day_name: p.day_name || '',
    trailer_number: p.trailer_number || '',
    car_count: p.car_count || '',
    branch_to: p.branch_to || '',
    attachments: p.attachments || '',
    transport_rep_sign: '',
    warehouse_supervisor_sign: '',
    recipient_name: '',
    recipient_signature: '',
    recipient_date: '',
    rec_hour: '',
    rec_minute: ''
  };
  for (let i = 1; i <= 10; i += 1) {
    const row = cars[i - 1] || {};
    data[`car${i}_model`] = row.model || '';
    data[`car${i}_chassis`] = row.chassis || '';
    data[`car${i}_plate`] = row.plate || '';
    data[`car${i}_remarks`] = row.remarks || '';
  }
  return data;
}

function generateDocxWithTemplate(templateFile, payload) {
  if (!fs.existsSync(templateFile)) {
    throw new Error(`قالب Word غير موجود (${path.basename(templateFile)})`);
  }
  const content = fs.readFileSync(templateFile);
  const zip = new PizZip(content);
  const doc = new Docxtemplater(zip, {
    paragraphLoop: true,
    linebreaks: true,
    nullGetter: () => ''
  });
  doc.render(flattenDeliveryNote(payload));
  return doc.getZip().generate({
    type: 'nodebuffer',
    compression: 'DEFLATE'
  });
}

function generateDocx(payload) {
  return generateDocxWithTemplate(TEMPLATE_FILE, payload);
}

function generateDeliveryCheckDocx(payload) {
  return generateDocxWithTemplate(DELIVERY_CHECK_TEMPLATE_FILE, payload);
}

function getDeliveryCheckPdfBuffer() {
  if (!fs.existsSync(DELIVERY_CHECK_PDF_FILE)) {
    throw new Error('ملف delivery_check_note.pdf غير موجود');
  }
  return fs.readFileSync(DELIVERY_CHECK_PDF_FILE);
}

// ——— HTTP app ———
const app = express();

app.use('/api/rtl-daily', (req, _res, next) => {
  rtlRegionAls.run(regionFromReq(req), next);
});
app.use((req, _res, next) => {
  if (String(req.path || '').startsWith('/api/report-sheet/ytd-')) {
    return ytdRegionAls.run(regionFromReq(req), next);
  }
  next();
});

/** Binary upload — avoids base64 JSON bloat (Railway/proxy size limits). Must be before express.json. */
app.post('/api/delivery-inventory/restore-export-bin', express.raw({ limit: '80mb', type: '*/*' }), (req, res) => {
  try {
    const filename = decodeURIComponent(String(req.headers['x-filename'] || 'delivery_export.xlsx'));
    if (!req.body || !Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ error: 'ملف التصدير مطلوب' });
    }
    return finishRestoreExport(req.body, filename, res);
  } catch (err) {
    console.error('[restore-export-bin]', err);
    return res.status(500).json({ error: err.message || 'فشل استيراد الأرشيف' });
  }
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

app.post('/api/delivery-team/upload', express.raw({ limit: '80mb', type: '*/*' }), deliveryTeamUpload);
app.post('/api/delivery-team/sales-raw', express.raw({ limit: '80mb', type: '*/*' }), deliveryTeamSalesRawUpload);

app.use(express.json({ limit: '80mb' }));

// Delivery Team module (Hanouf / employees) — isolated store + auth
app.use('/api/delivery-team', deliveryTeamRouter);
app.get('/deliveryteam', (_req, res) => {
  res.redirect('/deliveryteam/');
});
app.get('/deliveryteam/', (_req, res) => {
  res.sendFile(path.join(ROOT, 'deliveryteam', 'index.html'));
});

// Delivery Transformation — separate store, users, and API (no link to Delivery Team / hub data)
const { createDeliveryTransformationRouter } = require('./delivery-transformation/lib/routes');
const deliveryTransformation = createDeliveryTransformationRouter({
  dataFile: path.join(PERSISTENT_ROOT, 'delivery-transformation-data.json'),
  password: DELIVERY_TEAM_PASSWORD,
});
app.use('/api/delivery-transformation', deliveryTransformation.router);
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
    if (!reportAdminPasswordOk(body.password)) return res.status(403).json({ error: 'Wrong password' });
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
app.get('/api/report-sheet/viewer-access', (_req, res) => {
  const users = loadReportViewers();
  const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    viewerAccess: sanitizeViewerAccess(meta.viewerAccess, users.map((u) => u.id)),
    users,
    at: Number(meta.viewerAccessAt) || 0
  });
});

app.post('/api/report-sheet/viewer-access', (req, res) => {
  try {
    const body = req.body || {};
    const users = body.users != null ? saveReportViewers(body.users) : loadReportViewers();
    const ids = users.map((u) => u.id);
    const viewerAccess = sanitizeViewerAccess(body.viewerAccess, ids);
    const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
    const at = Date.now();
    meta.viewerAccess = viewerAccess;
    meta.viewerAccessAt = at;
    saveReportSheetMeta(meta, REPORT_MAIN_REGION);
    return res.json({ ok: true, at, viewerAccess, users });
  } catch (err) {
    console.error('[report-sheet/viewer-access]', err);
    return res.status(500).json({ error: err.message || 'Save failed' });
  }
});

app.post('/api/report-sheet/auth', (req, res) => {
  const body = req.body || {};
  const user = findReportUser(body.username);
  const password = String(body.password || '');
  if (!user || user.active === false || password !== String(user.password || '')) {
    return res.status(401).json({ error: 'Username or password is incorrect.' });
  }
  const users = loadReportViewers();
  const meta = loadReportSheetMeta(REPORT_MAIN_REGION);
  const viewerAccess = sanitizeViewerAccess(meta.viewerAccess, users.map((u) => u.id));
  return res.json({
    ok: true,
    user: publicReportUser(user),
    viewerAccess
  });
});

app.get('/api/report-sheet/controller-users', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const users = loadControllerUsers();
  res.json({ users, public: publicControllerUsers(users) });
});

app.post('/api/report-sheet/controller-users', (req, res) => {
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
        body.viewerAccess != null ? body.viewerAccess : esalMeta.viewerAccess
      );
      meta.viewerAccessAt = Number(esalMeta.viewerAccessAt) || 0;
    } else {
      delete meta.viewerAccess;
      delete meta.viewerAccessAt;
    }
    saveReportSheetMeta(meta, region);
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

app.post('/api/delivery-coordinator/auth', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  return res.json({ ok: true, username: auth.username, role: auth.role });
});

app.get('/api/warehouse/stock', (_req, res) => {
  ensureWarehouseStock();
  const inStock = store.warehouseStock
    .filter((e) => e.status === 'in')
    .map(enrichWarehouseEntry)
    .sort((a, b) => String(a.slot).localeCompare(String(b.slot), 'en'));
  res.json({
    stock: inStock,
    history: store.warehouseStock.slice(-200).map(enrichWarehouseEntry),
    zones: warehouseOccupancy(),
    zoneNames: WAREHOUSE_ZONES
  });
});

app.post('/api/warehouse/stock-in', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  if (auth.role !== 'warehouse') {
    return res.status(403).json({ error: 'هذا الحساب غير مخصص لإدخال المستودع' });
  }

  const vin = normVin(req.body?.vin);
  if (!vin || vin.length < 8) {
    return res.status(400).json({ error: 'رقم الشاسيه غير صالح — راجع القراءة وصحّحها' });
  }

  let zone = String(req.body?.zone || '').trim().toUpperCase();
  if (!WAREHOUSE_ZONES.includes(zone)) {
    return res.status(400).json({ error: 'اختر منطقة صالحة (A–F)' });
  }

  let slot = String(req.body?.slot || '').trim().toUpperCase();
  if (slot) {
    const m = slot.match(/^([A-F])-?(\d{1,3})$/i);
    if (!m) return res.status(400).json({ error: 'مكان الوقوف غير صالح — مثال: A-1' });
    zone = m[1].toUpperCase();
    slot = `${zone}-${Number(m[2])}`;
    const zoneMax = WAREHOUSE_ZONE_CONFIG[zone]?.total || 40;
    if (Number(m[2]) < 1 || Number(m[2]) > zoneMax) {
      return res.status(400).json({ error: `رقم الموقف يجب أن يكون بين 1 و ${zoneMax} للمنطقة ${zone}` });
    }
  } else {
    slot = nextFreeSlot(zone);
    if (!slot) return res.status(409).json({ error: `المنطقة ${zone} ممتلئة` });
  }

  ensureWarehouseStock();
  const existing = findWarehouseInStock(vin);
  if (existing) {
    return res.status(409).json({
      error: `هذا الشاسيه موجود مسبقاً في ${existing.slot}`,
      entry: enrichWarehouseEntry(existing)
    });
  }

  const slotTaken = store.warehouseStock.find(
    (e) => e.status === 'in' && String(e.slot).toUpperCase() === slot
  );
  if (slotTaken) {
    return res.status(409).json({
      error: `الموقف ${slot} مشغول بالشاسيه ${slotTaken.vin}`
    });
  }

  const veh = vehicleIndex().get(vin);
  const queueItem = findQueueItem(vin);
  const now = new Date().toISOString();
  const entry = {
    id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    vin,
    zone,
    slot,
    status: 'in',
    stockedInAt: now,
    stockedOutAt: '',
    stockedInBy: auth.username,
    stockedOutBy: '',
    product: veh?.product || veh?.model || queueItem?.product || String(req.body?.product || '').trim(),
    plate: veh?.plate || queueItem?.plate || String(req.body?.plate || '').trim()
  };
  store.warehouseStock.push(entry);
  persistAndBroadcast();
  res.json({
    ok: true,
    entry: enrichWarehouseEntry(entry),
    inCoordinatorQueue: Boolean(queueItem),
    zones: warehouseOccupancy()
  });
});

app.post('/api/warehouse/stock-out', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  if (auth.role !== 'warehouse') {
    return res.status(403).json({ error: 'هذا الحساب غير مخصص لإدخال المستودع' });
  }

  const vin = normVin(req.body?.vin);
  if (!vin) return res.status(400).json({ error: 'رقم الشاسيه مطلوب' });

  const entry = findWarehouseInStock(vin);
  if (!entry) {
    return res.status(404).json({ error: 'هذا الشاسيه غير موجود في ساحة المستودع' });
  }

  entry.status = 'out';
  entry.stockedOutAt = new Date().toISOString();
  entry.stockedOutBy = auth.username;
  persistAndBroadcast();
  res.json({
    ok: true,
    entry: enrichWarehouseEntry(entry),
    zones: warehouseOccupancy()
  });
});

app.get('/api/showroom-parking/stock', (_req, res) => {
  ensureShowroomParking();
  res.json({
    stock: store.showroomParking
      .filter((e) => e.status === 'in')
      .map(enrichShowroomParkingEntry)
      .sort((a, b) => String(a.slot).localeCompare(String(b.slot), 'en')),
    history: store.showroomParking.slice(-100).map(enrichShowroomParkingEntry),
    occupancy: showroomParkingOccupancy(),
    slots: [...SHOWROOM_PARKING_SLOTS],
    label: SHOWROOM_PARKING_LABEL
  });
});

app.post('/api/showroom-parking/stock-in', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  if (auth.role !== 'showroom_admin') {
    return res.status(403).json({ error: 'هذا الحساب غير مخصص لموقف سيارات العرض' });
  }

  const vin = normVin(req.body?.vin);
  if (!vin || vin.length < 8) {
    return res.status(400).json({ error: 'رقم الشاسيه غير صالح' });
  }

  let slot = normalizeShowroomParkingSlot(req.body?.slot);
  if (!slot) {
    const occ = showroomParkingOccupancy();
    const free = occ.slots.find((s) => s.free);
    if (!free) return res.status(409).json({ error: 'موقف العرض ممتلئ (7 أماكن)' });
    slot = free.slot;
  }

  ensureShowroomParking();
  const existing = findShowroomParkingInStock(vin);
  if (existing) {
    return res.status(409).json({
      error: `هذا الشاسيه موجود مسبقاً في ${existing.slot}`,
      code: 'already_parked',
      entry: enrichShowroomParkingEntry(existing),
      conflictSlot: existing.slot
    });
  }

  const slotTaken = store.showroomParking.find(
    (e) => e.status === 'in' && String(e.slot).toUpperCase() === slot
  );
  if (slotTaken) {
    return res.status(409).json({
      error: `الموقف ${slot} مشغول بالشاسيه ${slotTaken.vin}`,
      code: 'slot_taken',
      takenBy: slotTaken.vin
    });
  }

  const queueItem = findQueueItem(vin);
  const forcePark = Boolean(req.body?.forcePark || req.body?.forceReassign);
  if (queueItem && !isUnassignedDeliveryCompany(queueItem) && !forcePark) {
    const company = String(queueItem.deliveryCompany || queueItem.company || '').trim();
    return res.status(409).json({
      error: `هذا الشاسيه معيّن لشركة ${company || 'أخرى'} — أكّد لإدخاله في موقف العرض`,
      code: 'queue_company_conflict',
      conflict: {
        vin,
        company: company || 'بدون شركة',
        status: queueItem.status || '',
        assignedTo: queueItem.assignedTo || ''
      }
    });
  }

  const veh = vehicleIndex().get(vin);
  const now = new Date().toISOString();
  const entry = {
    id: `sr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    vin,
    slot,
    zone: 'SR',
    status: 'in',
    stockedInAt: now,
    stockedOutAt: '',
    stockedInBy: auth.username,
    stockedOutBy: '',
    product: veh?.product || veh?.model || queueItem?.product || String(req.body?.product || '').trim(),
    model: veh?.model || String(req.body?.model || '').trim(),
    plate: veh?.plate || queueItem?.plate || String(req.body?.plate || '').trim(),
    section: 'showroom',
    label: SHOWROOM_PARKING_LABEL
  };
  store.showroomParking.push(entry);
  persistAndBroadcast();
  res.json({
    ok: true,
    entry: enrichShowroomParkingEntry(entry),
    occupancy: showroomParkingOccupancy()
  });
});

app.post('/api/showroom-parking/stock-out', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  if (auth.role !== 'showroom_admin' && auth.username !== SHOWROOM_AGENT) {
    return res.status(403).json({ error: 'هذا الحساب غير مخصص لموقف سيارات العرض' });
  }

  const vin = normVin(req.body?.vin);
  if (!vin) return res.status(400).json({ error: 'رقم الشاسيه مطلوب' });

  const entry = findShowroomParkingInStock(vin);
  if (!entry) {
    return res.status(404).json({ error: 'هذا الشاسيه غير موجود في موقف العرض' });
  }

  entry.status = 'out';
  entry.stockedOutAt = new Date().toISOString();
  entry.stockedOutBy = auth.username;
  persistAndBroadcast();
  res.json({
    ok: true,
    entry: enrichShowroomParkingEntry(entry),
    occupancy: showroomParkingOccupancy()
  });
});

function requireYassinAgent(req, res) {
  const auth = authenticateAgent(req.body?.username || req.query?.username, req.body?.password || req.query?.password);
  if (!auth.ok) {
    res.status(401).json({ error: auth.error });
    return null;
  }
  if (auth.username !== SHOWROOM_AGENT) {
    res.status(403).json({ error: 'موقف الـ 10 أماكن متاح لياسين فقط' });
    return null;
  }
  return auth;
}

app.get('/api/yassin-parking/board', (req, res) => {
  const auth = requireYassinAgent(req, res);
  if (!auth) return;
  ensureYassinParking();
  res.json({
    occupancy: yassinParkingOccupancy(),
    slots: [...YASSIN_PARKING_SLOTS],
    label: YASSIN_PARKING_LABEL,
    cars: buildYassinCarsList(),
    parked: store.yassinParking
      .filter((e) => e.status === 'in')
      .map(enrichYassinParkingEntry)
      .sort((a, b) => String(a.slot).localeCompare(String(b.slot), 'en'))
  });
});

app.get('/api/yassin-parking/lookup-vin', (req, res) => {
  const auth = requireYassinAgent(req, res);
  if (!auth) return;
  const vin = normVin(req.query?.vin || req.body?.vin);
  if (!vin) return res.status(400).json({ error: 'رقم الشاسيه مطلوب' });
  const guest = guestInfoFromRaw(vin);
  if (!guest.inRaw) {
    return res.status(404).json({
      error: 'الشاسيه غير موجود في البيانات الخام',
      ...guest
    });
  }
  res.json({ ok: true, ...guest, parked: enrichYassinParkingEntry(findYassinParkingInStock(vin) || { vin }) });
});

app.post('/api/yassin-parking/assign', (req, res) => {
  const auth = requireYassinAgent(req, res);
  if (!auth) return;

  const vin = normVin(req.body?.vin);
  if (!vin || vin.length < 8) {
    return res.status(400).json({ error: 'رقم الشاسيه غير صالح' });
  }

  const carType = normalizeVehicleStatus(req.body?.carType || req.body?.vehicleStatus || req.body?.type);
  if (!carType) {
    return res.status(400).json({ error: 'اختر نوع السيارة: عرض أو تسليم' });
  }

  const guest = guestInfoFromRaw(vin);
  if (!guest.inRaw) {
    return res.status(404).json({ error: 'تحقق من الشاسيه في البيانات الخام أولاً — VIN غير موجود' });
  }

  let slot = '';
  let guestArrivalTime = String(req.body?.guestArrivalTime || req.body?.arrivalTime || req.body?.time || '').trim();

  if (carType === 'delivery') {
    slot = normalizeYassinParkingSlot(req.body?.slot);
    if (!slot) {
      return res.status(400).json({ error: 'لسيارة التسليم اختر موقفًا من الـ 10 أماكن' });
    }
    if (!guestArrivalTime) {
      return res.status(400).json({ error: 'لسيارة التسليم اختر وقت حضور الضيف' });
    }
  } else {
    // Display: parking optional
    slot = normalizeYassinParkingSlot(req.body?.slot);
    guestArrivalTime = guestArrivalTime || '';
  }

  ensureYassinParking();

  // Free previous parking for this VIN if re-assigning
  const existing = findYassinParkingInStock(vin);
  if (existing) {
    if (carType === 'display' && !slot) {
      // Mark display without slot — release parking
      existing.status = 'out';
      existing.stockedOutAt = new Date().toISOString();
      existing.stockedOutBy = auth.username;
      existing.carType = 'display';
      // Keep a lightweight "display" record without occupying a slot
      const displayEntry = {
        id: `ys_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        vin,
        slot: '',
        zone: 'YS',
        status: 'display',
        stockedInAt: new Date().toISOString(),
        stockedOutAt: '',
        stockedInBy: auth.username,
        stockedOutBy: '',
        product: guest.product,
        model: guest.model,
        plate: guest.plate,
        guestName: guest.guestName,
        guestPhone: guest.guestPhone,
        carType: 'display',
        guestArrivalTime: '',
        section: 'yassin',
        label: YASSIN_PARKING_LABEL
      };
      // Remove old display stubs for same VIN
      store.yassinParking = store.yassinParking.filter(
        (e) => !(normVin(e.vin) === vin && e.status === 'display')
      );
      store.yassinParking.push(displayEntry);
      // Sync queue vehicleStatus
      let q = findQueueItem(vin);
      if (q) {
        q.vehicleStatus = 'display';
        q.agentStatus = 'display';
        q.status = 'available';
        q.assignedTo = auth.username;
      }
      persistAndBroadcast();
      return res.json({
        ok: true,
        entry: enrichYassinParkingEntry(displayEntry),
        occupancy: yassinParkingOccupancy(),
        cars: buildYassinCarsList(),
        guest
      });
    }
    // Moving to new slot or updating
    if (slot && String(existing.slot).toUpperCase() === slot) {
      existing.carType = carType;
      existing.guestArrivalTime = guestArrivalTime;
      existing.guestName = guest.guestName;
      existing.guestPhone = guest.guestPhone;
      existing.product = guest.product || existing.product;
      let q = findQueueItem(vin);
      if (q) {
        q.vehicleStatus = carType;
        if (carType === 'display') {
          q.agentStatus = 'display';
          q.status = 'available';
        } else {
          q.assignedTo = auth.username;
          if (!q.agentStatus || q.agentStatus === 'display') q.agentStatus = 'in_stock';
          q.status = 'claimed';
        }
      }
      persistAndBroadcast();
      return res.json({
        ok: true,
        entry: enrichYassinParkingEntry(existing),
        occupancy: yassinParkingOccupancy(),
        cars: buildYassinCarsList(),
        guest
      });
    }
    existing.status = 'out';
    existing.stockedOutAt = new Date().toISOString();
    existing.stockedOutBy = auth.username;
  }

  // Clear previous display stubs
  store.yassinParking = store.yassinParking.filter(
    (e) => !(normVin(e.vin) === vin && e.status === 'display')
  );

  if (carType === 'display' && !slot) {
    const displayEntry = {
      id: `ys_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      vin,
      slot: '',
      zone: 'YS',
      status: 'display',
      stockedInAt: new Date().toISOString(),
      stockedOutAt: '',
      stockedInBy: auth.username,
      stockedOutBy: '',
      product: guest.product,
      model: guest.model,
      plate: guest.plate,
      guestName: guest.guestName,
      guestPhone: guest.guestPhone,
      carType: 'display',
      guestArrivalTime: '',
      section: 'yassin',
      label: YASSIN_PARKING_LABEL
    };
    store.yassinParking.push(displayEntry);
    let q = findQueueItem(vin);
    if (!q) {
      q = enrichFromVehicle({
        vin,
        status: 'available',
        agentStatus: 'display',
        vehicleStatus: 'display',
        assignedTo: auth.username,
        assignedAt: new Date().toISOString(),
        addedAt: new Date().toISOString(),
        product: guest.product,
        plate: guest.plate
      }, vehicleIndex().get(vin) || {});
      store.queue.push(q);
    } else {
      q.vehicleStatus = 'display';
      q.agentStatus = 'display';
      q.status = 'available';
      q.assignedTo = auth.username;
    }
    persistAndBroadcast();
    return res.json({
      ok: true,
      entry: enrichYassinParkingEntry(displayEntry),
      occupancy: yassinParkingOccupancy(),
      cars: buildYassinCarsList(),
      guest
    });
  }

  if (!slot) {
    return res.status(400).json({ error: 'اختر موقفًا' });
  }

  const slotTaken = store.yassinParking.find(
    (e) => e.status === 'in' && String(e.slot).toUpperCase() === slot
  );
  if (slotTaken && normVin(slotTaken.vin) !== vin) {
    return res.status(409).json({
      error: `الموقف ${slot} مشغول بالشاسيه ${slotTaken.vin}`,
      code: 'slot_taken',
      takenBy: slotTaken.vin
    });
  }

  const now = new Date().toISOString();
  const entry = {
    id: `ys_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    vin,
    slot,
    zone: 'YS',
    status: 'in',
    stockedInAt: now,
    stockedOutAt: '',
    stockedInBy: auth.username,
    stockedOutBy: '',
    product: guest.product,
    model: guest.model,
    plate: guest.plate,
    guestName: guest.guestName,
    guestPhone: guest.guestPhone,
    carType,
    guestArrivalTime: carType === 'delivery' ? guestArrivalTime : (guestArrivalTime || ''),
    section: 'yassin',
    label: YASSIN_PARKING_LABEL
  };
  store.yassinParking.push(entry);

  let qItem = findQueueItem(vin);
  if (!qItem) {
    qItem = enrichFromVehicle({
      vin,
      status: carType === 'display' ? 'available' : 'claimed',
      agentStatus: carType === 'display' ? 'display' : 'in_stock',
      vehicleStatus: carType,
      assignedTo: auth.username,
      assignedAt: now,
      addedAt: now,
      product: guest.product,
      plate: guest.plate
    }, vehicleIndex().get(vin) || {});
    store.queue.push(qItem);
  } else {
    qItem.vehicleStatus = carType;
    qItem.assignedTo = auth.username;
    if (carType === 'display') {
      qItem.agentStatus = 'display';
      qItem.status = 'available';
    } else {
      qItem.status = 'claimed';
      if (!qItem.agentStatus || qItem.agentStatus === 'display') qItem.agentStatus = 'in_stock';
    }
  }

  persistAndBroadcast();
  res.json({
    ok: true,
    entry: enrichYassinParkingEntry(entry),
    occupancy: yassinParkingOccupancy(),
    cars: buildYassinCarsList(),
    guest
  });
});

app.post('/api/yassin-parking/release', (req, res) => {
  const auth = requireYassinAgent(req, res);
  if (!auth) return;
  const vin = normVin(req.body?.vin);
  if (!vin) return res.status(400).json({ error: 'رقم الشاسيه مطلوب' });
  ensureYassinParking();
  let changed = false;
  for (const e of store.yassinParking) {
    if (normVin(e.vin) === vin && (e.status === 'in' || e.status === 'display')) {
      e.status = 'out';
      e.stockedOutAt = new Date().toISOString();
      e.stockedOutBy = auth.username;
      changed = true;
    }
  }
  if (!changed) return res.status(404).json({ error: 'السيارة غير موجودة في موقف ياسين' });
  persistAndBroadcast();
  res.json({
    ok: true,
    occupancy: yassinParkingOccupancy(),
    cars: buildYassinCarsList()
  });
});

app.get('/api/delivery-options', (_req, res) => {
  ensureOptions();
  res.json({
    companies: store.options.companies,
    cities: store.options.cities,
    companyPhones: store.options.companyPhones || {}
  });
});

app.put('/api/delivery-options/company-phone', (req, res) => {
  const company = String(req.body?.company || req.body?.name || '').trim();
  const phone = String(req.body?.phone || '').trim();
  const fromAdmin = Boolean(req.body?.fromAdmin || req.body?.source === 'admin');
  const existing = getCompanyPhone(company);
  // Coordinator may set a number once; only admin can change/clear afterward.
  if (existing && !fromAdmin) {
    return res.status(403).json({
      error: 'الرقم محفوظ مسبقاً — التعديل من لوحة الإدارة فقط',
      company,
      phone: existing,
      companyPhones: store.options.companyPhones || {}
    });
  }
  const result = setCompanyPhone(company, phone);
  if (!result.ok) return res.status(400).json({ error: result.error });
  // Ensure company exists in list when saving a phone
  if (result.company) {
    const exists = (store.options.companies || []).some(
      (x) => String(x).toLowerCase() === result.company.toLowerCase()
    );
    if (!exists) {
      store.options.companies = uniqueSorted([...(store.options.companies || []), result.company]);
    }
  }
  persistAndBroadcast();
  res.json({
    ok: true,
    company: result.company,
    phone: result.phone,
    companyPhones: store.options.companyPhones,
    companies: store.options.companies
  });
});

app.post('/api/delivery-options/:kind', (req, res) => {
  const kind = String(req.params.kind || '');
  if (kind !== 'companies' && kind !== 'cities') {
    return res.status(400).json({ error: 'نوع القائمة غير معروف' });
  }
  ensureOptions();
  const name = normalizeOptionName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'الاسم مطلوب' });
  const list = store.options[kind];
  const exists = list.some((x) => x.toLowerCase() === name.toLowerCase());
  if (exists) return res.status(409).json({ error: 'هذا الاسم موجود مسبقاً', [kind]: list });
  list.push(name);
  store.options[kind] = uniqueSorted(list);
  persistAndBroadcast();
  res.json({ ok: true, name, [kind]: store.options[kind] });
});

app.delete('/api/delivery-options/:kind', (req, res) => {
  const kind = String(req.params.kind || '');
  if (kind !== 'companies' && kind !== 'cities') {
    return res.status(400).json({ error: 'نوع القائمة غير معروف' });
  }
  ensureOptions();
  const name = normalizeOptionName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'الاسم مطلوب' });
  const before = store.options[kind].length;
  store.options[kind] = store.options[kind].filter((x) => x.toLowerCase() !== name.toLowerCase());
  if (store.options[kind].length === before) {
    return res.status(404).json({ error: 'الاسم غير موجود', [kind]: store.options[kind] });
  }
  persistAndBroadcast();
  res.json({ ok: true, name, [kind]: store.options[kind] });
});

app.get('/api/delivery-inventory', (_req, res) => {
  res.json({
    vehicles: store.vehicles,
    dashboard: buildDashboard()
  });
});

app.delete('/api/delivery-inventory', (_req, res) => {
  const options = store.options || defaultOptions();
  store = emptyStore();
  store.options = options;
  ensureOptions();
  persistAndBroadcast();
  res.json({ dashboard: buildDashboard() });
});

app.post('/api/delivery-inventory/upload', (req, res) => {
  try {
    const { fileData, filename } = req.body || {};
    if (!fileData) return res.status(400).json({ error: 'الملف مطلوب' });
    const buffer = parseDataUrl(fileData);
    const parsed = parseSalesWorkbook(buffer, filename);
    if (!parsed.vehicles.length) {
      return res.status(400).json({ error: 'لم يتم العثور على أرقام شاسيه في الملف' });
    }
    const hasDrafts = Array.isArray(parsed.drafts) && parsed.drafts.length > 0;
    const hasQueue = Array.isArray(parsed.queue) && parsed.queue.length > 0;
    const refresh = applyParsedInventory(parsed, {
      replaceDrafts: Boolean(parsed.isExport && hasDrafts),
      replaceQueue: Boolean(parsed.isExport && hasQueue),
      uploadedBy: 'coordinator',
      uploadedByName: 'Coordinator',
    });
    const teamSync = syncHubVehiclesToDeliveryTeam(parsed.vehicles || []);
    persistAndBroadcast();
    res.json({
      imported: parsed.vehicles.length,
      vehicles: parsed.vehicles.slice(0, 200),
      draftsImported: (parsed.drafts || []).length,
      queueImported: (parsed.queue || []).length,
      companiesFromDrafts: refresh.draftsApplied?.assigned || 0,
      draftsByCompany: refresh.draftsApplied?.byCompany || (hasDrafts ? computeDraftsByCompany() : {}),
      teamCarriersFromDrafts: refresh.teamDraftCarriers || null,
      isExport: Boolean(parsed.isExport),
      sheetName: parsed.sheetName,
      queueRefreshed: refresh.total,
      matchedUpdated: refresh.matched,
      notInNewFile: refresh.missing,
      deliveryTeamSync: teamSync,
      rawStatus: getHubRawStatus(),
    });
  } catch (err) {
    console.error('[upload]', err);
    res.status(500).json({ error: err.message || 'فشل رفع الملف' });
  }
});

/**
 * Admin restore from delivery_export_*.xlsx
 * (Vehicle Inventory + Print Drafts + Coordinator Queue).
 */
app.post('/api/delivery-inventory/restore-export', (req, res) => {
  try {
    const { fileData, filename } = req.body || {};
    if (!fileData) return res.status(400).json({ error: 'ملف التصدير مطلوب' });
    const buffer = parseDataUrl(fileData);
    return finishRestoreExport(buffer, filename || 'delivery_export.xlsx', res);
  } catch (err) {
    console.error('[restore-export]', err);
    res.status(500).json({ error: err.message || 'فشل استيراد الأرشيف' });
  }
});

/**
 * Merge Proforma / Invoice (+ delivery note) dates from Sales Raw onto existing
 * inventory by VIN — keeps drafts/queue intact.
 */
app.post('/api/delivery-inventory/merge-dates', (req, res) => {
  try {
    const { fileData, filename } = req.body || {};
    if (!fileData) return res.status(400).json({ error: 'ملف Sales Raw مطلوب' });
    const buffer = parseDataUrl(fileData);
    const parsed = parseSalesWorkbook(buffer, filename || 'Sales Raw Data.xlsx', { preferSalesRaw: true });
    if (parsed.isExport) {
      return res.status(400).json({
        error: 'ارفع ملف Sales Raw (ليس delivery_export) لتحديث تواريخ البروفورما/الفاتورة'
      });
    }
    if (!parsed.vehicles.length) {
      return res.status(400).json({ error: 'لم يتم العثور على مركبات في الملف' });
    }

    const incoming = new Map(parsed.vehicles.map((v) => [normVin(v.vin), v]));
    let updated = 0;
    let added = 0;
    const seen = new Set();

    store.vehicles = store.vehicles.map((v) => {
      const vin = normVin(v.vin);
      seen.add(vin);
      const src = incoming.get(vin);
      if (!src) return v;
      updated += 1;
      return {
        ...v,
        proformaDate: src.proformaDate || v.proformaDate || '',
        invoiceDate: src.invoiceDate || v.invoiceDate || '',
        deliveryNoteDate: src.deliveryNoteDate || v.deliveryNoteDate || '',
        customerName: v.customerName || src.customerName || '',
        phone: src.phone || v.phone || '',
        product: v.product || src.product || '',
        model: v.model || src.model || '',
        gt: v.gt || src.gt || '',
        location: v.location || src.location || '',
        plate: v.plate || src.plate || ''
      };
    });

    for (const [vin, src] of incoming) {
      if (seen.has(vin)) continue;
      store.vehicles.push(src);
      added += 1;
    }

    store.meta = {
      ...store.meta,
      datesMergedFrom: parsed.filename || filename || 'Sales Raw',
      datesMergedAt: new Date().toISOString()
    };
    const refresh = refreshQueueFromVehicles();
    persistAndBroadcast();
    res.json({
      ok: true,
      updated,
      added,
      withProforma: store.vehicles.filter((v) => v.proformaDate).length,
      withInvoice: store.vehicles.filter((v) => v.invoiceDate).length,
      totalVehicles: store.vehicles.length,
      queueRefreshed: refresh.total
    });
  } catch (err) {
    console.error('[merge-dates]', err);
    res.status(500).json({ error: err.message || 'فشل دمج التواريخ' });
  }
});

/** Paste Excel cells (TSV/CSV) → same inventory parse as file upload. */
app.post('/api/delivery-inventory/paste', (req, res) => {
  try {
    const text = req.body?.text;
    const filename = req.body?.filename || 'pasted-excel.tsv';
    const parsed = parseSalesText(text, filename);
    if (!parsed.vehicles.length && !(parsed.drafts || []).length) {
      return res.status(400).json({ error: 'لم يتم العثور على أرقام شاسيه في النص الملصق' });
    }
    if (!parsed.vehicles.length && (parsed.drafts || []).length) {
      // Drafts-only paste: keep existing vehicles, replace drafts
      store.drafts = parsed.drafts.slice(0, MAX_DRAFTS);
      persistAndBroadcast();
      return res.json({
        imported: 0,
        vehicles: [],
        draftsImported: parsed.drafts.length,
        queueImported: 0,
        isExport: true,
        sheetName: parsed.sheetName
      });
    }
    const refresh = applyParsedInventory(parsed);
    persistAndBroadcast();
    res.json({
      imported: parsed.vehicles.length,
      vehicles: parsed.vehicles,
      draftsImported: (parsed.drafts || []).length,
      queueImported: (parsed.queue || []).length,
      isExport: Boolean(parsed.isExport),
      sheetName: parsed.sheetName,
      queueRefreshed: refresh.total,
      matchedUpdated: refresh.matched,
      notInNewFile: refresh.missing
    });
  } catch (err) {
    console.error('[paste]', err);
    res.status(500).json({ error: err.message || 'فشل قراءة البيانات الملصقة' });
  }
});

/**
 * Create print drafts (مذكرة ترحيل) from inventory / selected VINs.
 * Groups by customer name, max 10 cars per PDF draft.
 */
app.post('/api/delivery-inventory/create-pdf-drafts', (req, res) => {
  try {
    const vins = Array.isArray(req.body?.vins)
      ? req.body.vins.map(normVin).filter(Boolean)
      : null;
    let vehicles = store.vehicles.slice();
    if (vins && vins.length) {
      const want = new Set(vins);
      vehicles = vehicles.filter((v) => want.has(normVin(v.vin)));
    }
    if (!vehicles.length) {
      return res.status(400).json({
        error: vins?.length
          ? 'لم يتم العثور على الشاسيه المحدد في المخزون'
          : 'لا توجد بيانات مركبات — الصق أو ارفع Excel أولاً'
      });
    }
    const created = createPdfDraftsFromVehicles(vehicles, { assignedTo: 'admin' });
    persistAndBroadcast();
    res.json({
      created: created.length,
      drafts: created,
      draftsTotal: store.drafts.length
    });
  } catch (err) {
    console.error('[create-pdf-drafts]', err);
    res.status(500).json({ error: err.message || 'فشل توليد مسودات PDF' });
  }
});

app.get('/api/delivery-inventory/vehicles', (req, res) => {
  const searchRaw = String(req.query.search || '').trim();
  const tokens = searchRaw
    .toUpperCase()
    .split(/[\s,;/|]+/)
    .map((t) => t.replace(/[^A-Z0-9\u0600-\u06FF]/gi, ''))
    .filter((t) => t.length >= 1);
  const limit = Math.min(Number(req.query.limit) || 80, 200);
  const exclude = new Set(
    String(req.query.exclude || '')
      .split(',')
      .map(normVin)
      .filter(Boolean)
  );
  let list = store.vehicles.filter((v) => {
    const vin = normVin(v.vin);
    if (!vin || exclude.has(vin)) return false;
    if (!tokens.length) return true;
    const hay = [
      vin,
      v.product,
      v.model,
      v.plate,
      v.gt,
      v.location,
      v.phone,
      v.customerName,
      v.userName,
      v.salesAdvisor,
      v.invoiceOwner,
      v.salesOrder,
      v.salesType,
      v.proformaDate,
      v.color,
    ].map((x) => String(x || '').toUpperCase()).join(' ');
    const compact = hay.replace(/[^A-Z0-9\u0600-\u06FF]/gi, '');
    return tokens.every((t) => hay.includes(t) || compact.includes(t.replace(/[^A-Z0-9\u0600-\u06FF]/gi, '')));
  });
  list = list.slice(0, limit);
  res.json({ vehicles: list });
});

app.get('/api/delivery-coordinator/queue', (req, res) => {
  const admin = String(req.query.admin || '') === '1';
  const username = String(req.query.username || '').trim();

  // Always serve a unique VIN list enriched from the latest raw inventory
  const deduped = dedupeQueue(store.queue);
  if (deduped.length !== store.queue.length) {
    store.queue = deduped;
    saveStore();
  }

  // Backfill warehouse delivery label from warehouse drafts
  const warehouseVins = new Set();
  for (const d of store.drafts || []) {
    if (!isWarehouseDraftPayload(d.payload || {})) continue;
    const list = [
      ...(Array.isArray(d.vins) ? d.vins : []),
      d.vin,
      ...((d.payload && d.payload.vins) || [])
    ];
    list.forEach((v) => {
      const n = normVin(v);
      if (n) warehouseVins.add(n);
    });
  }
  for (const item of store.queue) {
    if (item.agentStatus === 'delivered' && !item.deliveryMode && warehouseVins.has(normVin(item.vin))) {
      item.deliveryMode = 'warehouse';
    }
  }

  // Heal بدون شركة from Print Drafts already in store (archive restore / prior import)
  const forCoordinator = String(req.query.coordinator || '') === '1';
  if ((admin || forCoordinator) && Array.isArray(store.drafts) && store.drafts.length) {
    const heal = applyCompaniesFromPrintDrafts(store.drafts, { onlyUnassigned: true });
    const teamDraftCarriers = syncPrintDraftCompaniesToDeliveryTeam(store.drafts);
    if (heal.assigned || (teamDraftCarriers && (teamDraftCarriers.updated || teamDraftCarriers.cleared))) {
      persistAndBroadcast();
    }
  }

  // Pull Delivery Team الناقل / مدينة الترحيل onto coordinator boards (throttled)
  if (admin || forCoordinator) {
    try {
      const nowMs = Date.now();
      if (!global.__lastTeamPullAt || nowMs - global.__lastTeamPullAt > 20_000) {
        global.__lastTeamPullAt = nowMs;
        syncTeamRawToHubInventory(deliveryTeamStore);
      }
    } catch (err) {
      console.error('[coordinator] team→hub sync failed:', err.message || err);
    }
  }

  let queue = store.queue.map(enrichQueueItem);

  // Agents also see display-status cars (from ياسين) to convert into a delivery note
  if (!admin && username) {
    queue = queue.filter(
      (q) => q.status === 'available'
        || q.assignedTo === username
        || q.agentStatus === 'display'
        || normalizeVehicleStatus(q.vehicleStatus) === 'display'
    );
  }

  // Coordinator page: hide تم الترحيل from prior months (from the 1st of each new month).
  // Admin dashboard keeps full history (do not pass coordinator=1).
  if (forCoordinator) {
    queue = queue.filter((q) => !isPriorMonthDelivered(q));
  }

  if (admin) {
    ensureWarehouseStock();
    ensureShowroomParking();
    return res.json({
      queue,
      stats: computeStats(),
      draftsByCompany: computeDraftsByCompany(),
      drafts: store.drafts,
      deliveryNoteStats: computeDeliveryNoteStats(store.drafts || []),
      manualVehicles: store.manualVehicles || [],
      warehouseStock: store.warehouseStock.filter((e) => e.status === 'in').map(enrichWarehouseEntry),
      warehouseZones: warehouseOccupancy(),
      showroomParking: store.showroomParking.filter((e) => e.status === 'in').map(enrichShowroomParkingEntry),
      showroomParkingOccupancy: showroomParkingOccupancy(),
      rawUploaded: Boolean(store.vehicles.length || store.meta.uploadedAt),
      rawStatus: getHubRawStatus(),
    });
  }

  if (forCoordinator) {
    ensureWarehouseStock();
    ensureShowroomParking();
    return res.json({
      queue,
      stats: computeStats(),
      draftsByCompany: computeDraftsByCompany(),
      warehouseStock: store.warehouseStock.filter((e) => e.status === 'in').map(enrichWarehouseEntry),
      warehouseZones: warehouseOccupancy(),
      showroomParking: store.showroomParking.filter((e) => e.status === 'in').map(enrichShowroomParkingEntry),
      showroomParkingOccupancy: showroomParkingOccupancy(),
      rawUploaded: Boolean(store.vehicles.length || store.meta.uploadedAt),
      rawStatus: getHubRawStatus(),
    });
  }

  res.json({ queue });
});

function draftBranchTo(draft) {
  return String((draft?.payload || {}).branch_to || draft?.location || '').trim();
}

function queueLooksAutomall(item) {
  if (!item) return false;
  if (isAutomallCity(item.plannedBranch)) return true;
  if (isAutomallCity(item.deliveryCity)) return true;
  if (isAutomallCity(item.location)) return true;
  // Vehicle raw location / GT sometimes holds destination
  const vin = normVin(item.vin);
  const veh = vehicleIndex().get(vin);
  if (veh && (isAutomallCity(veh.location) || isAutomallCity(veh.gt))) return true;
  return false;
}

/** Yassin Automall board: printed memos to اوتومول + pending (unprinted) Automall cars. */
function buildAutomallBoard() {
  const printed = [];
  const printedVinSet = new Set();

  for (const draft of store.drafts || []) {
    if (!isAutomallCity(draftBranchTo(draft))) continue;
    const isDisplay = Boolean(draft.showroomDisplay) || isShowroomDraftPayload(draft.payload)
      || normalizeVehicleStatus(draft.vehicleStatus || draft.payload?.vehicleStatus) === 'display';
    if (isDisplay) continue;
    const vins = collectDraftVins(draft.payload, [draft.vin, ...(Array.isArray(draft.vins) ? draft.vins : [])]);
    vins.forEach((vin) => {
      if (!vin) return;
      printedVinSet.add(vin);
      const q = findQueueItem(vin);
      printed.push({
        vin,
        printed: true,
        status: 'printed',
        product: draft.product || draft.model || q?.product || '',
        company: String(draft.payload?.company_rep || draft.customerName || q?.deliveryCompany || '').trim(),
        city: AUTOMALL_CITY_LABEL,
        assignedTo: draft.assignedTo || draft.entryAgent || '',
        deliveryNoteNumber: draft.deliveryNoteNumber || draft.payload?.deliveryNoteNumber || '',
        draftId: draft.id || '',
        printedAt: draft.printedAt || '',
        agentStatus: q?.agentStatus || 'delivered'
      });
    });
  }

  const pending = [];
  const pendingSeen = new Set();

  for (const raw of store.queue || []) {
    const item = enrichQueueItem(raw);
    const vin = normVin(item.vin);
    if (!vin || pendingSeen.has(vin)) continue;
    if (item.agentStatus === 'delivered') continue;
    if (printedVinSet.has(vin)) continue;
    if (!queueLooksAutomall(item)) continue;
    pendingSeen.add(vin);
    pending.push({
      vin,
      printed: false,
      status: 'pending',
      product: item.product || item.model || '',
      company: String(item.deliveryCompany || item.company || '').trim(),
      city: AUTOMALL_CITY_LABEL,
      assignedTo: item.assignedTo || '',
      agentStatus: item.agentStatus || item.status || '',
      plannedBranch: item.plannedBranch || item.deliveryCity || item.location || AUTOMALL_CITY_LABEL,
      draftId: '',
      deliveryNoteNumber: ''
    });
  }

  // Display Automall drafts still needing a delivery note
  for (const draft of store.drafts || []) {
    if (!isAutomallCity(draftBranchTo(draft))) continue;
    const isDisplay = Boolean(draft.showroomDisplay) || isShowroomDraftPayload(draft.payload)
      || normalizeVehicleStatus(draft.vehicleStatus || draft.payload?.vehicleStatus) === 'display';
    if (!isDisplay) continue;
    const vins = collectDraftVins(draft.payload, [draft.vin, ...(Array.isArray(draft.vins) ? draft.vins : [])]);
    vins.forEach((vin) => {
      if (!vin || pendingSeen.has(vin) || printedVinSet.has(vin)) return;
      const q = findQueueItem(vin);
      if (q && q.agentStatus === 'delivered') return;
      pendingSeen.add(vin);
      pending.push({
        vin,
        printed: false,
        status: 'pending',
        product: draft.product || draft.model || q?.product || '',
        company: String(draft.payload?.company_rep || draft.customerName || q?.deliveryCompany || '').trim(),
        city: AUTOMALL_CITY_LABEL,
        assignedTo: draft.assignedTo || q?.assignedTo || '',
        agentStatus: q?.agentStatus || 'display',
        plannedBranch: AUTOMALL_CITY_LABEL,
        draftId: draft.id || '',
        deliveryNoteNumber: draft.deliveryNoteNumber || ''
      });
    });
  }

  printed.sort((a, b) => String(b.printedAt || '').localeCompare(String(a.printedAt || '')));
  pending.sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
  return {
    city: AUTOMALL_CITY_LABEL,
    printed,
    pending,
    stats: {
      printed: printed.length,
      pending: pending.length,
      total: printed.length + pending.length
    }
  };
}

app.get('/api/delivery-coordinator/automall-board', (req, res) => {
  const username = String(req.query.username || '').trim();
  const password = String(req.query.password || '');
  if (username) {
    const auth = authenticateAgent(username, password);
    if (!auth.ok) return res.status(401).json({ error: auth.error });
  }
  res.json(buildAutomallBoard());
});

app.post('/api/delivery-coordinator/planned-branch', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });
  const vin = normVin(req.body?.vin);
  const branch = String(req.body?.branch || req.body?.branch_to || req.body?.city || '').trim();
  if (!vin) return res.status(400).json({ error: 'الشاسيه مطلوب' });
  let item = findQueueItem(vin);
  if (!item) {
    const veh = resolveVehicleForSubmit(vin) || vehicleIndex().get(vin);
    item = enrichFromVehicle({
      vin,
      status: 'available',
      agentStatus: '',
      assignedTo: '',
      addedAt: new Date().toISOString(),
      plannedBranch: branch
    }, veh || {});
    store.queue.push(item);
  } else {
    item.plannedBranch = branch;
  }
  syncCoordinatorAssignmentsToDeliveryTeam([item], { by: 'coordinator-branch' });
  persistAndBroadcast();
  res.json({ ok: true, item: enrichQueueItem(item), automall: isAutomallCity(branch) });
});

app.post('/api/delivery-coordinator/submit-vins', (req, res) => {
  const teamHasVehicles = deliveryTeamStore
    && typeof deliveryTeamStore.allVehicles === 'function'
    && (deliveryTeamStore.allVehicles() || []).length > 0;
  if (!store.vehicles.length && !teamHasVehicles) {
    return res.status(400).json({ error: 'ارفع البيانات الخام (Excel) أولاً قبل إضافة الشاسيه' });
  }

  const vins = Array.isArray(req.body?.vins) ? req.body.vins : [];
  const plannedDeliveryMode = normalizePlannedDeliveryMode(
    req.body?.plannedDeliveryMode || req.body?.deliveryMode || req.body?.deliveryType
  );
  if (!plannedDeliveryMode) {
    return res.status(400).json({ error: 'اختر نوع التسليم: ترحيل أو مستودع' });
  }

  ensureOptions();
  let deliveryCompany = String(req.body?.company || req.body?.deliveryCompany || req.body?.company_rep || '').trim();
  if (plannedDeliveryMode === 'warehouse') {
    deliveryCompany = deliveryCompany || 'مستودع الهاتفية';
  } else if (!deliveryCompany) {
    return res.status(400).json({ error: 'اختر شركة التوصيل للشاسيه' });
  }

  // Keep company in options list if new
  if (deliveryCompany && plannedDeliveryMode === 'memo') {
    const exists = (store.options.companies || []).some(
      (x) => String(x).toLowerCase() === deliveryCompany.toLowerCase()
    );
    if (!exists) {
      store.options.companies = uniqueSorted([...(store.options.companies || []), deliveryCompany]);
    }
  }

  store.queue = dedupeQueue(store.queue);
  let added = 0;
  let reassigned = 0;
  let skipped = 0;
  const missingVins = [];
  const alreadyInWarehouse = [];
  const conflicts = [];
  const alreadySameCompany = [];
  const syncedItems = [];
  const forceReassign = Boolean(req.body?.forceReassign || req.body?.allowReassign);
  const seenBatch = new Set();
  const now = new Date().toISOString();

  for (const raw of vins) {
    const vin = normVin(raw);
    if (!vin) {
      skipped += 1;
      continue;
    }
    if (seenBatch.has(vin)) {
      skipped += 1;
      continue;
    }
    seenBatch.add(vin);

    const existingItem = findQueueItem(vin);
    if (existingItem) {
      const prevCompany = String(existingItem.deliveryCompany || existingItem.company || '').trim();
      const sameCompany = prevCompany
        && deliveryCompany
        && prevCompany.toLowerCase() === deliveryCompany.toLowerCase();

      // No company yet → always open for assign
      if (isUnassignedDeliveryCompany(existingItem) && deliveryCompany) {
        existingItem.deliveryCompany = deliveryCompany;
        existingItem.company = deliveryCompany;
        existingItem.plannedDeliveryMode = plannedDeliveryMode;
        reassigned += 1;
        syncedItems.push(existingItem);
        const wh = findWarehouseInStock(vin);
        if (wh) {
          alreadyInWarehouse.push({ vin, slot: wh.slot, zone: wh.zone });
        }
        continue;
      }

      // Already on this company
      if (sameCompany) {
        alreadySameCompany.push({ vin, company: prevCompany });
        skipped += 1;
        syncedItems.push(existingItem);
        continue;
      }

      // Duplicate in another company — reassign only if coordinator confirmed
      if (forceReassign && deliveryCompany) {
        recordQueueCompanyChange(existingItem, deliveryCompany);
        existingItem.deliveryCompany = deliveryCompany;
        existingItem.company = deliveryCompany;
        existingItem.plannedDeliveryMode = plannedDeliveryMode;
        reassigned += 1;
        syncedItems.push(existingItem);
        const wh = findWarehouseInStock(vin);
        if (wh) {
          alreadyInWarehouse.push({ vin, slot: wh.slot, zone: wh.zone });
        }
        continue;
      }

      conflicts.push({
        vin,
        company: prevCompany || 'بدون شركة',
        status: existingItem.status || '',
        assignedTo: existingItem.assignedTo || ''
      });
      skipped += 1;
      continue;
    }

    const veh = resolveVehicleForSubmit(vin);
    if (!veh) {
      missingVins.push(vin);
      skipped += 1;
      continue;
    }

    const wh = findWarehouseInStock(vin);
    if (wh) {
      alreadyInWarehouse.push({ vin, slot: wh.slot, zone: wh.zone });
    }

    const base = {
      vin,
      status: 'available',
      agentStatus: '',
      assignedTo: '',
      addedAt: now,
      assignedAt: '',
      deliveryCompany,
      plannedDeliveryMode,
      company: deliveryCompany
    };
    const row = enrichFromVehicle(base, veh);
    store.queue.push(row);
    syncedItems.push(row);
    added += 1;
  }

  const teamSync = syncCoordinatorAssignmentsToDeliveryTeam(syncedItems, { by: 'coordinator-submit' });
  persistAndBroadcast();
  res.json({
    added,
    reassigned,
    skipped,
    notInInventory: missingVins.length,
    missingVins,
    alreadyInWarehouse,
    conflicts,
    alreadySameCompany,
    forceReassign,
    deliveryCompany,
    plannedDeliveryMode,
    teamSync
  });
});

/** Update company / planned delivery mode for available (or any) queue VINs. */
app.post('/api/delivery-coordinator/assign-meta', (req, res) => {
  const vins = Array.isArray(req.body?.vins) ? req.body.vins : [req.body?.vin];
  const plannedDeliveryMode = normalizePlannedDeliveryMode(
    req.body?.plannedDeliveryMode || req.body?.deliveryMode || req.body?.deliveryType
  );
  if (!plannedDeliveryMode) {
    return res.status(400).json({ error: 'اختر نوع التسليم: ترحيل أو مستودع' });
  }

  ensureOptions();
  let deliveryCompany = String(req.body?.company || req.body?.deliveryCompany || req.body?.company_rep || '').trim();
  if (plannedDeliveryMode === 'warehouse') {
    deliveryCompany = deliveryCompany || 'مستودع الهاتفية';
  } else if (!deliveryCompany) {
    return res.status(400).json({ error: 'اختر شركة التوصيل' });
  }

  if (deliveryCompany && plannedDeliveryMode === 'memo') {
    const exists = (store.options.companies || []).some(
      (x) => String(x).toLowerCase() === deliveryCompany.toLowerCase()
    );
    if (!exists) {
      store.options.companies = uniqueSorted([...(store.options.companies || []), deliveryCompany]);
    }
  }

  const updated = [];
  const missing = [];
  for (const raw of vins) {
    const vin = normVin(raw);
    if (!vin) continue;
    const item = findQueueItem(vin);
    if (!item) {
      missing.push(vin);
      continue;
    }
    recordQueueCompanyChange(item, deliveryCompany);
    item.plannedDeliveryMode = plannedDeliveryMode;
    item.deliveryCompany = deliveryCompany;
    item.company = deliveryCompany;
    updated.push(enrichQueueItem(item));
  }
  if (!updated.length) return res.status(404).json({ error: 'لم يتم تحديث أي شاسيه', missing });
  const teamSync = syncCoordinatorAssignmentsToDeliveryTeam(
    updated.map((u) => findQueueItem(u.vin)).filter(Boolean),
    { by: 'coordinator-assign-meta' }
  );
  persistAndBroadcast();
  res.json({ ok: true, updated, missing, deliveryCompany, plannedDeliveryMode, teamSync });
});

/**
 * تعيين تلقائي لسيارات بدون شركة:
 * 1) الناقل من Delivery Team → لوحة الشركة
 * 2) مسودات الطباعة → بدون شركة فقط
 */
app.post('/api/delivery-coordinator/auto-assign-unassigned', (req, res) => {
  try {
    ensureOptions();
    const beforeUnassigned = (store.queue || []).filter((q) => isUnassignedDeliveryCompany(q)).length;

    // Force team pull (bypass 20s throttle on queue GET)
    global.__lastTeamPullAt = 0;
    const teamPull = syncTeamRawToHubInventory(deliveryTeamStore);
    const fromTeam = (teamPull && teamPull.carriers) || { added: 0, reassigned: 0, skipped: 0, same: 0 };

    let fromDrafts = { assigned: 0, created: 0 };
    let draftCarriers = null;
    if (Array.isArray(store.drafts) && store.drafts.length) {
      fromDrafts = applyCompaniesFromPrintDrafts(store.drafts, { onlyUnassigned: true }) || fromDrafts;
      draftCarriers = syncPrintDraftCompaniesToDeliveryTeam(store.drafts);
    }

    const afterUnassigned = (store.queue || []).filter((q) => isUnassignedDeliveryCompany(q)).length;
    const assignedNow = Math.max(0, beforeUnassigned - afterUnassigned);

    persistAndBroadcast();
    res.json({
      ok: true,
      beforeUnassigned,
      afterUnassigned,
      assignedNow,
      fromTeam: {
        added: fromTeam.added || 0,
        reassigned: fromTeam.reassigned || 0,
        same: fromTeam.same || 0,
        skipped: fromTeam.skipped || 0,
      },
      fromDrafts: {
        assigned: fromDrafts.assigned || 0,
        created: fromDrafts.created || 0,
      },
      draftCarriers,
      remainingUnassigned: afterUnassigned,
    });
  } catch (err) {
    console.error('[coordinator] auto-assign-unassigned failed:', err);
    res.status(500).json({ error: err.message || 'فشل التعيين التلقائي' });
  }
});

app.post('/api/delivery-coordinator/claim', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  const vin = normVin(req.body?.vin);
  const agentStatus = String(req.body?.agentStatus || 'in_stock').trim() || 'in_stock';
  const item = findQueueItem(vin);
  if (!item) return res.status(404).json({ error: 'الشاسيه غير موجود في القائمة' });
  if (item.status !== 'available' && item.assignedTo && item.assignedTo !== auth.username) {
    return res.status(409).json({ error: 'الشاسيه محجوز لموظف آخر' });
  }

  item.status = 'claimed';
  item.agentStatus = agentStatus;
  item.assignedTo = auth.username;
  item.assignedAt = new Date().toISOString();
  persistAndBroadcast();
  res.json({ item: enrichQueueItem(item) });
});

/**
 * Agent shortcut: type any VIN + company → put on queue as memo → open & print.
 * Does not require the VIN to exist in Sales Raw / inventory.
 */
app.post('/api/delivery-coordinator/agent-quick-vin', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  const vin = normVin(req.body?.vin);
  if (!vin || vin.length < 6) {
    return res.status(400).json({ error: 'أدخل رقم شاسيه صحيح (VIN)' });
  }

  let deliveryCompany = String(
    req.body?.company || req.body?.deliveryCompany || req.body?.company_rep || ''
  ).trim();
  if (!deliveryCompany) {
    return res.status(400).json({ error: 'اختر الشركة' });
  }

  ensureOptions();
  const companyExists = (store.options.companies || []).some(
    (x) => String(x).toLowerCase() === deliveryCompany.toLowerCase()
  );
  if (!companyExists) {
    store.options.companies = uniqueSorted([...(store.options.companies || []), deliveryCompany]);
  }

  const veh = resolveVehicleForSubmit(vin);
  const now = new Date().toISOString();
  let item = findQueueItem(vin);
  let created = false;

  if (!item) {
    item = enrichFromVehicle({
      vin,
      status: 'available',
      agentStatus: '',
      assignedTo: '',
      addedAt: now,
      assignedAt: '',
      deliveryCompany,
      company: deliveryCompany,
      plannedDeliveryMode: 'memo',
      entryAgent: auth.username,
    }, veh || {});
    store.queue.push(item);
    created = true;
  } else {
    const prevCompany = String(item.deliveryCompany || item.company || '').trim();
    if (
      prevCompany
      && !isUnassignedDeliveryCompany(item)
      && prevCompany.toLowerCase() !== deliveryCompany.toLowerCase()
    ) {
      recordQueueCompanyChange(item, deliveryCompany);
    }
    item.deliveryCompany = deliveryCompany;
    item.company = deliveryCompany;
    item.plannedDeliveryMode = 'memo';
    if (veh) {
      if (!item.product && (veh.product || veh.model)) item.product = veh.product || veh.model || '';
      if (!item.model && (veh.model || veh.product)) item.model = veh.model || veh.product || '';
      if (!item.customerName && veh.customerName) item.customerName = veh.customerName;
      if (!item.phone && veh.phone) item.phone = veh.phone;
      if (!item.gt && veh.gt) item.gt = veh.gt;
      if (!item.location && veh.location) item.location = veh.location;
    }
  }

  syncCoordinatorAssignmentsToDeliveryTeam([item], { by: auth.username || 'agent-quick' });
  persistAndBroadcast();
  res.json({
    ok: true,
    created,
    item: enrichQueueItem(item),
  });
});

app.post('/api/delivery-coordinator/set-status', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  const vin = normVin(req.body?.vin);
  const agentStatus = String(req.body?.agentStatus || '').trim();
  if (!agentStatus) return res.status(400).json({ error: 'الحالة مطلوبة' });

  const item = findQueueItem(vin);
  if (!item) return res.status(404).json({ error: 'الشاسيه غير موجود' });
  if (item.assignedTo && item.assignedTo !== auth.username) {
    return res.status(403).json({ error: 'غير مسموح — الشاسيه مع موظف آخر' });
  }

  item.status = 'claimed';
  item.agentStatus = agentStatus;
  item.assignedTo = auth.username;
  persistAndBroadcast();
  res.json({ item: enrichQueueItem(item) });
});

app.post('/api/delivery-coordinator/release', (req, res) => {
  const vin = normVin(req.body?.vin);
  const item = findQueueItem(vin);
  if (!item) return res.status(404).json({ error: 'الشاسيه غير موجود' });

  item.status = 'available';
  item.agentStatus = '';
  item.assignedTo = '';
  item.assignedAt = '';
  persistAndBroadcast();
  res.json({ ok: true, item: enrichQueueItem(item) });
});

app.post('/api/delivery-coordinator/complete-print', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  const draftPayload = req.body?.draft || {};
  const primaryVin = normVin(req.body?.vin);
  const fromBody = Array.isArray(req.body?.vins) ? req.body.vins : [];
  const vins = collectDraftVins(draftPayload, [primaryVin, ...fromBody]);
  if (!vins.length) return res.status(400).json({ error: 'الشاسيه مطلوب' });

  let showroomDisplay = Boolean(
    req.body?.showroomDisplay
    || isShowroomDraftPayload(draftPayload)
  );
  // ياسين default remains showroom unless payload sets delivery status
  if (auth.username === SHOWROOM_AGENT) {
    const vs = normalizeVehicleStatus(draftPayload.vehicleStatus || req.body?.vehicleStatus);
    if (vs === 'delivery') showroomDisplay = false;
    else if (vs === 'display' || !vs) showroomDisplay = true;
  }
  const warehouseDelivery = !showroomDisplay && isWarehouseDraftPayload(draftPayload);
  const vehicleStatus = normalizeVehicleStatus(draftPayload.vehicleStatus || req.body?.vehicleStatus)
    || (showroomDisplay ? 'display' : 'delivery');

  const statusPaper = vehicleStatusPaperLabel(vehicleStatus);
  if (statusPaper) {
    const tag = `الحالة / Status: ${statusPaper}`;
    const prev = String(draftPayload.attachments || '').trim();
    if (!prev.includes(tag)) {
      draftPayload.attachments = [prev, tag].filter(Boolean).join('\n');
    }
    draftPayload.vehicleStatus = vehicleStatus;
    draftPayload.vehicle_status_label = statusPaper;
  }

  const carMetaByVin = new Map();
  (Array.isArray(draftPayload.cars) ? draftPayload.cars : []).forEach((c) => {
    const vin = normVin(c?.chassis || c?.vin);
    if (!vin) return;
    carMetaByVin.set(vin, {
      product: String(c.model || '').trim(),
      model: String(c.model || '').trim(),
      plate: String(c.plate || '').trim()
    });
  });

  const convertingDisplay = vins.some((vin) => {
    const item = findQueueItem(vin);
    return item && (item.agentStatus === 'display' || normalizeVehicleStatus(item.vehicleStatus) === 'display');
  });

  const { deliveredItems, blocked } = markVinsDelivered(vins, {
    assignedTo: auth.username,
    warehouseDelivery,
    showroomDisplay,
    vehicleStatus,
    // Allow agents to convert display cars into a new delivery note
    forceAssign: showroomDisplay || convertingDisplay || auth.username === SHOWROOM_AGENT,
    carMetaByVin
  });
  if (blocked.length) {
    const b = blocked[0];
    return res.status(403).json({
      error: `غير مسموح — الشاسيه ${b.vin} مع موظف آخر (${b.assignedTo})`
    });
  }
  if (!deliveredItems.length) {
    return res.status(400).json({ error: 'لم يتم ترحيل أي شاسيه' });
  }

  const primary = deliveredItems[0];
  const typedCompany = String(draftPayload.company_rep || '').trim();
  const assignedCompanyHint = String(
    draftPayload.assigned_company
    || draftPayload.company_changed_from
    || ''
  ).trim();
  const companyChanges = applyAgentCompanyChange(vins, typedCompany, {
    warehouseDelivery,
    showroomDisplay,
    assignedHint: assignedCompanyHint,
  });
  // Prefer queue-recorded change; fall back to form hint if queue had no prior company
  let changeFrom = companyChanges[0]?.from || '';
  let changeTo = companyChanges[0]?.to || '';
  if (
    !changeFrom
    && assignedCompanyHint
    && typedCompany
    && !sameCompanyName(assignedCompanyHint, typedCompany)
    && !warehouseDelivery
    && !showroomDisplay
  ) {
    changeFrom = assignedCompanyHint;
    changeTo = typedCompany;
    const nowIso = new Date().toISOString();
    for (const vin of vins) {
      const item = findQueueItem(vin);
      if (!item) continue;
      if (!item.companyChangedFrom) {
        item.companyChangedFrom = changeFrom;
        item.companyChangedTo = changeTo;
        item.companyChangedAt = nowIso;
      }
      item.deliveryCompany = typedCompany;
      item.company = typedCompany;
    }
  }
  if (changeFrom && changeTo) {
    draftPayload.company_changed = true;
    draftPayload.company_changed_from = changeFrom;
    draftPayload.company_changed_to = changeTo;
    draftPayload.company_changed_at = new Date().toISOString();
    draftPayload.company_changes = companyChanges.length
      ? companyChanges
      : vins.map((vin) => ({ vin, from: changeFrom, to: changeTo }));
  }
  const printedBranch = warehouseDelivery
    ? (String(draftPayload.branch_to || '').trim() || 'المستودع')
    : String(draftPayload.branch_to || '').trim();
  // Stamp destination city on queue rows (Automall board + tracking)
  for (const vin of vins) {
    const item = findQueueItem(vin);
    if (!item) continue;
    if (printedBranch) {
      item.deliveryCity = printedBranch;
      item.plannedBranch = printedBranch;
    }
  }
  // Keep Delivery Team الناقل / مدينة الترحيل in sync with printed company + city
  syncCoordinatorAssignmentsToDeliveryTeam(
    vins.map((vin) => findQueueItem(vin)).filter(Boolean),
    { by: 'agent-print' }
  );
  // Do not force auto city — agent must choose branch_to on the form
  const id = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const draft = {
    id,
    printedAt: new Date().toISOString(),
    vin: primary.vin,
    vins,
    product: primary.product || carMetaByVin.get(primary.vin)?.product || '',
    model: primary.model || primary.product || '',
    assignedTo: auth.username,
    customerName: showroomDisplay
      ? (typedCompany || SHOWROOM_SPECIAL_NAME)
      : (typedCompany || draftPayload?.warehouse?.owner_name || primary.customerName || ''),
    plate: primary.plate || '',
    gt: primary.gt || '',
    location: primary.location || '',
    showroomDisplay: Boolean(showroomDisplay),
    vehicleStatus,
    companyChangedFrom: changeFrom || '',
    companyChangedTo: changeTo || '',
    companyChangedAt: (changeFrom && changeTo) ? (draftPayload.company_changed_at || new Date().toISOString()) : '',
    payload: {
      ...draftPayload,
      branch_to: warehouseDelivery
        ? (draftPayload.branch_to || 'المستودع')
        : (draftPayload.branch_to || ''),
      warehouse_group: warehouseDelivery,
      deliveryMode: showroomDisplay ? 'showroom' : (warehouseDelivery ? 'warehouse' : ''),
      showroom_display: Boolean(showroomDisplay),
      showroom_group: Boolean(showroomDisplay),
      showroom_label: showroomDisplay ? SHOWROOM_SPECIAL_NAME : undefined,
      typed_company: showroomDisplay ? typedCompany : undefined,
      assigned_company: assignedCompanyHint || draftPayload.assigned_company || '',
      company_changed: Boolean(changeFrom && changeTo),
      company_changed_from: changeFrom || '',
      company_changed_to: changeTo || '',
      company_changed_at: (changeFrom && changeTo) ? (draftPayload.company_changed_at || new Date().toISOString()) : '',
      vehicleStatus,
      vins
    }
  };
  attachDeliveryNoteMeta(draft, {
    entryAgent: auth.username,
    vehicleStatus,
    branchEntryDate: draftPayload.branchEntryDate || '',
    manualEntry: Boolean(draftPayload.manualEntry)
  });
  archiveDeliveryNoteFile(draft);
  store.drafts.unshift(draft);
  if (store.drafts.length > MAX_DRAFTS) store.drafts.length = MAX_DRAFTS;

  persistAndBroadcast();
  res.json({
    ok: true,
    draftId: id,
    deliveryNoteNumber: draft.deliveryNoteNumber,
    deliveryNoteDate: draft.deliveryNoteDate,
    archivePath: draft.archivePath || null,
    pdfSaved: Boolean(draft.pdfSaved),
    vins,
    deliveredCount: deliveredItems.length,
    companyChanged: Boolean(changeFrom && changeTo),
    companyChangedFrom: changeFrom || '',
    companyChangedTo: changeTo || '',
    showroomDisplay: Boolean(showroomDisplay),
    vehicleStatus,
    statusLabel: showroomDisplay
      ? 'عرض'
      : (warehouseDelivery ? 'تم التسليم في المستودع' : 'تم الترحيل'),
    item: primary,
    items: deliveredItems
  });
});

app.get('/api/delivery-coordinator/drafts/:draftId', (req, res) => {
  const id = String(req.params.draftId || '').trim();
  const draft = store.drafts.find((d) => d.id === id);
  if (!draft) return res.status(404).json({ error: 'المسودة غير موجودة' });
  res.json({ draft });
});

/** Admin edit: update delivery-note draft payload / meta; sync all cars as delivered. */
app.patch('/api/delivery-coordinator/drafts/:draftId', (req, res) => {
  const id = String(req.params.draftId || '').trim();
  const idx = store.drafts.findIndex((d) => d.id === id);
  if (idx < 0) return res.status(404).json({ error: 'المسودة غير موجودة' });

  const body = req.body || {};
  const draft = { ...store.drafts[idx] };
  const markDelivered = body.markDelivered !== false;

  if (body.payload && typeof body.payload === 'object') {
    draft.payload = { ...(draft.payload || {}), ...body.payload };
    if (Array.isArray(body.payload.cars)) {
      draft.payload.cars = body.payload.cars;
    }
  }

  const vins = collectDraftVins(draft.payload, [draft.vin, ...(Array.isArray(draft.vins) ? draft.vins : [])]);
  draft.vins = vins;
  if (!draft.payload || typeof draft.payload !== 'object') draft.payload = {};
  draft.payload.vins = vins;

  const firstCar = (draft.payload.cars || []).find((c) => c && (c.chassis || c.vin));
  if (firstCar?.chassis || firstCar?.vin) {
    draft.vin = normVin(firstCar.chassis || firstCar.vin) || draft.vin;
  }
  if (firstCar?.model) {
    draft.product = firstCar.model;
    draft.model = firstCar.model;
  }
  if (firstCar?.plate != null) draft.plate = firstCar.plate;
  if (draft.payload.company_rep) draft.customerName = draft.payload.company_rep;

  if (body.assignedTo != null) draft.assignedTo = String(body.assignedTo);
  if (body.customerName != null) draft.customerName = String(body.customerName);
  if (body.product != null) {
    draft.product = String(body.product);
    draft.model = String(body.product);
  }
  draft.updatedAt = new Date().toISOString();

  // Prefer explicit mode from admin editor (memo vs warehouse UI).
  let warehouseDelivery = false;
  if (body.deliveryMode === 'warehouse' || body.warehouseDelivery === true) {
    warehouseDelivery = true;
  } else if (body.deliveryMode === 'memo' || body.deliveryMode === '' || body.warehouseDelivery === false) {
    warehouseDelivery = false;
  } else {
    warehouseDelivery = isWarehouseDraftPayload(draft.payload);
  }

  if (!draft.payload || typeof draft.payload !== 'object') draft.payload = {};
  if (warehouseDelivery) {
    draft.payload.warehouse_group = true;
    draft.payload.deliveryMode = 'warehouse';
  } else {
    draft.payload.warehouse_group = false;
    draft.payload.deliveryMode = '';
  }

  let deliveredCount = 0;
  let deliveredItems = [];
  if (markDelivered && vins.length) {
    const result = markVinsDelivered(vins, {
      assignedTo: draft.assignedTo || 'admin',
      warehouseDelivery,
      forceAssign: true
    });
    deliveredItems = result.deliveredItems;
    deliveredCount = deliveredItems.length;
  }

  store.drafts[idx] = draft;
  persistAndBroadcast();
  res.json({
    ok: true,
    draft,
    vins,
    deliveredCount,
    deliveryMode: warehouseDelivery ? 'warehouse' : 'memo',
    statusLabel: warehouseDelivery ? 'تم التسليم في المستودع' : 'تم الترحيل',
    items: deliveredItems
  });
});

app.delete('/api/delivery-coordinator/drafts/:draftId', (req, res) => {
  const id = String(req.params.draftId || '').trim();
  const before = store.drafts.length;
  store.drafts = store.drafts.filter((d) => d.id !== id);
  if (store.drafts.length === before) {
    return res.status(404).json({ error: 'المسودة غير موجودة' });
  }
  persistAndBroadcast();
  res.json({ ok: true, draftsTotal: store.drafts.length });
});

/** Manual vehicle entry (ياسين / showroom admin) — creates a new delivery note. */
app.post('/api/delivery-manual/vehicles', (req, res) => {
  const auth = authenticateAgent(req.body?.username, req.body?.password);
  if (!auth.ok) return res.status(401).json({ error: auth.error });

  const isYassin = auth.username === SHOWROOM_AGENT;
  const isShowroomAdmin = auth.role === 'showroom_admin' || auth.username === SHOWROOM_ADMIN_AGENT;
  if (!isYassin && !isShowroomAdmin) {
    return res.status(403).json({ error: 'الإدخال اليدوي متاح لياسين أو Showroom Admin فقط' });
  }

  const vehicle = String(req.body?.vehicle || req.body?.product || '').trim();
  const vin = normVin(req.body?.vin);
  const model = String(req.body?.model || vehicle || '').trim();
  const plate = String(req.body?.plate || '').trim();
  const branch = String(req.body?.branch || req.body?.branch_to || '').trim();
  const branchEntryDate = normalizeIsoDateOnly(req.body?.branchEntryDate, todayIsoRiyadh());
  const vehicleStatus = normalizeVehicleStatus(req.body?.vehicleStatus);

  if (!vehicle) return res.status(400).json({ error: 'Vehicle / Product مطلوب' });
  if (!vin) return res.status(400).json({ error: 'VIN / Chassis مطلوب' });
  if (!branch) return res.status(400).json({ error: 'Branch مطلوب' });
  if (!branchEntryDate) return res.status(400).json({ error: 'Entry Date مطلوب' });
  if (!vehicleStatus) {
    return res.status(400).json({ error: 'Status مطلوب (display|delivery)' });
  }

  // Showroom admin: only cars currently in the 7 parking places
  let parkingEntry = null;
  if (isShowroomAdmin) {
    parkingEntry = findShowroomParkingInStock(vin);
    if (!parkingEntry) {
      return res.status(403).json({
        error: 'يمكن إصدار مذكرة فقط لسيارات موقف العرض (7 أماكن) الخاصة بهذا الحساب'
      });
    }
  }

  // Ensure branch is available in city options (do not block on list mismatch)
  ensureOptions();
  if (!store.options.cities.some((c) => normalizeOptionName(c) === branch)) {
    store.options.cities = uniqueSorted([...store.options.cities, branch]);
  }

  const isDisplay = vehicleStatus === 'display';
  const today = todayIsoRiyadh();
  const dayName = arabicWeekdayName(today);
  const statusPaper = vehicleStatusPaperLabel(vehicleStatus);
  const carRows = [{ model: model || vehicle, chassis: vin, plate, remarks: statusPaper ? `الحالة: ${statusPaper}` : '' }];
  while (carRows.length < 10) carRows.push(emptyCarSlot());

  const companyLabel = isDisplay
    ? (isShowroomAdmin ? SHOWROOM_PARKING_LABEL : SHOWROOM_SPECIAL_NAME)
    : (String(req.body?.company || '').trim() || '');

  const draftPayload = {
    doc_date: today,
    deliveryNoteDate: today,
    branchEntryDate,
    vehicleStatus,
    vehicle_status_label: statusPaper,
    manualEntry: true,
    entryAgent: auth.username,
    invoice_number: '',
    dep_hour: '',
    dep_minute: '',
    customer_name: auth.username,
    company_rep: companyLabel,
    transfer_date: today,
    corresponding_date: today,
    day_name: dayName,
    trailer_number: '',
    car_count: '1',
    branch_to: branch,
    attachments: statusPaper ? `الحالة / Status: ${statusPaper}` : '',
    cars: carRows,
    vins: [vin],
    showroom_display: isDisplay,
    showroom_group: isDisplay || isShowroomAdmin,
    deliveryMode: isDisplay || isShowroomAdmin ? 'showroom' : 'memo',
    showroom_label: isDisplay || isShowroomAdmin ? (isShowroomAdmin ? SHOWROOM_PARKING_LABEL : SHOWROOM_SPECIAL_NAME) : undefined,
    showroom_parking: Boolean(isShowroomAdmin),
    showroom_parking_slot: parkingEntry?.slot || ''
  };

  const carMetaByVin = new Map([[vin, {
    product: vehicle || parkingEntry?.product,
    model: model || vehicle || parkingEntry?.model,
    plate: plate || parkingEntry?.plate || ''
  }]]);
  const { deliveredItems, blocked } = markVinsDelivered([vin], {
    assignedTo: auth.username,
    warehouseDelivery: false,
    showroomDisplay: isDisplay || isShowroomAdmin,
    vehicleStatus,
    forceAssign: true,
    carMetaByVin
  });
  if (blocked.length) {
    return res.status(403).json({
      error: `غير مسموح — الشاسيه مع موظف آخر (${blocked[0].assignedTo})`
    });
  }

  // Historical vehicle entry (append — never overwrite prior VIN records)
  if (!Array.isArray(store.manualVehicles)) store.manualVehicles = [];
  const vehicleRecord = {
    id: `man_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    vin,
    product: vehicle,
    model: model || vehicle,
    plate,
    branch,
    branchEntryDate,
    vehicleStatus,
    manualEntry: true,
    entryAgent: auth.username,
    showroomParking: Boolean(isShowroomAdmin),
    showroomParkingSlot: parkingEntry?.slot || '',
    createdAt: new Date().toISOString()
  };
  store.manualVehicles.unshift(vehicleRecord);

  const id = `draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const draft = {
    id,
    printedAt: new Date().toISOString(),
    vin,
    vins: [vin],
    product: vehicle,
    model: model || vehicle,
    plate,
    assignedTo: auth.username,
    customerName: companyLabel || (isDisplay ? SHOWROOM_SPECIAL_NAME : ''),
    showroomDisplay: isDisplay || isShowroomAdmin,
    manualEntry: true,
    branchEntryDate,
    vehicleStatus,
    entryAgent: auth.username,
    showroomParking: Boolean(isShowroomAdmin),
    showroomParkingSlot: parkingEntry?.slot || '',
    payload: draftPayload
  };
  attachDeliveryNoteMeta(draft, {
    entryAgent: auth.username,
    vehicleStatus,
    branchEntryDate,
    manualEntry: true,
    deliveryNoteDate: today
  });
  archiveDeliveryNoteFile(draft);
  vehicleRecord.deliveryNoteNumber = draft.deliveryNoteNumber;
  vehicleRecord.draftId = draft.id;
  vehicleRecord.archivePath = draft.archivePath || '';

  store.drafts.unshift(draft);
  if (store.drafts.length > MAX_DRAFTS) store.drafts.length = MAX_DRAFTS;

  // Showroom admin delivery: free the parking slot when status is delivery
  if (isShowroomAdmin && parkingEntry && vehicleStatus === 'delivery') {
    parkingEntry.status = 'out';
    parkingEntry.stockedOutAt = new Date().toISOString();
    parkingEntry.stockedOutBy = auth.username;
  }

  persistAndBroadcast();
  res.json({
    ok: true,
    vehicle: vehicleRecord,
    draftId: draft.id,
    deliveryNoteNumber: draft.deliveryNoteNumber,
    deliveryNoteDate: draft.deliveryNoteDate,
    archivePath: draft.archivePath || null,
    pdfSaved: Boolean(draft.pdfSaved),
    vehicleStatus,
    statusLabel: isDisplay ? 'عرض' : 'تم الترحيل',
    branch,
    branchEntryDate,
    parkingSlot: parkingEntry?.slot || '',
    occupancy: isShowroomAdmin ? showroomParkingOccupancy() : undefined,
    item: deliveredItems[0] || null,
    draft
  });
});

app.get('/api/delivery-manual/vehicles', (req, res) => {
  const list = Array.isArray(store.manualVehicles) ? store.manualVehicles : [];
  const vin = normVin(req.query.vin);
  const filtered = vin ? list.filter((v) => normVin(v.vin) === vin) : list;
  res.json({ vehicles: filtered, total: filtered.length });
});

app.get('/api/delivery-notes', (req, res) => {
  const month = String(req.query.month || '').trim(); // YYYY-MM or "all"
  const vin = normVin(req.query.vin);
  let drafts = (store.drafts || []).slice();
  if (vin) {
    drafts = drafts.filter((d) => collectDraftVins(d.payload, [d.vin, ...(d.vins || [])]).includes(vin));
  }
  if (month && month !== 'all') {
    drafts = drafts.filter((d) => draftMonthKey(d) === month);
  }
  const stats = computeDeliveryNoteStats(drafts);
  const allStats = computeDeliveryNoteStats(store.drafts || []);
  res.json({
    drafts,
    stats,
    allStats,
    months: Object.keys(allStats.byMonth || {}).sort().reverse()
  });
});

/** Ensure all drafts have archived files (admin backfill). */
app.post('/api/delivery-notes/archive-missing', (_req, res) => {
  let saved = 0;
  let failed = 0;
  for (const d of store.drafts || []) {
    const hasFile = d.archiveFile
      && fs.existsSync(path.join(NOTES_ARCHIVE_DIR, path.basename(d.archiveFile)));
    if (hasFile) continue;
    if (archiveDeliveryNoteFile(d)) saved += 1;
    else failed += 1;
  }
  persistAndBroadcast();
  res.json({ ok: true, saved, failed, total: (store.drafts || []).length });
});

app.get('/api/delivery-notes/vin/:vin', (req, res) => {
  const vin = normVin(req.params.vin);
  if (!vin) return res.status(400).json({ error: 'VIN مطلوب' });
  const drafts = (store.drafts || []).filter((d) =>
    collectDraftVins(d.payload, [d.vin, ...(d.vins || [])]).includes(vin)
  );
  drafts.sort((a, b) => {
    const ta = a.printedAt ? new Date(a.printedAt).getTime() : 0;
    const tb = b.printedAt ? new Date(b.printedAt).getTime() : 0;
    return ta - tb;
  });
  res.json({
    vin,
    count: drafts.length,
    drafts,
    product: drafts[0]?.product || drafts[0]?.model || ''
  });
});

app.get('/api/delivery-notes/:deliveryNoteNumber', (req, res) => {
  const num = String(req.params.deliveryNoteNumber || '').trim();
  if (!num) return res.status(400).json({ error: 'deliveryNoteNumber مطلوب' });
  const draft = (store.drafts || []).find((d) =>
    String(d.deliveryNoteNumber || (d.payload && d.payload.deliveryNoteNumber) || '') === num
    || String(d.id || '') === num
  );
  if (!draft) return res.status(404).json({ error: 'مذكرة التسليم غير موجودة' });
  res.json({ draft });
});

/** Download archived delivery-note document (DOCX printable archive). */
app.get('/api/delivery-notes/:deliveryNoteNumber/file', (req, res) => {
  const num = String(req.params.deliveryNoteNumber || '').trim();
  const draft = (store.drafts || []).find((d) =>
    String(d.deliveryNoteNumber || (d.payload && d.payload.deliveryNoteNumber) || '') === num
    || String(d.id || '') === num
  );
  if (!draft) return res.status(404).json({ error: 'مذكرة التسليم غير موجودة' });

  let abs = '';
  if (draft.archiveFile) {
    abs = path.join(NOTES_ARCHIVE_DIR, path.basename(draft.archiveFile));
  }
  if (!abs || !fs.existsSync(abs)) {
    archiveDeliveryNoteFile(draft);
    saveStore();
    abs = draft.archiveFile
      ? path.join(NOTES_ARCHIVE_DIR, path.basename(draft.archiveFile))
      : '';
  }
  if (!abs || !fs.existsSync(abs)) {
    return res.status(404).json({ error: 'ملف المذكرة غير محفوظ بعد' });
  }
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${path.basename(abs)}"`
  );
  res.sendFile(abs);
});

app.post('/api/delivery-note/generate', (req, res) => {
  try {
    const buf = generateDocx(req.body || {});
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    res.setHeader('Content-Disposition', `attachment; filename="muthakara_tarhil_${Date.now()}.docx"`);
    res.send(buf);
  } catch (err) {
    console.error('[generate]', err);
    res.status(500).json({ error: err.message || 'فشل إنشاء الملف' });
  }
});

app.post('/api/delivery-note/generate-check-note', (req, res) => {
  try {
    // Prefer the PDF form (اسامة12) when available; fall back to Word template.
    if (fs.existsSync(DELIVERY_CHECK_PDF_FILE)) {
      const buf = getDeliveryCheckPdfBuffer();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="delivery_check_note_${Date.now()}.pdf"`);
      return res.send(buf);
    }
    const buf = generateDeliveryCheckDocx(req.body || {});
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    res.setHeader('Content-Disposition', `attachment; filename="delivery_check_note_${Date.now()}.docx"`);
    res.send(buf);
  } catch (err) {
    console.error('[generate-check-note]', err);
    res.status(500).json({ error: err.message || 'فشل إنشاء ملف delivery_check_note' });
  }
});

app.get('/api/delivery-note/check-note-preview', (_req, res) => {
  if (!fs.existsSync(DELIVERY_CHECK_PREVIEW_IMAGE)) {
    return res.status(404).json({ error: 'Warehouse preview image not found' });
  }
  res.sendFile(DELIVERY_CHECK_PREVIEW_IMAGE);
});

// Serve React admin dashboard (built assets)
const adminDist = path.join(ROOT, 'admin-app', 'dist');
if (fs.existsSync(adminDist)) {
  app.use('/admin-app', express.static(adminDist, {
    setHeaders(res, filePath) {
      if (/\.(html|js|css)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  }));
  app.get('/admin-app/*', (_req, res) => {
    res.sendFile(path.join(adminDist, 'index.html'));
  });
}

// Static files (hub UI + assets)
app.use(express.static(ROOT, {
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
    }
  }
}));

app.get('/', (_req, res) => {
  res.sendFile(path.join(ROOT, 'index.html'));
});

loadStore();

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

const reservedRegionHubs = Object.create(null);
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

require('./lease-calculator-api').attachLeaseCalculatorApi(app, {
  password: '1234'
});

require('./bo-data-api').attachBoDataApi(app, {
  XLSX,
  express,
  dir: path.join(PERSISTENT_ROOT, 'bo-data'),
  password: END_OF_MONTH_PASSWORD,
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
  try {
    const boot = syncTeamRawToHubInventory(deliveryTeamStore);
    if (boot && boot.upserted) {
      console.log(`[delivery-team] boot sync: ${boot.upserted} VIN(s) → hub`);
    }
    if (Array.isArray(store.vehicles) && store.vehicles.length) {
      const rawPush = syncHubVehiclesToDeliveryTeam(store.vehicles);
      if (rawPush && rawPush.upserted) {
        console.log(`[delivery-team] boot raw push: ${rawPush.upserted} VIN(s)`);
      }
    }
  } catch (err) {
    console.error('[delivery-team] boot sync failed', err);
  }
  console.log(`[delivery] listening on http://localhost:${PORT}`);
  console.log(`[delivery] agents password: ${AGENT_PASSWORD}`);
  console.log(`[delivery-team] password: ${DELIVERY_TEAM_PASSWORD}`);
  console.log(`[delivery-team] data: ${DELIVERY_TEAM_DATA}`);
  console.log(`[delivery-team] UI: http://localhost:${PORT}/deliveryteam/`);
  console.log(`[delivery] persistent root: ${PERSISTENT_ROOT}`);
  console.log(`[delivery] data file: ${DATA_FILE}`);
  console.log(`[delivery] RTL archive (append-only): ${rtlDailyDir(REPORT_MAIN_REGION)}`);
  console.log(`[delivery] RTL by-day mirrors: ${path.join(rtlDailyDir(REPORT_MAIN_REGION), 'by-day')}`);
});
