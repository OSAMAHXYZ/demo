(function () {
  const Core = window.AnnouncementsCore;
  if (!Core) return;

  function employeeName() {
    const who = document.getElementById("who");
    if (who && who.textContent.trim()) return who.textContent.trim();
    try {
      const session = JSON.parse(sessionStorage.getItem("reserved-orders-session") || "null");
      if (session && session.name) return String(session.name);
    } catch (_e) { /* ignore */ }
    return "";
  }

  function token() {
    try {
      const session = JSON.parse(sessionStorage.getItem("reserved-orders-session") || "null");
      return session && session.token ? String(session.token) : "";
    } catch (_e) { return ""; }
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function inject() {
    if (document.getElementById("ann-emp")) return;
    const nav = document.querySelector(".rail-list");
    if (nav) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.setAttribute("data-view", "announcements");
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v10H8l-4 4z"/></svg><span>Announcements</span>';
      const tools = nav.querySelector(".rlabel-tools");
      if (tools) nav.insertBefore(btn, tools);
      else nav.appendChild(btn);
    }
    const main = document.getElementById("main");
    if (!main) return;
    const section = document.createElement("section");
    section.id = "ann-emp";
    section.className = "view hidden ann-emp";
    section.innerHTML = `<div class="head"><div><h1>Announcements</h1><p>Your Back Order rows with the message already filled. Send on WhatsApp, or pick a customer and a quick template.</p></div></div>
      <div class="ann-tpl" id="ann-tpl"></div>
      <div id="ann-list"><p class="empty">Loading your announcements…</p></div>`;
    main.appendChild(section);
  }

  async function load() {
    const list = document.getElementById("ann-list");
    const name = employeeName();
    if (!list) return;
    if (!name) {
      list.innerHTML = '<p class="empty">Sign in to see announcements for your orders.</p>';
      return;
    }
    const q = new URLSearchParams({ employee: name, token: token() });
    const res = await fetch(`/api/announcements/mine?${q.toString()}`, {
      headers: { "x-ro-token": token() },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      list.innerHTML = `<p class="empty">${esc(data.error || "Could not load announcements")}</p>`;
      return;
    }
    const items = data.items || [];
    list.innerHTML = items.length ? items.map((item, idx) => `<article class="ann-card" data-idx="${idx}">
        <b>${esc(item.product || "Car")} · ${esc(item.order || item.orderKey)}</b>
        <small>${esc(item.customer || "")} · ${esc(item.phone || "no phone")}${item.sent ? " · Sent" : ""}</small>
        <div class="ann-text">${esc(item.text)}</div>
        <button type="button" class="btn wa-btn" data-idx="${idx}">Send on WhatsApp</button>
      </article>`).join("") : '<p class="empty">No announcement orders for you right now.</p>';
    const tpl = document.getElementById("ann-tpl");
    if (tpl) {
      const customers = items.filter((i, idx, arr) => i.customer && arr.findIndex((x) => x.customer === i.customer) === idx);
      tpl.innerHTML = `<select class="ann-pick sel" id="ann-customer"><option value="">Customer</option>${customers.map((c) => `<option value="${esc(c.orderKey)}">${esc(c.customer)} · ${esc(c.order || "")}</option>`).join("")}</select>
        ${(data.templates || []).map((t) => `<button type="button" class="btn" data-tpl="${esc(t.id)}">${esc(t.name)}</button>`).join("")}`;
      tpl.querySelectorAll("[data-tpl]").forEach((btn) => btn.addEventListener("click", () => {
        const key = (document.getElementById("ann-customer") || {}).value;
        const row = items.find((i) => i.orderKey === key) || items[0];
        if (!row) return;
        const t = (data.templates || []).find((x) => x.id === btn.getAttribute("data-tpl"));
        if (!t) return;
        const text = Core.fillPlaceholders(t.body, {
          "Customer name": row.customer,
          Product: row.product,
          "Back Order Number": row.order,
        }, [], new Date());
        openWa(row.phone, text, row.messageId, row.orderKey);
      }));
    }
    list.querySelectorAll("[data-idx]").forEach((btn) => {
      if (btn.tagName !== "BUTTON") return;
      btn.addEventListener("click", () => {
        const item = items[Number(btn.getAttribute("data-idx"))];
        if (!item) return;
        openWa(item.phone, item.text, item.messageId, item.orderKey);
      });
    });
  }

  async function openWa(phone, text, messageId, orderKey) {
    const digits = String(phone || "").replace(/[^\d]/g, "");
    const url = digits
      ? `https://wa.me/${digits}?text=${encodeURIComponent(text || "")}`
      : `https://wa.me/?text=${encodeURIComponent(text || "")}`;
    window.open(url, "_blank", "noopener");
    try {
      await fetch("/api/announcements/sent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-ro-token": token() },
        body: JSON.stringify({ token: token(), employee: employeeName(), messageId, orderKey, phone: digits }),
      });
    } catch (_e) { /* keep WhatsApp open even if tracking fails */ }
  }

  function boot() {
    inject();
    if (employeeName()) load().catch(() => {});
  }

  window.AnnouncementsEmployee = { load };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
