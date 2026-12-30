/**
 * Report Sheet login — Khayri is admin.
 * Everyone else is added by Khayri (Control room, Users) with a password, the regions and dashboards he can see,
 * and whether he may merge regions. The server checks the password and gives a token; no password is kept here.
 */
(function (global) {
  const SESSION_KEY = "report_sheet_session_v1";
  const ACCESS_KEY = "report_sheet_viewer_access_v2";
  const EXTRA_USERS_KEY = "report_sheet_extra_users_v1";
  const API_ACCESS = "/api/report-sheet/viewer-access";
  const API_AUTH = "/api/report-sheet/auth";
  const REGION_KEY = "report_sheet_region_v1";
  const WORK_REGION_KEY = "report_sheet_work_region_v1";
  const USER_TOKEN_KEY = "report_sheet_user_token_v1";
  const API_REGION = "/api/report-sheet/region";
  const REGION_CATALOG_KEY = "report_sheet_region_catalog_v1";

  const REGIONS = {
    esal: {
      id: "esal",
      label: "E-Sales",
      city: "Jeddah",
      source: "E-Sales Jeddah",
      image: "../images/regions/jeddah.jpg",
      ar: "جدة · المملكة العربية السعودية",
      tag: "E-SALES",
      builtin: true,
      rtlAreas: ["Retail Electronic Sales"],
      stockAreas: ["RTLESAL"],
    },
    jubail: {
      id: "jubail",
      label: "Jubail Center",
      city: "Jubail",
      source: "EAST region",
      image: "../images/regions/jubail.jpg",
      ar: "الجبيل · المملكة العربية السعودية",
      tag: "JUBAIL CENTER",
      builtin: true,
      rtlAreas: ["BIT Eastern"],
      stockAreas: ["RTLBEAS"],
    },
  };

  function regionIds() {
    return Object.keys(REGIONS);
  }

  function applyRegionCatalog(rows) {
    const keep = { esal: REGIONS.esal, jubail: REGIONS.jubail };
    Object.keys(REGIONS).forEach((id) => {
      if (id !== "esal" && id !== "jubail") delete REGIONS[id];
    });
    (Array.isArray(rows) ? rows : []).forEach((raw) => {
      const id = String((raw && (raw.id || raw.region)) || "").trim().toLowerCase();
      if (!id) return;
      const prev = REGIONS[id] || keep[id] || {};
      REGIONS[id] = {
        id,
        label: String(raw.label || prev.label || id),
        city: String(raw.city || prev.city || id),
        source: String(raw.source || prev.source || raw.label || id),
        image: String(raw.image || prev.image || ""),
        ar: String(raw.ar || prev.ar || ""),
        tag: String(raw.tag || prev.tag || raw.label || id).toUpperCase(),
        builtin: id === "esal" || id === "jubail" || !!raw.builtin,
        rtlAreas: Array.isArray(raw.rtlAreas) ? raw.rtlAreas.slice() : (prev.rtlAreas || []),
        stockAreas: Array.isArray(raw.stockAreas) ? raw.stockAreas.slice() : (prev.stockAreas || []),
      };
    });
    if (!REGIONS.esal) REGIONS.esal = keep.esal;
    if (!REGIONS.jubail) REGIONS.jubail = keep.jubail;
    try { localStorage.setItem(REGION_CATALOG_KEY, JSON.stringify(Object.keys(REGIONS).map((id) => REGIONS[id]))); } catch { /* ignore */ }
    return REGIONS;
  }

  // Added regions are known from the last visit, so names and access are right before the server answers.
  try {
    const saved = JSON.parse(localStorage.getItem(REGION_CATALOG_KEY) || "null");
    if (Array.isArray(saved) && saved.length) applyRegionCatalog(saved);
  } catch { /* ignore */ }

  const DASHBOARDS = [
    { id: "summary", label: "Summary · Del vs Prof" },
    { id: "salesreport", label: "Sales Dashboard" },
    { id: "ytdsales", label: "YTD Sales" },
    { id: "gec", label: "GEC Dashboard" },
    { id: "contact", label: "Contact Performance" },
    { id: "evaluation", label: "Evaluation Criteria" },
    { id: "delivery", label: "Delivery" },
    { id: "lexus", label: "Lexus Tracker" },
    { id: "b2c", label: "B2C Tracker" },
    { id: "bodashboard", label: "BO Dashboard" },
    { id: "boerrors", label: "BO Errors" },
    { id: "boallocstock", label: "Allocation" },
    { id: "plantracker", label: "Plan Tracker" },
    { id: "zonetracker", label: "Zone Tracker" },
    { id: "reservedvehicles", label: "Reserved Vehicles Tracker" },
  ];

  /** Admin Push areas Khayri can grant. Excel slots are individual file uploads. */
  const PUSH_AREAS = [
    { id: "backorder", label: "Push · Back Order", kind: "slot" },
    { id: "rtl", label: "Push · RTL Stock", kind: "slot" },
    { id: "central", label: "Push · Stock E-Sales", kind: "slot" },
    { id: "sales", label: "Push · Sales Raw Data", kind: "slot" },
    { id: "cancelled", label: "Push · Cancelled BOs", kind: "slot" },
    { id: "accessories", label: "Push · Accessories", kind: "slot" },
    { id: "gec-file", label: "Push · GEC File", kind: "slot", slotId: "gec" },
    { id: "gecVisitors", label: "Push · GEC Visitors", kind: "slot" },
    { id: "lexusB2c", label: "Push · Lexus B2C", kind: "slot" },
    { id: "toyotaB2c", label: "Push · Toyota B2C", kind: "slot" },
    { id: "reserved", label: "Push · Reserved File", kind: "slot" },
    { id: "contact", label: "Push · Contact file", kind: "section" },
    { id: "ytd", label: "Push · YTD sales", kind: "section" },
    { id: "targets", label: "Push · Employees & Targets", kind: "section" },
    { id: "allocation", label: "Push · Allocation Plan", kind: "section" },
    { id: "gec", label: "Push · GEC Control", kind: "section" },
    { id: "bonotifications", label: "Push · BO Error Condition", kind: "section" },
  ];

  const USERS = [
    {
      id: "khayri",
      username: "khayri",
      name: "Khayri",
      role: "admin",
      title: "Admin · Full access",
      initial: "K",
    },
  ];

  const VIEW_IDS = new Set(DASHBOARDS.map((d) => d.id));
  const PUSH_IDS = new Set(PUSH_AREAS.map((d) => d.id));

  /** Older versions kept passwords in this list. They are dropped when it is read or saved. */
  function cleanUsers(list) {
    return (Array.isArray(list) ? list : []).filter((u) => u && u.id && u.id !== "khayri").map((u) => {
      const row = Object.assign({}, u);
      delete row.password;
      return row;
    });
  }

  function readExtraUsers() {
    try {
      const raw = JSON.parse(localStorage.getItem(EXTRA_USERS_KEY) || "[]");
      return cleanUsers(raw);
    } catch {
      return [];
    }
  }

  function writeExtraUsers(list) {
    const next = cleanUsers(list);
    try { localStorage.setItem(EXTRA_USERS_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  }

  function allUsers() {
    const byId = new Map();
    USERS.forEach((u) => byId.set(u.id, u));
    readExtraUsers().forEach((u) => {
      if (u && u.id && u.id !== "khayri") byId.set(u.id, Object.assign({ role: "viewer", title: "Viewer" }, u));
    });
    return Array.from(byId.values());
  }

  function viewerList() {
    return allUsers().filter((u) => u.role === "viewer");
  }

  function viewerIds() {
    return viewerList().map((u) => u.id);
  }

  function publicUser(user) {
    if (!user) return null;
    return {
      id: user.id,
      username: user.username,
      name: user.name,
      role: user.role,
      title: user.title,
      initial: user.initial,
    };
  }

  function readSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY) || localStorage.getItem(SESSION_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function writeSession(user, remember) {
    const payload = JSON.stringify({ userId: user.id, at: Date.now() });
    sessionStorage.setItem(SESSION_KEY, payload);
    if (remember) localStorage.setItem(SESSION_KEY, payload);
    else localStorage.removeItem(SESSION_KEY);
  }

  function clearSession() {
    sessionStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(SESSION_KEY);
  }

  function current() {
    const session = readSession();
    if (!session || !session.userId) return null;
    // A user without a token signed in before passwords were checked on the server, so he signs in once more.
    if (session.userId !== "khayri" && !userToken()) return null;
    const user = allUsers().find((u) => u.id === session.userId);
    return publicUser(user);
  }

  function userToken() {
    try { return sessionStorage.getItem(USER_TOKEN_KEY) || localStorage.getItem(USER_TOKEN_KEY) || ""; } catch { return ""; }
  }
  function writeUserToken(token, remember) {
    try {
      sessionStorage.removeItem(USER_TOKEN_KEY);
      localStorage.removeItem(USER_TOKEN_KEY);
      if (token) (remember ? localStorage : sessionStorage).setItem(USER_TOKEN_KEY, token);
    } catch { /* ignore */ }
  }
  /** Every request of these pages says who is asking, so the server can check it. */
  const plainFetch = global.fetch ? global.fetch.bind(global) : null;
  if (plainFetch) {
    global.fetch = function (input, init) {
      if (typeof input !== "string" || !/^(\/|\.\.\/)api\//.test(input)) return plainFetch(input, init);
      const headers = new Headers((init && init.headers) || {});
      const user = userToken();
      const admin = controlToken();
      if (user && !headers.has("x-user-token")) headers.set("x-user-token", user);
      if (admin && !headers.has("x-control-token")) headers.set("x-control-token", admin);
      return plainFetch(input, Object.assign({}, init, { headers })).then((res) => {
        // A merged view needs a valid sign-in on the server.
        if (res.status === 401 && /[?&]region=mix_/.test(input)) {
          if (admin || !user) location.replace("control.html"); else logout();
        }
        return res;
      });
    };
  }

  async function login(username, password, remember) {
    const given = String(password || "");
    let res;
    try {
      res = await fetch(API_AUTH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: given }),
      });
    } catch {
      throw new Error("The server did not answer. Check the connection and try again.");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.user || !data.user.id) throw new Error(data.error || "Sign in did not work. Try again.");
    dropTokens();
    if (data.user.role === "admin") await controlSession(given, !!remember);
    else {
      writeExtraUsers([Object.assign({}, data.user, { role: "viewer" })]);
      writeUserToken(data.token, !!remember);
      writeAccess(data.viewerAccess);
    }
    writeSession({ id: data.user.id }, !!remember);
    return publicUser(data.user);
  }
  function dropTokens() {
    writeUserToken("");
    try { sessionStorage.removeItem(CONTROL_KEY); localStorage.removeItem(CONTROL_KEY); } catch { /* ignore */ }
  }

  /* The control room (merged file, AI, changes) needs a token that the server gives for Khayri's password. */
  const CONTROL_KEY = "report_sheet_control_v1";
  function controlToken() {
    try { return sessionStorage.getItem(CONTROL_KEY) || localStorage.getItem(CONTROL_KEY) || ""; } catch { return ""; }
  }
  async function controlSession(password, remember) {
    const res = await fetch("/api/report-control/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: "khayri", password: String(password || "") }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.token) throw new Error(data.error || "Password is incorrect.");
    sessionStorage.setItem(CONTROL_KEY, data.token);
    if (remember) localStorage.setItem(CONTROL_KEY, data.token);
    return data.token;
  }

  function logout() {
    dropTokens();
    clearSession();
    clearWorkRegion();
    location.replace("login.html");
  }

  function knownRegionId(id) {
    const key = String(id || "").trim().toLowerCase();
    if (REGIONS[key]) return key;
    return /^[a-z][a-z0-9_-]{0,399}$/.test(key) ? key : "";
  }

  /** Merged view of several regions: "mix_<region>_<region>..." (see region-mix.js). [] for a normal region. */
  function mixParts(id) {
    return global.RegionMix ? global.RegionMix.parts(id) : [];
  }

  /** The merged id for two regions, or "" when they cannot be merged. */
  function mixRegionId(a, b) {
    if (!global.RegionMix || !REGIONS[a] || !REGIONS[b]) return "";
    return global.RegionMix.idFor(a, b, regionIds());
  }
  function mixRegionIdFor(ids) {
    const known = (ids || []).filter((id) => REGIONS[id]);
    return global.RegionMix && known.length > 1 ? global.RegionMix.idForList(known, regionIds()) : "";
  }

  /**
   * Region filter inside a merged view. The open view stays merged; the dashboards read one of its regions.
   * Kept in memory only, so a new page always starts with every region.
   */
  let focusRegion = "";
  function setFocusRegion(id) {
    const home = storedWorkRegion();
    focusRegion = mixParts(home).indexOf(id) >= 0 ? id : "";
    return focusRegion;
  }
  function getFocusRegion() {
    return focusRegion && mixParts(storedWorkRegion()).indexOf(focusRegion) >= 0 ? focusRegion : "";
  }

  /** Merged views need access to every region in them. */
  function regionAllowed(id, user) {
    const allowed = allowedRegions(user);
    const parts = mixParts(id);
    return parts.length ? canMerge(user) && parts.every((part) => allowed.indexOf(part) >= 0) : allowed.indexOf(id) >= 0;
  }
  /** Khayri chooses who may merge regions. */
  function canMerge(user) {
    const who = user || current();
    if (!who) return false;
    return who.role === "admin" || !!(readAccess()[who.id] || {}).merge;
  }

  function readRegion() {
    try {
      const raw = localStorage.getItem(REGION_KEY) || sessionStorage.getItem(REGION_KEY);
      return knownRegionId(raw) || "esal";
    } catch {
      return "esal";
    }
  }

  function writeRegion(region) {
    const id = knownRegionId(region) || "esal";
    try {
      localStorage.setItem(REGION_KEY, id);
      sessionStorage.setItem(REGION_KEY, id);
    } catch { /* ignore */ }
    return id;
  }

  function regionInfo(id) {
    const key = knownRegionId(id);
    if (REGIONS[key]) return REGIONS[key];
    if (mixParts(key).length) return global.RegionMix.info(key, regionInfo);
    if (key) {
      return {
        id: key,
        label: key,
        city: key,
        source: key,
        image: "",
        ar: "",
        tag: key.toUpperCase(),
        builtin: false,
        rtlAreas: [],
        stockAreas: [],
      };
    }
    return REGIONS.esal;
  }

  async function fetchRegion() {
    try {
      const res = await fetch(API_REGION, { cache: "no-store" });
      if (!res.ok) throw new Error("Could not load region");
      const data = await res.json();
      if (data && Array.isArray(data.regions)) applyRegionCatalog(data.regions);
      if (data && data.region && REGIONS[data.region]) writeRegion(data.region);
      return data;
    } catch {
      return { region: readRegion(), regions: Object.keys(REGIONS).map((id) => ({ ...REGIONS[id], live: id === readRegion() })) };
    }
  }

  async function switchRegion(region, password) {
    const res = await fetch(API_REGION, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ region, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not switch region");
    if (data.region) writeRegion(data.region);
    return data;
  }

  function readWorkRegion() {
    return getFocusRegion() || storedWorkRegion();
  }

  function storedWorkRegion() {
    try {
      const raw = sessionStorage.getItem(WORK_REGION_KEY) || localStorage.getItem(WORK_REGION_KEY);
      return knownRegionId(raw);
    } catch {
      return "";
    }
  }

  function setWorkRegion(region) {
    const id = knownRegionId(region);
    try {
      if (id) {
        sessionStorage.setItem(WORK_REGION_KEY, id);
        localStorage.setItem(WORK_REGION_KEY, id);
      } else {
        sessionStorage.removeItem(WORK_REGION_KEY);
        localStorage.removeItem(WORK_REGION_KEY);
      }
    } catch { /* ignore */ }
    return id;
  }

  function clearWorkRegion() {
    try {
      sessionStorage.removeItem(WORK_REGION_KEY);
      localStorage.removeItem(WORK_REGION_KEY);
    } catch { /* ignore */ }
  }

  function effectiveRegion() {
    return readWorkRegion() || readRegion();
  }

  function paintRegion() {
    const id = storedWorkRegion() || readRegion();
    const info = regionInfo(id);
    try { document.body.setAttribute("data-region", id); document.body.toggleAttribute("data-merged", mixParts(id).length > 0); } catch { /* ignore */ }
    if (typeof document !== "undefined" && !document.getElementById("rg-chip-style")) {
      const style = document.createElement("style");
      style.id = "rg-chip-style";
      style.textContent = `.rg-chip{appearance:none;border:1px solid rgba(148,163,184,.35);background:rgba(15,23,42,.06);color:inherit;font:700 12px/1 Manrope,system-ui,sans-serif;letter-spacing:.02em;padding:7px 11px;border-radius:999px;white-space:nowrap}`;
      try { document.head.appendChild(style); } catch { /* ignore */ }
    }
    const host = document.querySelector(".app-topbar-actions, .top-actions");
    if (!host) return;
    let chip = host.querySelector(".rg-chip");
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.className = "rg-chip";
      host.insertBefore(chip, host.firstChild);
    }
    chip.textContent = info.merged ? info.city : info.label + ", " + info.city;
    chip.classList.toggle("is-merged", !!info.merged);
    chip.title = info.merged ? "Merged view of " + info.source + ". Read only." : info.source;
    const user = current();
    const canPick = user && (user.role === "admin" || allowedRegions(user).length > 1);
    if (canPick) {
      chip.style.cursor = "pointer";
      chip.onclick = () => {
        const next = encodeURIComponent((location.pathname.split("/").pop() || "index.html") + location.search);
        location.href = user.role === "admin" ? "control.html" : "login.html?pick=1&next=" + next;
      };
    } else {
      chip.style.cursor = "default";
      chip.onclick = null;
    }
  }

  function homeFor(user) {
    if (!user) return "login.html";
    return "index.html";
  }

  function requireLogin(opts) {
    const options = opts || {};
    const user = current();
    // Admin pages write files and settings, so they always work in one region.
    if ((options.adminOnly || options.pushAllowed) && mixParts(readWorkRegion()).length) {
      setWorkRegion(mixParts(readWorkRegion())[0]);
    }
    if (!user) {
      location.replace("login.html");
      return null;
    }
    if (options.adminOnly && user.role !== "admin") {
      location.replace("index.html");
      return null;
    }
    if (options.pushAllowed && user.role !== "admin" && !canPushAnything(user)) {
      location.replace("index.html");
      return null;
    }
    if (!options.skipRegion) {
      const regions = allowedRegions(user);
      const work = readWorkRegion();
      if (user.role === "admin" && !work) {
        const next = encodeURIComponent((location.pathname.split("/").pop() || "index.html") + location.search);
        location.replace("login.html?pick=1&next=" + next);
        return null;
      }
      if (user.role !== "admin") {
        if (regions.length > 1 && (!work || !regionAllowed(work, user))) {
          const next = encodeURIComponent((location.pathname.split("/").pop() || "index.html") + location.search);
          location.replace("login.html?pick=1&next=" + next);
          return null;
        }
        if (regions.length === 1 && work !== regions[0]) setWorkRegion(regions[0]);
      }
    }
    return user;
  }

  function uniqueAllowed(list, allowed) {
    const seen = new Set();
    return (Array.isArray(list) ? list : [])
      .map((x) => String(x || "").trim())
      .filter((x) => allowed.has(x) && !seen.has(x) && (seen.add(x) || true));
  }

  function emptyUserAccess() {
    return {
      regions: [],
      merge: false,
      view: [],
      push: [],
      esal: { view: [], push: [] },
      jubail: { view: [], push: [] },
    };
  }

  function emptyAccess() {
    const out = {};
    viewerIds().forEach((id) => { out[id] = emptyUserAccess(); });
    return out;
  }

  function sanitizeAccessBlock(raw) {
    const row = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    return {
      view: uniqueAllowed(row.view != null ? row.view : row.dashboards, VIEW_IDS),
      push: uniqueAllowed(row.push, PUSH_IDS),
    };
  }

  /** v1 array, v2 { view, push }, v3 { regions, esal, jubail }. */
  function sanitizeAccess(input) {
    const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    const ids = new Set(viewerIds());
    Object.keys(src).forEach((id) => {
      if (id && id !== "khayri") ids.add(id);
    });
    const out = {};
    ids.forEach((id) => {
      const raw = src[id];
      if (Array.isArray(raw)) {
        const view = uniqueAllowed(raw, VIEW_IDS);
        out[id] = {
          regions: regionIds(),
          view,
          push: [],
          esal: { view: view.slice(), push: [] },
          jubail: { view: view.slice(), push: [] },
        };
        return;
      }
      const row = raw && typeof raw === "object" ? raw : {};
      const view = uniqueAllowed(row.view != null ? row.view : row.dashboards, VIEW_IDS);
      const push = uniqueAllowed(row.push, PUSH_IDS);
      const esal = sanitizeAccessBlock(row.esal);
      const jubail = sanitizeAccessBlock(row.jubail);
      const hasLegacy = view.length || push.length;
      if (!row.esal && hasLegacy) {
        esal.view = view.slice();
        esal.push = push.slice();
      }
      if (!row.jubail && hasLegacy) {
        jubail.view = view.slice();
        jubail.push = push.slice();
      }
      let regions = uniqueAllowed(row.regions, new Set(regionIds()));
      if (!regions.length) {
        if (esal.view.length || esal.push.length) regions.push("esal");
        if (jubail.view.length || jubail.push.length) regions.push("jubail");
        if (!regions.length && hasLegacy) regions = ["esal", "jubail"];
      }
      const next = { regions, view, push, esal, jubail, merge: row.merge === true };
      regionIds().forEach((rid) => {
        if (rid === "esal" || rid === "jubail") return;
        next[rid] = sanitizeAccessBlock(row[rid]);
        if ((next[rid].view.length || next[rid].push.length) && regions.indexOf(rid) < 0) regions.push(rid);
      });
      next.regions = regions;
      out[id] = next;
    });
    return out;
  }

  function readAccess() {
    try {
      return sanitizeAccess(JSON.parse(localStorage.getItem(ACCESS_KEY) || "null"));
    } catch {
      return emptyAccess();
    }
  }

  function writeAccess(access) {
    const next = sanitizeAccess(access);
    localStorage.setItem(ACCESS_KEY, JSON.stringify(next));
    return next;
  }

  function applyAccessFromMeta(meta) {
    if (!meta || meta.viewerAccess == null) return readAccess();
    return writeAccess(meta.viewerAccess);
  }

  async function fetchAccess() {
    const who = current();
    if (!who) return readAccess();
    try {
      const res = await fetch(API_ACCESS, { cache: "no-store" });
      if (res.status === 401 && who.role !== "admin") {   // removed, stopped, or a new password
        logout();
        return emptyAccess();
      }
      if (!res.ok) throw new Error("Could not load access");
      const data = await res.json();
      if (Array.isArray(data.users)) writeExtraUsers(data.users);
      return writeAccess(data && data.viewerAccess);
    } catch {
      return readAccess();
    }
  }

  async function saveAccess(access) {
    const payload = sanitizeAccess(access);
    const body = { viewerAccess: payload };
    const res = await fetch(API_ACCESS, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Could not save access");
    }
    const data = await res.json().catch(() => ({}));
    if (Array.isArray(data.users)) writeExtraUsers(data.users);
    return writeAccess(data.viewerAccess || payload);
  }

  function allowedRegions(user) {
    const who = user || current();
    if (!who) return [];
    if (who.role === "admin") return regionIds();
    const row = readAccess()[who.id];
    if (!row) return [];
    if (Array.isArray(row.regions) && row.regions.length) {
      return row.regions.filter((id) => REGIONS[id]);
    }
    const fromBlocks = regionIds().filter((id) => {
      const block = row[id];
      return block && Array.isArray(block.view) && block.view.length;
    });
    if (fromBlocks.length) return fromBlocks;
    if ((row.view && row.view.length) || (row.push && row.push.length)) return regionIds();
    return [];
  }

  function accessFor(user) {
    const who = user || current();
    if (!who) return emptyUserAccess();
    if (who.role === "admin") {
      return {
        regions: regionIds(),
        view: DASHBOARDS.map((d) => d.id),
        push: PUSH_AREAS.map((d) => d.id),
      };
    }
    const row = readAccess()[who.id] || emptyUserAccess();
    const region = storedWorkRegion() || readRegion();
    const mix = mixParts(region);
    if (mix.length) {
      // A dashboard is open in the merged view only when it is open in every region. Nothing is pushed from here.
      const views = mix.map((id) => (row[id] && Array.isArray(row[id].view) ? row[id].view : (row.view || [])));
      return { regions: row.regions || [], view: views[0].filter((id) => views.every((v) => v.includes(id))), push: [] };
    }
    const block = row[region];
    if (block && typeof block === "object" && !Array.isArray(block)) {
      return {
        regions: row.regions || [],
        view: Array.isArray(block.view) ? block.view : (row.view || []),
        push: Array.isArray(block.push) && block.push.length ? block.push : (row.push || []),
      };
    }
    return { regions: row.regions || [], view: row.view || [], push: row.push || [] };
  }

  function panelsFor(user) {
    return accessFor(user).view.slice();
  }

  function pushAreasFor(user) {
    return accessFor(user).push.slice();
  }

  function canViewPanel(panelId, user) {
    const who = user || current();
    if (!who) return false;
    if (who.role === "admin") return true;
    return panelsFor(who).includes(panelId);
  }

  function slotIdForPushArea(areaId) {
    const area = PUSH_AREAS.find((row) => row.id === areaId);
    if (!area || area.kind !== "slot") return "";
    return area.slotId || area.id;
  }

  function canPushArea(areaId, user) {
    const who = user || current();
    if (!who) return false;
    if (who.role === "admin") return true;
    return pushAreasFor(who).includes(areaId);
  }

  function canPushSlot(slotId, user) {
    const who = user || current();
    if (!who) return false;
    if (who.role === "admin") return true;
    return PUSH_AREAS.some((area) => {
      if (area.kind !== "slot") return false;
      if (!canPushArea(area.id, who)) return false;
      return slotIdForPushArea(area.id) === slotId;
    });
  }

  function canPushSection(sectionId, user) {
    const who = user || current();
    if (!who) return false;
    if (who.role === "admin") return true;
    if (sectionId === "uploads") {
      return PUSH_AREAS.some((area) => area.kind === "slot" && canPushArea(area.id, who));
    }
    if (sectionId === "contact" || sectionId === "ytd") {
      return canPushArea(sectionId, who) || canPushSection("uploads", who);
    }
    return canPushArea(sectionId, who);
  }

  function canPushAnything(user) {
    const who = user || current();
    if (!who) return false;
    if (who.role === "admin") return true;
    return pushAreasFor(who).length > 0;
  }

  function isAdmin(user) {
    return (user || current() || {}).role === "admin";
  }

  function paintUserCard(root, user) {
    const who = user || current();
    if (!root || !who) return;
    const avatar = root.querySelector(".sidebar-user-avatar");
    const meta = root.querySelector(".sidebar-user-meta");
    if (avatar) avatar.textContent = who.initial || who.name.slice(0, 1);
    if (meta) {
      meta.innerHTML = `<strong></strong><span></span>`;
      meta.querySelector("strong").textContent = who.name;
      meta.querySelector("span").textContent = who.title;
    }
  }

  if (typeof document !== "undefined") {
    const bootChip = () => {
      paintRegion();
      fetchRegion().then(paintRegion).catch(() => {});
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootChip);
    } else {
      bootChip();
    }
  }

  global.ReportSheetAuth = {
    SESSION_KEY,
    ACCESS_KEY,
    REGION_KEY,
    WORK_REGION_KEY,
    REGIONS,
    regionIds,
    applyRegionCatalog,
    DASHBOARDS,
    PUSH_AREAS,
    viewerList,
    allowedRegions,
    current,
    login,
    logout,
    homeFor,
    requireLogin,
    isAdmin,
    readRegion,
    writeRegion,
    regionInfo,
    mixParts,
    mixRegionId,
    mixRegionIdFor,
    storedWorkRegion,
    setFocusRegion,
    getFocusRegion,
    controlToken,
    controlSession,
    regionAllowed,
    canMerge,
    fetchRegion,
    switchRegion,
    readWorkRegion,
    setWorkRegion,
    clearWorkRegion,
    effectiveRegion,
    paintRegion,
    canViewPanel,
    canPushArea,
    canPushSlot,
    canPushSection,
    canPushAnything,
    panelsFor,
    pushAreasFor,
    accessFor,
    readAccess,
    writeAccess,
    sanitizeAccess,
    applyAccessFromMeta,
    fetchAccess,
    saveAccess,
    paintUserCard,
    emptyAccess,
    emptyUserAccess,
    slotIdForPushArea,
  };
  Object.defineProperty(global.ReportSheetAuth, "USERS", {
    get() { return allUsers().map(publicUser); },
  });
  Object.defineProperty(global.ReportSheetAuth, "VIEWER_IDS", {
    get() { return viewerIds(); },
  });
})(window);
