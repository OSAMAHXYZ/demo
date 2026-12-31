/**
 * Reads Excel files in the background, so the page does not freeze while a file is opened.
 *   await ReportSheetExcel.prepare([{ buffer, options }])   opens the files in a worker
 *   ReportSheetExcel.take(buffer, options)                   gives the opened workbook once, or null
 * The parsers ask take() first and read the file themselves when it is null, so nothing depends on the worker.
 * The same file runs as the worker.
 */
(function (global) {
  "use strict";
  const READER = "https://cdn.jsdelivr.net/npm/xlsx-js-style@1.2.0/dist/xlsx.min.js";   // the same reader as the pages

  if (typeof document === "undefined") {
    importScripts(READER);
    global.onmessage = (e) => {
      const { id, buffer, options } = e.data;
      try {
        const book = global.XLSX.read(buffer, options);
        // Only the names, the cells and their values and texts are used. The rest makes the copy to the page slow.
        const Sheets = {};
        book.SheetNames.forEach((name) => {
          const from = book.Sheets[name]; const to = {};
          if (from) {
            for (const at in from) {
              const c = from[at];
              if (at.charCodeAt(0) === 33) { if (at === "!ref" || at === "!merges") to[at] = c; continue; }
              const cell = { t: c.t, v: c.v };
              if (c.w !== undefined) cell.w = c.w;
              if (c.z !== undefined) cell.z = c.z;
              to[at] = cell;
            }
            Sheets[name] = to;
          }
        });
        global.postMessage({ id, book: { SheetNames: book.SheetNames, Sheets, Workbook: book.Workbook ? { WBProps: book.Workbook.WBProps, Sheets: book.Workbook.Sheets } : undefined } });
      } catch (err) { global.postMessage({ id, error: String((err && err.message) || err) }); }
    };
    return;
  }

  const here = document.currentScript ? document.currentScript.src : "excel-reader.js";
  const ready = new WeakMap(); const waiting = new Map();
  let workers = null; let next = 0; let broken = typeof Worker === "undefined";
  const keyOf = (o) => JSON.stringify(o || {});

  function stop() { broken = true; (workers || []).forEach((w) => w.terminate()); workers = null; waiting.forEach((done) => done(null)); waiting.clear(); }
  function start() {
    // One file per worker at a time, and one processor stays free for the page.
    const n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));
    workers = Array.from({ length: n }, () => {
      const w = new Worker(here);
      w.onmessage = (e) => { const done = waiting.get(e.data.id); waiting.delete(e.data.id); if (done) done(e.data.book || null); };
      w.onerror = stop;
      return w;
    });
  }
  let idle = 0;
  function rest() { clearTimeout(idle); idle = setTimeout(() => { if (!waiting.size && workers) { workers.forEach((w) => w.terminate()); workers = null; } }, 20000); }

  function open(file) {
    const b = new Uint8Array(file.buffer, 0, 4);
    const zip = b[0] === 0x50 && b[1] === 0x4b;
    if (broken || !zip) return Promise.resolve();
    try { if (!workers) start(); } catch { broken = true; return Promise.resolve(); }
    const id = ++next;
    return new Promise((resolve) => {
      const late = setTimeout(() => { waiting.delete(id); resolve(null); }, 60000);
      waiting.set(id, (book) => { clearTimeout(late); resolve(book); });
      workers[id % workers.length].postMessage({ id, buffer: file.buffer, options: file.options });
    }).then((book) => { if (book) ready.set(file.buffer, { key: keyOf(file.options), book }); rest(); });
  }

  global.ReportSheetExcel = {
    prepare: (files) => Promise.all((files || []).filter((f) => f && f.buffer && f.buffer.byteLength > 4).map(open)).then(() => undefined),
    take(buffer, options) {
      const hit = buffer && typeof buffer === "object" ? ready.get(buffer) : null;
      if (!hit || hit.key !== keyOf(options)) return null;
      ready.delete(buffer);
      return hit.book;
    },
  };
})(typeof self !== "undefined" ? self : window);
