/**
 * Views of Khayri's control room beside the planets:
 *   Summary       every region's main numbers; choosing a region changes the page at once, nothing is loaded again
 *   Car matching  back orders of all regions in one queue by Order Date, matched with the cars of the RTL files (car-match.js)
 *   Users         who can sign in, what each one sees, and who may merge regions
 */
(function () {
  "use strict";
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const showDay = (d) => (d ? `${Number(d.slice(8))} ${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}` : "no date");
  const NEW = "+new";              // no username can look like this after cleaning its id
  const VIEWS = ["summary", "matching", "users", "planets"];

  function mount(o) {
    const { into, api, esc, num, ago, Auth } = o;
    const ask = document.getElementById("ask-btn");
    let view = "";
    let summary = null; let summaryError = ""; let region = "";
    let match = null; let matchError = ""; let matchBusy = false;
    const look = { kind: "between", region: "", text: "", open: "", more: 60, rules: false };
    let people = null; let peopleError = ""; let ownPassword = true; let person = ""; let formNote = ""; let formBad = false;

    const paint = (html, moved) => {
      const at = into.scrollTop;
      into.innerHTML = `<div class="wrap${moved ? " swap" : ""}">${html}</div>`;
      into.scrollTop = moved ? 0 : at;
    };
    const cityOf = (id) => ((o.state() ? o.state().regions : []).find((r) => r.id === id) || {}).city || "";
    const disc = (id, city) => { const w = o.SpaceScene ? o.SpaceScene.worldFor(id, city) : null; return `<i aria-hidden="true" style="${w ? `background:radial-gradient(circle at 32% 28%, ${w.colors[2]}, ${w.colors[1]} 45%, ${w.colors[0]} 80%)` : ""}"></i>`; };
    const worlds = (now, line) => `<div class="worlds" role="group" aria-label="Region">
      ${o.state().regions.length > 1 ? `<button type="button" class="world" data-region="" aria-pressed="${!now}"><i class="all" aria-hidden="true"></i><span><b>All regions</b><small>${esc(line(""))}</small></span></button>` : ""}
      ${o.state().regions.map((r) => `<button type="button" class="world" data-region="${esc(r.id)}" aria-pressed="${now === r.id}">${disc(r.id, r.city)}<span><b>${esc(r.city)}</b><small>${esc(line(r.id))}</small></span></button>`).join("")}</div>`;
    const bars = (list, none) => { const top = Math.max(1, ...list.map((x) => x.n)); return list.length ? `<ul class="bars">${list.map((x) => `<li><span title="${esc(x.name)}">${esc(x.name)}</span><i style="width:${Math.max(1, (x.n / top) * 100)}%"></i><b>${num(x.n)}</b></li>`).join("")}</ul>` : `<p class="tiny">${none}</p>`; };

    /* ---------- summary ---------- */

    async function loadSummary() {
      try { summary = await api("GET", "/api/report-control/summary"); summaryError = ""; } catch (e) { summaryError = e.message; }
      if (view === "summary") paintSummary();
    }
    const dataOf = (id) => (summary ? summary.regions.find((r) => r.id === id) || {} : {});

    function figures(rows, data) {
      // A region without a sales file cannot reach its target here, so it is left out of the share.
      const counted = rows.filter((r) => dataOf(r.id).sales); const left = rows.filter((r) => !counted.includes(r)).map((r) => r.city);
      const target = counted.reduce((n, r) => n + r.target, 0);
      const s = data.sales; const b = data.backorder;
      const share = s && target ? Math.round((s.delivered / target) * 100) : null;
      const than = s && s.lastMonthSameDays ? Math.round(((s.delivered - s.lastMonthSameDays) / s.lastMonthSameDays) * 100) : null;
      const m = match && (region ? match.regions.find((r) => r.id === region) : match.totals);
      return `<dl class="figures">
        <div><dt>Delivered this month</dt><dd>${s ? num(s.delivered) : "–"}</dd>${s ? `<p>${share != null ? `${share}% of the target of ${num(target)}${left.length ? `, without ${esc(left.join(", "))} (no sales file)` : ""}` : "No target set"}${than != null ? `. <span class="${than < 0 ? "poor" : "good"}">${than > 0 ? "+" : ""}${than}%</span> on last month's same days` : ""}</p>${share != null ? `<div class="meter"><i style="width:${Math.min(100, share)}%"></i></div>` : ""}` : "<p>No sales file pushed</p>"}</div>
        <div><dt>Open pro-forma</dt><dd>${s ? num(s.proforma) : "–"}</dd><p>${s ? "Made this month, not invoiced" : "No sales file pushed"}</p></div>
        <div><dt>Back orders</dt><dd>${b ? num(b.orders) : "–"}</dd><p>${b ? `${num(b.confirmed)} confirmed` : "No back order file pushed"}</p></div>
        <div><dt>Waiting over 90 days</dt><dd>${b ? num(b.over90) : "–"}</dd><p>${b && b.oldest ? `Oldest from ${showDay(b.oldest)}` : ""}</p></div>
        <div><dt>Cars to match between regions</dt><dd>${m ? num(m.between) : "–"}</dd><p>${m ? '<a href="#matching" style="color:inherit">Open Car matching</a>' : matchError ? esc(matchError) : "Counting"}</p></div></dl>`;
    }
    function daysChart(s) {
      const today = summary.today; const n = Number(today.slice(8));
      const list = Array.from({ length: n }, (_, i) => ({ d: i + 1, v: s.days[`${today.slice(0, 8)}${String(i + 1).padStart(2, "0")}`] || 0 }));
      const top = Math.max(1, ...list.map((x) => x.v));
      return `<div class="days" role="img" aria-label="Cars delivered per day this month: ${list.filter((x) => x.v).map((x) => `day ${x.d}, ${x.v}`).join("; ")}">${list.map((x) => `<span>${x.v || ""}<i class="${x.v ? "" : "zero"}" style="height:${(x.v / top) * 100}px;animation-delay:${x.d * 12}ms"></i><em>${x.d === 1 || x.d % 5 === 0 ? x.d : "&nbsp;"}</em></span>`).join("")}</div>`;
    }
    function paintSummary(moved) {
      const st = o.state();
      if (!st) { paint("<h2>Summary</h2><p class='sub'>Loading the regions</p>"); return; }
      if (!summary) { paint(`<h2>Summary</h2><p class="sub">${summaryError ? esc(summaryError) : "Reading the pushed files"}</p>`); return; }
      if (region && !st.regions.some((r) => r.id === region)) region = "";
      if (!region && st.regions.length === 1) region = st.regions[0].id;
      const line = (id) => { const d = dataOf(id).sales; const r = st.regions.find((x) => x.id === id); return d ? `${num(d.delivered)} delivered this month` : r && !r.files ? "No files yet" : "No sales file yet"; };
      const rows = region ? st.regions.filter((r) => r.id === region) : st.regions;
      const data = dataOf(region); const one = region ? rows[0] : null;
      const body = one ? `<div class="head"><div><h2>${esc(one.city)}</h2><p class="sub">${esc(one.label)}. ${one.files ? `${one.files} of ${st.fileCount} files, ${ago(one.at)}` : "No files yet"}${one.live ? ". Live for viewers" : ""}.</p></div>
          <div class="acts"><button type="button" class="btn primary" data-open="${esc(one.id)}">Open ${esc(one.city)} dashboards</button><button type="button" class="btn" data-push="${esc(one.id)}">Push files</button></div></div>`
        : `<div class="head"><div><h2>All regions</h2><p class="sub">A car or order that is in two regions' files is counted once in the totals.</p></div></div>`;
      const table = one ? "" : `<div class="sheet" style="margin-top:34px"><table><thead><tr><th>Region</th><th class="n">Delivered</th><th class="n">Target</th><th class="n">Reached</th><th class="n">Open pro-forma</th><th class="n">Back orders</th><th class="n">Confirmed</th><th class="n">Over 90 days</th><th>Last push</th></tr></thead><tbody>${st.regions.map((r) => { const d = dataOf(r.id); const s = d.sales; const b = d.backorder;
        return `<tr data-go="${esc(r.id)}"><td><button type="button" class="plain" data-region="${esc(r.id)}">${esc(r.city)}</button><small>${esc(r.label)}</small></td><td class="n">${s ? num(s.delivered) : "–"}</td><td class="n">${num(r.target)}</td><td class="n">${s && r.target ? `${Math.round((s.delivered / r.target) * 100)}%` : "–"}</td><td class="n">${s ? num(s.proforma) : "–"}</td><td class="n">${b ? num(b.orders) : "–"}</td><td class="n">${b ? num(b.confirmed) : "–"}</td><td class="n">${b ? num(b.over90) : "–"}</td><td>${ago(r.at)}<small>${r.files} of ${st.fileCount} files</small></td></tr>`; }).join("")}</tbody></table></div>`;
      const s = data.sales; const b = data.backorder;
      const parts = `<div class="pair">${s ? `<section class="wide"><h3>Delivered per day</h3>${daysChart(s)}</section><section><h3>Most deliveries this month</h3>${bars(s.people, "Nothing delivered this month")}</section><section><h3>Delivered products</h3>${bars(s.products, "Nothing delivered this month")}</section>` : ""}${b ? `<section><h3>Back orders by product</h3>${bars(b.products, "No back orders")}</section>` : ""}</div>`;
      paint(`${summaryError ? `<p class="note">${esc(summaryError)}</p>` : ""}${worlds(region, line)}<div${moved ? ' class="swap"' : ""}>${body}${figures(rows, data)}${table}${parts}</div>`);
    }

    /* ---------- car matching ---------- */

    async function loadMatch(rules) {
      matchBusy = true;
      if (view === "matching") paintMatch();
      try { match = await api(rules ? "POST" : "GET", "/api/report-control/match", rules); matchError = ""; } catch (e) { matchError = e.message; }
      matchBusy = false;
      if (view === "matching") paintMatch();
      else if (view === "summary") paintSummary();
    }
    const place = (c) => c.city || c.area || "an unknown area";
    const colour = (c) => `${c.extCode || c.ext} / ${c.intCode || c.int}`;
    function result(x) {
      if (x.kind === "waiting") return '<span class="move wait">No free car</span>';
      if (x.kind === "own") return `<span class="move own">Stays in ${esc(cityOf(x.region))}</span>`;
      return `<span class="move">${esc(place(x.car))} to ${esc(cityOf(x.region))}</span>`;
    }
    function queueOf(x) {
      const list = match.orders.filter((q) => q.spec === x.spec); const at = list.indexOf(x);
      return `<div class="line"><b>Number ${x.place} of ${x.of}</b> waiting for ${esc(x.product)} ${esc(x.suffix)}${match.rules.sameYear ? ` ${esc(x.year)}` : ""} in all regions, by order date.
        ${at ? ` An older order without a car wants a colour that no free car has.` : " It is the oldest, so it chose first."}
        <ol tabindex="0" aria-label="Queue for this car">${list.map((q) => `<li class="${q === x ? "me" : ""}"><span>${q.place}</span><span>${showDay(q.date)}</span><span>${esc(cityOf(q.region))}</span><span>${esc(q.no)}</span><span>${esc(q.colours.join(", "))}</span><span>${q.car ? `${esc(q.car.vin)}, ${esc(place(q.car))}` : '<span class="tiny">No free car</span>'}</span></li>`).join("")}</ol></div>`;
    }
    function rowsNow() {
      const words = look.text.toLowerCase().split(/\s+/).filter(Boolean);
      return match.orders.filter((x) => (look.kind === "all" || x.kind === look.kind) && (!look.region || x.region === look.region || (x.car && x.car.region === look.region))
        && (!words.length || words.every((w) => [x.no, x.product, x.suffix, x.year, x.salesman, x.colours.join(" "), x.car ? `${x.car.vin} ${x.car.area} ${x.car.location} ${x.car.city}` : ""].join(" ").toLowerCase().includes(w))));
    }
    function tableHtml() {
      const list = rowsNow();
      const head = `<p class="tiny" role="status" style="margin:0 0 6px">${num(list.length)} ${list.length === 1 ? "order" : "orders"}, oldest first. Press an order to see its queue.</p>`;
      if (!list.length) return `${head}<p class="sub">${look.text ? "Nothing here fits the search." : look.kind === "between" ? "No car of another area fits a waiting order with these choices. Try another secondary status." : "No orders here with these choices."}</p>`;
      return `${head}<div class="sheet"><table><thead><tr><th>Back order</th><th>Ordered</th><th>Car wanted</th><th>Queue</th><th>Matched car</th><th>Search area</th><th>Result</th></tr></thead><tbody>${list.slice(0, look.more).map((x) => { const id = `${x.no}|${x.place}|${x.spec}`; const open = look.open === id;
        return `<tr data-order="${esc(id)}" class="${open ? "open" : ""}"><td><button type="button" class="plain" aria-expanded="${open}">${esc(x.no)}</button><small>${esc(cityOf(x.region))}, ${esc(x.salesman || "no salesman")}</small></td><td style="white-space:nowrap">${showDay(x.date)}<small>${x.days == null ? "" : `${num(x.days)} days${x.confirmed ? "" : ", not confirmed"}`}</small></td><td>${esc(x.product)} ${esc(x.suffix)} ${esc(x.year)}<small>${esc(x.colours.join(", "))}</small></td><td>${x.place} of ${x.of}</td>
          <td>${x.car ? `${esc(x.car.vin)}<small>${esc(colour(x.car))}, ${esc(x.car.year)}, ${num(x.car.age)} days${x.car.choice > 1 ? `, colour choice ${x.car.choice}` : ""}</small>` : "–"}</td><td>${x.car ? `${esc(x.car.area)}<small>${esc(x.car.location)}${x.car.usage && x.car.usage !== "SA" ? `, ${esc(x.car.use || x.car.usage)}` : ""}</small>` : "–"}</td><td>${result(x)}</td></tr>${open ? `<tr class="open"><td colspan="7">${queueOf(x)}</td></tr>` : ""}`; }).join("")}</tbody></table></div>${list.length > look.more ? `<p><button type="button" class="btn" data-more>Show ${num(Math.min(100, list.length - look.more))} more</button></p>` : ""}`;
    }
    function rulesHtml() {
      const r = match.rules; const has = (list, v) => list.some((x) => x.toLowerCase() === v.toLowerCase());
      const statuses = match.statuses.concat(r.statuses.filter((s) => !has(match.statuses.map((x) => x.name), s)).map((name) => ({ name, cars: 0 })));
      const off = match.areas.filter((a) => has(r.skipAreas, a.name)).length;
      return `<details class="rules"${look.rules ? " open" : ""}><summary>Which cars and orders take part <span>${esc(r.statuses.join(", ") || "no status chosen")}${r.confirmedOnly ? ", confirmed orders" : ", all orders"}${r.sameYear ? ", same model year" : ""}${off ? `, ${off} ${off === 1 ? "area" : "areas"} left out` : ""}</span></summary><div class="in">
        <fieldset data-rule="statuses"><legend>Secondary status of the car</legend>${statuses.map((s) => `<label class="tick"><input type="checkbox" value="${esc(s.name)}"${has(r.statuses, s.name) ? " checked" : ""}>${esc(s.name || "(empty)")}<em>${num(s.cars)}</em></label>`).join("")}</fieldset>
        <fieldset data-rule="areas"><legend>Take cars from</legend>${match.areas.map((a) => `<label class="tick"><input type="checkbox" value="${esc(a.name)}"${has(r.skipAreas, a.name) ? "" : " checked"}>${esc(a.name)}${a.region ? ` (${esc(cityOf(a.region))})` : ""}<em>${num(a.cars)}</em></label>`).join("") || '<p class="tiny">No car has these statuses.</p>'}</fieldset>
        <div><fieldset data-rule="usages"><legend>Use of the car</legend>${match.usages.map((u) => `<label class="tick"><input type="checkbox" value="${esc(u.name)}"${has(r.skipUsages, u.name) ? "" : " checked"}>${esc(u.label ? `${u.label} (${u.name})` : u.name || "(empty)")}<em>${num(u.cars)}</em></label>`).join("")}</fieldset>
        <fieldset style="margin-top:20px"><legend>Orders</legend><label class="tick"><input type="checkbox" data-flag="confirmedOnly"${r.confirmedOnly ? " checked" : ""}>Confirmed orders only</label><label class="tick"><input type="checkbox" data-flag="sameYear"${r.sameYear ? " checked" : ""}>Model year must be the same</label></fieldset></div></div></details>`;
    }
    function paintMatch(moved) {
      const title = `<div class="head"><div><h2>Car matching between regions</h2><p class="sub">The back order files of all regions are one queue by order date. The oldest order chooses first, from its own region if a car fits there, otherwise from another search area.</p></div>${match ? '<div class="acts"><button type="button" class="btn" data-file>Download Excel</button></div>' : ""}</div>`;
      if (!match || !o.state()) { paint(`${title}<p class="sub">${matchError ? esc(matchError) : "Matching the cars. The first time takes a few seconds."}</p>`, moved); return; }
      const t = match.totals; const kinds = [["between", "Between regions", t.between], ["own", "Same region", t.own], ["waiting", "Waiting", t.waiting], ["all", "Whole queue", t.orders]];
      const bad = match.files.filter((f) => f.problem);
      const from = match.files.filter((f) => f.areas).map((f) => `${esc(f.city)}'s file for ${f.areas} ${f.areas === 1 ? "area" : "areas"} (newest car ${showDay(f.rtlNewest)})`);
      const none = match.files.filter((f) => !f.orders).map((f) => f.city);
      paint(`${title}${matchError ? `<p class="note" role="alert">${esc(matchError)}</p>` : ""}${bad.map((f) => `<p class="note">${esc(f.city)}: ${esc(f.problem)}</p>`).join("")}
        <div class="${matchBusy ? "busy" : ""}"><dl class="figures"><div><dt>Match between regions</dt><dd>${num(t.between)}</dd><p>The car has to move</p></div><div><dt>Match in the same region</dt><dd>${num(t.own)}</dd><p>No move needed</p></div><div><dt>Orders in the queue</dt><dd>${num(t.orders)}</dd><p>${t.notConfirmed ? `${num(t.notConfirmed)} not confirmed left out` : "Confirmed and not confirmed"}${t.alreadyHeld ? `, ${num(t.alreadyHeld)} already have a reserved car` : ""}</p></div><div><dt>Cars with the chosen status</dt><dd>${num(t.cars)}</dd><p>${num(t.carsLeft)} fit no waiting order</p></div></dl>
        <p class="tiny" style="margin:12px 0 18px">${from.length ? `Cars come from ${from.join(" and ")}.` : "No RTL file is pushed yet."}${none.length ? ` No back orders from ${esc(none.join(", "))}.` : ""}</p>${rulesHtml()}
        <div class="pickers"><div class="seg" role="group" aria-label="Orders to show">${kinds.map(([k, name, n]) => `<button type="button" data-kind="${k}" aria-pressed="${look.kind === k}">${name} ${num(n)}</button>`).join("")}</div>
          <select aria-label="Region" data-look="region"><option value="">All regions</option>${match.regions.map((r) => `<option value="${esc(r.id)}"${look.region === r.id ? " selected" : ""}>${esc(r.city)}</option>`).join("")}</select>
          <input type="search" data-look="text" placeholder="Search order, VIN, car, salesman" aria-label="Search" value="${esc(look.text)}" style="flex:1 1 240px;max-width:360px"></div>
        <div id="cars">${tableHtml()}</div></div>`, moved);
    }
    const repaintCars = () => { const box = into.querySelector("#cars"); if (box) box.innerHTML = tableHtml(); };
    let ruleTimer = 0;
    function changeRules() {
      const off = (name) => Array.from(into.querySelectorAll(`[data-rule="${name}"] input:not(:checked)`)).map((x) => x.value);
      const rules = { statuses: Array.from(into.querySelectorAll('[data-rule="statuses"] input:checked')).map((x) => x.value),
        // An area or use that has no car now keeps its choice.
        skipAreas: match.rules.skipAreas.filter((a) => !match.areas.some((x) => x.name === a)).concat(off("areas")), skipUsages: match.rules.skipUsages.filter((a) => !match.usages.some((x) => x.name === a)).concat(off("usages")),
        confirmedOnly: into.querySelector('[data-flag="confirmedOnly"]').checked, sameYear: into.querySelector('[data-flag="sameYear"]').checked };
      clearTimeout(ruleTimer);
      ruleTimer = setTimeout(() => { look.open = ""; loadMatch(rules); }, 650);
    }
    async function download() {
      const res = await fetch("/api/report-control/match/file", { cache: "no-store" });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))).error) || "The file did not download.");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob()); a.download = `Car matching ${match.today}.xlsx`; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }

    /* ---------- users ---------- */

    async function loadPeople() {
      try { const got = await api("GET", "/api/report-control/people"); people = got.people; ownPassword = got.ownPassword; peopleError = ""; } catch (e) { peopleError = e.message; }
      if (view === "users") paintUsers();
    }
    const fresh = () => ({ id: "", name: "", username: "", active: true, access: { regions: [], merge: false } });
    function paintUsers(moved) {
      const title = '<div class="head"><div><h2>Users</h2><p class="sub">Only you can add users, set their passwords, choose what they see and allow merging. A change works the next time they open or refresh a page.</p></div><div class="acts"><button type="button" class="btn primary" data-new>Add user</button></div></div>';
      if (!people || !o.state()) { paint(`${title}<p class="sub">${peopleError ? esc(peopleError) : "Loading the users"}</p>`, moved); return; }
      if (person !== NEW && !people.some((p) => p.id === person)) person = people.length ? people[0].id : NEW;
      const p = person === NEW ? fresh() : people.find((x) => x.id === person);
      const regions = o.state().regions; const a = p.access; const list = (id, k) => (a[id] && a[id][k]) || a[k] || [];
      const push = new Set(regions.flatMap((r) => (a.regions.includes(r.id) ? list(r.id, "push") : [])));
      paint(`${title}${ownPassword ? "" : '<p class="note">Your own password is still the one that came with the program, so anyone who knows it can open this page. Set <b>CONTROL_PASSWORD</b> in Railway, under Variables.</p>'}
        <div class="crew"><div class="list">${people.map((x) => `<button type="button" class="person" data-person="${esc(x.id)}" aria-pressed="${x.id === person}"><b>${esc(x.name)}</b><small>${x.active ? esc(x.access.regions.map(cityOf).filter(Boolean).join(", ") || "Sees no region yet") : "Cannot sign in"}${x.active && x.access.merge ? ", can merge" : ""}</small>${x.weak ? '<small class="poor">Password is easy to guess</small>' : ""}</button>`).join("") || '<p class="tiny">No users yet. Add the first one.</p>'}</div>
        <form class="form" autocomplete="off" novalidate><h3>${p.id ? esc(p.name) : "New user"}</h3>
          <div class="three"><label>Name<input name="name" maxlength="80" value="${esc(p.name)}"></label><label>Username<input name="username" maxlength="40" autocapitalize="none" value="${esc(p.username)}"></label>
          <label>${p.id ? "New password" : "Password"}<input name="password" type="text" maxlength="80" autocomplete="off" placeholder="${p.id ? "Leave empty to keep the old one" : "At least 6 characters"}"></label></div>
          <div class="block"><label class="tick"><input type="checkbox" name="active"${p.active ? " checked" : ""}>Can sign in</label><label class="tick"><input type="checkbox" name="merge"${a.merge ? " checked" : ""}>Can merge the regions that this user can see</label></div>
          <div class="block"><h3>What this user can see</h3><div class="sheet"><table><thead><tr><th>Dashboard</th>${regions.map((r) => `<th class="c"><label><input type="checkbox" data-all="${esc(r.id)}"${a.regions.includes(r.id) && list(r.id, "view").length === Auth.DASHBOARDS.length ? " checked" : ""}>${esc(r.city)}</label></th>`).join("")}</tr></thead><tbody>${Auth.DASHBOARDS.map((d) => `<tr><td>${esc(d.label)}</td>${regions.map((r) => `<td class="c"><input type="checkbox" data-see="${esc(r.id)}" value="${esc(d.id)}" aria-label="${esc(d.label)}, ${esc(r.city)}"${a.regions.includes(r.id) && list(r.id, "view").includes(d.id) ? " checked" : ""}></td>`).join("")}</tr>`).join("")}</tbody></table></div></div>
          <details class="block"${push.size ? " open" : ""}><summary style="cursor:pointer;font-weight:700">Files this user can push${push.size ? ` (${push.size})` : ""}</summary><div class="many" style="margin-top:10px">${Auth.PUSH_AREAS.map((x) => `<label class="tick"><input type="checkbox" data-push value="${esc(x.id)}"${push.has(x.id) ? " checked" : ""}>${esc(x.label.replace(/^Push · /, ""))}</label>`).join("")}</div></details>
          <div class="foot"><button type="submit" class="btn primary">${p.id ? "Save changes" : "Add user"}</button>${p.id ? '<button type="button" class="link" data-remove>Remove user</button>' : ""}<span role="status" class="${formBad ? "poor" : "good"}" style="font-weight:600">${esc(formNote)}</span></div></form></div>`, moved);
      formNote = ""; formBad = false;
    }
    function say(text, bad) { const el = into.querySelector(".form [role=status]"); if (el) { el.textContent = text; el.className = bad ? "poor" : "good"; } }
    async function savePerson(form) {
      const el = form.elements; const push = Array.from(form.querySelectorAll("[data-push]:checked")).map((x) => x.value);
      const access = { regions: [], merge: el.merge.checked, view: [], push: [] };
      o.state().regions.forEach((r) => {
        const see = Array.from(form.querySelectorAll(`[data-see="${CSS.escape(r.id)}"]:checked`)).map((x) => x.value);
        if (see.length) access.regions.push(r.id);
        access[r.id] = { view: see, push: see.length ? push : [] };
      });
      if (push.length && !access.regions.length) { say("Choose at least one dashboard first, so the user has a region to push to.", true); return; }
      const button = form.querySelector("[type=submit]");
      button.disabled = true; say("Saving");
      try {
        const saved = await api("POST", "/api/report-control/people", { id: person === NEW ? "" : person, name: el.name.value, username: el.username.value, password: el.password.value, active: el.active.checked, access });
        formNote = person === NEW ? `${saved.name} can sign in as "${saved.username}".` : "Saved.";
        person = saved.id;
        await loadPeople();
      } catch (e) { say(e.message, true); button.disabled = false; }
    }

    /* ---------- events ---------- */

    into.addEventListener("click", async (e) => {
      const b = e.target.closest("button, tr[data-order], tr[data-go]");
      if (!b || !into.contains(b)) return;
      const d = b.dataset; const row = b.closest("tr[data-order]");
      if (d.region != null || d.go) { region = d.go || d.region; const key = region; paintSummary(true); const now = into.querySelector(`.world[data-region="${CSS.escape(key)}"]`); if (now) { now.focus({ preventScroll: true }); now.scrollIntoView({ block: "nearest", inline: "nearest" }); } if (d.go || b.closest("table")) into.scrollTo({ top: 0, behavior: "smooth" }); }
      else if (d.open) o.openRegion(d.open);
      else if (d.push) o.push(d.push);
      else if (d.kind) { look.kind = d.kind; look.more = 60; look.open = ""; into.querySelectorAll("[data-kind]").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); repaintCars(); }
      else if (row) { look.open = look.open === row.dataset.order ? "" : row.dataset.order; repaintCars(); const now = Array.from(into.querySelectorAll("tr[data-order]")).find((x) => x.dataset.order === row.dataset.order); if (now) now.querySelector("button").focus({ preventScroll: true }); const me = into.querySelector(".line li.me"); if (me) me.parentElement.scrollTop = me.offsetTop - me.parentElement.offsetTop - 90; }
      else if (d.more != null) { look.more += 100; repaintCars(); }
      else if (d.file != null) { b.disabled = true; b.textContent = "Preparing the file"; try { await download(); } catch (err) { matchError = err.message; paintMatch(); return; } b.disabled = false; b.textContent = "Download Excel"; }
      else if (d.new != null) { person = NEW; paintUsers(); into.querySelector(".form input").focus(); }
      else if (d.person) { person = d.person; paintUsers(); }
      else if (d.remove != null) {
        if (d.sure !== "1") { d.sure = "1"; b.textContent = "Remove for good"; b.style.color = "var(--bad)"; setTimeout(() => { if (b.isConnected) { d.sure = ""; b.textContent = "Remove user"; b.style.color = ""; } }, 5000); return; }
        try { await api("DELETE", `/api/report-control/people/${encodeURIComponent(person)}`); person = ""; await loadPeople(); } catch (err) { say(err.message, true); }
      }
    });
    into.addEventListener("change", (e) => {
      const t = e.target;
      if (t.closest("[data-rule]") || t.dataset.flag) changeRules();
      else if (t.dataset.look === "region") { look.region = t.value; look.more = 60; repaintCars(); }
      else if (t.dataset.all) into.querySelectorAll(`[data-see="${CSS.escape(t.dataset.all)}"]`).forEach((x) => { x.checked = t.checked; });
      else if (t.dataset.see) { const all = Array.from(into.querySelectorAll(`[data-see="${CSS.escape(t.dataset.see)}"]`)); into.querySelector(`[data-all="${CSS.escape(t.dataset.see)}"]`).checked = all.every((x) => x.checked); }
    });
    into.addEventListener("input", (e) => { if (e.target.dataset.look === "text") { look.text = e.target.value; look.more = 60; repaintCars(); } });
    into.addEventListener("toggle", (e) => { if (e.target.matches(".rules")) look.rules = e.target.open; }, true);
    into.addEventListener("submit", (e) => { e.preventDefault(); savePerson(e.target); });

    function show() {
      const want = location.hash.slice(1);
      const next = VIEWS.includes(want) ? want : "summary";
      if (next === view) return;
      view = next;
      document.body.dataset.view = view;
      document.querySelectorAll(".views a").forEach((a) => { if (a.dataset.view === view) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); });
      if (view === "summary") paintSummary(true);
      if (view === "matching") { paintMatch(true); if (!match && !matchBusy && o.state()) loadMatch(); }
      if (view === "users") { paintUsers(true); if (o.state()) loadPeople(); }
      o.onView(view);
    }
    addEventListener("hashchange", show);
    ask.addEventListener("click", () => { const on = document.body.classList.toggle("ai-open"); ask.setAttribute("aria-pressed", String(on)); });

    let seen = "";
    show();
    return {
      /** The control room read its regions again. The files are counted again only after a push. */
      update() {
        const sign = JSON.stringify(o.state().regions);
        if (sign === seen) return;
        seen = sign;
        loadSummary(); loadMatch(); if (view === "users") loadPeople();
      },
      stale() { seen = ""; },
      /** For the assistant: what Khayri is looking at. */
      page() {
        if (view === "summary") return { name: "Control room, Summary", chosen: region ? [cityOf(region)] : [] };
        if (view === "matching") return { name: "Control room, Car matching between regions", chosen: look.region ? [cityOf(look.region)] : [] };
        if (view === "users") return { name: "Control room, Users", chosen: [] };
        return null;
      },
    };
  }
  window.ControlViews = { mount };
})();
