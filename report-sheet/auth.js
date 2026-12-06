/**
 * Report Sheet login — three fixed users.
 * Khayri = admin (all dashboards + full Admin Push + who can view/push).
 * Mohammed & Ziyad = only dashboards and push areas Khayri assigns.
 */
(function (global) {
  const SESSION_KEY = "report_sheet_session_v1";
  const ACCESS_KEY = "report_sheet_viewer_access_v2";
  const API_ACCESS = "/api/report-sheet/viewer-access";
  const REGION_KEY = "report_sheet_region_v1";
  const WORK_REGION_KEY = "report_sheet_work_region_v1";
  const API_REGION = "/api/report-sheet/region";

  const REGIONS = {
    esal: {
      id: "esal",
      label: "E-Sales",
      city: "Jeddah",
      source: "E-Sales Jeddah",
      image: "../images/regions/jeddah.jpg",
      ar: "جدة · المملكة العربية السعودية",
      tag: "E-SALES",
    },
    jubail: {
      id: "jubail",
      label: "Jubail Center",
      city: "Jubail",
      source: "EAST region",
      image: "../images/regions/jubail.jpg",
      ar: "الجبيل · المملكة العربية السعودية",
      tag: "JUBAIL CENTER",
    },
  };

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
      password: "khayri",
      name: "Khayri",
      role: "admin",
      title: "Admin · Full access",
      initial: "K",
    },
    {
      id: "mohammed",
      username: "mohammed",
      password: "mohammed",
      name: "Mohammed Alghamdi",
      role: "viewer",
      title: "Viewer",
      initial: "M",
    },
    {
      id: "ziyad",
      username: "ziyad",
      password: "ziyad",
      name: "Ziyad Al Ghamdi",
      role: "viewer",
      title: "Viewer",
      initial: "Z",
    },
  ];

  const VIEWER_IDS = USERS.filter((u) => u.role === "viewer").map((u) => u.id);
  const VIEW_IDS = new Set(DASHBOARDS.map((d) => d.id));
  const PUSH_IDS = new Set(PUSH_AREAS.map((d) => d.id));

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

  function findUser(username) {
    const key = String(username || "").trim().toLowerCase();
    return USERS.find((u) => u.username === key || u.id === key) || null;
  }

  function current() {
    const session = readSession();
    if (!session || !session.userId) return null;
    const user = USERS.find((u) => u.id === session.userId);
    return publicUser(user);
  }

  function login(username, password, remember) {
    const user = findUser(username);
    if (!user || String(password || "") !== user.password) {
      throw new Error("Username or password is incorrect.");
    }
    writeSession(user, !!remember);
    return publicUser(user);
  }

  function logout() {
    clearSession();
    clearWorkRegion();
    location.replace("login.html");
  }

  function readRegion() {
    try {
      const raw = localStorage.getItem(REGION_KEY) || sessionStorage.getItem(REGION_KEY);
      const id = String(raw || "").trim().toLowerCase();
      return REGIONS[id] ? id : "esal";
    } catch {
      return "esal";
    }
  }

  function writeRegion(region) {
    const id = REGIONS[region] ? region : "esal";
    try {
      localStorage.setItem(REGION_KEY, id);
      sessionStorage.setItem(REGION_KEY, id);
    } catch { /* ignore */ }
    return id;
  }

  function regionInfo(id) {
    return REGIONS[id] || REGIONS.esal;
  }

  async function fetchRegion() {
    try {
      const res = await fetch(API_REGION, { cache: "no-store" });
      if (!res.ok) throw new Error("Could not load region");
      const data = await res.json();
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
    try {
      const raw = sessionStorage.getItem(WORK_REGION_KEY) || localStorage.getItem(WORK_REGION_KEY);
      const id = String(raw || "").trim().toLowerCase();
      return REGIONS[id] ? id : "";
    } catch {
      return "";
    }
  }

  function setWorkRegion(region) {
    const id = REGIONS[region] ? region : "";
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
    const id = effectiveRegion();
    const info = regionInfo(id);
    try { document.body.setAttribute("data-region", id); } catch { /* ignore */ }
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
    chip.textContent = "◉ " + info.label + " · " + info.city;
    chip.title = info.source;
    const user = current();
    if (user && user.role === "admin") {
      chip.style.cursor = "pointer";
      chip.onclick = () => {
        const next = encodeURIComponent((location.pathname.split("/").pop() || "index.html") + location.search);
        location.href = "login.html?pick=1&next=" + next;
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
    if (user.role === "admin" && !readWorkRegion() && !options.skipRegion) {
      const next = encodeURIComponent((location.pathname.split("/").pop() || "index.html") + location.search);
      location.replace("login.html?pick=1&next=" + next);
      return null;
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
    return { view: [], push: [] };
  }

  function emptyAccess() {
    const out = {};
    VIEWER_IDS.forEach((id) => { out[id] = emptyUserAccess(); });
    return out;
  }

  /** Supports v1 (array of dashboards) and v2 ({ view, push }). */
  function sanitizeAccess(input) {
    const out = emptyAccess();
    const src = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    VIEWER_IDS.forEach((id) => {
      const raw = src[id];
      if (Array.isArray(raw)) {
        out[id] = { view: uniqueAllowed(raw, VIEW_IDS), push: [] };
        return;
      }
      const row = raw && typeof raw === "object" ? raw : {};
      out[id] = {
        view: uniqueAllowed(row.view != null ? row.view : row.dashboards, VIEW_IDS),
        push: uniqueAllowed(row.push, PUSH_IDS),
      };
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
    try {
      const res = await fetch(API_ACCESS, { cache: "no-store" });
      if (!res.ok) throw new Error("Could not load access");
      const data = await res.json();
      return writeAccess(data && data.viewerAccess);
    } catch {
      return readAccess();
    }
  }

  async function saveAccess(access) {
    const payload = sanitizeAccess(access);
    const res = await fetch(API_ACCESS, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ viewerAccess: payload }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Could not save access");
    }
    return writeAccess(payload);
  }

  function accessFor(user) {
    const who = user || current();
    if (!who) return emptyUserAccess();
    if (who.role === "admin") {
      return {
        view: DASHBOARDS.map((d) => d.id),
        push: PUSH_AREAS.map((d) => d.id),
      };
    }
    return readAccess()[who.id] || emptyUserAccess();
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
    DASHBOARDS,
    PUSH_AREAS,
    USERS: USERS.map(publicUser),
    VIEWER_IDS,
    current,
    login,
    logout,
    homeFor,
    requireLogin,
    isAdmin,
    readRegion,
    writeRegion,
    regionInfo,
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
})(window);
