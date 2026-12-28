/**
 * Region filter for a merged view. It sits in the filter bar of every dashboard: all regions together, or one of them.
 * Choosing a region counts only that region's files, with that region's targets, plan and rules.
 */
(function () {
  "use strict";
  const Auth = window.ReportSheetAuth;
  if (!Auth || !Auth.storedWorkRegion) return;
  const parts = Auth.mixParts(Auth.storedWorkRegion());
  if (parts.length < 2) return;

  /** Filter bar of each dashboard. The first visible one is used. */
  const BARS = [
    "#sales-host .gec-filters", "#sr-pbi-page .sr-toolbar-filters", "#gec-host .gcc-filterbar", "#pt-filterbar", ".zt-filters",
    "#panel-ytdsales .ytd-year", "#cp-app .cp-header-side", ".lxt-filters", ".tbt-filters", "#bo-dash .bo-toolbar",
    "#boe-dash .boe-filters", "#bas-toolbar", "#rv-dash .rv-head-actions",
  ];
  /** These dashboards read one shared source that has no Jubail data. */
  const NO_JUBAIL = { delivery: "Delivery", lexus: "Lexus Tracker", b2c: "B2C Tracker", evaluation: "Evaluation Criteria", contact: "Contact Performance" };

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const box = document.createElement("label");
  box.id = "rgf-box";
  box.className = "rgf";
  box.innerHTML = `<span>Region</span><select aria-label="Region"><option value="">All regions</option>${parts
    .map((id) => `<option value="${esc(id)}">${esc(Auth.regionInfo(id).city)}</option>`).join("")}</select>`;
  const select = box.querySelector("select");
  const empty = document.createElement("div");
  empty.className = "rgf-empty";
  empty.hidden = true;
  empty.innerHTML = `<p></p><button type="button">Show all regions</button>`;

  const shown = (el) => el && el.offsetHeight > 0 && el.checkVisibility();
  function activePanel() {
    const item = document.querySelector(".side-nav-item.active[data-panel], .side-nav-item.is-active[data-panel]");
    return item ? item.dataset.panel : "";
  }
  function place() {
    queued = false;
    if (!document.body) return;
    const bar = BARS.map((q) => document.querySelector(q)).find(shown);
    const host = bar || document.body;
    // The bars are redrawn by their dashboards, so the filter is put back when it is gone.
    if (box.parentElement !== host) host.insertBefore(box, bar ? bar.firstChild : null);
    box.classList.toggle("is-floating", !bar);
    const id = activePanel();
    const none = Auth.getFocusRegion() === "jubail" && NO_JUBAIL[id];
    if (empty.parentElement !== document.body) document.body.appendChild(empty);
    if (empty.hidden === !!none) empty.hidden = !none;
    if (none) {
      const text = `${none} has no ${Auth.regionInfo("jubail").city} data.`;
      if (empty.firstChild.textContent !== text) empty.firstChild.textContent = text;
    }
  }
  let queued = false;
  function queue() {
    if (queued) return;
    queued = true;
    setTimeout(place, 60);
  }

  async function choose(id) {
    select.value = id;
    select.disabled = true;
    document.body.classList.add("rgf-busy");
    try { await window.applyRegionFocus(id); } finally {
      select.disabled = false;
      select.value = Auth.getFocusRegion();
      document.body.classList.remove("rgf-busy");
      queue();
    }
  }
  // The bars listen for "change" on every select inside them, so this one is kept to itself.
  ["change", "input", "click", "keydown"].forEach((type) => box.addEventListener(type, (e) => e.stopPropagation()));
  select.addEventListener("change", () => choose(select.value));
  empty.querySelector("button").addEventListener("click", () => choose(""));

  window.ReportSheetRegionFilter = { choose };
  new MutationObserver(queue).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  setInterval(() => { if (!document.hidden) queue(); }, 800);   // bars that are shown without a class change
  queue();
})();
