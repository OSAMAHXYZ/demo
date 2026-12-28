/** Shared store: Admin Push → server → Live Sales Report (all laptops) */
(function (global) {
  const DB_NAME = "toyota_report_sheet_v1";
  const DB_VERSION = 1;
  const STORE = "kv";
  const WORKBOOK_KEY = "workbook_files_v1";
  /** Admin-only staging area · live dashboards never read it; only Push to live publishes it. */
  const ADMIN_DRAFT_KEY = "admin_draft_v1";
  const DATA_PUSH_KEY = "toyota_admin_workbook_push_v1";
  const TARGETS_KEY = "toyota_admin_employee_targets_v1";
  const TARGETS_PUSH_KEY = "toyota_admin_employee_targets_push_v1";
  const ACCESSORIES_SETTLED_KEY = "toyota_admin_accessories_settled_v1";
  const ACCESSORIES_SETTLED_PUSH_KEY = "toyota_admin_accessories_settled_push_v1";
  const WORKING_DAYS_KEY = "toyota_admin_working_days_v1";
  const WORKING_DAYS_PUSH_KEY = "toyota_admin_working_days_push_v1";
  const CHANNEL_TARGETS_KEY = "toyota_admin_channel_targets_v1";
  const CHANNEL_TARGET_IDS = ["lexus", "telesales", "b2c", "guest", "khafji", "jubail", "jubail3", "hafr"];
  const ALLOCATION_PLAN_KEY = "toyota_admin_allocation_plan_v1";
  const ALLOCATION_PLAN_PUSH_KEY = "toyota_admin_allocation_plan_push_v1";
  const GEC_SLA_KEY = "toyota_admin_gec_sla_minutes_v1";
  const GEC_SLA_DEFAULT = 5;
  const GEC_CONTROL_KEY = "toyota_admin_gec_control_v1";
  const BO_ERROR_RULES_KEY = "toyota_admin_bo_error_rules_v1";
  const BOE_BUILTINS_KEY = "toyota_admin_bo_error_builtins_v1";
  const CHANNEL = "toyota_targets_live";
  const API_META = "/api/report-sheet/meta";
  const API_PUSH = "/api/report-sheet/push";
  const API_GEC_CONTROL = "/api/report-sheet/gec-control";
  const API_BO_ERROR_RULES = "/api/report-sheet/bo-error-rules";
  const API_BOE_BUILTINS = "/api/report-sheet/bo-error-builtins";
  const API_CLEAR = "/api/report-sheet/clear";
  const API_FILE = "/api/report-sheet/file";
  const DATA_REGION_KEY = "report_sheet_data_region_v1";
  const WORK_REGION_KEY = "report_sheet_work_region_v1";

  const SLOT_IDS = ["backorder", "rtl", "central", "reserved", "sales", "cancelled", "accessories", "gec", "gecVisitors", "lexusB2c", "toyotaB2c"];

  function knownRegion(id) {
    const key = String(id || "").trim().toLowerCase();
    if (!key) return "";
    const auth = typeof window !== "undefined" ? window.ReportSheetAuth : null;
    if (auth && auth.REGIONS && auth.REGIONS[key]) return key;
    return /^[a-z][a-z0-9_-]{0,399}$/.test(key) ? key : "";
  }

  function workRegion() {
    try {
      const raw = sessionStorage.getItem(WORK_REGION_KEY) || localStorage.getItem(WORK_REGION_KEY);
      return knownRegion(raw);
    } catch {
      return "";
    }
  }

  /** The region (or merged view) whose files are kept in this browser. */
  function homeRegion() {
    return workRegion() || readDataRegion() || "esal";
  }

  /** The region the dashboards count: the Region filter of a merged view, else the open region. */
  function activeRegion() {
    const auth = typeof window !== "undefined" ? window.ReportSheetAuth : null;
    return (auth && auth.getFocusRegion && auth.getFocusRegion()) || homeRegion();
  }

  /** Targets, plan and rules for the Region filter. BO and GEC rules are cleared first: the other region's may look newer. */
  async function applyFocusSettings() {
    const meta = await fetchServerMeta(activeRegion());
    try {
      localStorage.removeItem(BO_ERROR_RULES_KEY);
      localStorage.removeItem(GEC_CONTROL_KEY);
    } catch { /* ignore */ }
    applySettingsToLocalStorage(meta);
    return meta;
  }

  function readDataRegion() {
    try {
      return knownRegion(localStorage.getItem(DATA_REGION_KEY)) || "esal";
    } catch {
      return "esal";
    }
  }

  function writeDataRegion(region) {
    const id = knownRegion(region) || "esal";
    try { localStorage.setItem(DATA_REGION_KEY, id); } catch { /* ignore */ }
    return id;
  }

  function regionQuery(region) {
    const id = knownRegion(region) || activeRegion();
    return id ? `region=${encodeURIComponent(id)}` : "";
  }

  async function adoptRegion(region) {
    const id = knownRegion(region) || readDataRegion();
    if (id === readDataRegion()) return false;
    try { await idbDelete(WORKBOOK_KEY); } catch { /* ignore */ }
    try { await idbDelete(ADMIN_DRAFT_KEY); } catch { /* ignore */ }
    try {
      localStorage.removeItem(DATA_PUSH_KEY);
      localStorage.removeItem(TARGETS_KEY);
      localStorage.removeItem(TARGETS_PUSH_KEY);
      localStorage.removeItem(ACCESSORIES_SETTLED_KEY);
      localStorage.removeItem(ACCESSORIES_SETTLED_PUSH_KEY);
      localStorage.removeItem(WORKING_DAYS_KEY);
      localStorage.removeItem(WORKING_DAYS_PUSH_KEY);
      localStorage.removeItem(CHANNEL_TARGETS_KEY);
      localStorage.removeItem(ALLOCATION_PLAN_KEY);
      localStorage.removeItem(ALLOCATION_PLAN_PUSH_KEY);
      localStorage.removeItem(GEC_SLA_KEY);
      localStorage.removeItem(GEC_CONTROL_KEY);
      localStorage.removeItem(BO_ERROR_RULES_KEY);
      localStorage.removeItem(BOE_BUILTINS_KEY);
      localStorage.removeItem("ytd-employee-targets");
    } catch { /* ignore */ }
    writeDataRegion(id);
    return true;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB open failed"));
    });
  }

  function idbGet(key) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, "readonly");
          const req = tx.objectStore(STORE).get(key);
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        })
    );
  }

  function idbSet(key, value) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          tx.objectStore(STORE).put(value, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  function idbDelete(key) {
    return openDb().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE, "readwrite");
          tx.objectStore(STORE).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        })
    );
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function normalizeChannelTargets(input) {
    const out = { lexus: 0, telesales: 0, b2c: 0, guest: 0, khafji: 0, jubail: 0, jubail3: 0, hafr: 0 };
    const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    CHANNEL_TARGET_IDS.forEach((id) => {
      const n = Math.round(Number(src[id]) || 0);
      out[id] = Number.isFinite(n) && n > 0 ? n : 0;
    });
    return out;
  }

  function readChannelTargets() {
    try {
      return normalizeChannelTargets(JSON.parse(localStorage.getItem(CHANNEL_TARGETS_KEY) || "null"));
    } catch {
      return normalizeChannelTargets(null);
    }
  }

  function applySettingsToLocalStorage(meta) {
    if (!meta || typeof meta !== "object") return;
    const at = Number(meta.targetsAt || meta.at) || Date.now();
    if (Array.isArray(meta.targets)) {
      localStorage.setItem(TARGETS_KEY, JSON.stringify(meta.targets));
      const total = meta.targets.reduce((s, e) => s + (Number(e && e.target) || 0), 0);
      localStorage.setItem(TARGETS_PUSH_KEY, JSON.stringify({ at, total }));
    } else {
      localStorage.removeItem(TARGETS_KEY);
      localStorage.removeItem(TARGETS_PUSH_KEY);
    }
    const settled = Math.max(0, Number(meta.accessoriesSettled) || 0);
    localStorage.setItem(ACCESSORIES_SETTLED_KEY, JSON.stringify({ amount: settled, at }));
    localStorage.setItem(ACCESSORIES_SETTLED_PUSH_KEY, JSON.stringify({ amount: settled, at }));
    const days = Math.max(1, Number(meta.workingDays) || 22);
    localStorage.setItem(WORKING_DAYS_KEY, JSON.stringify({ days, at }));
    localStorage.setItem(WORKING_DAYS_PUSH_KEY, JSON.stringify({ days, at }));
    if (meta.channelTargets && typeof meta.channelTargets === "object") {
      localStorage.setItem(CHANNEL_TARGETS_KEY, JSON.stringify(normalizeChannelTargets(meta.channelTargets)));
    }
    const values = meta.allocationValues && typeof meta.allocationValues === "object"
      ? meta.allocationValues
      : {};
    let suffixes = {};
    let catalog = Array.isArray(meta.allocationCatalog) ? meta.allocationCatalog : null;
    if (meta.allocationSuffixes && typeof meta.allocationSuffixes === "object") {
      Object.keys(meta.allocationSuffixes).forEach((id) => {
        const name = String(meta.allocationSuffixes[id] == null ? "" : meta.allocationSuffixes[id]).trim().slice(0, 40);
        if (id && name) suffixes[id] = name;
      });
    }
    localStorage.setItem(ALLOCATION_PLAN_KEY, JSON.stringify({ values, suffixes, catalog, at }));
    localStorage.setItem(ALLOCATION_PLAN_PUSH_KEY, JSON.stringify({ at }));
    localStorage.setItem(GEC_SLA_KEY, JSON.stringify({ minutes: normGecSla(meta.gecSlaMinutes), at }));
    applyGecControlFromMeta(meta);
    applyBoErrorRulesFromMeta(meta);
    if (meta.viewerAccess != null && global.ReportSheetAuth && typeof global.ReportSheetAuth.applyAccessFromMeta === "function") {
      global.ReportSheetAuth.applyAccessFromMeta(meta);
    }
  }

  function readBoErrorRulesEntry() {
    try {
      const raw = JSON.parse(localStorage.getItem(BO_ERROR_RULES_KEY) || "null");
      return raw && Array.isArray(raw.rules) ? raw : null;
    } catch {
      return null;
    }
  }

  function readBoErrorRules() {
    const entry = readBoErrorRulesEntry();
    return entry ? entry.rules : [];
  }

  function writeBoErrorRules(rules, at) {
    localStorage.setItem(BO_ERROR_RULES_KEY, JSON.stringify({
      rules: Array.isArray(rules) ? rules : [],
      at: Number(at) || Date.now(),
    }));
  }

  function applyBoErrorRulesFromMeta(meta) {
    if (!meta || !Array.isArray(meta.boErrorRules)) return false;
    const serverAt = Number(meta.boErrorRulesAt) || 0;
    const local = readBoErrorRulesEntry();
    if (local && Number(local.at) > serverAt) return false;
    if (local && JSON.stringify(local.rules) === JSON.stringify(meta.boErrorRules)) return false;
    writeBoErrorRules(meta.boErrorRules, serverAt || Date.now());
    return true;
  }

  async function saveBoErrorRulesToServer(rules) {
    const res = await fetch(`${API_BO_ERROR_RULES}?${regionQuery()}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rules: Array.isArray(rules) ? rules : [], region: activeRegion() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
    writeBoErrorRules(data.rules || rules, data.at || Date.now());
    return data;
  }

  function readBoeBuiltinsEntry() {
    try {
      const raw = JSON.parse(localStorage.getItem(BOE_BUILTINS_KEY) || "null");
      return raw && Array.isArray(raw.rules) ? raw : null;
    } catch {
      return null;
    }
  }

  function readBoeBuiltins() {
    const entry = readBoeBuiltinsEntry();
    return entry ? entry.rules : null;
  }

  function writeBoeBuiltins(rules, at) {
    localStorage.setItem(BOE_BUILTINS_KEY, JSON.stringify({
      rules: Array.isArray(rules) ? rules : [],
      at: Number(at) || Date.now(),
    }));
  }

  async function fetchBoeBuiltinsFromServer() {
    const res = await fetch(API_BOE_BUILTINS, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (data && Array.isArray(data.rules)) {
      const local = readBoeBuiltinsEntry();
      const serverAt = Number(data.at) || 0;
      if (!local || serverAt >= Number(local.at || 0)) {
        writeBoeBuiltins(data.rules, serverAt || Date.now());
      }
      return data.rules;
    }
    return null;
  }

  async function saveBoeBuiltinsToServer(rules) {
    const res = await fetch(API_BOE_BUILTINS, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rules: Array.isArray(rules) ? rules : [] }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
    writeBoeBuiltins(data.rules || rules, data.at || Date.now());
    notifyBoeBuiltins();
    return data;
  }

  function notifyBoeBuiltins() {
    try {
      if (typeof broadcast === "function") broadcast("boe_builtins");
    } catch { /* ignore */ }
  }

  // ---------- GEC CONTROL (visitor / lead / conversion status rules) ----------

  function readGecControlEntry() {
    try {
      const raw = JSON.parse(localStorage.getItem(GEC_CONTROL_KEY) || "null");
      return raw && raw.control && typeof raw.control === "object" ? raw : null;
    } catch {
      return null;
    }
  }

  /** Saved GEC CONTROL rules, or null (= built-in defaults in gec-data.js). */
  function readGecControl() {
    const e = readGecControlEntry();
    return e ? e.control : null;
  }

  function writeGecControl(control, at) {
    if (!control) {
      localStorage.removeItem(GEC_CONTROL_KEY);
      return;
    }
    localStorage.setItem(GEC_CONTROL_KEY, JSON.stringify({ control, at: Number(at) || Date.now() }));
  }

  /** Server copy wins when it is at least as new as the local one. Returns true when local rules changed. */
  function applyGecControlFromMeta(meta) {
    if (!meta || !meta.gecControl || typeof meta.gecControl !== "object") return false;
    const serverAt = Number(meta.gecControlAt) || 0;
    const local = readGecControlEntry();
    if (local && Number(local.at) > serverAt) return false;
    if (local && JSON.stringify(local.control) === JSON.stringify(meta.gecControl)) return false;
    writeGecControl(meta.gecControl, serverAt || Date.now());
    return true;
  }

  /** Save GEC CONTROL rules for every laptop (does not touch the pushed files). */
  async function saveGecControlToServer(control) {
    const res = await fetch(API_GEC_CONTROL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gecControl: control || null, region: workRegion() || undefined }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Save failed (${res.status})`);
    return data;
  }

  function notifyGecControl() {
    try { global.dispatchEvent(new CustomEvent("gec-control-updated")); } catch { /* ignore */ }
  }

  function normGecSla(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : GEC_SLA_DEFAULT;
  }

  function readGecSlaMinutes() {
    try {
      const raw = localStorage.getItem(GEC_SLA_KEY);
      return normGecSla(raw ? JSON.parse(raw).minutes : GEC_SLA_DEFAULT);
    } catch {
      return GEC_SLA_DEFAULT;
    }
  }

  /**
   * @param {Record<string, { name: string, buffer: ArrayBuffer }|null>} filesBySlot
   * @param {{ at?: number }} [opts]
   */
  async function saveWorkbookFiles(filesBySlot, opts) {
    const files = {};
    SLOT_IDS.forEach((id) => {
      const f = filesBySlot[id];
      if (f && f.buffer) {
        files[id] = { name: f.name || id, buffer: f.buffer, size: f.buffer.byteLength };
      }
    });
    const at = Number(opts && opts.at) || Date.now();
    const stamp = {
      at,
      slots: Object.keys(files),
      hasSales: !!files.sales,
      hasCancelled: !!files.cancelled,
    };
    const payload = { at: stamp.at, files };
    // Merged view: keep each region's own workbooks, so each one goes through the normal parser.
    if (opts && Array.isArray(opts.parts)) payload.parts = opts.parts;
    await idbSet(WORKBOOK_KEY, payload);
    localStorage.setItem(DATA_PUSH_KEY, JSON.stringify(stamp));
    return stamp;
  }

  async function loadWorkbookFiles() {
    const payload = await idbGet(WORKBOOK_KEY);
    if (!payload || !payload.files) return null;
    return payload;
  }

  async function clearWorkbookFiles() {
    await idbDelete(WORKBOOK_KEY);
    localStorage.removeItem(DATA_PUSH_KEY);
  }

  async function saveAdminDraft(draft) {
    await idbSet(ADMIN_DRAFT_KEY, draft);
  }

  async function loadAdminDraft() {
    return (await idbGet(ADMIN_DRAFT_KEY)) || null;
  }

  async function clearAdminDraft() {
    await idbDelete(ADMIN_DRAFT_KEY);
  }

  function readDataPushStamp() {
    try {
      return JSON.parse(localStorage.getItem(DATA_PUSH_KEY) || "{}");
    } catch {
      return {};
    }
  }

  function broadcast(message) {
    if (!("BroadcastChannel" in global)) return;
    try {
      const bc = new BroadcastChannel(CHANNEL);
      bc.postMessage(message);
      bc.close();
    } catch {
      /* ignore */
    }
  }

  async function fetchServerMeta(region) {
    const q = regionQuery(region === undefined ? activeRegion() : region);
    const res = await fetch(q ? `${API_META}?${q}` : API_META, { cache: "no-store" });
    if (!res.ok) throw new Error(`Server meta ${res.status}`);
    return res.json();
  }

  async function downloadServerFiles(meta, region) {
    const files = {};
    const slots = Array.isArray(meta && meta.slots) ? meta.slots : [];
    const names = (meta && meta.fileNames) || {};
    const q = regionQuery(region === undefined ? (meta && meta.region) || workRegion() : region);
    await Promise.all(slots.map(async (id) => {
      if (!SLOT_IDS.includes(id)) return;
      try {
        const url = `${API_FILE}/${encodeURIComponent(id)}${q ? `?${q}` : ""}`;
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) return;
        const buffer = await res.arrayBuffer();
        if (!buffer || !buffer.byteLength) return;
        let name = names[id] || `${id}.xlsx`;
        const hdr = res.headers.get("X-Report-Sheet-Name");
        if (hdr) {
          try { name = decodeURIComponent(hdr); } catch { /* keep */ }
        }
        files[id] = { name, buffer, size: buffer.byteLength };
      } catch {
        /* skip failed slot */
      }
    }));
    return files;
  }

  /** Merged view: one download per region. `files` is only the list of slots that are present. */
  async function downloadMergedFiles(meta) {
    const parts = await Promise.all(meta.parts.map(async (part) => ({
      region: part.region,
      at: Number(part.at) || 0,
      files: await downloadServerFiles(part, part.region),
    })));
    return { parts, files: Object.assign({}, ...parts.map((p) => p.files).reverse()) };
  }

  /**
   * Pull shared snapshot from server into IndexedDB + localStorage.
   * @param {{ force?: boolean }} [opts] — force:true always re-downloads slot files
   * @returns {Promise<{ at: number, fromServer: boolean, meta?: object }|null>}
   */
  async function syncFromServer(opts) {
    const out = await syncHomeRegion(opts);
    if (out && !out.switched && activeRegion() !== homeRegion()) await applyFocusSettings().catch(() => {});
    return out;
  }

  async function syncHomeRegion(opts) {
    const force = !!(opts && opts.force);
    let meta;
    try {
      meta = await fetchServerMeta(homeRegion());
    } catch {
      return null;
    }
    if (!meta) return null;
    const switched = await adoptRegion(meta.region || homeRegion());
    if (switched) {
      applySettingsToLocalStorage(meta);
      try { localStorage.setItem(DATA_PUSH_KEY, JSON.stringify({ at: Number(meta.at) || 0, slots: meta.slots || [] })); } catch { /* ignore */ }
      setTimeout(() => { try { location.reload(); } catch { /* ignore */ } }, 0);
      return { at: Number(meta.at) || 0, fromServer: true, meta, switched: true };
    }
    if (!Number(meta.at)) {
      if (!(Array.isArray(meta.slots) && meta.slots.length)) {
        await clearWorkbookFiles();
        localStorage.setItem(DATA_PUSH_KEY, JSON.stringify({
          at: 0,
          slots: [],
          hasSales: false,
          hasCancelled: false,
        }));
        applySettingsToLocalStorage(meta);
        return { at: 0, fromServer: true, meta, cleared: true };
      }
      return null;
    }

    applySettingsToLocalStorage(meta);
    fetchBoeBuiltinsFromServer().catch(() => {});

    const localAt = Number(readDataPushStamp().at) || 0;
    const serverAt = Number(meta.at) || 0;
    const local = await loadWorkbookFiles();
    const hasLocal = !!(local && local.files && Object.keys(local.files).length);

    if (!force && serverAt === localAt && hasLocal) {
      return { at: serverAt, fromServer: true, meta, cached: true };
    }

    // Cleared on server
    if (!(Array.isArray(meta.slots) && meta.slots.length)) {
      await clearWorkbookFiles();
      localStorage.setItem(DATA_PUSH_KEY, JSON.stringify({
        at: serverAt,
        slots: [],
        hasSales: false,
        hasCancelled: false,
      }));
      return { at: serverAt, fromServer: true, meta, cleared: true };
    }

    if (Array.isArray(meta.parts) && meta.parts.length > 1) {
      const pack = await downloadMergedFiles(meta);
      await saveWorkbookFiles(pack.files, { at: serverAt, parts: pack.parts });
      return { at: serverAt, fromServer: true, meta, forced: force };
    }
    const files = await downloadServerFiles(meta, meta.region);
    await saveWorkbookFiles(files, { at: serverAt });
    return { at: serverAt, fromServer: true, meta, forced: force };
  }

  async function fetchRegionSnapshot(region) {
    const meta = await fetchServerMeta(region);
    const files = await downloadServerFiles(meta, region);
    return { meta, files };
  }

  /**
   * Push local files + settings to the shared server snapshot.
   */
  async function pushToServer({
    targets,
    accessoriesSettled,
    workingDays,
    channelTargets,
    allocationValues,
    allocationSuffixes,
    allocationCatalog,
    gecSlaMinutes,
    gecControl,
    filesBySlot,
    region,
  }) {
    const files = {};
    SLOT_IDS.forEach((id) => {
      const f = filesBySlot && filesBySlot[id];
      if (!f || !f.buffer) return;
      files[id] = {
        name: f.name || `${id}.xlsx`,
        base64: arrayBufferToBase64(f.buffer),
      };
    });
    const res = await fetch(API_PUSH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targets: targets || [],
        accessoriesSettled: Math.max(0, Number(accessoriesSettled) || 0),
        workingDays: Math.max(1, Number(workingDays) || 22),
        channelTargets: normalizeChannelTargets(channelTargets),
        allocationValues: allocationValues || {},
        allocationSuffixes: allocationSuffixes || {},
        allocationCatalog: Array.isArray(allocationCatalog) ? allocationCatalog : undefined,
        gecSlaMinutes: normGecSla(gecSlaMinutes),
        gecControl: gecControl !== undefined ? gecControl : readGecControl(),
        files,
        region: region || activeRegion(),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Push failed (${res.status})`);
    return data;
  }

  async function clearOnServer(region) {
    const q = regionQuery(region === undefined ? activeRegion() : region);
    const res = await fetch(q ? `${API_CLEAR}?${q}` : API_CLEAR, { method: "POST" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Clear failed (${res.status})`);
    return data;
  }

  /** WebSocket + poll so other laptops refresh when Admin Push lands. */
  function startLiveSync(onUpdate, options) {
    const opts = options && typeof options === "object" ? options : {};
    const pollMs = Math.max(4000, Number(opts.pollMs) || 8000);
    let lastAt = Number(opts.initialAt) || 0;
    let ws = null;
    let reconnectTimer = null;
    let pollTimer = null;
    let debounceTimer = null;
    let stopped = false;

    const notify = (reason) => {
      if (typeof onUpdate !== "function") return;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        Promise.resolve(onUpdate(reason)).catch(() => {});
      }, 200);
    };

    const checkMeta = async (reason) => {
      try {
        const meta = await fetchServerMeta(homeRegion());
        if (meta && await adoptRegion(meta.region || "esal")) {
          location.reload();
          return;
        }
        if (applyGecControlFromMeta(meta)) notifyGecControl();
        const at = Number(meta && meta.at) || 0;
        if (at && at !== lastAt) {
          lastAt = at;
          notify(reason || "Server update");
        } else if (!lastAt && at) {
          lastAt = at;
        }
      } catch {
        /* offline / not on server */
      }
    };

    const wsUrl = () => {
      const protocol = global.location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${global.location.host}`;
    };

    const connect = () => {
      if (stopped) return;
      if (ws && (ws.readyState === 1 || ws.readyState === 0)) return;
      try {
        ws = new WebSocket(wsUrl());
      } catch {
        reconnectTimer = setTimeout(connect, 2000);
        return;
      }
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === "report_sheet_region_changed") {
            if (workRegion()) return;
            adoptRegion(msg.region).then((changed) => {
              if (changed) location.reload();
              else notify("Live region changed");
            }).catch(() => {});
          } else if (msg.type === "report_sheet_updated") {
            const at = Number(msg.at) || Date.now();
            if (at !== lastAt) {
              lastAt = at;
              notify("Live sync — Admin Push");
            }
          } else if (msg.type === "gec_control_updated") {
            checkMeta("GEC CONTROL");
          } else if (msg.type === "contact_performance_updated") {
            window.dispatchEvent(new CustomEvent("contact-performance-updated", { detail: msg }));
          }
        } catch {
          /* ignore */
        }
      };
      ws.onclose = () => {
        ws = null;
        if (!stopped) reconnectTimer = setTimeout(connect, 1500);
      };
      ws.onerror = () => {
        try { ws.close(); } catch { /* ignore */ }
      };
    };

    pollTimer = setInterval(() => checkMeta("Live sync — poll"), pollMs);
    connect();
    checkMeta();

    global.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkMeta("Live sync — focus");
    });

    return {
      stop() {
        stopped = true;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        if (pollTimer) clearInterval(pollTimer);
        if (debounceTimer) clearTimeout(debounceTimer);
        if (ws) {
          try { ws.close(); } catch { /* ignore */ }
        }
      },
      setLastAt(at) {
        lastAt = Number(at) || lastAt;
      },
    };
  }

  global.ReportSheetStore = {
    homeRegion,
    applyFocusSettings,
    SLOT_IDS,
    WORKBOOK_KEY,
    DATA_PUSH_KEY,
    TARGETS_KEY,
    TARGETS_PUSH_KEY,
    ACCESSORIES_SETTLED_KEY,
    ACCESSORIES_SETTLED_PUSH_KEY,
    WORKING_DAYS_KEY,
    WORKING_DAYS_PUSH_KEY,
    CHANNEL_TARGETS_KEY,
    CHANNEL_TARGET_IDS,
    normalizeChannelTargets,
    readChannelTargets,
    ALLOCATION_PLAN_KEY,
    ALLOCATION_PLAN_PUSH_KEY,
    GEC_SLA_KEY,
    readGecSlaMinutes,
    GEC_CONTROL_KEY,
    readGecControl,
    writeGecControl,
    saveGecControlToServer,
    notifyGecControl,
    BO_ERROR_RULES_KEY,
    readBoErrorRules,
    writeBoErrorRules,
    saveBoErrorRulesToServer,
    BOE_BUILTINS_KEY,
    readBoeBuiltins,
    writeBoeBuiltins,
    fetchBoeBuiltinsFromServer,
    saveBoeBuiltinsToServer,
    notifyBoeBuiltins,
    CHANNEL,
    saveWorkbookFiles,
    loadWorkbookFiles,
    clearWorkbookFiles,
    saveAdminDraft,
    loadAdminDraft,
    clearAdminDraft,
    readDataPushStamp,
    broadcast,
    fetchServerMeta,
    fetchRegionSnapshot,
    syncFromServer,
    pushToServer,
    clearOnServer,
    startLiveSync,
    workRegion,
    activeRegion,
    adoptRegion,
    regionQuery,
    readDataRegion,
    DATA_REGION_KEY,
    applySettingsToLocalStorage,
  };
})(typeof window !== "undefined" ? window : globalThis);
