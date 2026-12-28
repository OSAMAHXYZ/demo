/**
 * Admin > Region: add, edit, remove, RTL / Stock areas, restore saved copies.
 */
(function (global) {
  const Auth = global.ReportSheetAuth;
  const Form = global.ReportSheetRegionForm;
  if (!Auth || !Form) return;

  function $(sel, root) {
    return (root || document).querySelector(sel);
  }

  function panel() {
    return document.getElementById("panel-region");
  }

  function ensureHost() {
    const root = panel();
    if (!root) return null;
    let host = document.getElementById("rg-manage");
    if (host) return host;
    host = document.createElement("div");
    host.id = "rg-manage";
    host.innerHTML = `
      <div class="card admin-section-card" style="margin-top:18px">
        <div class="pbi-viz-head">
          <h2>Add, edit, remove</h2>
          <button type="button" class="btn-primary" id="rg-add-btn">+ Add region</button>
        </div>
        <p class="admin-lead">Each added region keeps its own files. Choose its RTL and Stock E-Sales areas, then restore a saved copy if needed.</p>
        <div id="rg-form-host" hidden></div>
        <div id="rg-manage-list"></div>
      </div>
      <div class="card admin-section-card" style="margin-top:18px">
        <div class="pbi-viz-head"><h2>Saved copies</h2></div>
        <div id="rg-copies"></div>
      </div>`;
    root.appendChild(host);
    return host;
  }

  async function openForm(regionId) {
    const host = document.getElementById("rg-form-host");
    if (!host) return;
    const areas = await Form.loadAreas();
    const region = regionId ? Auth.regionInfo(regionId) : {};
    host.hidden = false;
    host.innerHTML = Form.formHtml({ region, areas, editing: !!regionId, formId: "rg-admin-form" });
    const form = document.getElementById("rg-admin-form");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const err = form.querySelector(".rg-form-error");
      try {
        await Form.saveRegion(Form.readForm(form), regionId || "");
        host.hidden = true;
        host.innerHTML = "";
        if (typeof global.reloadAdminRegionPanel === "function") await global.reloadAdminRegionPanel();
        await paintManage();
      } catch (e) {
        if (err) {
          err.hidden = false;
          err.textContent = e.message || "Could not save region";
        }
      }
    });
    form.querySelector("[data-rg-cancel]").addEventListener("click", () => {
      host.hidden = true;
      host.innerHTML = "";
    });
  }

  async function paintCopies() {
    const box = document.getElementById("rg-copies");
    if (!box) return;
    try {
      const res = await fetch("/api/report-sheet/region-copies", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      const copies = Array.isArray(data.copies) ? data.copies : [];
      if (!copies.length) {
        box.innerHTML = `<p class="hint">No saved copies yet.</p>`;
        return;
      }
      box.innerHTML = copies.map((copy) => `
        <div class="rg-copy-row">
          <div>
            <strong>${copy.label || copy.region || copy.id}</strong>
            <span>${copy.city || ""} · ${copy.reason || "save"} · ${copy.savedAt ? new Date(copy.savedAt).toLocaleString("en-GB") : ""}</span>
          </div>
          <button type="button" class="btn" data-rg-restore="${copy.id}">Restore</button>
        </div>`).join("");
    } catch {
      box.innerHTML = `<p class="hint">Could not load saved copies.</p>`;
    }
  }

  async function paintManage() {
    ensureHost();
    const list = document.getElementById("rg-manage-list");
    if (!list) return;
    await Auth.fetchRegion();
    const who = Auth.current && Auth.current();
    const canRemove = !!(who && who.id === "khayri");
    list.innerHTML = Auth.regionIds().map((id) => {
      const info = Auth.regionInfo(id);
      const rtl = (info.rtlAreas || []).join(", ") || "none";
      const stock = (info.stockAreas || []).join(", ") || "none";
      const reserved = info.builtin
        ? ""
        : `<p><a href="../reserved-orders-${id}.html" target="_blank" rel="noopener">Reserved Orders · ${info.label}</a>
            · <a href="../reserved-orders-admin-${id}.html" target="_blank" rel="noopener">Reserved Admin</a></p>`;
      return `<article class="rg-manage-card" data-region="${id}">
        <strong>${info.label} · ${info.city}</strong>
        <p>RTL: ${rtl}</p>
        <p>Stock E-Sales: ${stock}</p>
        ${reserved}
        <div class="rg-manage-actions">
          <button type="button" class="btn" data-rg-edit-region="${id}">Edit</button>
          ${info.builtin || !canRemove ? "" : `<button type="button" class="btn" data-rg-remove="${id}">Remove</button>`}
        </div>
      </article>`;
    }).join("");
    await paintCopies();
  }

  function bind() {
    const root = panel();
    if (!root || root.dataset.rgBound === "1") return;
    root.dataset.rgBound = "1";
    root.addEventListener("click", async (event) => {
      const add = event.target.closest("#rg-add-btn");
      if (add) {
        await openForm("");
        return;
      }
      const edit = event.target.closest("[data-rg-edit-region]");
      if (edit) {
        await openForm(edit.getAttribute("data-rg-edit-region"));
        return;
      }
      const remove = event.target.closest("[data-rg-remove]");
      if (remove) {
        const id = remove.getAttribute("data-rg-remove");
        const info = Auth.regionInfo(id);
        const who = Auth.current && Auth.current();
        if (!who || who.id !== "khayri") {
          alert("Only Khayri can remove a region.");
          return;
        }
        const password = prompt("Khayri password to remove " + info.label + " · " + info.city);
        if (password == null) return;
        try {
          const res = await fetch(`/api/report-sheet/regions/${encodeURIComponent(id)}`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password, username: "khayri" }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || "Could not remove region");
          if (Array.isArray(data.regions)) Auth.applyRegionCatalog(data.regions);
          if (typeof global.reloadAdminRegionPanel === "function") await global.reloadAdminRegionPanel();
          await paintManage();
        } catch (err) {
          alert(err.message || "Could not remove region");
        }
        return;
      }
      const restore = event.target.closest("[data-rg-restore]");
      if (restore) {
        const password = prompt("Admin password to restore this saved copy");
        if (password == null) return;
        try {
          const res = await fetch("/api/report-sheet/region-copies/restore", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: restore.getAttribute("data-rg-restore"), password }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || "Could not restore saved copy");
          if (Array.isArray(data.regions)) Auth.applyRegionCatalog(data.regions);
          if (typeof global.reloadAdminRegionPanel === "function") await global.reloadAdminRegionPanel();
          await paintManage();
        } catch (err) {
          alert(err.message || "Could not restore saved copy");
        }
      }
    });
  }

  global.ReportSheetRegionAdmin = {
    mount: async function () {
      ensureHost();
      bind();
      await paintManage();
    },
  };
})(typeof window !== "undefined" ? window : globalThis);
