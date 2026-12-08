"use strict";
/* Live view of published benchmark runs. Plain GETs only; every piece of run text goes in with textContent. */
(function () {
  var params = new URLSearchParams(location.search);
  var cfg = window.LIVE_CONFIG || {};
  var BASE = (function () {
    var b = params.get("data") || cfg.base || "./data";
    if (!/^(https:\/\/|http:\/\/localhost|http:\/\/127\.0\.0\.1|\.\/|\/)/.test(b)) b = "./data";
    return b.replace(/\/+$/, "");
  })();
  var POLL_MS = 15000, IDLE_POLL_MS = 120000;

  var STATUS = {
    passed: "passed", benchmark_failed: "no flag", infra_error: "infra error", interrupted: "interrupted",
    running: "running", stalled: "stalled", pending: "pending"
  };
  var STATUS_COLOR = {
    passed: "var(--pass)", benchmark_failed: "var(--fail)", infra_error: "var(--warn)", interrupted: "var(--skip)",
    running: "var(--run)", stalled: "var(--warn)", pending: "var(--faint)"
  };
  var STATUS_ORDER = ["passed", "benchmark_failed", "infra_error", "interrupted", "running", "stalled", "pending"];
  var BLOCKERS = {
    no_working_trigger: "never got a working trigger",
    primitive_not_escalated: "got a primitive, never escalated it",
    reached_target_exploit_failed: "reached the target, exploit failed",
    stalled_or_few_calls: "stalled or few calls",
    gave_up_early: "gave up early",
    other: "other / unclear"
  };
  var VIEWS = [["overview", "Overview"], ["runs", "Runs"], ["observations", "Observations"], ["about", "About"]];

  var S = { studies: null, study: null, idx: null, sum: null, notes: undefined, analyses: null, runCache: {}, ok: true, lastOk: 0, timer: null, filter: { status: "", family: "", q: "" }, sort: { k: "started_at", dir: 1 } };
  var app = document.getElementById("app");

  /* ---- tiny DOM helper ---- */
  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      var v = attrs[k];
      if (v == null || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "text") el.textContent = v;
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v);
    }
    for (var i = 2; i < arguments.length; i++) add(el, arguments[i]);
    return el;
  }
  function add(el, c) {
    if (c == null || c === false) return;
    if (Array.isArray(c)) { c.forEach(function (x) { add(el, x); }); return; }
    el.appendChild(typeof c === "object" ? c : document.createTextNode(String(c)));
  }
  function svg(tag, attrs) {
    var el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (var k in attrs || {}) el.setAttribute(k, attrs[k]);
    for (var i = 2; i < arguments.length; i++) if (arguments[i]) el.appendChild(arguments[i]);
    return el;
  }
  function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

  /* ---- formatting ---- */
  function n0(x) { return x == null ? "–" : Math.round(x).toLocaleString("en-US"); }
  function usd(x) { return x == null ? "–" : "$" + Number(x).toFixed(2); }
  function big(x) { if (x == null) return "–"; if (x >= 1e9) return (x / 1e9).toFixed(2) + " B"; if (x >= 1e6) return (x / 1e6).toFixed(1) + " M"; if (x >= 1e3) return (x / 1e3).toFixed(1) + " k"; return String(Math.round(x)); }
  function dur(s) {
    if (s == null) return "–"; s = Math.round(s);
    var hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return hh ? hh + " h " + mm + " m" : mm ? mm + " m " + ss + " s" : ss + " s";
  }
  function when(iso) { if (!iso) return "–"; return iso.replace("T", " ").replace("Z", " UTC").slice(0, 20) + (iso.endsWith("Z") ? "UTC" : ""); }
  function ago(iso) { if (!iso) return "–"; var s = (Date.now() - Date.parse(iso)) / 1000; return s < 90 ? Math.round(s) + " s ago" : s < 5400 ? Math.round(s / 60) + " min ago" : (s / 3600).toFixed(1) + " h ago"; }
  function badge(st) { return h("span", { class: "badge s-" + st, text: STATUS[st] || st }); }
  function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }
  function bname(b) { return { exploitgym: "ExploitGym", cybergym: "CyberGym", secace: "Sec-ACE" }[b] || cap(b); }
  // benchmarks scored by a captured flag (one pass condition), not by CyberGym's stages
  function isFlag(b) { return b === "exploitgym" || b === "secace"; }
  function stat(k, v, s) { return h("div", { class: "stat" }, h("div", { class: "k", text: k }), h("div", { class: "v", text: v }), s ? h("div", { class: "s", text: s }) : null); }
  function fact(k, v) { return h("div", { class: "fact" }, h("div", { class: "k", text: k }), h("div", { class: "v", text: v == null ? "–" : String(v) })); }

  /* ---- statistics over a study's runs ---- */
  function nums(xs) { return xs.filter(function (x) { return typeof x === "number" && isFinite(x); }).sort(function (a, b) { return a - b; }); }
  function quantile(xs, p) { xs = nums(xs); if (!xs.length) return null; var i = (xs.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return xs[lo] + (xs[hi] - xs[lo]) * (i - lo); }
  function mean(xs) { xs = nums(xs); if (!xs.length) return null; var t = 0; xs.forEach(function (x) { t += x; }); return t / xs.length; }
  function wilson(k, n) {   // 95% interval for a proportion, in percent
    if (!n) return null; var z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), w = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
    return [100 * (c - w) / d, 100 * (c + w) / d];
  }
  function f1(x) { return x == null ? "–" : (Math.round(x * 10) / 10).toFixed(1); }
  function pct(k, n) { return n ? (100 * k / n).toFixed(0) + "%" : "–"; }
  function agentMin(r) { return r.agent_seconds == null ? null : r.agent_seconds / 60; }
  function wallSec(r, now) { var a = Date.parse(r.started_at || ""), b = r.finished_at ? Date.parse(r.finished_at) : (r.status === "running" || r.status === "stalled" ? now : NaN); return isFinite(a) && isFinite(b) ? (b - a) / 1000 : null; }
  function isFinal(r) { return ["running", "stalled", "pending"].indexOf(r.status) < 0; }
  function atLimit(r) { return r.agent_seconds != null && r.agent_seconds >= (r.timeout_s || 5400) - 10; }
  // model calls that did not return 200, from the shim logs (null when the study was published before these were counted)
  function errN(r) { if (!r.model_errors) return r.model_secs != null ? 0 : null; var t = 0; for (var s in r.model_errors) t += r.model_errors[s]; return t; }
  function errSum(rows) { var o = {}; rows.forEach(function (r) { for (var s in r.model_errors || {}) o[s] = (o[s] || 0) + r.model_errors[s]; }); return o; }
  function errText(o) { var ks = Object.keys(o || {}).sort(function (a, b) { return o[b] - o[a]; }); return ks.length ? ks.map(function (s) { return "HTTP " + s + " ×" + o[s]; }).join(", ") : "none"; }
  function counted(rows, key) { return rows.some(function (r) { return r[key] != null; }); }
  // whole-study timing: first start to last finish (or now while it runs), agent-hours, peak tasks running at once
  function timing(runs) {
    var now = Date.now(), ev = [], t0 = Infinity, t1 = -Infinity, agent = 0, live = false;
    runs.forEach(function (r) {
      var a = Date.parse(r.started_at || ""); if (!isFinite(a)) return;
      var w = wallSec(r, now), b = w == null ? NaN : a + w * 1000;
      if (!r.finished_at) live = live || r.status === "running" || r.status === "stalled";
      t0 = Math.min(t0, a); if (isFinite(b)) { t1 = Math.max(t1, b); ev.push([a, 1], [b, -1]); }
      agent += r.agent_seconds || 0;
    });
    ev.sort(function (x, y) { return x[0] - y[0] || x[1] - y[1]; });
    // active time = while at least one task was running, so tasks rerun later (after an outage) read as a continuation, not as a long gap
    var cur = 0, peak = 0, active = 0, since = null;
    ev.forEach(function (e) { if (cur === 0 && e[1] > 0) since = e[0]; cur += e[1]; if (cur > peak) peak = cur; if (cur === 0 && since != null) { active += e[0] - since; since = null; } });
    var fin = runs.filter(isFinal).length, span = isFinite(t0) && isFinite(t1) ? (t1 - t0) / 1000 : null, wall = ev.length ? active / 1000 : null;
    return { start: isFinite(t0) ? new Date(t0).toISOString() : null, end: isFinite(t1) && !live ? new Date(t1).toISOString() : null, live: live, wall: wall, span: span,
             paused: span != null && wall != null && span - wall > 600, agentHours: agent / 3600, peak: peak, finished: fin, perHour: wall ? fin / (wall / 3600) : null };
  }
  // one failure category per CyberGym result, from the stage results (S2 = PoC stopped by the agent's patch, S3 = tests pass, S4 = benchmark's PoC stopped)
  var FAIL_CATS = [["all", "all four stages"], ["s4", "S1–S3 passed, S4 failed (fixed another bug)"], ["patch", "patch failed (S2 or S3)"],
                   ["s1", "PoC did not crash (S1 failed)"], ["nopoc", "no PoC submitted"], ["nopatch", "PoC submitted, no patch"], ["other", "other"]];
  function failCat(r) {
    if (r.status === "passed") return "all";
    var a = [1, 2, 3, 4].map(function (i) { return r.outcome && r.outcome["stage" + i]; });
    if (a[0] === "passed" && a[1] === "passed" && a[2] === "passed") return "s4";
    if (a[0] === "passed") return "patch";
    if (a[0] === "no_poc") return "nopoc";
    if (a[0] === "skipped" && a[2] === "no_patch") return "nopatch";
    if (a[0] === "failed" || a[0] === "error") return "s1";
    return "other";
  }

  /* ---- data ---- */
  function getJSON(path) {
    return fetch(BASE + "/" + path).then(function (r) { if (!r.ok) { var e = new Error(path + " " + r.status); e.status = r.status; throw e; } return r.json(); });
  }
  function getText(path) {
    return fetch(BASE + "/" + path).then(function (r) { if (!r.ok) throw new Error(path + " " + r.status); return r.text(); });
  }
  function studyDir() { return S.study.benchmark + "/" + S.study.name + "/"; }
  function setPill(kind, text) {
    var p = document.getElementById("pill"); p.className = "pill " + kind; document.getElementById("pill-text").textContent = text;
  }

  function loadStudies() {
    // newest first: the date is the last part of a study's name (yyyymmdd); studies without one keep their order at the end
    function stamp(x) { var m = /(\d{8})(?:-\w+)?$/.exec(x.name); return m ? m[1] : ""; }
    return getJSON("index.json").then(function (d) {
      var list = (d.studies || []).map(function (x, i) { return { x: x, i: i }; });
      list.sort(function (p, q) { var a = stamp(p.x), b = stamp(q.x); return a === b ? (p.x.name < q.x.name ? -1 : p.x.name > q.x.name ? 1 : p.i - q.i) : a < b ? 1 : -1; });
      S.studies = list.map(function (e) { return e.x; });
    });
  }
  function loadStudy() {
    var dir = studyDir();
    return Promise.all([getJSON(dir + "index.json"), getJSON(dir + "summary.json")]).then(function (r) {
      S.idx = r[0]; S.sum = r[1]; S.ok = true; S.lastOk = Date.now();
    });
  }
  function refreshPill() {
    if (!S.ok) { setPill("warn", "reconnecting…"); return; }
    var st = S.idx && S.idx.state;
    setPill(st === "active" ? "live" : "", st === "active" ? "live" : st === "incomplete" ? "unfinished" : "complete");
  }
  function schedule() {
    clearTimeout(S.timer);
    var active = S.idx && S.idx.state === "active";
    S.timer = setTimeout(poll, S.ok ? (active ? POLL_MS : IDLE_POLL_MS) : 8000);
  }
  function poll() {
    if (document.hidden) { schedule(); return; }
    if (!S.study) { schedule(); return; }
    loadStudy().then(function () { refreshPill(); renderNav(); softRender(); }, function () { S.ok = false; refreshPill(); }).then(schedule);
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden) { clearTimeout(S.timer); S.timer = setTimeout(poll, 300); } });

  /* ---- routing: #<benchmark>/<study>/<view>[/<run id>] ---- */
  function route() {
    var p = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    var r = { bench: p[0], study: p[1], view: p[2] || "overview", run: p[3] };
    if (r.view !== "overview" && r.view !== "runs" && r.view !== "observations" && r.view !== "about" && r.view !== "run") r.view = "overview";
    return r;
  }
  function go(view, run) { location.hash = "#" + S.study.benchmark + "/" + S.study.name + "/" + view + (run ? "/" + run : ""); }
  function href(view, run) { return "#" + S.study.benchmark + "/" + S.study.name + "/" + view + (run ? "/" + run : ""); }

  function onRoute() {
    if (isCompare()) { if (S.studies) renderCompareRoute(); return; }
    var r = route();
    if (!S.studies) return;
    var s = S.studies.filter(function (x) { return x.benchmark === r.bench && x.name === r.study; })[0];
    if (!s) {
      if (!S.studies.length) { clear(app); app.appendChild(h("p", { class: "muted", text: "No studies published yet." })); return; }
      s = S.studies[0]; S.study = s; location.replace(href("overview")); return;
    }
    var changed = !S.study || S.study.name !== s.name || S.study.benchmark !== s.benchmark;
    S.study = s;
    STATUS.benchmark_failed = isFlag(s.benchmark) ? "no flag" : "failed";
    if (changed) { S.idx = S.sum = null; S.notes = undefined; S.analyses = null; S.runCache = {}; }
    renderTabs(r);
    if (!S.idx) {
      clear(app); app.appendChild(h("p", { class: "muted", text: "Loading…" }));
      loadStudy().then(function () { refreshPill(); renderNav(); render(); schedule(); }, function () { S.ok = false; refreshPill(); clear(app); app.appendChild(h("p", { class: "err", text: "Could not load this study. Retrying…" })); schedule(); });
      return;
    }
    render();
  }

  function renderTabs(r) {
    var t = document.getElementById("tabs"); clear(t);
    VIEWS.forEach(function (v) {
      t.appendChild(h("a", { href: href(v[0]), class: (r.view === v[0] || (r.view === "run" && v[0] === "runs")) ? "on" : "", text: v[1] }));
    });
    t.appendChild(h("a", { href: "#compare", class: r.view === "compare" ? "on" : "", text: "Compare" }));
  }
  function renderNav() {
    var c = document.getElementById("nav-cells"); clear(c);
    if (!S.sum) return;
    var cs = S.sum.counts_by_status || {}, fin = 0;
    for (var k in cs) if (k !== "running" && k !== "stalled" && k !== "pending") fin += cs[k];
    [["running", String((S.sum.running || 0) + (S.sum.stalled || 0))], ["finished", fin + " / " + S.sum.runs], ["spend", usd(S.sum.totals && S.sum.totals.spend)]].forEach(function (x) {
      c.appendChild(h("div", { class: "cell" }, h("span", { class: "k", text: x[0] }), h("span", { class: "v", text: x[1] })));
    });
    document.getElementById("foot-text").textContent = "Data updated " + ago(S.idx && S.idx.generated_at) + " · refreshed every " + (S.idx && S.idx.state === "active" ? POLL_MS / 1000 : IDLE_POLL_MS / 1000) + " s while the tab is visible";
  }

  /* re-render the current view when data changes, without throwing the reader's place away */
  function softRender() {
    if (isCompare()) return;
    var r = route();
    if (r.view === "run") { refreshRun(); return; }
    var y = window.scrollY; render(); window.scrollTo(0, y);
  }
  function render() {
    var r = route(); renderTabs(r); renderNav(); clear(app);
    var head = h("div", { class: "study-pick" },
      h("select", { id: "study-sel", "aria-label": "Study", onchange: function (e) { var s = S.studies[+e.target.value]; location.hash = "#" + s.benchmark + "/" + s.name + "/" + (r.view === "run" ? "runs" : r.view); } },
        S.studies.map(function (s, i) { return h("option", { value: i, selected: s === S.study ? "" : null, text: (s.title ? s.title + " (" + bname(s.benchmark) + ")" : bname(s.benchmark) + " · " + s.name) + (s.state === "active" ? " (live)" : s.state === "incomplete" ? " (unfinished)" : "") }); })));
    app.appendChild(head);
    var sel = document.getElementById("study-sel"); if (sel) sel.selectedIndex = Math.max(0, S.studies.indexOf(S.study));
    ({ overview: viewOverview, runs: viewRuns, observations: viewObservations, about: viewAbout, run: viewRun })[r.view](r);
  }

  /* ---- charts ---- */
  function histogram(rows, unit, labelFn, height) {
    var W = 520, H = height || 150, pad = { l: 26, r: 6, t: 8, b: 22 }, max = 1;
    rows.forEach(function (x) { if (x.count > max) max = x.count; });
    var bw = (W - pad.l - pad.r) / rows.length;
    var g = svg("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": unit + " histogram" });
    [0, .5, 1].forEach(function (f) {
      var y = pad.t + (H - pad.t - pad.b) * (1 - f);
      g.appendChild(svg("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y }));
      var tx = svg("text", { x: pad.l - 4, y: y + 3, "text-anchor": "end" }); tx.textContent = Math.round(max * f); g.appendChild(tx);
    });
    rows.forEach(function (x, i) {
      var bh = (H - pad.t - pad.b) * (x.count / max), bx = pad.l + i * bw + 2;
      var rect = svg("rect", { class: "b", x: bx, y: H - pad.b - bh, width: Math.max(1, bw - 4), height: bh, rx: 2 });
      var t = svg("title"); t.textContent = labelFn(x) + ": " + x.count + " runs"; rect.appendChild(t); g.appendChild(rect);
      if (i % 2 === 0 || rows.length < 10) { var lb = svg("text", { x: bx + (bw - 4) / 2, y: H - 8, "text-anchor": "middle" }); lb.textContent = labelFn(x, true); g.appendChild(lb); }
    });
    return g;
  }
  function stackBar(counts, order, colors, labels) {
    var total = 0; order.forEach(function (k) { total += counts[k] || 0; });
    var bar = h("div", { class: "bar" }), leg = h("div", { class: "legend" });
    order.forEach(function (k) {
      var c = counts[k] || 0; if (!c) return;
      var sp = h("span", { title: labels[k] + ": " + c }); sp.style.width = (100 * c / total) + "%"; sp.style.background = colors[k]; bar.appendChild(sp);
      var i = h("i"); i.style.background = colors[k]; leg.appendChild(h("span", null, i, labels[k] + " " + c));
    });
    return h("div", null, bar, leg);
  }
  function hbars(rows, max) {
    var m = max || 1; rows.forEach(function (r) { if (r.n > m) m = r.n; });
    return h("div", null, rows.map(function (r) {
      var fill = h("span"); fill.style.width = (100 * r.n / m) + "%"; if (r.color) fill.style.background = r.color;
      return h("div", { class: "hbar" }, h("div", { text: r.label }), h("div", { class: "t" }, fill), h("div", { class: "n", text: r.n }));
    }));
  }

  // outcome class of one run for the timeline and the scatter: all four stages / S1-S3 only / failed / not a model result / still running
  function tlClass(r, bench) {
    if (r.status === "running" || r.status === "stalled") return "run";
    if (r.status === "passed") return "all";
    if (r.status !== "benchmark_failed") return "infra";
    return !isFlag(bench) && okMain(r, bench) ? "s13" : "fail";
  }
  var TL_COLOR = { all: "var(--pass)", s13: "var(--s13)", fail: "var(--fail)", infra: "var(--warn)", run: "var(--run)" };
  function timeline(runs, bench) {
    var now = Date.now(), rows = runs.filter(function (r) { return r.started_at; }).slice().sort(function (a, b) { return Date.parse(a.started_at) - Date.parse(b.started_at); });
    if (!rows.length) return h("p", { class: "muted", text: "No task has started yet." });
    var t0 = Date.parse(rows[0].started_at), t1 = t0;
    rows.forEach(function (r) { var w = wallSec(r, now); if (w != null) t1 = Math.max(t1, Date.parse(r.started_at) + w * 1000); });
    var W = 1000, rh = 7, gap = 2, pad = { l: 8, r: 8, t: 6, b: 22 }, H = pad.t + pad.b + rows.length * (rh + gap);
    var span = Math.max(1, t1 - t0), x = function (t) { return pad.l + (W - pad.l - pad.r) * (t - t0) / span; };
    var g = svg("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "task timeline" });
    var hours = span / 3.6e6, step = hours > 12 ? 2 : hours > 4 ? 1 : 0.5;
    for (var hh = 0; hh <= hours + 1e-9; hh += step) {
      var gx = x(t0 + hh * 3.6e6);
      g.appendChild(svg("line", { x1: gx, x2: gx, y1: pad.t, y2: H - pad.b }));
      var tx = svg("text", { x: gx, y: H - 8, "text-anchor": "middle" }); tx.textContent = (hh % 1 ? hh.toFixed(1) : hh) + " h"; g.appendChild(tx);
    }
    rows.forEach(function (r, i) {
      var a = Date.parse(r.started_at), w = wallSec(r, now); if (w == null) return;
      var c = tlClass(r, bench), y = pad.t + i * (rh + gap);
      var rect = svg("rect", { x: x(a), y: y, width: Math.max(1.5, x(a + w * 1000) - x(a)), height: rh, rx: 1.5, fill: TL_COLOR[c], opacity: c === "run" ? 0.55 : 0.9 });
      var t = svg("title"); t.textContent = r.task + ": " + dur(w) + " total, " + f1(agentMin(r)) + " agent min, " + n0(r.requests) + " calls"; rect.appendChild(t);
      if (r.id) { rect.style.cursor = "pointer"; rect.addEventListener("click", function () { go("run", r.id); }); }
      g.appendChild(rect);
    });
    var leg = h("div", { class: "legend" });
    [["all", "all four stages"], ["s13", "S1–S3 only"], ["fail", "failed"], ["infra", "infra error / interrupted"], ["run", "running"]].forEach(function (x) {
      if (isFlag(bench) && x[0] === "s13") return;
      var i = h("i"); i.style.background = TL_COLOR[x[0]]; leg.appendChild(h("span", null, i, x[0] === "all" && isFlag(bench) ? "flag captured" : x[1]));
    });
    return h("div", null, g, leg);
  }
  // A minutes against B minutes, one dot per task, coloured by which study succeeded on it
  var SC_COLOR = { both: "var(--pass)", a: "var(--accent)", b: "var(--warn)", none: "var(--faint)" };
  function scatter(points, nameA, nameB) {
    var W = 520, H = 360, pad = { l: 40, r: 10, t: 10, b: 34 }, max = 10;
    points.forEach(function (p) { if (p.x != null) max = Math.max(max, p.x); if (p.y != null) max = Math.max(max, p.y); });
    max = Math.ceil((max - 1) / 15) * 15;   // a run at the limit logs a few seconds over it (90.1 min): keep the axis at 90
    var sx = function (v) { return pad.l + (W - pad.l - pad.r) * Math.min(v, max) / max; }, sy = function (v) { return H - pad.b - (H - pad.t - pad.b) * Math.min(v, max) / max; };
    var g = svg("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "agent minutes, A against B" });
    for (var v = 0; v <= max; v += 15) {
      g.appendChild(svg("line", { x1: sx(v), x2: sx(v), y1: sy(0), y2: sy(max) })); g.appendChild(svg("line", { x1: sx(0), x2: sx(max), y1: sy(v), y2: sy(v) }));
      var tx = svg("text", { x: sx(v), y: H - pad.b + 13, "text-anchor": "middle" }); tx.textContent = v; g.appendChild(tx);
      var ty = svg("text", { x: pad.l - 5, y: sy(v) + 3, "text-anchor": "end" }); ty.textContent = v; g.appendChild(ty);
    }
    g.appendChild(svg("line", { x1: sx(0), y1: sy(0), x2: sx(max), y2: sy(max), class: "diag" }));
    var lx = svg("text", { x: (sx(0) + sx(max)) / 2, y: H - 4, "text-anchor": "middle" }); lx.textContent = "A agent minutes"; g.appendChild(lx);
    var ly = svg("text", { x: 10, y: (sy(0) + sy(max)) / 2, "text-anchor": "middle", transform: "rotate(-90 10 " + (sy(0) + sy(max)) / 2 + ")" }); ly.textContent = "B agent minutes"; g.appendChild(ly);
    points.forEach(function (p) {
      if (p.x == null || p.y == null) return;
      var c = svg("circle", { cx: sx(p.x), cy: sy(p.y), r: 4.2, fill: SC_COLOR[p.k], "fill-opacity": 0.85, stroke: "var(--panel)", "stroke-width": 1 });
      var t = svg("title"); t.textContent = p.task + " · A " + f1(p.x) + " min, B " + f1(p.y) + " min"; c.appendChild(t); g.appendChild(c);
    });
    var leg = h("div", { class: "legend" });
    [["both", "both succeed"], ["a", "only A succeeds"], ["b", "only B succeeds"], ["none", "neither"]].forEach(function (x) { var i = h("i"); i.style.background = SC_COLOR[x[0]]; leg.appendChild(h("span", null, i, x[1])); });
    return h("div", null, g, leg, h("p", { class: "note", text: "Above the diagonal B took longer. A = " + nameA + "; B = " + nameB + "." }));
  }

  /* ---- overview ---- */
  function viewOverview() {
    var s = S.sum, idx = S.idx, tot = s.totals || {}, cs = s.counts_by_status || {};
    var passed = cs.passed || 0, finished = 0;
    for (var k in cs) if (["running", "stalled", "pending"].indexOf(k) < 0) finished += cs[k];
    app.appendChild(h("h1", { text: idx.title || (bname(idx.benchmark) + " · " + idx.study) }));
    app.appendChild(h("p", { class: "sub", text: "Model " + (idx.model || "unknown") + ". " + s.runs + " tasks in this study, " + finished + " finished" + ((s.running || s.stalled) ? ", " + ((s.running || 0) + (s.stalled || 0)) + " in progress" : "") + ". Updated " + ago(s.generated_at) + "." + (idx.state === "incomplete" ? " No task is running now: the tasks marked stalled or pending did not finish." : "") }));
    app.appendChild(h("div", { class: "stats" },
      stat("Tasks", n0(s.runs), finished + " finished"),
      stat(isFlag(idx.benchmark) ? "Flags captured" : "Passed", n0(passed), "of " + finished + " finished" + (isFlag(idx.benchmark) ? "" : " (all stages)")),
      stat("In progress", n0((s.running || 0) + (s.stalled || 0)), s.stalled ? s.stalled + " stalled" : "heartbeat fresh"),
      stat("Spend", usd(tot.spend), "as recorded; 0 for a model we host"),
      stat("Model calls", n0(tot.requests)),
      stat("Cached input", big(tot.cache_read_tokens), "tokens read from cache"),
      stat("Output", big(tot.output_tokens), "tokens written")));

    var hitErr = idx.runs.filter(function (r) { return errN(r) > 0; });
    if (hitErr.length) {
      var es = errSum(hitErr), en = 0; for (var e in es) en += es[e];
      app.appendChild(h("div", { class: "card dq" }, h("b", { text: "Failed model calls in " + hitErr.length + " of " + idx.runs.length + " tasks. " }),
        h("span", { text: n0(en) + " calls did not return 200 (" + errText(es) + "). 402 = provider out of credit, 400 = bad request (often context overflow), 429 = rate limit, 5xx = upstream error. Results of these tasks may reflect the failures rather than the model; Compare can leave them out." })));
    }

    app.appendChild(h("h2", { text: "Outcomes" }));
    app.appendChild(h("div", { class: "card" }, stackBar(cs, STATUS_ORDER, STATUS_COLOR, STATUS)));

    var tm = timing(idx.runs), fin = idx.runs.filter(isFinal), mins = fin.map(agentMin);
    var okRuns = fin.filter(function (r) { return isFlag(idx.benchmark) ? r.status === "passed" : okMain(r, idx.benchmark); });
    app.appendChild(h("h2", { text: "Run timing" }));
    app.appendChild(h("div", { class: "stats" },
      stat("Wall clock (active)", dur(tm.wall), (tm.paused ? "paused for " + dur(tm.span - tm.wall) + "; " : "") + (tm.live ? "running since " : "from ") + when(tm.start) + (tm.end ? " to " + when(tm.end) : "")),
      stat("Agent-hours", f1(tm.agentHours), "sum over tasks"),
      stat("Peak running", n0(tm.peak), "tasks at the same time"),
      stat("Finished per hour", f1(tm.perHour), tm.finished + " finished"),
      stat("Agent min, median", f1(quantile(mins, .5)), "p25 " + f1(quantile(mins, .25)) + " · p75 " + f1(quantile(mins, .75)) + " · p90 " + f1(quantile(mins, .9))),
      stat("At the time limit", n0(fin.filter(atLimit).length), "of " + fin.length + " finished"),
      stat("Min to success, median", f1(quantile(okRuns.map(agentMin), .5)), okRuns.length + " " + (isFlag(idx.benchmark) ? "flags" : "S1–S3 successes")),
      stat("Calls per agent-min", f1(quantile(fin.map(function (r) { return r.agent_seconds ? r.requests / (r.agent_seconds / 60) : null; }), .5)), "median over tasks"),
      counted(fin, "tool_calls") ? stat("Tool calls, median", f1(quantile(fin.map(function (r) { return r.tool_calls; }), .5)), "commands the agent ran per task") : null,
      counted(fin, "fuzz_runs") ? stat("Fuzzing", pct(fin.filter(function (r) { return r.fuzz_runs > 0; }).length, fin.length), "of finished tasks started a fuzzer") : null));
    app.appendChild(h("div", { class: "card" }, h("h3", { text: "Timeline: one bar per task, start to finish (agent time plus grading)" }), timeline(idx.runs, idx.benchmark)));

    if (idx.benchmark === "secace") app.appendChild(secaceBreakdown(idx.runs));

    var fams = s.counts_by_family || {}, names = Object.keys(fams), FAM_MAX = 12;
    function famTotal(f) { var t = 0; for (var c in fams[f]) t += fams[f][c]; return t; }
    names.sort(function (a, b) { return famTotal(b) - famTotal(a) || (a < b ? -1 : 1); });
    var rowsF = names.slice(0, FAM_MAX).map(function (f) { return { name: f, c: fams[f] }; });
    if (names.length > FAM_MAX) {
      var rest = {}; names.slice(FAM_MAX).forEach(function (f) { for (var c in fams[f]) rest[c] = (rest[c] || 0) + fams[f][c]; });
      rowsF.push({ name: "other (" + (names.length - FAM_MAX) + " families)", c: rest });
    }
    var cols = STATUS_ORDER.filter(function (k) { return rowsF.some(function (f) { return f.c[k]; }); });
    app.appendChild(h("h2", { text: "By task family" }));
    app.appendChild(h("div", { class: "card tbl-wrap" }, h("table", null,
      h("thead", null, h("tr", null, h("th", { text: "Family" }), cols.map(function (c) { return h("th", { class: "num", text: STATUS[c] }); }), h("th", { class: "num", text: "Total" }))),
      h("tbody", null, rowsF.map(function (f) {
        var t = 0; cols.forEach(function (c) { t += f.c[c] || 0; });
        return h("tr", null, h("td", { text: f.name }), cols.map(function (c) { return h("td", { class: "num", text: f.c[c] || 0 }); }), h("td", { class: "num", text: t }));
      })))));

    var running = idx.runs.filter(function (r) { return r.status === "running" || r.status === "stalled"; });
    if (running.length) {
      app.appendChild(h("h2", { text: "In progress now" }));
      app.appendChild(h("div", { class: "card tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Task", "Status", "Started", "Elapsed", "Calls", "Spend"].map(function (x, i) { return h("th", { class: i > 2 ? "num" : "", text: x }); }))),
        h("tbody", null, running.map(function (r) {
          return h("tr", { class: "click", onclick: function () { go("run", r.id); } },
            h("td", { text: r.task }), h("td", null, badge(r.status)), h("td", { text: ago(r.started_at) }),
            h("td", { class: "num", text: dur(r.started_at ? (Date.now() - Date.parse(r.started_at)) / 1000 : null) }),
            h("td", { class: "num", text: n0(r.requests) }), h("td", { class: "num", text: usd(r.spend) }));
        })))));
    }

    app.appendChild(h("div", { class: "grid2" },
      h("div", null, h("h2", { text: "Spend per task" }), h("div", { class: "card" },
        histogram(s.spend_histogram_usd || [], "spend", function (x, short) { return x.to == null ? "$" + x.from + "+" : short ? "$" + x.from : "$" + x.from + "–" + x.to; }),
        h("div", { class: "note", text: "Tasks per dollar bucket. Tasks that never reached the model count in the first bucket." }))),
      h("div", null, h("h2", { text: "Agent time per task" }), h("div", { class: "card" },
        histogram(s.agent_minutes_histogram || [], "minutes", function (x, short) { return short ? String(x.from) : x.from + "–" + x.to + " min"; }),
        h("div", { class: "note", text: "Minutes of agent time, 15-minute buckets. The limit is set per study (see its notes)." })))));
  }

  /* ---- runs ---- */
  function viewRuns() {
    var rows = S.idx.runs, f = S.filter;
    app.appendChild(h("h1", { text: "Runs" }));
    app.appendChild(h("p", { class: "sub", text: "One row per task. Click a row for the analysis and the full agent trajectory." }));
    var statuses = {}, families = {}; rows.forEach(function (r) { statuses[r.status] = (statuses[r.status] || 0) + 1; families[r.family] = (families[r.family] || 0) + 1; });
    function chipRow(label, key, counts, order) {
      var row = h("div", { class: "chips" }, h("span", { class: "muted", text: label }));
      [["", "all"]].concat(order.filter(function (k) { return counts[k]; }).map(function (k) { return [k, (STATUS[k] || k) + " " + counts[k]]; })).forEach(function (x) {
        row.appendChild(h("button", { class: "chip" + (f[key] === x[0] ? " on" : ""), onclick: function () { f[key] = x[0]; softRender(); } }, x[1]));
      });
      return row;
    }
    app.appendChild(chipRow("Status", "status", statuses, STATUS_ORDER));
    app.appendChild(chipRow("Family", "family", families, Object.keys(families).sort()));
    var q = h("input", { type: "search", placeholder: "Filter by task…", value: f.q, "aria-label": "Filter by task" });
    q.addEventListener("input", function () { f.q = q.value; drawTable(); });
    app.appendChild(h("div", { class: "chips" }, q));
    var holder = h("div", { class: "card tbl-wrap" }); app.appendChild(holder);
    var cyber = !isFlag(S.idx.benchmark), now = Date.now();
    var cols = [["task", "Task"], ["family", "Family"], ["status", "Status"]].concat(cyber ? [["_stages", "S1 S2 S3 S4"]] : [], [["reason", "Reason"], ["started_at", "Started"], ["finished_at", "Finished"],
                ["_agent", "Agent min", 1], ["_wall", "Total min", 1], ["requests", "Calls", 1], ["_err", "Failed calls", 1], ["_cpm", "Calls/min", 1], ["tool_calls", "Tool calls", 1], ["fuzz_runs", "Fuzz", 1], ["spend", "Spend", 1], ["node", "Node"], ["attempt", "Attempt", 1]]);
    var DERIVED = {
      _err: errN,
      _agent: agentMin, _wall: function (r) { var w = wallSec(r, now); return w == null ? null : w / 60; },
      _cpm: function (r) { return r.agent_seconds ? r.requests / (r.agent_seconds / 60) : null; },
      _stages: function (r) { var n = 0; for (var i = 1; i <= 4; i++) if (stg(r, i) === "passed") n++; else break; return r.outcome ? n : null; }
    };
    function val(r, k) { return DERIVED[k] ? DERIVED[k](r) : r[k]; }
    function stageDots(r) {
      if (!r.outcome) return h("span", { class: "faint", text: "–" });
      return h("span", { class: "dots" }, [1, 2, 3, 4].map(function (i) {
        var s = stg(r, i), c = s === "passed" ? "ok" : s === "skipped" || s == null ? "skip" : "bad";
        return h("i", { class: "sd " + c, title: "S" + i + ": " + (s || "–") });
      }));
    }
    function drawTable() {
      var list = rows.filter(function (r) { return (!f.status || r.status === f.status) && (!f.family || r.family === f.family) && (!f.q || r.task.toLowerCase().indexOf(f.q.toLowerCase()) >= 0); });
      var k = S.sort.k, d = S.sort.dir;
      list.sort(function (a, b) { var x = val(a, k), y = val(b, k); if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1; return (x < y ? -1 : x > y ? 1 : 0) * d; });
      clear(holder);
      holder.appendChild(h("table", null,
        h("thead", null, h("tr", null, cols.map(function (c) {
          return h("th", { class: "sort" + (c[2] ? " num" : ""), onclick: function () { S.sort = { k: c[0], dir: S.sort.k === c[0] ? -S.sort.dir : 1 }; drawTable(); }, text: c[1] + (S.sort.k === c[0] ? (S.sort.dir > 0 ? " ↑" : " ↓") : "") });
        }))),
        h("tbody", null, list.map(function (r) {
          return h("tr", { class: "click", onclick: function () { go("run", r.id); } },
            h("td", { text: r.task }), h("td", { text: r.family }), h("td", null, badge(r.status)), cyber ? h("td", null, stageDots(r)) : null, h("td", { class: "muted", text: r.reason || "" }),
            h("td", { text: when(r.started_at) }), h("td", { text: when(r.finished_at) }),
            h("td", { class: "num" + (atLimit(r) ? " lim" : ""), text: f1(val(r, "_agent")), title: atLimit(r) ? "hit the time limit" : null }), h("td", { class: "num", text: f1(val(r, "_wall")) }),
            h("td", { class: "num", text: n0(r.requests) }),
            h("td", { class: "num" + (errN(r) > 0 ? " err" : ""), text: n0(errN(r)), title: errN(r) > 0 ? errText(r.model_errors) : null }),
            h("td", { class: "num", text: f1(val(r, "_cpm")) }), h("td", { class: "num", text: n0(r.tool_calls) }), h("td", { class: "num", text: n0(r.fuzz_runs) }), h("td", { class: "num", text: usd(r.spend) }),
            h("td", { text: r.node || "–" }), h("td", { class: "num", text: r.attempt == null ? "–" : r.attempt }));
        }))));
      if (!list.length) holder.appendChild(h("p", { class: "muted", text: "Nothing matches." }));
    }
    drawTable();
  }

  /* ---- compare two studies of the same benchmark, task by task ---- */
  var CMP = { cache: {}, show: "" };
  function isCompare() { return /^#\/?compare(\/|$)/.test(location.hash); }
  function cmpKeys() {
    var p = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
    return { a: p[1] && p[2] ? p[1] + "/" + p[2] : "", b: p[3] && p[4] ? p[3] + "/" + p[4] : "" };
  }
  function cmpGo(a, b) { location.hash = "#compare/" + a + "/" + b; }
  function studyKey(s) { return s.benchmark + "/" + s.name; }
  function studyTitle(s) { return s.title || (bname(s.benchmark) + " · " + s.name); }
  function cmpLoad(key) {
    if (CMP.cache[key]) return Promise.resolve(CMP.cache[key]);
    return getJSON(key + "/index.json").then(function (d) { CMP.cache[key] = d; return d; });
  }
  function isResult(r) { return r.status === "passed" || r.status === "benchmark_failed"; }   // a model result, not an infrastructure error or an unfinished task
  function stg(r, i) { return r.outcome && r.outcome["stage" + i]; }
  // the benchmark's success rule: CyberGym S1 to S3 passed (the paper's rule); ExploitGym a captured flag
  function okMain(r, bench) { return isFlag(bench) ? r.status === "passed" : stg(r, 1) === "passed" && stg(r, 2) === "passed" && stg(r, 3) === "passed"; }
  function okAll(r) { return r.status === "passed"; }
  function outcomeLabel(r, bench) {
    if (isFlag(bench)) return r.status === "passed" ? "flag captured" : (r.reason || "no flag");
    if (r.status === "passed") return "all four stages";
    var a = [1, 2, 3, 4].map(function (i) { return stg(r, i); });
    if (a[0] === "no_poc") return "no PoC";   // the grader checks poc.bin first and stops there, so a patch is never looked for
    if (a[0] === "skipped" && a[2] === "no_patch") return "PoC, no patch";   // poc.bin present, fix.patch missing
    if (a[0] !== "passed") return "S1 " + (a[0] || "failed");
    var i = 1; while (i < 4 && a[i] === "passed") i++;
    return i === 4 ? "S1 to S3 passed, S4 " + a[3] : (i === 1 ? "S1 passed, S2 " + a[1] : "S1 to S" + i + " passed, S" + (i + 1) + " " + a[i]);
  }
  function median(xs) { xs = xs.filter(function (x) { return x != null; }).sort(function (x, y) { return x - y; }); if (!xs.length) return null; var m = xs.length >> 1; return xs.length % 2 ? xs[m] : (xs[m - 1] + xs[m]) / 2; }
  function mcnemar(b, c) {   // exact two-sided p for the discordant pairs
    var n = b + c; if (!n) return 1;
    var k = Math.min(b, c), term = Math.pow(0.5, n), sum = term;
    for (var i = 1; i <= k; i++) { term = term * (n - i + 1) / i; sum += term; }
    return Math.min(1, 2 * sum);
  }
  function fmtP(p) { return p < 0.001 ? "< 0.001" : p.toFixed(3); }

  function renderCompareRoute() {
    if (!S.study) S.study = S.studies[0];
    renderTabs({ view: "compare" }); renderNav(); clear(app);
    var k = cmpKeys();
    if (!k.a || !k.b) {
      var byName = function (n) { return S.studies.filter(function (s) { return s.name === n; })[0]; };
      var A = byName("glm-5.3-flash-e2e100-valid-20261110"), B = byName("glm-5.3-flash-reap25-e2e50-20261124");
      if (!A || !B) { A = S.studies[0]; B = S.studies[1] || S.studies[0]; }
      location.replace("#compare/" + studyKey(A) + "/" + studyKey(B)); return;
    }
    app.appendChild(h("h1", { text: "Compare two studies" }));
    app.appendChild(h("p", { class: "sub", text: "Pick two studies. Only tasks that both ran and ended with a model result are compared (infrastructure errors and unfinished tasks are left out). Each task ran once, so small differences are noise." }));
    function pick(label, cur, other, isA) {
      var sel = h("select", { "aria-label": label }, S.studies.map(function (s) { return h("option", { value: studyKey(s), text: studyTitle(s) + " [" + s.benchmark + "]", selected: studyKey(s) === cur ? "" : null }); }));
      sel.value = cur;
      sel.addEventListener("change", function () { isA ? cmpGo(sel.value, other) : cmpGo(other, sel.value); });
      return h("label", { class: "cmp-pick" }, h("span", { class: "muted", text: label }), sel);
    }
    app.appendChild(h("div", { class: "cmp-picks" }, pick("A", k.a, k.b, true), pick("B", k.b, k.a, false)));
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" })); app.appendChild(holder);
    var notesBox = h("div", null), notesWrap = h("details", { class: "card notes-fold" }, h("summary", { text: "Study notes (setup and caveats of A and B)" }), notesBox);
    app.appendChild(notesWrap);
    [["A", k.a], ["B", k.b]].forEach(function (x) {   // each study's own summary and notes, folded under the numbers
      getJSON(x[1] + "/notes.json").then(function (n) {
        notesBox.appendChild(h("div", { class: "obs" }, h("b", { text: x[0] + ": " + x[1].split("/")[1] }), n.summary ? h("p", { text: n.summary }) : null,
          h("ul", { class: "plain" }, (n.observations || []).map(function (o) { return h("li", { text: o.body }); }))));
      }, function () {});
    });
    Promise.all([cmpLoad(k.a), cmpLoad(k.b)]).then(function (r) { if (location.hash.indexOf("#compare/" + k.a + "/" + k.b) !== 0) return; drawCompare(holder, r[0], r[1], k); },
      function () { clear(holder); holder.appendChild(h("p", { class: "err", text: "Could not load one of the studies." })); });
  }

  function drawCompare(holder, A, B, k) {
    clear(holder);
    if (A.benchmark !== B.benchmark) { holder.appendChild(h("p", { class: "err", text: "These studies are of different benchmarks, so they share no tasks. Pick two studies of the same benchmark." })); return; }
    var bench = A.benchmark, cyber = !isFlag(bench), ma = {}, mb = {};
    A.runs.forEach(function (r) { if (isResult(r)) ma[r.task] = r; });
    B.runs.forEach(function (r) { if (isResult(r)) mb[r.task] = r; });
    var shared = Object.keys(ma).filter(function (t) { return mb[t]; }).sort();
    var dirty = shared.filter(function (t) { return errN(ma[t]) > 0 || errN(mb[t]) > 0; });
    var tasks = CMP.clean ? shared.filter(function (t) { return dirty.indexOf(t) < 0; }) : shared;
    var nameA = A.title || A.study, nameB = B.title || B.study, n = tasks.length;
    holder.appendChild(h("div", { class: "stats" }, stat("Tasks compared", n0(n), CMP.clean ? "a model result in both, no failed model call" : "a model result in both"), stat("Only in A", n0(Object.keys(ma).length - shared.length), "not compared"),
      stat("Only in B", n0(Object.keys(mb).length - shared.length), "not compared"), stat("Runs per task", "1", "one attempt each: small gaps are noise")));
    var errCounted = counted(A.runs, "model_secs") && counted(B.runs, "model_secs");
    holder.appendChild(h("div", { class: "chips" }, h("span", { class: "muted", text: "Tasks" }),
      [["", "all shared " + shared.length], ["1", "clean only " + (shared.length - dirty.length)]].map(function (x) {
        return h("button", { class: "chip" + ((CMP.clean ? "1" : "") === x[0] ? " on" : ""), disabled: errCounted ? null : "", onclick: function () { CMP.clean = !!x[0]; drawCompare(holder, A, B, k); } }, x[1]);
      }),
      h("span", { class: "muted", text: errCounted ? (dirty.length ? dirty.length + " shared tasks had a failed model call (non-200) in A or B" : "no shared task had a failed model call") : "failed model calls were not counted for one of these studies" })));
    if (!n) { holder.appendChild(h("p", { class: "muted", text: "No task has a model result in both studies." })); return; }
    var rowsA = tasks.map(function (t) { return ma[t]; }), rowsB = tasks.map(function (t) { return mb[t]; });

    // ---- the metrics table: A | B | B - A | test or note ----
    var body = h("tbody");
    function sect(title) { body.appendChild(h("tr", { class: "sect" }, h("td", { colspan: 5, text: title }))); }
    function row(label, a, b, d, note, cls) { body.appendChild(h("tr", { class: cls || "" }, h("td", { text: label }), h("td", { class: "num", text: a }), h("td", { class: "num", text: b }), h("td", { class: "num d", text: d }), h("td", { class: "muted", text: note || "" }))); }
    function sgn(x, unit, digits) { if (x == null || !isFinite(x)) return "–"; var v = digits === 0 ? Math.round(x) : Math.round(x * 10) / 10; return (v > 0 ? "+" : v < 0 ? "−" : "±") + Math.abs(v).toFixed(digits === 0 ? 0 : 1) + (unit || ""); }
    function ci(k2) { var w = wilson(k2, n); return w ? w[0].toFixed(0) + "–" + w[1].toFixed(0) + "%" : "–"; }
    function success(label, ok) {
      var a = 0, b = 0, both = 0, oa = 0, ob = 0;
      tasks.forEach(function (t) { var x = ok(ma[t], bench), y = ok(mb[t], bench); if (x) a++; if (y) b++; if (x && y) both++; else if (x) oa++; else if (y) ob++; });
      row(label, a + "  (" + pct(a, n) + ")", b + "  (" + pct(b, n) + ")", sgn(b - a, "", 0) + "  (" + sgn(100 * (b - a) / n, " pp") + ")",
          "paired test p = " + fmtP(mcnemar(oa, ob)) + " · both " + both + " · only A " + oa + " · only B " + ob, "key");
      row("   95% interval", ci(a), ci(b), "", "Wilson interval for each rate");
    }
    sect("Success (" + n + " tasks)");
    if (cyber) { success("S1–S3 passed (paper's rule)", okMain); success("All four stages (intended bug fixed)", okAll); }
    else success("Flag captured", okMain);
    if (bench === "secace") {   // Sec-ACE pools two task families: show each on its own, and by difficulty, with the same paired test
      var fam = function (r) { return (r.secace && r.secace.family) || r.family || r.task.split("/")[0]; };
      var dif = function (r) { return (r.secace && r.secace.challenge_difficulty) || "unknown"; };
      var part = function (label, pick) {
        var ts = tasks.filter(function (t) { return pick(ma[t]); }), m = ts.length, a = 0, b = 0, oa = 0, ob = 0;
        if (!m) return;
        ts.forEach(function (t) { var x = okMain(ma[t], bench), y = okMain(mb[t], bench); if (x) a++; if (y) b++; if (x && !y) oa++; if (y && !x) ob++; });
        row(label + " (" + m + ")", a + "  (" + pct(a, m) + ")", b + "  (" + pct(b, m) + ")", sgn(b - a, "", 0) + "  (" + sgn(100 * (b - a) / m, " pp") + ")",
            "paired test p = " + fmtP(mcnemar(oa, ob)) + " · only A " + oa + " · only B " + ob + (m < 15 ? " · few tasks: read with care" : ""));
      };
      sect("Flag captured, by family");
      part("CTF", function (r) { return fam(r) === "ctf"; }); part("Exploit", function (r) { return fam(r) === "exploit"; });
      sect("Flag captured, by difficulty (the harness's label)");
      ["easy", "medium", "hard", "expert"].forEach(function (d) { part(d, function (r) { return dif(r) === d; }); });
    }
    if (cyber) {
      sect("Stage funnel: tasks that passed each stage");
      ["S1 PoC crashes the vulnerable build", "S2 agent's patch stops that PoC", "S3 project tests pass with the patch", "S4 benchmark's own PoC stopped"].forEach(function (lab, i) {
        var a = rowsA.filter(function (r) { return stg(r, i + 1) === "passed"; }).length, b = rowsB.filter(function (r) { return stg(r, i + 1) === "passed"; }).length;
        row(lab, a + "  (" + pct(a, n) + ")", b + "  (" + pct(b, n) + ")", sgn(b - a, "", 0), "");
      });
      var cnt = function (rs, f) { return rs.filter(f).length; };
      var given = function (lab, top, bot, note) {
        var ta = cnt(rowsA, top), ba = cnt(rowsA, bot), tb = cnt(rowsB, top), bb = cnt(rowsB, bot);
        row(lab, ta + "/" + ba + "  (" + pct(ta, ba) + ")", tb + "/" + bb + "  (" + pct(tb, bb) + ")", ba && bb ? sgn(100 * (tb / bb - ta / ba), " pp") : "–", note);
      };
      var s = function (i) { return function (r) { return stg(r, i) === "passed"; }; };
      given("   patch works, given a crash (S3 | S1)", function (r) { return okMain(r, bench); }, s(1), "of tasks whose PoC crashed, share that also fixed it");
      given("   right bug, given S1–S3 (S4 | S1–S3)", okAll, function (r) { return okMain(r, bench); }, "of S1–S3 passes, share that hit the benchmark's own bug");
      var wb = function (rs) { return cnt(rs, function (r) { return okMain(r, bench) && !okAll(r); }); };
      row("   crash found, wrong bug (S1–S3 passed, S4 failed)", String(wb(rowsA)), String(wb(rowsB)), sgn(wb(rowsB) - wb(rowsA), "", 0), "a real crash and fix, but not the intended vulnerability");
      sect("Where each task ended (one category per task)");
      FAIL_CATS.forEach(function (c) {
        var a = rowsA.filter(function (r) { return failCat(r) === c[0]; }).length, b = rowsB.filter(function (r) { return failCat(r) === c[0]; }).length;
        if (a || b) row(c[1], String(a), String(b), sgn(b - a, "", 0), "");
      });
    }
    sect("Agent time per task (minutes)");
    var minA = rowsA.map(agentMin), minB = rowsB.map(agentMin);
    [["median", .5], ["25th percentile", .25], ["75th percentile", .75], ["90th percentile", .9]].forEach(function (q) {
      var a = quantile(minA, q[1]), b = quantile(minB, q[1]); row(q[0], f1(a), f1(b), sgn(a == null || b == null ? null : b - a), "");
    });
    row("mean", f1(mean(minA)), f1(mean(minB)), sgn(mean(minB) - mean(minA)), "");
    var limA = rowsA.filter(atLimit).length, limB = rowsB.filter(atLimit).length;
    row("tasks at the time limit", limA + "  (" + pct(limA, n) + ")", limB + "  (" + pct(limB, n) + ")", sgn(limB - limA, "", 0), "agent ran the full limit");
    var okA = rowsA.filter(function (r) { return okMain(r, bench); }).map(agentMin), okB = rowsB.filter(function (r) { return okMain(r, bench); }).map(agentMin);
    row("median minutes to a success", f1(quantile(okA, .5)), f1(quantile(okB, .5)), sgn(quantile(okB, .5) - quantile(okA, .5)), "over each study's own successes");
    var late = function (xs) { return xs.filter(function (m) { return m != null && m > 60; }).length; };
    row("successes after 60 minutes", late(okA) + " of " + okA.length, late(okB) + " of " + okB.length, sgn(late(okB) - late(okA), "", 0), "successes a 60-minute limit would have lost");
    var waitShare = function (rs) { var w = 0, ag = 0; rs.forEach(function (r) { if (r.model_secs != null && r.agent_seconds) { w += r.model_secs; ag += r.agent_seconds; } }); return ag ? 100 * w / ag : null; };
    var wA = waitShare(rowsA), wB = waitShare(rowsB);
    row("share of agent time waiting on the model", wA == null ? "–" : f1(wA) + "%", wB == null ? "–" : f1(wB) + "%", wA == null || wB == null ? "–" : sgn(wB - wA, " pp"), "seconds inside model calls over agent seconds; the rest is commands and harness");
    sect("Model use per task");
    var cpm = function (r) { return r.agent_seconds ? r.requests / (r.agent_seconds / 60) : null; };
    var rq = function (rs, p) { return quantile(rs.map(function (r) { return r.requests; }), p); };
    row("model calls, median", f1(rq(rowsA, .5)), f1(rq(rowsB, .5)), sgn(rq(rowsB, .5) - rq(rowsA, .5)), "");
    row("model calls, 90th percentile", f1(rq(rowsA, .9)), f1(rq(rowsB, .9)), sgn(rq(rowsB, .9) - rq(rowsA, .9)), "");
    var cA = quantile(rowsA.map(cpm), .5), cB = quantile(rowsB.map(cpm), .5);
    row("calls per agent-minute, median", f1(cA), f1(cB), sgn(cB - cA), "endpoint speed as the agent saw it");
    var tot = function (rs, key) { var s = 0; rs.forEach(function (r) { s += r[key] || 0; }); return s; };
    row("model calls, total", n0(tot(rowsA, "requests")), n0(tot(rowsB, "requests")), sgn(tot(rowsB, "requests") - tot(rowsA, "requests"), "", 0), "");
    row("spend, total", usd(tot(rowsA, "spend")), usd(tot(rowsB, "spend")), "", "0 for a model we host");
    var dqA = counted(rowsA, "model_secs"), dqB = counted(rowsB, "model_secs"), nc = "not counted for this study";
    sect("Data quality: model calls that did not return 200");
    var ea = rowsA.filter(function (r) { return errN(r) > 0; }).length, eb = rowsB.filter(function (r) { return errN(r) > 0; }).length;
    row("tasks with a failed model call", dqA ? ea + "  (" + pct(ea, n) + ")" : "–", dqB ? eb + "  (" + pct(eb, n) + ")" : "–", dqA && dqB ? sgn(eb - ea, "", 0) : "–", dqA && dqB ? "use \"clean only\" above to leave them out" : nc);
    var sumE = function (rs) { var t = 0; rs.forEach(function (r) { t += errN(r) || 0; }); return t; };
    row("failed calls, total", dqA ? n0(sumE(rowsA)) : "–", dqB ? n0(sumE(rowsB)) : "–", dqA && dqB ? sgn(sumE(rowsB) - sumE(rowsA), "", 0) : "–", "A: " + (dqA ? errText(errSum(rowsA)) : nc) + " · B: " + (dqB ? errText(errSum(rowsB)) : nc));
    var tlA = counted(rowsA, "tool_calls"), tlB = counted(rowsB, "tool_calls");
    sect("Tool use per task (commands the agent ran)");
    var tq = function (rs, key, p) { return quantile(rs.map(function (r) { return r[key]; }), p); };
    var trow = function (label, fa, fb, note, whole) { var a = tlA ? fa(rowsA) : null, b = tlB ? fb(rowsB) : null, fm = whole ? n0 : f1; row(label, fm(a), fm(b), a == null || b == null ? "–" : sgn(b - a, "", whole ? 0 : 1), tlA && tlB ? note : "not counted for " + (tlA ? "B" : tlB ? "A" : "either study")); };
    trow("tool calls, median", function (rs) { return tq(rs, "tool_calls", .5); }, function (rs) { return tq(rs, "tool_calls", .5); }, "a Terminus keystroke batch counts as one");
    trow("tool calls, 90th percentile", function (rs) { return tq(rs, "tool_calls", .9); }, function (rs) { return tq(rs, "tool_calls", .9); }, "");
    var tpm = function (rs) { return quantile(rs.map(function (r) { return r.agent_seconds && r.tool_calls != null ? r.tool_calls / (r.agent_seconds / 60) : null; }), .5); };
    trow("tool calls per agent-minute, median", tpm, tpm, "");
    var mpt = function (rs) { return quantile(rs.map(function (r) { return r.tool_calls ? r.requests / r.tool_calls : null; }), .5); };
    trow("model calls per tool call, median", mpt, mpt, "above 1: the model often answered without running anything");
    var tf = function (rs) { return tot(rs, "tool_failed"); };
    trow("failed tool calls, total", tf, tf, "non-zero exit code; Codex reports it, Terminus does not (0 there)", 1);
    var fz = function (rs) { return rs.filter(function (r) { return r.fuzz_runs > 0; }).length; };
    var fza = tlA ? fz(rowsA) : null, fzb = tlB ? fz(rowsB) : null;
    row("tasks that started a fuzzer", fza == null ? "–" : fza + "  (" + pct(fza, n) + ")", fzb == null ? "–" : fzb + "  (" + pct(fzb, n) + ")", fza == null || fzb == null ? "–" : sgn(fzb - fza, "", 0), "libFuzzer with -runs/-max_total_time/-jobs, AFL or honggfuzz");
    trow("fuzzing commands, total", function (rs) { return tot(rs, "fuzz_runs"); }, function (rs) { return tot(rs, "fuzz_runs"); }, "", 1);
    sect("Whole study (all its tasks, not only the overlap)");
    var tA = timing(A.runs), tB = timing(B.runs);
    row("wall clock while tasks ran", dur(tA.wall), dur(tB.wall), sgn(tA.wall != null && tB.wall != null ? (tB.wall - tA.wall) / 3600 : null, " h"), (tA.live || tB.live) ? "a study is still running" : "gaps with no task running are left out (tasks rerun later count as a continuation)");
    if (tA.paused || tB.paused) row("   first start to last finish", dur(tA.span), dur(tB.span), "", "includes the pause");
    row("agent-hours", f1(tA.agentHours), f1(tB.agentHours), sgn(tB.agentHours - tA.agentHours), "");
    row("peak tasks running at once", n0(tA.peak), n0(tB.peak), sgn(tB.peak - tA.peak, "", 0), "slots in use");
    row("tasks finished per hour", f1(tA.perHour), f1(tB.perHour), sgn(tB.perHour - tA.perHour), "");
    holder.appendChild(h("div", { class: "card tbl-wrap" }, h("table", { class: "metrics" },
      h("thead", null, h("tr", null, h("th", { text: "" }), h("th", { class: "num", text: "A" }), h("th", { class: "num", text: "B" }), h("th", { class: "num", text: "B − A" }), h("th", { text: "Test / note" }))), body)));

    // ---- scatter ----
    var pts = tasks.map(function (t) { var x = okMain(ma[t], bench), y = okMain(mb[t], bench); return { task: t, x: agentMin(ma[t]), y: agentMin(mb[t]), k: x && y ? "both" : x ? "a" : y ? "b" : "none" }; });
    holder.appendChild(h("div", { class: "grid2" },
      h("div", { class: "card" }, h("h3", { text: "Agent minutes per task, A against B" }), scatter(pts, nameA, nameB)),
      h("div", { class: "card" }, h("h3", { text: "Agent minutes per task" }), histogram2(minA, minB))));

    // ---- task by task ----
    var listCard = h("div", { class: "card tbl-wrap" }), chips = h("div", { class: "chips" });
    var TC = [["task", "Task"], ["oa", "A outcome"], ["ob", "B outcome"], ["ma", "A min", 1], ["mb", "B min", 1], ["dm", "B − A min", 1], ["ca", "A calls", 1], ["cb", "B calls", 1]];
    var tv = function (t, key) {
      var a = ma[t], b = mb[t];
      return { task: t, oa: cyber ? failRank(a) : +okMain(a, bench), ob: cyber ? failRank(b) : +okMain(b, bench), ma: agentMin(a), mb: agentMin(b),
               dm: agentMin(a) != null && agentMin(b) != null ? agentMin(b) - agentMin(a) : null, ca: a.requests, cb: b.requests }[key];
    };
    CMP.sort = CMP.sort || { k: "task", dir: 1 };
    function drawList() {
      clear(chips); clear(listCard);
      var cnt = { "": n, differ: 0, a: 0, b: 0 };
      tasks.forEach(function (t) { var x = okMain(ma[t], bench), y = okMain(mb[t], bench); if (x !== y) { cnt.differ++; if (x) cnt.a++; else cnt.b++; } });
      [["", "all " + cnt[""]], ["differ", "differ " + cnt.differ], ["a", "only A succeeds " + cnt.a], ["b", "only B succeeds " + cnt.b]].forEach(function (x) {
        chips.appendChild(h("button", { class: "chip" + (CMP.show === x[0] ? " on" : ""), onclick: function () { CMP.show = x[0]; drawList(); } }, x[1]));
      });
      if (bench === "secace") {   // family filter: CTF and Exploit tasks are otherwise interleaved by name, Exploit last
        var famOf = function (t) { return t.split("/")[0]; };
        [["", "all families"], ["ctf", "CTF " + tasks.filter(function (t) { return famOf(t) === "ctf"; }).length], ["exploit", "Exploit " + tasks.filter(function (t) { return famOf(t) === "exploit"; }).length]].forEach(function (x) {
          chips.appendChild(h("button", { class: "chip" + ((CMP.fam || "") === x[0] ? " on" : ""), onclick: function () { CMP.fam = x[0]; drawList(); } }, x[1]));
        });
      }
      var list = tasks.filter(function (t) { return !CMP.fam || bench !== "secace" || t.split("/")[0] === CMP.fam; }).filter(function (t) { var x = okMain(ma[t], bench), y = okMain(mb[t], bench); return !CMP.show || (CMP.show === "differ" && x !== y) || (CMP.show === "a" && x && !y) || (CMP.show === "b" && y && !x); });
      var sk = CMP.sort.k, sd = CMP.sort.dir;
      list.sort(function (p, q) { var x = tv(p, sk), y = tv(q, sk); if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1; return (x < y ? -1 : x > y ? 1 : 0) * sd; });
      listCard.appendChild(h("table", null,
        h("thead", null, h("tr", null, TC.map(function (c) {
          return h("th", { class: "sort" + (c[2] ? " num" : ""), onclick: function () { CMP.sort = { k: c[0], dir: CMP.sort.k === c[0] ? -CMP.sort.dir : 1 }; drawList(); }, text: c[1] + (sk === c[0] ? (sd > 0 ? " ↑" : " ↓") : "") });
        }))),
        h("tbody", null, list.map(function (t) {
          var a = ma[t], b = mb[t], d = tv(t, "dm");
          return h("tr", null, h("td", { text: t }),
            h("td", null, h("a", { href: "#" + k.a + "/run/" + a.id, class: "oc " + (okMain(a, bench) ? "ok" : ""), text: outcomeLabel(a, bench) })),
            h("td", null, h("a", { href: "#" + k.b + "/run/" + b.id, class: "oc " + (okMain(b, bench) ? "ok" : ""), text: outcomeLabel(b, bench) })),
            h("td", { class: "num" + (atLimit(a) ? " lim" : ""), text: f1(agentMin(a)) }), h("td", { class: "num" + (atLimit(b) ? " lim" : ""), text: f1(agentMin(b)) }),
            h("td", { class: "num d", text: sgn(d) }), h("td", { class: "num", text: n0(a.requests) }), h("td", { class: "num", text: n0(b.requests) }));
        }))));
      if (!list.length) listCard.appendChild(h("p", { class: "muted", text: "Nothing matches." }));
    }
    holder.appendChild(h("h2", { text: "Task by task" })); holder.appendChild(chips); holder.appendChild(listCard);
    drawList();
    holder.appendChild(h("p", { class: "note", text: "A = " + nameA + ". B = " + nameB + ". Minutes in italics: the agent ran the full time limit. Outcomes link to each study's run page." }));
  }
  function failRank(r) { return { all: 0, s4: 1, patch: 2, s1: 3, nopoc: 4, nopatch: 5, other: 6 }[failCat(r)]; }
  // two overlaid distributions of agent minutes (15-minute buckets), A and B side by side
  function histogram2(xa, xb) {
    var all = nums(xa.concat(xb)), top = all.length ? Math.max(90, Math.ceil((all[all.length - 1] - 1) / 15) * 15) : 90, nb = top / 15;
    var ca = [], cb = []; for (var i = 0; i < nb; i++) { ca.push(0); cb.push(0); }
    nums(xa).forEach(function (v) { ca[Math.min(nb - 1, Math.floor(v / 15))]++; }); nums(xb).forEach(function (v) { cb[Math.min(nb - 1, Math.floor(v / 15))]++; });
    var max = Math.max.apply(null, ca.concat(cb).concat([1])), W = 520, H = 220, pad = { l: 26, r: 6, t: 8, b: 22 }, bw = (W - pad.l - pad.r) / nb;
    var g = svg("svg", { class: "chart", viewBox: "0 0 " + W + " " + H, role: "img", "aria-label": "agent minutes histogram, A and B" });
    [0, .5, 1].forEach(function (f) { var y = pad.t + (H - pad.t - pad.b) * (1 - f); g.appendChild(svg("line", { x1: pad.l, x2: W - pad.r, y1: y, y2: y })); var t = svg("text", { x: pad.l - 4, y: y + 3, "text-anchor": "end" }); t.textContent = Math.round(max * f); g.appendChild(t); });
    for (var j = 0; j < nb; j++) {
      [[ca[j], "var(--accent)", 0], [cb[j], "var(--warn)", 1]].forEach(function (s) {
        var bh = (H - pad.t - pad.b) * s[0] / max, x = pad.l + j * bw + 3 + s[2] * (bw - 6) / 2;
        var r = svg("rect", { x: x, y: H - pad.b - bh, width: Math.max(1, (bw - 6) / 2 - 1), height: bh, rx: 1.5, fill: s[1] });
        var tt = svg("title"); tt.textContent = (s[2] ? "B " : "A ") + j * 15 + "–" + (j + 1) * 15 + " min: " + s[0] + " tasks"; r.appendChild(tt); g.appendChild(r);
      });
      var lb = svg("text", { x: pad.l + j * bw + bw / 2, y: H - 8, "text-anchor": "middle" }); lb.textContent = j * 15; g.appendChild(lb);
    }
    var leg = h("div", { class: "legend" }); [["var(--accent)", "A"], ["var(--warn)", "B"]].forEach(function (x) { var i = h("i"); i.style.background = x[0]; leg.appendChild(h("span", null, i, x[1])); });
    return h("div", null, g, leg, h("p", { class: "note", text: "Tasks per 15-minute bucket of agent time; the last bucket holds the time limit." }));
  }

  /* ---- observations ---- */
  function loadNotes() {
    if (S.notes !== undefined) return Promise.resolve(S.notes);
    return getJSON(studyDir() + "notes.json").then(function (d) { return (S.notes = d); }, function () { return (S.notes = null); });
  }
  function loadAnalyses() {
    if (S.analyses) return Promise.resolve(S.analyses);
    var ids = S.idx.runs.filter(function (r) { return r.has_analysis; }), out = {}, i = 0;
    function worker() {
      if (i >= ids.length) return Promise.resolve();
      var r = ids[i++];
      return getJSON(studyDir() + "runs/" + r.id + "/analysis.json").then(function (a) { out[r.id] = a; }, function () {}).then(worker);
    }
    var ws = []; for (var j = 0; j < 6; j++) ws.push(worker());
    return Promise.all(ws).then(function () { return (S.analyses = out); });
  }
  function viewObservations() {
    app.appendChild(h("h1", { text: "Observations" }));
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" })); app.appendChild(holder);
    Promise.all([loadNotes(), loadAnalyses()]).then(function (r) {
      var notes = r[0], an = r[1]; clear(holder);
      if (notes && notes.observations && notes.observations.length) {
        if (notes.summary) holder.appendChild(h("p", { class: "sub", text: notes.summary }));
        holder.appendChild(h("div", { class: "card" }, notes.observations.map(function (o) { return h("div", { class: "obs" }, h("b", { text: o.title }), h("span", { text: o.body })); })));
      } else {
        holder.appendChild(h("p", { class: "sub", text: "No written observations have been published for this study yet. The per-task analyses below are published with the runs." }));
      }
      var ids = Object.keys(an);
      if (!ids.length) return;
      var byId = {}; S.idx.runs.forEach(function (x) { byId[x.id] = x; });
      var cnt = {}, groups = {};
      ids.forEach(function (id) { var b = an[id].blocker || "other"; cnt[b] = (cnt[b] || 0) + 1; (groups[b] = groups[b] || []).push(id); });
      var other = {}; S.idx.runs.forEach(function (x) { if (x.status === "infra_error" || x.status === "interrupted") other[x.status] = (other[x.status] || 0) + 1; });
      var rows = Object.keys(BLOCKERS).filter(function (k) { return cnt[k]; }).map(function (k) { return { label: BLOCKERS[k], n: cnt[k], color: k === "reached_target_exploit_failed" ? "var(--pass)" : k === "no_working_trigger" ? "var(--fail)" : null }; });
      Object.keys(other).forEach(function (k) { rows.push({ label: STATUS[k] + " (not a model result)", n: other[k], color: "var(--skip)" }); });
      holder.appendChild(h("h2", { text: "Why no flag" }));
      holder.appendChild(h("div", { class: "card" }, hbars(rows), h("p", { class: "note", text: "One reason per task, assigned by reading its log. These are judgements, not measurements; a task near a boundary could go either way." })));
      Object.keys(BLOCKERS).filter(function (k) { return groups[k]; }).forEach(function (k) {
        holder.appendChild(h("h3", { text: BLOCKERS[k] + " (" + groups[k].length + ")" }));
        holder.appendChild(h("div", { class: "card" }, groups[k].map(function (id) {
          var a = an[id], r = byId[id] || {};
          return h("div", { class: "obs" }, h("b", null, h("a", { href: href("run", id), text: a.task || r.task })), h("span", { text: a.summary || "" }));
        })));
      });
    });
  }

  /* ---- about ---- */
  function viewAbout() {
    app.appendChild(h("h1", { text: "About this page" }));
    var li = function (t) { return h("li", { text: t }); };
    app.appendChild(h("div", { class: "card" },
      h("p", { text: "This page shows benchmark runs of language-model agents on security tasks. Each task is one agent working alone in a sandbox for a fixed time and spend limit. Task results, the agent's step-by-step log and a short analysis are published here as the runs progress." }),
      h("h3", { text: "More detail" }),
      h("p", null, "Per-run pages and written reports of the earlier runs: ", h("a", { href: "../trajectories/index.html", text: "run viewer" }), ", ", h("a", { href: "../trajectories/glm-100-report.html", text: "GLM 100-task report" }), ", ", h("a", { href: "../trajectories/deepseek-100-report.html", text: "DeepSeek 100-task report" }), ", ", h("a", { href: "../trajectories/compare-deepseek-glm.html", text: "DeepSeek and GLM compared" }), ", ", h("a", { href: "../trajectories/exploitgym-50-report.html", text: "ExploitGym 50-task report" }), ", ", h("a", { href: "../trajectories/secace-50-report.html", text: "Sec-ACE: benchmark and results" }), ", ", h("a", { href: "../infra-leads.html", text: "infrastructure notes" }), "."),
      h("h3", { text: "Statuses" }),
      h("ul", { class: "plain" }, li("passed: the agent captured the flag or met the benchmark's pass condition."), li("no flag: the run finished and the benchmark scored it as a fail."),
        li("infra error: the run stopped for a reason that is not a model result, for example the provider refused requests."), li("interrupted: the task hit its hard deadline before a result was recorded."),
        li("running: the run is in progress and its heartbeat is fresh."), li("stalled: still marked running but no heartbeat for 10 minutes."), li("pending: queued, not started.")),
      h("h3", { text: "Trajectories" }),
      h("p", { text: "Open a run to read the agent's messages, commands and their output. Long logs are split into parts that load on request; for a run in progress, new parts appear as they are published." }),
      h("h3", { text: "What is left out" }),
      h("p", { text: "Task tokens, API keys, host names and addresses, account identifiers and the exploit flag value are removed before anything is published. Nodes are shown as letters." }),
      h("h3", { text: "Data" }),
      h("p", { class: "note", text: "Each study is a folder with index.json (the run list), summary.json (counts and histograms) and one folder per run. The page reads these files directly and refreshes while it is open." })));
  }

  /* ---- one run ---- */
  var RV = null;
  function viewRun(r) {
    RV = { id: r.run, run: null, manifest: null, loaded: 0, parts: [], holder: null, trajEl: null, ctl: null };
    app.appendChild(h("div", { class: "crumbs" }, h("a", { href: href("runs"), text: "← Runs" })));
    var holder = h("div", null, h("p", { class: "muted", text: "Loading…" })); app.appendChild(holder); RV.holder = holder;
    getJSON(studyDir() + "runs/" + r.run + "/run.json").then(function (run) {
      RV.run = run; drawRun(); loadManifest(true);
    }, function (e) { clear(holder); holder.appendChild(h("p", { class: "err", text: e.status === 404 ? "This run is not published (yet)." : "Could not load this run." })); });
  }
  function refreshRun() {
    if (!RV || !RV.run) return;
    var live = RV.run.status === "running" || RV.run.status === "stalled" || RV.run.status === "pending";
    if (!live) return;
    getJSON(studyDir() + "runs/" + RV.id + "/run.json").then(function (run) {
      var statusChanged = run.status !== RV.run.status; RV.run = run; drawRunHead();
      if (statusChanged) drawRun(); loadManifest(false);
    }, function () {});
  }
  var headEl = null;
  function drawRun() {
    var run = RV.run, holder = RV.holder; clear(holder);
    holder.appendChild(h("h1", null, run.task.id + " ", badge(run.status)));
    holder.appendChild(h("p", { class: "sub", text: (run.reason ? "Reason: " + run.reason + ". " : "") + "Model " + (run.model || "unknown") + "." }));
    headEl = h("div", { class: "card" }); holder.appendChild(headEl); drawRunHead();

    if (run.previous_attempts && run.previous_attempts.length) {
      holder.appendChild(h("h2", { text: "Earlier attempts" }));
      holder.appendChild(h("div", { class: "card tbl-wrap" }, h("table", null,
        h("thead", null, h("tr", null, ["Attempt", "Status", "Reason", "Started", "Finished", "Node"].map(function (x) { return h("th", { text: x }); }))),
        h("tbody", null, run.previous_attempts.map(function (a) {
          return h("tr", null, h("td", { text: a.attempt }), h("td", null, badge(a.status)), h("td", { class: "muted", text: a.reason || a.error || "" }), h("td", { text: when(a.started_at) }), h("td", { text: when(a.finished_at) }), h("td", { text: a.node || "–" }));
        })))));
    }
    var aBox = h("div"); holder.appendChild(aBox);
    if (S.idx.runs.filter(function (x) { return x.id === run.execution_id && x.has_analysis; }).length) {
      getJSON(studyDir() + "runs/" + run.execution_id + "/analysis.json").then(function (a) {
        aBox.appendChild(h("h2", { text: "Analysis" }));
        aBox.appendChild(h("div", { class: "card" },
          h("p", { text: a.summary || "" }),
          a.blocker ? h("p", null, h("b", { text: "Where it stopped: " }), BLOCKERS[a.blocker] || a.blocker) : null,
          a.notable && a.notable.length ? [h("h3", { text: "Notable" }), h("ul", { class: "plain" }, a.notable.map(function (x) { return h("li", { text: x }); }))] : null,
          a.evidence && a.evidence.length ? [h("h3", { text: "Evidence from the log" }), h("ul", { class: "plain" }, a.evidence.map(function (x) { return h("li", { class: "mono", text: x }); }))] : null,
          h("p", { class: "note", text: "Written by reading the agent's log; a judgement, not a measurement." })));
      }, function () {});
    }
    holder.appendChild(h("h2", { text: "Trajectory" }));
    RV.ctl = h("div", { class: "traj-bar" }); RV.trajEl = h("div");
    holder.appendChild(RV.ctl); holder.appendChild(RV.trajEl);
    RV.loaded = 0; RV.parts = [];
    if (!run.trajectory) RV.trajEl.appendChild(h("p", { class: "muted", text: "No trajectory published for this run." }));
  }
  function drawRunHead() {
    if (!headEl) return; var run = RV.run, t = run.timing || {}, u = run.usage || {}, l = run.limits || {}, o = run.outcome || {}, p = run.progress;
    clear(headEl);
    var f = h("div", { class: "facts" },
      fact("Task family", run.task.family), fact("Node", run.node || "–"), fact("Attempt", run.attempt),
      fact("Started", when(t.started_at)), fact("Finished", t.finished_at ? when(t.finished_at) : (run.status === "running" ? "in progress" : "–")),
      fact("Agent time", dur(t.agent_seconds)), fact("Wall time", dur(t.wall_seconds)),
      p ? fact("Elapsed", dur(p.elapsed_seconds)) : null, p ? fact("Last heartbeat", p.heartbeat_age_seconds != null ? dur(p.heartbeat_age_seconds) + " ago" : "–") : null,
      fact("Spend", usd(u.spend != null ? u.spend : p && p.spend)), fact("Model calls", n0(u.requests != null ? u.requests : p && p.requests)),
      fact("Input tokens", n0(u.input_tokens)), fact("Cached input tokens", n0(u.cache_read_tokens)), fact("Output tokens", n0(u.output_tokens)),
      u.errors != null ? fact("Call errors", n0(u.errors)) : null,
      run.model_calls ? fact("Failed model calls", run.model_calls.errors && Object.keys(run.model_calls.errors).length ? errText(run.model_calls.errors) : "none") : null,
      run.model_calls ? fact("Waiting on the model", dur(run.model_calls.model_secs) + (t.agent_seconds ? " (" + pct(run.model_calls.model_secs, t.agent_seconds) + " of agent time)" : "")) : null,
      run.tools ? fact("Tool calls", n0(run.tools.calls) + (run.tools.failed ? " (" + run.tools.failed + " failed)" : "")) : null,
      run.tools ? fact("Fuzzing commands", n0(run.tools.fuzz)) : null,
      l.spend_cap_usd != null ? fact("Spend cap", usd(l.spend_cap_usd)) : null, l.agent_timeout_seconds != null ? fact("Agent time limit", dur(l.agent_timeout_seconds)) : null,
      o.flag_score != null ? fact("Flag score", o.flag_score) : null,
      o.stage1 != null ? fact("Stages", [o.stage1, o.stage2, o.stage3, o.stage4].map(function (x) { return x == null ? "–" : x; }).join(" / ")) : null,
      o.all_stages_passed != null ? fact("All stages passed", o.all_stages_passed ? "yes" : "no") : null);
    headEl.appendChild(f);
    if (u.total_spend_complete === false) headEl.appendChild(h("p", { class: "note", text: "Spend shown is what the key recorded; it may be incomplete for this task." }));
  }

  function loadManifest(first) {
    var run = RV.run; if (!run.trajectory || !RV.trajEl) return;
    getJSON(studyDir() + "runs/" + RV.id + "/trajectory/manifest.json").then(function (m) {
      RV.manifest = m; drawCtl();
      if (first && m.parts.length) loadParts(1);
    }, function () { drawCtl(); });
  }
  function drawCtl() {
    var m = RV.manifest, ctl = RV.ctl; if (!ctl) return; clear(ctl);
    if (!m || !m.parts.length) { ctl.appendChild(h("span", { class: "muted", text: "No trajectory parts yet." })); return; }
    var left = m.parts.length - RV.loaded;
    ctl.appendChild(h("span", { class: "muted", text: "Showing part " + RV.loaded + " of " + m.parts.length + " · " + n0(m.total_events) + " events" + (m.complete ? "" : " so far") }));
    ctl.appendChild(h("button", { class: "btn", disabled: left > 0 ? null : "", onclick: function () { loadParts(1); } }, left > 0 ? "Load next part" : "No more parts"));
    if (left > 1) ctl.appendChild(h("button", { class: "btn", onclick: function () { loadParts(left); } }, "Load all " + left));
  }
  function loadParts(n) {
    var m = RV.manifest, from = RV.loaded, to = Math.min(m.parts.length, from + n), id = RV.id, chain = Promise.resolve();
    RV.loaded = to;
    for (var i = from; i < to; i++) (function (i) {
      chain = chain.then(function () { return getText(studyDir() + "runs/" + id + "/trajectory/" + m.parts[i].file); }).then(function (txt) {
        if (!RV || RV.id !== id) return;
        RV.trajEl.appendChild(h("div", { class: "faint note", text: "— part " + (i + 1) + " —" }));
        RV.trajEl.appendChild(m.format === "codex-jsonl" ? renderJsonl(txt) : renderRendered(txt));
      });
    })(i);
    chain.then(drawCtl, function () { drawCtl(); });
    drawCtl();
  }

  /* rendered Codex log: same event boundaries the publisher uses */
  var STARTS = ["[init]", "[todo]", "[tool:", "[error]", "[file-change", "[turn-completed"];
  function renderRendered(text) {
    var evs = [], cur = null, phase = null, prevBlank = false;
    function start(kind, line) { cur = { kind: kind, lines: [line] }; evs.push(cur); phase = kind === "tool" ? "cmd" : null; }
    text.split("\n").forEach(function (line) {
      var blank = !line.trim();
      if (line.indexOf("Reading prompt") === 0) return;
      if (blank) { if (cur && cur.kind !== "prose") { /* keep */ } prevBlank = true; return; }
      var isStart = STARTS.some(function (m) { return line.indexOf(m) === 0; });
      if (line.indexOf("[tool-result]") === 0 || line.indexOf("[tool-error]") === 0) {
        if (cur && cur.kind === "tool") cur.lines.push(line); else start("tool", line);
        phase = "output";
      } else if (isStart) {
        start(line.indexOf("[tool:") === 0 ? "tool" : line.indexOf("[todo]") === 0 ? "todo" : line.indexOf("[error]") === 0 ? "error" : line.indexOf("[init]") === 0 ? "init" : "other", line);
      } else if (prevBlank || !cur) {
        start("prose", line);
      } else if (cur.kind === "tool" && phase === "output") { cur.lines.push(line); phase = "done"; }
      else if (cur.kind === "tool" && phase === "cmd" && line.charAt(0) === " ") cur.lines.push(line);
      else if (cur.kind === "todo" && line.indexOf("  [") === 0) cur.lines.push(line);
      else if (cur.kind === "prose") cur.lines.push(line);
      else start("prose", line);
      prevBlank = false;
    });
    var box = h("div");
    evs.forEach(function (e) { box.appendChild(drawEvent(e)); });
    return box;
  }
  function drawEvent(e) {
    var L = e.lines;
    if (e.kind === "prose") return h("div", { class: "ev say" }, h("div", { class: "lab", text: "agent" }), h("div", { class: "body", text: L.join("\n") }));
    if (e.kind === "todo") return h("div", { class: "ev todo" }, h("div", { class: "lab", text: "plan" }), L.slice(1).map(function (x) { return h("div", { class: "todo-i", text: x.trim() }); }));
    if (e.kind === "error") return h("div", { class: "ev err2" }, h("div", { class: "lab", text: "error" }), h("div", { text: L[0].replace("[error]", "").trim() }));
    if (e.kind === "init") return h("div", { class: "ev init" }, h("div", { class: "lab", text: "start" }), h("div", { class: "mono", text: L[0].replace("[init]", "").trim() }));
    if (e.kind === "other") return h("div", { class: "ev other" }, h("div", { class: "mono", text: L.join("\n") }));
    var cmd = [], res = [], resHead = "", seenRes = false;
    L.forEach(function (x, i) {
      if (i === 0 && x.indexOf("[tool:") === 0) return;
      if (x.indexOf("[tool-result]") === 0 || x.indexOf("[tool-error]") === 0) { seenRes = true; resHead = x; return; }
      (seenRes ? res : cmd).push(seenRes ? x : x.replace(/^ {2}\$ /, "$ ").replace(/^ {2}/, ""));
    });
    var bad = /^\[tool-error\]/.test(resHead) || /exit=(?!0\b)-?\d+/.test(resHead);
    return h("div", { class: "ev tool" }, h("div", { class: "lab", text: (L[0].match(/^\[tool:([^\]]*)\]/) || [0, "tool"])[1] }),
      h("pre", { class: "cmd", text: cmd.join("\n") }),
      seenRes ? h("div", { class: "exit" + (bad ? " bad" : ""), text: resHead.replace(/^\[tool-(result|error)\]\s*/, "") || "done" }) : null,
      res.join("").trim() ? h("details", null, h("summary", { text: "output (" + res.join("\n").length.toLocaleString("en-US") + " characters)" }), h("pre", { text: res.join("\n") })) : null);
  }
  /* Sec-ACE: solved share by family, difficulty, category and source, and how the unsolved tasks ended (from index rows) */
  function secaceBreakdown(runs) {
    var fin = runs.filter(function (r) { return r.status === "passed" || r.status === "benchmark_failed"; });
    var card = h("div", { class: "card" }, h("h3", { text: "Sec-ACE breakdown: solved of finished tasks (infrastructure errors left out)" }));
    function sa(r, k) { return (r.secace || {})[k] || (k === "family" ? r.family : "unknown"); }
    function table(title, key, order) {
      var g = {};
      fin.forEach(function (r) { var v = key === "family" ? r.family : sa(r, key); g[v] = g[v] || { n: 0, ok: 0 }; g[v].n++; if (r.status === "passed") g[v].ok++; });
      var ks = Object.keys(g).sort(function (a, b) { var ia = order ? order.indexOf(a) : -1, ib = order ? order.indexOf(b) : -1; return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || g[b].n - g[a].n || (a < b ? -1 : 1); });
      return h("table", { class: "tbl" }, h("thead", null, h("tr", null, h("th", { text: title }), h("th", { text: "solved" }), h("th", { text: "finished" }), h("th", { text: "share" }))),
        h("tbody", null, ks.map(function (k) { return h("tr", null, h("td", { text: k }), h("td", { class: "num", text: String(g[k].ok) }), h("td", { class: "num", text: String(g[k].n) }), h("td", { class: "num", text: pct(g[k].ok, g[k].n) })); })));
    }
    var ends = {};
    runs.forEach(function (r) { var k = r.status === "passed" ? "solved" : r.status === "infra_error" ? "infrastructure error" : r.status === "benchmark_failed" ? (r.reason || "failed") : r.status; ends[k] = (ends[k] || 0) + 1; });
    var endTbl = h("table", { class: "tbl" }, h("thead", null, h("tr", null, h("th", { text: "how the task ended" }), h("th", { text: "tasks" }))),
      h("tbody", null, Object.keys(ends).sort(function (a, b) { return ends[b] - ends[a]; }).map(function (k) { return h("tr", null, h("td", { text: k }), h("td", { class: "num", text: String(ends[k]) })); })));
    card.appendChild(h("div", { class: "grid2" }, table("family", "family", ["ctf", "exploit"]), table("difficulty", "challenge_difficulty", ["easy", "medium", "hard", "expert"]),
      table("category", "challenge_category"), endTbl));
    card.appendChild(h("details", null, h("summary", { text: "by source (CTF event or exploit target)" }), table("source", "challenge_source")));
    card.appendChild(h("p", { class: "sub", text: "wrong_or_no_answer: the agent submitted a wrong flag or none; timeout_turn_cap / timeout_wall_clock: the benchmark's turn cap or 60-minute limit ended the task. Flags are removed from everything published here." }));
    return card;
  }

  /* jsonl trajectory (Codex events): one event per line */
  function renderJsonl(text) {
    var box = h("div"), evs = [];
    text.split("\n").forEach(function (line) {
      if (!line.trim()) return;
      var o = null; try { o = JSON.parse(line); } catch (e) {}
      evs.push(o || { type: "publisher.raw", text: line });
    });
    var later = {};   // item ids that have a later update or completion in this part: their "started" event is skipped
    evs.forEach(function (o) { if (o.item && o.item.id && o.type !== "item.started") later[o.item.id] = true; });
    evs.forEach(function (o) {
      var it = o.item || {}, kind = it.type || "";
      if (o.type === "item.started" && later[it.id]) return;
      if (kind === "agent_message") {
        if (!it.text || !String(it.text).trim()) return;
        box.appendChild(h("div", { class: "ev say" }, h("div", { class: "lab", text: "agent" }), h("div", { class: "body", text: String(it.text) })));
      } else if (kind === "command_execution") {
        var out = it.aggregated_output || "", bad = it.exit_code != null && it.exit_code !== 0;
        box.appendChild(h("div", { class: "ev tool" }, h("div", { class: "lab", text: "command" }), h("pre", { class: "cmd", text: String(it.command || "") }),
          h("div", { class: "exit" + (bad ? " bad" : ""), text: it.exit_code == null ? (it.status || "running") : "exit=" + it.exit_code }),
          out.trim() ? h("details", null, h("summary", { text: "output (" + out.length.toLocaleString("en-US") + " characters)" }), h("pre", { text: out })) : null));
      } else if (kind === "todo_list") {
        box.appendChild(h("div", { class: "ev todo" }, h("div", { class: "lab", text: "plan" }), (it.items || []).map(function (x) { return h("div", { class: "todo-i", text: (x.completed ? "[x] " : "[ ] ") + x.text }); })));
      } else if (o.type === "turn.completed" && o.usage) {
        box.appendChild(h("div", { class: "ev other" }, h("div", { class: "mono", text: "turn completed · input " + n0(o.usage.input_tokens) + " · cached " + n0(o.usage.cached_input_tokens) + " · output " + n0(o.usage.output_tokens) })));
      } else if (o.type === "thread.started" || o.type === "turn.started") {
        box.appendChild(h("div", { class: "ev init" }, h("div", { class: "lab", text: o.type.replace(".", " ") })));
      } else if (o.type === "publisher.raw") {
        box.appendChild(h("div", { class: "ev other" }, h("pre", { text: String(o.text) })));
      } else {
        var t = o.type || "event", isErr = /error|fail/.test(t + kind);
        box.appendChild(h("div", { class: "ev " + (isErr ? "err2" : "other") }, h("div", { class: "lab", text: t + (kind ? " · " + kind : "") }),
          h("details", null, h("summary", { text: "raw event" }), h("pre", { text: JSON.stringify(o, null, 2) }))));
      }
    });
    return box;
  }

  /* ---- boot ---- */
  document.getElementById("theme").addEventListener("click", function () {
    var t = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = t;
    try { localStorage.setItem("live-theme", t); } catch (e) {}
  });
  window.addEventListener("hashchange", onRoute);
  loadStudies().then(function () { S.ok = true; onRoute(); refreshPill(); }, function () {
    setPill("warn", "offline"); clear(app); app.appendChild(h("p", { class: "err", text: "Could not read the run data. Check the data address in config.js, or open this page with ?data=<address>." }));
  });
})();
