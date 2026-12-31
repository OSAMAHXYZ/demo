/**
 * The AI assistant, beside every page of the Report Sheet (dashboards, control room, Admin Push, added dashboards).
 * For Khayri and for every signed-in user. The server checks the sign-in on every call and gives a user only the files of the
 * region on his screen (region-control.js). Conversations are not saved: the page keeps only the number of the open one.
 *
 * The conversation lives on the server. This panel sends a message and then asks for news every second, so an answer
 * goes on while he changes dashboards, reloads the page or loses the connection for a moment.
 *
 * <script src="assistant.js"></script>            a button that opens the panel
 * <script src="assistant.js" data-manual></script>  ReportSheetAssistant.mount({ into: element, ... }) puts it in a page
 */
(function () {
  "use strict";
  const Auth = window.ReportSheetAuth;
  const own = document.currentScript;
  const TALK = "report_sheet_ai_talk_v1";
  const OPEN = "report_sheet_ai_open_v1";
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const keep = {
    get(k) { try { return localStorage.getItem(k) || ""; } catch { return ""; } },
    set(k, v) { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* private window */ } },
  };
  const isAdmin = () => { const u = Auth ? Auth.current() : null; return !u || u.role === "admin"; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const CSS = `
    :host { all: initial; display: block; }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .root { --line: rgba(226, 220, 212, .15); --star: #f4efe8; --dust: #b3aeb0; --toyota: #eb0a1e; --live: #6fdcb0; --bad: #ff8d98; --display: "Space Grotesk", Manrope, sans-serif;
      font: 500 15px/1.5 Manrope, Tajawal, system-ui, sans-serif; color: var(--star); color-scheme: dark; -webkit-font-smoothing: antialiased; }
    button, input, textarea { font: inherit; color: inherit; }
    :focus-visible { outline: 2px solid var(--star); outline-offset: 2px; }
    .fab { position: fixed; z-index: 2147482000; right: 14px; bottom: 6px; display: inline-flex; align-items: center; gap: 8px; height: 34px; padding: 0 15px 0 12px; border: 1px solid rgba(226, 220, 212, .28); border-radius: 17px; background: #0b101c; color: var(--star); font-size: 14px; font-weight: 700; cursor: pointer; }
    .fab:hover { background: #182033; }
    .fab i, .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--dust); flex: none; }
    .is-on .fab i, .is-on .dot { background: var(--live); }
    .is-off .fab i, .is-off .dot { background: var(--bad); }
    .is-busy .fab i { background: none; border: 2px solid var(--live); border-top-color: transparent; width: 13px; height: 13px; animation: spin 1s linear infinite; }
    .root:not(.float) { height: 100%; }
    .panel { display: flex; flex-direction: column; min-height: 0; height: 100%; }
    .float .panel { position: fixed; z-index: 2147482001; inset: 0 0 0 auto; width: min(420px, 100vw); height: auto; border-left: 1px solid var(--line); background: #0b101c; box-shadow: -18px 0 50px rgba(0, 0, 0, .45); }
    .head { display: flex; align-items: center; gap: 10px; min-height: 52px; padding: 8px 10px 8px 18px; border-bottom: 1px solid var(--line); }
    .head b { font: 600 18px/1.2 var(--display); letter-spacing: -.02em; }
    .head button { min-height: 36px; padding: 0 10px; border: 0; border-radius: 9px; background: none; color: var(--dust); font-size: 14px; font-weight: 600; cursor: pointer; }
    .head button:hover { color: var(--star); background: rgba(244, 239, 232, .08); }
    .head .new { margin-left: auto; }
    .chat { flex: 1; min-height: 0; overflow: auto; padding: 18px; scrollbar-width: thin; overscroll-behavior: contain; }
    .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 18px; border: 1px solid var(--line); border-radius: 12px; background: rgba(244, 239, 232, .07); color: var(--star); font-weight: 700; text-decoration: none; cursor: pointer; }
    .btn:hover { background: rgba(244, 239, 232, .15); }
    .btn.primary { background: var(--toyota); border-color: transparent; color: #fff; }
    .btn.primary:hover { background: #ff2438; }
    .btn[disabled] { opacity: .5; cursor: default; }
    .msg { margin: 0 0 18px; overflow-wrap: anywhere; }
    .msg.me { width: fit-content; max-width: 88%; margin-left: auto; padding: 9px 14px; border-radius: 16px 16px 4px 16px; background: rgba(244, 239, 232, .12); white-space: pre-wrap; }
    .msg.bad { color: var(--bad); }
    .msg p { margin: 0 0 10px; } .msg p:last-child { margin: 0; }
    .msg ul, .msg ol { margin: 0 0 10px; padding-inline-start: 20px; }
    .msg h3 { margin: 14px 0 6px; font: 600 16px/1.3 var(--display); }
    .msg code { padding: 1px 5px; border-radius: 5px; background: rgba(244, 239, 232, .1); font-size: 13px; }
    .msg .tbl { overflow-x: auto; margin: 0 0 10px; }
    .msg table { border-collapse: collapse; font-variant-numeric: tabular-nums; }
    .msg th, .msg td { padding: 6px 14px 6px 0; border-bottom: 1px solid var(--line); text-align: start; }
    .msg th { color: var(--dust); font-size: 13px; }
    .now { display: flex; align-items: center; gap: 10px; color: var(--dust); }
    .now::before { content: ""; width: 14px; height: 14px; border-radius: 50%; border: 2px solid var(--line); border-top-color: var(--star); animation: spin 1s linear infinite; }
    @keyframes spin { to { transform: rotate(1turn); } }
    .after { display: flex; flex-wrap: wrap; gap: 8px; margin: -6px 0 18px; }
    .after .btn { min-height: 38px; padding: 0 14px; font-size: 14px; }
    .card { margin: 0 0 18px; padding: 14px 16px; border: 1px solid rgba(244, 239, 232, .3); border-radius: 14px; }
    .card b { display: block; } .card p { margin: 4px 0 0; color: var(--dust); white-space: pre-line; } .card div { margin-top: 12px; }
    .card .btn { min-height: 40px; }
    .hello h2 { margin: 0 0 6px; font: 600 22px/1.2 var(--display); letter-spacing: -.02em; }
    .hello p { margin: 0 0 14px; color: var(--dust); }
    .hello .idea { display: block; width: 100%; padding: 11px 0; border: 0; border-top: 1px solid var(--line); background: none; text-align: start; font-weight: 600; cursor: pointer; }
    .hello .idea:hover { background: rgba(244, 239, 232, .05); }
    .hello a { color: var(--star); }
    .hello input { width: 100%; height: 46px; margin: 6px 0 12px; padding: 0 14px; border: 1px solid var(--line); border-radius: 12px; background: rgba(3, 5, 10, .6); }
    .hello .err { min-height: 22px; margin: 8px 0 0; color: var(--bad); font-weight: 600; }
    .write { display: flex; align-items: flex-end; gap: 8px; padding: 12px 16px 12px; border-top: 1px solid var(--line); }
    .write textarea { flex: 1; min-width: 0; min-height: 46px; max-height: 160px; padding: 11px 14px; border: 1px solid var(--line); border-radius: 12px; background: rgba(3, 5, 10, .6); resize: none; line-height: 1.5; }
    .foot { padding: 0 16px 12px; color: var(--dust); font-size: 13px; }
    .foot button { padding: 0; border: 0; background: none; color: inherit; text-decoration: underline; cursor: pointer; }
    .foot .warn { display: block; margin-top: 4px; color: #f3c56b; }
    .tip { margin: -6px 0 18px; color: var(--dust); font-size: 13px; }
    @media (prefers-reduced-motion: reduce) { .now::before, .is-busy .fab i { animation-duration: 3s; } }`;

    /** Small Markdown: paragraphs, lists, tables, bold, italic, code. The text is escaped first. */
    function markdown(text) {
      const inline = (s) => esc(s).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<em>$2</em>");
      const out = []; const lines = String(text).split("\n"); let i = 0;
      const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));
      while (i < lines.length) {
        const l = lines[i];
        if (!l.trim()) { i += 1; continue; }
        if (/^\s*\|/.test(l) && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] || "") && /-/.test(lines[i + 1] || "")) {
          const head = cells(l); i += 2; const rows = [];
          while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(cells(lines[i])); i += 1; }
          out.push(`<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
          continue;
        }
        const mark = /^\s*(?:[-*•]|(\d+)[.)])\s+/;
        if (mark.test(l)) {
          const tag = mark.exec(l)[1] ? "ol" : "ul"; const items = [];
          while (i < lines.length && mark.test(lines[i])) { items.push(`<li dir="auto">${inline(lines[i].replace(mark, ""))}</li>`); i += 1; }
          out.push(`<${tag} dir="auto">${items.join("")}</${tag}>`);
          continue;
        }
        if (/^#{1,4}\s/.test(l)) { out.push(`<h3 dir="auto">${inline(l.replace(/^#+\s/, ""))}</h3>`); i += 1; continue; }
        const para = [];
        while (i < lines.length && lines[i].trim() && !mark.test(lines[i]) && !/^\s*\||^#{1,4}\s/.test(lines[i])) { para.push(inline(lines[i])); i += 1; }
        if (!para.length) { para.push(inline(l)); i += 1; }
        out.push(`<p dir="auto">${para.join("<br>")}</p>`);
      }
      return out.join("");
    }

  /**
   * into: element for a fixed place, or nothing for the floating button
   * page(): { name, region, chosen } that he is looking at
   * onChange(ui): something changed on the server (merge, dashboards), so the page can load it again
   * openRegion(id, panel): open a built-in dashboard. onSignIn(): ask for the password in the page's own way
   */
  function mount(opts) {
    const o = opts || {};
    const holder = o.into || document.body.appendChild(document.createElement("div"));
    if (!o.into) holder.id = "ai-assistant";
    const shadow = holder.attachShadow({ mode: "open" });
    const float = !o.into;
    shadow.innerHTML = `<style>${CSS}</style><div class="root${float ? " float" : ""}">
      ${float ? '<button type="button" class="fab" aria-expanded="false"><i aria-hidden="true"></i><span>Ask AI</span></button>' : ""}
      <section class="panel" aria-label="AI assistant"${float ? " hidden" : ""}>
        ${float ? '<div class="head"><span class="dot"></span><b>Assistant</b><button type="button" class="new" hidden>New chat</button><button type="button" class="close">Close</button></div>' : ""}
        <div class="chat"></div>
        <form class="write" hidden><textarea rows="1" dir="auto" aria-label="Message to the assistant" placeholder="Ask about the files"></textarea><button class="btn primary" type="submit">Send</button></form>
        <div class="foot" hidden></div>
      </section></div>`;
    const $ = (s) => shadow.querySelector(s);
    const root = $(".root"); const chat = $(".chat"); const form = $(".write"); const box = $("textarea"); const send = form.querySelector("button"); const foot = $(".foot"); const panel = $(".panel");

    let status = null; let talk = keep.get(TALK); let last = 0; let busy = false; let round = 0; let now = null; let lines = []; let buttons = [];

    /** The page he is looking at. The host page may still be starting. */
    const where = () => { try { return (o.page && o.page()) || {}; } catch { return {}; } };
    async function api(method, url, body) {
      let res;
      try {
        res = await fetch(url, { method, cache: "no-store", headers: { "Content-Type": "application/json", "x-control-token": Auth.controlToken() }, body: body ? JSON.stringify(body) : undefined });
      } catch { throw Object.assign(new Error("No connection to the server. Trying again."), { lost: true }); }
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch {
        // Something in front of the server (firewall, host) answered with its own page.
        const doc = new DOMParser().parseFromString(text, "text/html");
        const words = [doc.title, doc.body ? doc.body.textContent : ""].join(". ").replace(/\s+/g, " ").trim().slice(0, 220);
        throw Object.assign(new Error(res.status >= 500 ? "The server is restarting. Trying again." : `${location.host} answered with a web page instead of the assistant (${res.status}). The page says: "${words || "nothing"}"`), { lost: res.status >= 500 });
      }
      if (res.status === 401 && data.signIn) throw Object.assign(new Error(data.error), { signIn: true });
      if (!res.ok) throw Object.assign(new Error(data.error || "The server did not answer."), { status: res.status, lost: res.status >= 502 && url.includes("/talk/") });
      return data;
    }

    const toEnd = () => { chat.scrollTop = chat.scrollHeight; };
    function add(html, cls) { const el = document.createElement("div"); el.className = cls; el.innerHTML = html; chat.appendChild(el); return el; }
    function look() {
      root.classList.toggle("is-on", !!(status && status.connected));
      root.classList.toggle("is-off", !!(status && !status.connected));
      root.classList.toggle("is-busy", busy);
      send.textContent = busy ? "Stop" : "Send";
      send.classList.toggle("primary", !busy);
      const fresh = $(".new"); if (fresh) fresh.hidden = !lines.length;
      if (o.onTalk) o.onTalk(!!lines.length);
    }

    /* ---------- before the first message ---------- */

    function welcome() {
      chat.innerHTML = "";
      lines = [];
      if (!status) { add("Connecting", "now"); return; }
      if (status.signIn) {
        const el = add(`<h2>Sign in once</h2><p>The assistant can read every region, so it asks for Khayri's password once on this browser.</p>
          <form><label>Password<input type="password" autocomplete="current-password" required></label><button class="btn primary" type="submit">Continue</button><p class="err" role="alert"></p></form>`, "hello");
        el.querySelector("form").addEventListener("submit", async (e) => {
          e.preventDefault();
          try { await Auth.controlSession(el.querySelector("input").value, true); await start(); if (o.onChange) o.onChange({ signedIn: true }); } catch (err) { el.querySelector(".err").textContent = err.message; }
        });
        return;
      }
      if (!status.connected && status.user) { add("<h2>The assistant is not connected yet</h2><p>Khayri connects it in the control room. Then you can ask about the files here and build your own dashboards.</p>", "hello"); return; }
      if (!status.connected) {
        const el = add(`<h2>Connect the AI</h2><p>The assistant is Claude, by Anthropic. It needs an API key, which is billed to your Anthropic account by use.</p>
          ${status.forgets ? "<p><strong>This server forgets a pasted key after every deploy.</strong> To stay connected, open Railway, choose the service, then Variables, and add ANTHROPIC_API_KEY with your key.</p>" : ""}
          <p>Create the key at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">platform.claude.com</a>. A pasted key is saved on this server only and is never shown again.</p>
          <p>To answer, the assistant sends parts of the Excel data to Anthropic. Customer names, phone numbers and IDs are removed first.</p>
          <form><label>API key<input type="password" autocomplete="off" placeholder="sk-ant-" required></label><button class="btn primary" type="submit">Connect</button><p class="err" role="alert"></p></form>`, "hello");
        el.querySelector("form").addEventListener("submit", async (e) => {
          e.preventDefault();
          const b = el.querySelector("button"); b.disabled = true; el.querySelector(".err").textContent = "";
          try { await api("POST", "/api/report-control/ai/key", { key: el.querySelector("input").value }); await start(); box.focus(); } catch (err) { el.querySelector(".err").textContent = err.message; b.disabled = false; }
        });
        return;
      }
      const pushed = status.regions.filter((r) => r.at);
      const when = (at) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      add(`<h2>Ask about your files</h2><p>${pushed.length ? `I read the newest push: ${esc(pushed.map((r) => `${r.city} ${when(r.at)} (${r.files} of ${status.of} files)`).join(", "))}.` : "No files are pushed yet. Push them in Admin Push and I can answer from them."} English or Arabic.</p>
        ${dashboardIdeas().map(([label, text]) => `<button type="button" class="idea" data-fill="${esc(text)}">${esc(label)}</button>`).join("")}
        ${status.ideas.map((s) => `<button type="button" class="idea" dir="auto" data-say>${esc(s)}</button>`).join("")}`, "hello");
      chat.scrollTop = 0;
    }

    /** The two ways to a dashboard of one's own. They write the start of the message, the user finishes it. */
    function dashboardIdeas() {
      const name = String(where().name || "");
      const open = /dashboard$/i.test(name) && !/^added dashboard$/i.test(name) ? name.replace(/ dashboard$/i, "").replace(/ dashboard$/i, "") : "";
      return [["Add a dashboard", "Add a dashboard about "]].concat(open ? [[`Make my own version of ${open}`, `Make my own version of the ${open} dashboard. I want to see `]] : []);
    }

    function paintFoot() {
      const on = !!(status && status.connected);
      form.hidden = !on; foot.hidden = !on;
      if (!on) return;
      foot.innerHTML = status.user ? `${status.usedToday} of ${status.limit} questions used today. Answers come only from the pushed files, and chats are not saved.` : `${status.usedToday} of ${status.limit} AI calls used today.${status.from === "page" ? ' <button type="button" data-off>Disconnect</button>' : ""}${status.forgets ? '<span class="warn">The next deploy removes this key. Add ANTHROPIC_API_KEY in Railway, Variables, to stay connected.</span>' : ""}`;
    }

    /* ---------- the conversation ---------- */

    function flush() {
      const seen = new Set();
      const html = buttons.map((u) => {
        let h = "";
        if (u.open && u.open.board) h += `<a class="btn" href="boards.html?id=${encodeURIComponent(u.open.board)}">Open ${esc(u.open.title)}</a>`;
        if (u.open && u.open.region) h += `<button type="button" class="btn" data-open="${esc(u.open.region)}" data-panel="${esc(u.open.panel || "")}">Open ${esc(u.open.title)}</button>`;
        if (u.file) h += `<button type="button" class="btn" data-file="${esc(u.file.id)}">Download one file</button>`;
        return h;
      }).filter((h) => h && !seen.has(h) && seen.add(h)).join("");
      if (html) add(html, "after");
      buttons = [];
    }
    function show(e, old) {
      last = Math.max(last, e.n);
      if (now) { now.remove(); now = null; }
      if (e.me) { const hello = chat.querySelector(".hello"); if (hello) hello.remove(); lines.push({ me: true, text: e.me }); add(esc(e.me), "msg me").dir = "auto"; }
      if (e.ui) {
        if (e.ui.confirm) {
          const c = e.ui.confirm;
          add(`<b>${esc(c.title)}</b><p>${esc(c.detail)}</p>${e.result ? `<p>${esc(e.result)}</p>` : e.open ? `<div><button type="button" class="btn primary" data-yes="${esc(c.id)}">Confirm</button> <button type="button" class="btn" data-no="${esc(c.id)}">Cancel</button></div>` : "<p>Not changed. Ask again to get a new Confirm button.</p>"}`, "card");
        } else buttons.push(e.ui);
        if (!old && (e.ui.merged || e.ui.separated || e.ui.boards) && o.onChange) o.onChange(e.ui);
      }
      if (e.answer) { lines.push({ text: e.answer }); add(markdown(e.answer), "msg"); flush(); if (e.long) add("This chat is long. A new chat answers faster and costs less.", "tip"); }
      if (e.error) { add(esc(e.error), "msg bad"); flush(); if (e.key) check(); }
      return e.step || "";
    }
    /** Ask for news until the answer is there. A lost connection is tried again for two minutes. */
    async function follow(old) {
      const me = ++round; let bad = 0; let step = "Thinking"; let first = old;
      for (;;) {
        let data;
        try { data = await api("GET", `/api/report-control/ai/talk/${encodeURIComponent(talk)}?after=${last}`); bad = 0; } catch (e) {
          if (me !== round) return;
          if (e.signIn) { busy = false; status = { signIn: true }; welcome(); paintFoot(); look(); return; }
          bad += 1;
          if (!e.lost || bad > 40) { if (now) { now.remove(); now = null; } busy = false; if (!first) add(esc(e.message.replace(" Trying again.", "")), "msg bad"); look(); toEnd(); return; }
          if (now) now.textContent = e.message;
          await wait(3000);
          continue;
        }
        if (me !== round) return;
        if (data.gone) {
          const lost = busy;
          talk = ""; keep.set(TALK, ""); busy = false; last = 0;
          if (now) { now.remove(); now = null; }
          if (lost) add("The server was restarted before the answer came. Ask again.", "msg bad");
          look();
          return;
        }
        const stay = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 140 || first;
        data.log.forEach((e) => { const s = show(e, first); if (s) step = s; });
        first = false;
        busy = data.busy;
        if (busy) { if (!now) { now = add("", "now"); now.setAttribute("role", "status"); } now.textContent = step; chat.appendChild(now); }
        look();
        if (data.log.length && stay) toEnd();
        if (!busy) { flush(); if (!old) check(true); return; }
        await wait(document.hidden ? 3000 : 1000);
        if (me !== round) return;
      }
    }
    async function ask(text) {
      if (busy || !text.trim()) return;
      busy = true; look();
      const page = o.page ? o.page() : {};
      try {
        const r = await api("POST", "/api/report-control/ai", { message: text, talk, page: { name: page.name, region: page.region }, chosen: page.chosen, history: lines.slice(-10) });
        if (r.talk !== talk) last = 0; else last = Math.max(last, r.after);
        talk = r.talk; keep.set(TALK, talk);
        await follow(false);
      } catch (e) {
        busy = false;
        if (e.signIn) { status = { signIn: true }; welcome(); paintFoot(); } else {
          const hello = chat.querySelector(".hello"); if (hello) hello.remove();
          add(esc(text), "msg me").dir = "auto"; add(esc(e.message), "msg bad"); if (e.status === 409) check();
        }
        look(); toEnd();
      }
    }
    function fresh() {
      if (busy && talk) api("POST", "/api/report-control/ai/stop", { talk }).catch(() => {});
      round += 1; talk = ""; keep.set(TALK, ""); last = 0; busy = false; now = null; buttons = [];
      welcome(); look();
      if (!form.hidden) box.focus();
    }

    /* ---------- connection ---------- */

    async function check(quiet) {
      try { status = await api("GET", `/api/report-control/ai/status?view=${encodeURIComponent(where().region || "")}`); } catch (e) {
        if (e.signIn) status = { signIn: true }; else if (!status || !quiet) { if (!status) { chat.innerHTML = ""; add(esc(e.message), "msg bad"); } }
      }
      const drawn = chat.querySelector(".hello") || !chat.childElementCount;
      if (status && !lines.length && !busy && (drawn || !quiet) && !(chat.querySelector(".hello input") && shadow.activeElement)) welcome();
      paintFoot(); look();
    }
    async function start() {
      last = 0; lines = []; buttons = []; now = null; chat.innerHTML = "";
      if (Auth.controlToken() || !isAdmin()) await check(); else { status = { signIn: true }; welcome(); }
      paintFoot(); look();
      if (talk && status && !status.signIn) { await follow(true); }
    }

    /* ---------- clicks ---------- */

    chat.addEventListener("click", async (e) => {
      const b = e.target.closest("button"); if (!b) return;
      const d = b.dataset;
      if (d.say != null) ask(b.textContent);
      else if (d.fill) fill(d.fill);
      else if (d.open) (o.openRegion || openRegion)(d.open, d.panel);
      else if (d.file) {
        b.disabled = true; const t = b.textContent; b.textContent = "Preparing the file";
        try { await download(d.file); } catch (err) { add(esc(err.message), "msg bad"); toEnd(); }
        b.textContent = t; b.disabled = false;
      } else if (d.yes || d.no) {
        const card = b.closest(".card"); const keepText = card.querySelector("b").outerHTML;
        card.querySelectorAll("button").forEach((x) => { x.disabled = true; });
        try {
          const r = await api("POST", "/api/report-control/ai/confirm", { id: d.yes || d.no, yes: !!d.yes });
          card.innerHTML = `${keepText}<p>${esc(r.message)}</p>`;
          if (r.done && o.onChange) o.onChange({ confirmed: true });
        } catch (err) { card.innerHTML = `${keepText}<p>${esc(err.message)}</p>`; }
      }
    });
    foot.addEventListener("click", async (e) => { if (!e.target.closest("[data-off]")) return; await api("POST", "/api/report-control/ai/key", { key: "" }).catch(() => {}); status = null; fresh(); check(); });
    const grow = () => { box.style.height = "auto"; box.style.height = `${Math.min(160, box.scrollHeight + 2)}px`; };
    box.addEventListener("input", grow);
    // The dashboards listen for keys on the whole page. What is typed here stays here.
    panel.addEventListener("keydown", (e) => { if (e.key === "Escape" && float) close(); e.stopPropagation(); });
    ["keyup", "keypress"].forEach((k) => panel.addEventListener(k, (e) => e.stopPropagation()));
    box.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!busy) form.requestSubmit(); } });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (busy) { api("POST", "/api/report-control/ai/stop", { talk }).catch(() => {}); return; }
      const t = box.value; if (!t.trim()) return;
      box.value = ""; grow(); ask(t);
    });

    function open(focus) { if (!float) return; panel.hidden = false; $(".fab").hidden = true; $(".fab").setAttribute("aria-expanded", "true"); keep.set(OPEN, "1"); if (!status) start(); toEnd(); if (focus && !form.hidden) box.focus(); }
    function close() { if (!float) return; panel.hidden = true; $(".fab").hidden = false; $(".fab").setAttribute("aria-expanded", "false"); keep.set(OPEN, ""); $(".fab").focus(); }
    if (float) {
      $(".fab").addEventListener("click", () => open(true));
      $(".close").addEventListener("click", close);
      $(".new").addEventListener("click", fresh);
    }

    function fill(text) { open(false); box.value = text; grow(); box.focus(); box.setSelectionRange(text.length, text.length); }

    look();
    const ready = start();
    if (float && keep.get(OPEN)) open(false);
    // The connection is looked at again every two minutes and when he comes back to the page.
    setInterval(() => { if (!document.hidden && !busy) check(true); }, 120000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && !busy) check(true); });
    return { ready, fresh, ask, restart: start, open, async fill(text) { open(false); await ready; if (!form.hidden) fill(text); } };
  }

  async function download(id) {
    const res = await fetch(`/api/report-control/file/${encodeURIComponent(id)}`, { cache: "no-store", headers: { "x-control-token": Auth.controlToken() } });
    if (!res.ok) { const d = await res.json().catch(() => ({})); throw new Error(d.error || "The file could not be made."); }
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") || "");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = name ? name[1] : "Merged.xlsx";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  const onDashboards = () => typeof window.switchReportPanel === "function";
  function openRegion(id, panel) {
    if (onDashboards() && Auth.storedWorkRegion() === id) { window.switchReportPanel(panel || "summary"); return; }
    Auth.setWorkRegion(id);
    const url = `index.html${panel ? `#panel=${encodeURIComponent(panel)}` : ""}`;
    if (/\/(index\.html)?$/.test(location.pathname)) { history.replaceState(null, "", url); location.reload(); } else location.href = url;
  }

  /** index.html#panel=bodashboard opens that dashboard when the files are read. */
  function openFromAddress() {
    const m = /^#panel=([a-z0-9]+)$/i.exec(location.hash);
    if (!m) return;
    const until = Date.now() + 90000;
    const go = setInterval(() => {
      if (Date.now() > until) clearInterval(go);
      if (!onDashboards() || !window._data) return;
      clearInterval(go);
      history.replaceState(null, "", location.pathname + location.search);
      window.switchReportPanel(m[1]);
    }, 200);
  }

  window.ReportSheetAssistant = { mount, download };
  if (own && own.hasAttribute("data-manual")) return;

  function auto() {
    openFromAddress();
    const user = Auth ? Auth.current() : null;
    if (!user) return;
    const title = own.dataset.page || document.title;
    window.ReportSheetAssistant.page = mount({
      page() {
        const tab = document.querySelector("#panel-tabs [data-panel].active");
        const focus = Auth.getFocusRegion ? Auth.getFocusRegion() : "";
        return { name: tab ? `${tab.textContent.replace(/[^\p{L}\p{N} &%·-]/gu, "").trim()} dashboard` : (document.getElementById("title") || {}).textContent || title, region: focus || (Auth.storedWorkRegion ? Auth.storedWorkRegion() : "") };
      },
      onChange(ui) { if (ui.boards && typeof window.paintAddedBoards === "function") window.paintAddedBoards(); },
    });
    document.documentElement.classList.add("has-ai");
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", auto); else auto();
})();
