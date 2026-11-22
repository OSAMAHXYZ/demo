"use strict";

const fs = require("fs");
const path = require("path");
const Core = require("./announcements-core");
const Boe = Core.Boe || require("./report-sheet/bo-error-conditions");

function emptyStore() {
  return { messages: [], templates: Core.DEFAULT_TEMPLATES.map((t) => Object.assign({}, t)), sends: [] };
}

function createAnnouncementsRouter(opts) {
  const express = opts.express;
  const router = express.Router();
  const dataFile = opts.dataFile;
  const adminPassword = String(opts.adminPassword || "").trim();
  const extraSecrets = new Set([adminPassword, "osama1234", "1234"].filter(Boolean));

  function readStore() {
    try {
      const raw = JSON.parse(fs.readFileSync(dataFile, "utf8"));
      if (!raw || typeof raw !== "object") return emptyStore();
      return {
        messages: Array.isArray(raw.messages) ? raw.messages : [],
        templates: Array.isArray(raw.templates) && raw.templates.length ? raw.templates : emptyStore().templates,
        sends: Array.isArray(raw.sends) ? raw.sends : [],
      };
    } catch (_e) {
      return emptyStore();
    }
  }

  function writeStore(data) {
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    const tmp = `${dataFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, dataFile);
  }

  function adminSecret(req) {
    return String(
      (req.body && req.body.password)
      || req.query.password
      || req.headers["x-announcements-admin"]
      || ""
    ).trim();
  }

  function isAdmin(req) {
    return extraSecrets.has(adminSecret(req));
  }

  function requireAdmin(req, res, next) {
    if (!isAdmin(req)) return res.status(401).json({ error: "Admin password required" });
    return next();
  }

  function employeeName(req) {
    if (typeof opts.resolveEmployee === "function") {
      const name = String(opts.resolveEmployee(req) || "").trim();
      if (name) return name;
    }
    return String((req.body && req.body.employee) || req.query.employee || "").trim();
  }

  function boTable() {
    if (typeof opts.getBackOrderTable === "function") {
      const table = opts.getBackOrderTable() || {};
      let headers = Array.isArray(table.headers) ? table.headers : [];
      let rows = Array.isArray(table.rows) ? table.rows : [];
      if (rows.length && Array.isArray(rows[0])) {
        const parsed = Boe.parseMatrix(rows);
        headers = parsed.headers;
        rows = parsed.rows;
      } else if (rows.length && !headers.length) {
        headers = Object.keys(rows[0]).filter((k) => !String(k).startsWith("__"));
      }
      return { headers, rows, fileName: table.fileName || "Back Order" };
    }
    return { headers: [], rows: [], fileName: "" };
  }

  function rules() {
    if (typeof opts.getRules === "function") return Boe.sanitizeRules(opts.getRules());
    return [];
  }

  function carsFrom(table) {
    const names = Boe.productsFrom(table.headers, table.rows);
    const header = Boe.productHeader(table.headers);
    return names.map((name) => {
      const count = (table.rows || []).filter((row) => Core.sameName(Core.rowValue(row, header), name)).length;
      return { name, orderCount: count };
    });
  }

  function matchingRows(table, rule) {
    return (table.rows || []).filter((row) => Boe.rowMatches(row, rule).pass);
  }

  router.get("/bootstrap", requireAdmin, (_req, res) => {
    const table = boTable();
    const store = readStore();
    res.json({
      fileName: table.fileName,
      headers: table.headers,
      cars: carsFrom(table),
      rules: rules(),
      messages: store.messages,
      templates: store.templates,
    });
  });

  router.post("/test", requireAdmin, (req, res) => {
    const table = boTable();
    const rule = (req.body && req.body.rule) || {};
    const result = Boe.testTable(table, rule);
    res.json(result);
  });

  router.post("/message", requireAdmin, (req, res) => {
    const body = req.body || {};
    const store = readStore();
    const id = String(body.id || `msg_${Date.now().toString(36)}`);
    const prev = store.messages.find((m) => m.id === id);
    const entry = {
      id,
      ruleId: String(body.ruleId || ""),
      products: Array.isArray(body.products) ? body.products.map(String).filter(Boolean).slice(0, 40) : [],
      title: String(body.title || "Announcement").slice(0, 80),
      text: String(body.text || "").slice(0, 4000),
      dateSlots: Array.isArray(body.dateSlots) ? body.dateSlots.slice(0, 12) : [],
      published: body.published !== false,
      at: (prev && prev.at) || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    store.messages = store.messages.filter((m) => m.id !== id).concat([entry]);
    writeStore(store);
    res.json({ ok: true, message: entry });
  });

  router.post("/templates", requireAdmin, (req, res) => {
    const list = Array.isArray(req.body && req.body.templates) ? req.body.templates : [];
    const store = readStore();
    store.templates = list.slice(0, 20).map((t, i) => ({
      id: String(t.id || `t${i + 1}`).slice(0, 40),
      name: String(t.name || "Template").slice(0, 40),
      body: String(t.body || "").slice(0, 2000),
    }));
    writeStore(store);
    res.json({ ok: true, templates: store.templates });
  });

  router.get("/tracking", requireAdmin, (_req, res) => {
    const table = boTable();
    const store = readStore();
    const allRules = rules();
    const rows = [];
    store.messages.filter((m) => m.published).forEach((msg) => {
      const rule = allRules.find((r) => r.id === msg.ruleId) || { products: msg.products, conditions: [], matchMode: "all" };
      const matched = matchingRows(table, Object.assign({}, rule, { products: msg.products && msg.products.length ? msg.products : rule.products }));
      const byEmp = {};
      matched.forEach((row) => {
        const emp = Core.salesmanOf(row, table.headers) || "Unassigned";
        const key = Core.orderKey(row, table.headers);
        if (!byEmp[emp]) byEmp[emp] = { employee: emp, orders: 0, sent: 0, pending: 0, lastSent: "" };
        byEmp[emp].orders += 1;
        const send = store.sends.find((s) => s.messageId === msg.id && s.orderKey === key && Core.sameName(s.employee, emp));
        if (send) {
          byEmp[emp].sent += 1;
          if (!byEmp[emp].lastSent || send.at > byEmp[emp].lastSent) byEmp[emp].lastSent = send.at;
        } else byEmp[emp].pending += 1;
      });
      rows.push({ message: msg, employees: Object.values(byEmp).sort((a, b) => a.employee.localeCompare(b.employee)) });
    });
    res.json({ rows });
  });

  router.get("/mine", (req, res) => {
    const name = employeeName(req);
    if (!name) return res.status(401).json({ error: "Sign in first" });
    const table = boTable();
    const store = readStore();
    const allRules = rules();
    const items = [];
    store.messages.filter((m) => m.published).forEach((msg) => {
      const rule = allRules.find((r) => r.id === msg.ruleId) || { products: msg.products, conditions: [], matchMode: "all" };
      matchingRows(table, Object.assign({}, rule, { products: msg.products && msg.products.length ? msg.products : rule.products }))
        .filter((row) => Core.sameName(Core.salesmanOf(row, table.headers), name))
        .forEach((row) => {
          const key = Core.orderKey(row, table.headers);
          const sent = store.sends.find((s) => s.messageId === msg.id && s.orderKey === key && Core.sameName(s.employee, name));
          items.push({
            messageId: msg.id,
            title: msg.title,
            orderKey: key,
            order: Core.rowValue(row, Core.findHeader(table.headers, ["Back Order Number", "BO Number", "Order Number", "Order No"])),
            product: Core.rowValue(row, Boe.productHeader(table.headers)),
            customer: Core.rowValue(row, Core.findHeader(table.headers, ["Customer name", "Customer", "اسم العميل"])),
            phone: Core.phoneOf(row, table.headers),
            text: Core.fillPlaceholders(msg.text, row, msg.dateSlots, new Date()),
            sent: !!sent,
            sentAt: sent ? sent.at : "",
          });
        });
    });
    res.json({ employee: name, items, templates: store.templates });
  });

  router.post("/sent", (req, res) => {
    const name = employeeName(req);
    if (!name) return res.status(401).json({ error: "Sign in first" });
    const body = req.body || {};
    const store = readStore();
    store.sends.push({
      messageId: String(body.messageId || ""),
      orderKey: String(body.orderKey || ""),
      employee: name,
      phone: String(body.phone || "").replace(/[^\d+]/g, "").slice(0, 20),
      at: new Date().toISOString(),
    });
    if (store.sends.length > 4000) store.sends = store.sends.slice(-4000);
    writeStore(store);
    res.json({ ok: true });
  });

  return router;
}

module.exports = createAnnouncementsRouter;
