/**
 * Shared Add / Edit region form for the login picker and Admin Region.
 */
(function (global) {
  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function areaChecks(name, options, selected) {
    const set = new Set((selected || []).map((item) => String(item)));
    const list = Array.isArray(options) ? options : [];
    if (!list.length) {
      return `<p class="rg-form-empty">No ${name === "rtlAreas" ? "RTL" : "Stock E-Sales"} areas found yet. Upload RTL or Stock, then edit the region.</p>`;
    }
    return `<div class="rg-form-areas">${list.map((area) => `
      <label><input type="checkbox" name="${esc(name)}" value="${esc(area)}" ${set.has(area) ? "checked" : ""} /> <span>${esc(area)}</span></label>
    `).join("")}</div>`;
  }

  function formHtml(opts) {
    const row = (opts && opts.region) || {};
    const areas = (opts && opts.areas) || { rtlAreas: [], stockAreas: [] };
    const editing = !!(opts && opts.editing);
    return `
      <form class="rg-form" id="${esc((opts && opts.formId) || "rg-form")}">
        <h3>${editing ? "Edit region" : "Add region"}</h3>
        <label>Name <input name="label" required maxlength="60" value="${esc(row.label || "")}" placeholder="Riyadh Center" /></label>
        <label>City <input name="city" required maxlength="60" value="${esc(row.city || "")}" placeholder="Riyadh" /></label>
        <label>Files label <input name="source" maxlength="80" value="${esc(row.source || "")}" placeholder="Central region" /></label>
        <label>Arabic line <input name="ar" maxlength="80" value="${esc(row.ar || "")}" placeholder="الرياض · المملكة العربية السعودية" /></label>
        <fieldset>
          <legend>RTL areas</legend>
          ${areaChecks("rtlAreas", areas.rtlAreas, row.rtlAreas)}
        </fieldset>
        <fieldset>
          <legend>Stock E-Sales areas</legend>
          ${areaChecks("stockAreas", areas.stockAreas, row.stockAreas)}
        </fieldset>
        <label>Admin password <input name="password" type="password" autocomplete="off" required /></label>
        <p class="rg-form-error" hidden></p>
        <div class="rg-form-actions">
          <button type="submit">${editing ? "Save region" : "Add region"}</button>
          <button type="button" data-rg-cancel>Cancel</button>
        </div>
      </form>`;
  }

  function readForm(form) {
    const data = new FormData(form);
    return {
      label: String(data.get("label") || "").trim(),
      city: String(data.get("city") || "").trim(),
      source: String(data.get("source") || "").trim(),
      ar: String(data.get("ar") || "").trim(),
      password: String(data.get("password") || ""),
      rtlAreas: data.getAll("rtlAreas").map((item) => String(item)),
      stockAreas: data.getAll("stockAreas").map((item) => String(item)),
    };
  }

  async function loadAreas() {
    const res = await fetch("/api/report-sheet/region-areas", { cache: "no-store" });
    if (!res.ok) return { rtlAreas: [], stockAreas: [] };
    const data = await res.json().catch(() => ({}));
    return {
      rtlAreas: Array.isArray(data.rtlAreas) ? data.rtlAreas : [],
      stockAreas: Array.isArray(data.stockAreas) ? data.stockAreas : [],
    };
  }

  async function saveRegion(payload, editingId) {
    const url = editingId
      ? `/api/report-sheet/regions/${encodeURIComponent(editingId)}`
      : "/api/report-sheet/regions";
    const res = await fetch(url, {
      method: editingId ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Could not save region");
    if (global.ReportSheetAuth && Array.isArray(data.regions)) {
      global.ReportSheetAuth.applyRegionCatalog(data.regions);
    }
    return data;
  }

  global.ReportSheetRegionForm = {
    formHtml,
    readForm,
    loadAreas,
    saveRegion,
  };
})(typeof window !== "undefined" ? window : globalThis);
