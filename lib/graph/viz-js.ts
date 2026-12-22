// lib/graph/viz-js.ts: the page script of `graph --html`, plain browser JavaScript kept as one string (String.raw, so it ships byte for byte).
// It holds no template literal and no `${`. The layout functions are added in front of it by viz-html.ts. Everything that comes from a
// ticket is data: it reaches the DOM through esc() or textContent, never as markup.
export const VIZ_JS = String.raw`
var D = JSON.parse(document.getElementById('plan').textContent);
var ST = [['done', 'Done', '\u2713'], ['progress', 'In progress', '\u25D0'], ['ready', 'Ready', '\u25B8'], ['blocked', 'Blocked', '\u2715'], ['waiting', 'Waiting', '\u00B7']];
var NS = 'http://www.w3.org/2000/svg', SLOT = 30, PER = 5;
var T = D.tasks, N = T.length, need = [], by = [];
for (var i = 0; i < N; i++) { need.push([]); by.push([]); }
D.links.forEach(function (l) { need[l[0]].push(l[1]); by[l[1]].push(l[0]); });
var S = { view: 'graph', gt: null, esel: -2, q: '', epic: -2, person: -2, sprint: -2, on: [1, 1, 1, 1, 1], sel: -1, focus: 0, collapseAll: false, collapsed: {}, hand: false, t: { k: 1, x: 0, y: 0 } };
var $ = function (id) { return document.getElementById(id); };
function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return '&#' + c.charCodeAt(0) + ';'; }); }
function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function lab(s) { return String(s).replace(/^sp:/, '').replace(/^\d{4}-\d{2}-\d{2}-/, ''); }
function pcol(i) { return i >= 0 && i < 8 ? 'var(--p' + (i + 1) + ')' : 'var(--pn)'; }
function pname(o) { return o < 0 ? 'Unassigned' : D.people[o].name; }
function ename(e) { return e < 0 ? 'No epic' : lab(D.epics[e].id) + (D.epics[e].name ? ' ' + D.epics[e].name : ''); }
function sname(s) { return s === null ? 'Unscheduled' : 'Sprint ' + s; }
function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; }

/* ---- filters ---- */
function matches(i) {
  var t = T[i];
  if (!S.on[t.st]) return false;
  if (S.epic !== -2 && t.e !== S.epic) return false;
  if (S.person !== -2 && t.o !== S.person) return false;
  if (S.sprint !== -2 && (t.s === null ? -1 : t.s) !== S.sprint) return false;
  if (S.q && (t.k + ' ' + t.t).toLowerCase().indexOf(S.q) < 0) return false;
  return true;
}
function neighbourhood(root, depth) {
  var seen = {}, front = [root]; seen[root] = 1;
  for (var d = 0; d < depth; d++) {
    var next = [];
    front.forEach(function (u) { need[u].concat(by[u]).forEach(function (v) { if (!seen[v]) { seen[v] = 1; next.push(v); } }); });
    front = next;
  }
  return seen;
}
function visibleSet() {
  var nb = S.focus > 0 && S.sel >= 0 ? neighbourhood(S.sel, S.focus) : null, out = [];
  for (var i = 0; i < N; i++) if (matches(i) && (nb === null || nb[i])) out.push(i);
  return out;
}

/* ---- svg helpers ---- */
function svgEl(parent, tag, attrs, text) {
  var e = document.createElementNS(NS, tag);
  for (var k in attrs) e.setAttribute(k, attrs[k]);
  if (text !== undefined) e.textContent = text;
  parent.appendChild(e); return e;
}
function curve(a, b) { var mx = (a.x + b.x) / 2; return 'M' + a.x + ',' + a.y + 'C' + mx + ',' + a.y + ' ' + mx + ',' + b.y + ' ' + b.x + ',' + b.y; }
function radius(p) { return Math.min(12, 7 + Math.sqrt(p) * 0.9); }

/* ---- viewport (pan and zoom) ---- */
var vp = null, svg = null, boardSize = { w: 1, h: 1 };
function applyT() { if (vp) vp.setAttribute('transform', 'translate(' + S.t.x + ',' + S.t.y + ') scale(' + S.t.k + ')'); }
function fit() {
  var r = svg.getBoundingClientRect(), k = Math.min(r.width / boardSize.w, r.height / boardSize.h, 1.6);
  if (!(k > 0)) k = 1;
  S.t = { k: k, x: (r.width - boardSize.w * k) / 2, y: 8 }; if (boardSize.h * k > r.height) S.t.y = 8; applyT();
}
function zoomAt(f, cx, cy) {
  var k = Math.max(0.1, Math.min(6, S.t.k * f)), r = k / S.t.k;
  S.t = { k: k, x: cx - (cx - S.t.x) * r, y: cy - (cy - S.t.y) * r }; applyT();
}
function attachPan(node) {
  var drag = null;
  node.addEventListener('wheel', function (e) { e.preventDefault(); var r = node.getBoundingClientRect(); zoomAt(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  node.addEventListener('pointerdown', function (e) { if (e.target.closest && e.target.closest('.n,.ep')) return; drag = { x: e.clientX, y: e.clientY, t: S.t, moved: false }; node.setPointerCapture(e.pointerId); node.classList.add('drag'); });
  node.addEventListener('pointermove', function (e) { if (!drag) return; var dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true; S.t = { k: drag.t.k, x: drag.t.x + dx, y: drag.t.y + dy }; applyT(); });
  node.addEventListener('pointerup', function (e) { if (drag && !drag.moved && S.sel >= 0) { select(-1); } drag = null; node.classList.remove('drag'); });
}

/* ---- tooltip ---- */
var tip = $('tip');
function showTip(e, html) { tip.innerHTML = html; tip.hidden = false; var w = tip.offsetWidth, x = Math.min(e.clientX + 14, window.innerWidth - w - 8); tip.style.left = x + 'px'; tip.style.top = (e.clientY + 16) + 'px'; }
function hideTip() { tip.hidden = true; }
function taskTip(i) { var t = T[i]; return '<b>' + esc(lab(t.k)) + '</b> ' + esc(t.t) + '<br>' + ST[t.st][2] + ' ' + ST[t.st][1] + ' \u00B7 ' + esc(pname(t.o)) + ' \u00B7 ' + esc(sname(t.s)) + ' \u00B7 ' + t.p + ' pts'; }


/* ---- graph: every task a node, every dependency a line; linked tasks pull together, epics cluster ---- */
var FG = null;
function graphLayout() {
  if (FG) return FG;
  var eid = {}; D.epics.forEach(function (e) { eid[e.id] = 1; });
  var use = [], at = []; for (var i = 0; i < N; i++) { at.push(-1); if (!eid[T[i].k]) { at[i] = use.length; use.push(i); } }
  var deg = []; for (var q = 0; q < N; q++) deg.push(0);
  var links = []; D.links.forEach(function (l) { if (at[l[0]] >= 0 && at[l[1]] >= 0) { deg[l[0]]++; deg[l[1]]++; links.push([at[l[0]], at[l[1]]]); } });
  var r = forceLayout(use.length, links, use.map(function (u) { return T[u].e; }), 300), x = [], y = [], x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, lone = 0;
  for (var j = 0; j < N; j++) { x.push(0); y.push(0); }
  use.forEach(function (u, k) { x[u] = r.x[k]; y[u] = r.y[k]; x0 = Math.min(x0, r.x[k]); x1 = Math.max(x1, r.x[k]); y0 = Math.min(y0, r.y[k]); y1 = Math.max(y1, r.y[k]); if (deg[u] === 0) lone++; });
  FG = { x: x, y: y, deg: deg, lone: lone, par: N - use.length, skip: eid, iso: r.iso, box: [x0 - 30, y0 - 30, x1 + 30, y1 + 30] };
  return FG;
}
function css(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }
function nodeR(L, i) { return Math.min(36, 3.5 + 2.9 * Math.sqrt(L.deg[i])); }
function renderGraph(stage) {
  stage.textContent = '';
  var vis = visibleSet(), on = []; for (var a = 0; a < N; a++) on.push(false);
  var L0 = graphLayout(); vis = vis.filter(function (i) { return !L0.skip[T[i].k]; });
  vis.forEach(function (i) { on[i] = true; });
  if (!vis.length) { stage.appendChild(el('div', 'empty', 'No tasks match the filters.')); return; }
  var L = L0, cv = document.createElement('canvas'), dpr = window.devicePixelRatio || 1;
  cv.className = 'gcv'; cv.tabIndex = 0; cv.setAttribute('role', 'img'); cv.setAttribute('aria-label', 'Dependency graph: every task is a node and every dependency a line. The Table view lists the same tasks.');
  stage.appendChild(cv);
  var W = stage.clientWidth, H = stage.clientHeight; cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  var ctx = cv.getContext('2d');
  function gfit() { var bw = L.box[2] - L.box[0], bh = L.box[3] - L.box[1], k = Math.min(W / bw, H / bh) * 0.96; S.gt = { k: k, x: (W - bw * k) / 2 - L.box[0] * k, y: (H - bh * k) / 2 - L.box[1] * k }; }
  if (!S.gt) gfit();
  gfitFn = function () { gfit(); draw(); };
  gzoomFn = function (f, cx, cy) { var k = Math.max(0.05, Math.min(12, S.gt.k * f)), r = k / S.gt.k; S.gt = { k: k, x: cx - (cx - S.gt.x) * r, y: cy - (cy - S.gt.y) * r }; draw(); };
  var col = { done: css('--done'), prog: css('--prog'), block: css('--block'), wait: css('--wait'), ink: css('--ink'), ink2: css('--ink2'), surf: css('--surface'), sel: css('--sel'), okt: css('--ok-text') };
  var nb = {}; if (S.sel >= 0) { nb[S.sel] = 1; need[S.sel].concat(by[S.sel]).forEach(function (v) { nb[v] = 1; }); }
  var hubs = {}; vis.slice().sort(function (p, q) { return L.deg[q] - L.deg[p] || p - q; }).slice(0, 12).forEach(function (i) { hubs[i] = 1; });
  var raf = 0;
  function draw() { if (!raf) raf = requestAnimationFrame(paint); }
  function paint() {
    raf = 0; var k = S.gt.k;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);
    ctx.translate(S.gt.x, S.gt.y); ctx.scale(k, k);
    var hasSel = S.sel >= 0;
    if (L.iso) { ctx.globalAlpha = 1; ctx.fillStyle = col.ink2; ctx.textAlign = 'left'; ctx.textBaseline = 'bottom'; ctx.font = (12 / k) + 'px system-ui,sans-serif'; ctx.fillText(L.lone + ' tasks with no dependency link', L.iso[0], L.iso[1] - 2 / k); ctx.textAlign = 'center'; }
    ctx.lineWidth = 0.8 / k; ctx.strokeStyle = col.ink2; ctx.globalAlpha = hasSel ? 0.05 : Math.min(0.42, 0.2 + k * 0.1);
    ctx.beginPath();
    D.links.forEach(function (l) { if (on[l[0]] && on[l[1]]) { ctx.moveTo(L.x[l[0]], L.y[l[0]]); ctx.lineTo(L.x[l[1]], L.y[l[1]]); } });
    ctx.stroke();
    if (hasSel) {
      ctx.globalAlpha = 0.9; ctx.strokeStyle = col.ink; ctx.lineWidth = 1.6 / k; ctx.setLineDash([]); ctx.beginPath();
      need[S.sel].forEach(function (p) { if (on[p]) { ctx.moveTo(L.x[S.sel], L.y[S.sel]); ctx.lineTo(L.x[p], L.y[p]); } }); ctx.stroke();
      ctx.setLineDash([6 / k, 5 / k]); ctx.beginPath();
      by[S.sel].forEach(function (c) { if (on[c]) { ctx.moveTo(L.x[S.sel], L.y[S.sel]); ctx.lineTo(L.x[c], L.y[c]); } }); ctx.stroke(); ctx.setLineDash([]);
    }
    var order = vis.slice().sort(function (p, q) { return L.deg[p] - L.deg[q] || p - q; });
    order.forEach(function (i) {
      var t = T[i], r = nodeR(L, i), x = L.x[i], y = L.y[i], dim = hasSel && !nb[i];
      ctx.globalAlpha = dim ? 0.13 : 1; ctx.lineWidth = (t.st === 2 ? 2 : 1.4) / k;
      var c = t.st === 0 ? col.done : t.st === 1 ? col.prog : t.st === 2 ? col.ink : t.st === 3 ? col.block : col.wait;
      ctx.beginPath(); ctx.arc(x, y, r, 0, 6.2832);
      ctx.fillStyle = t.st === 1 || t.st === 3 ? c : col.surf; ctx.fill();
      if (t.st === 0 || t.st === 4) { ctx.globalAlpha = (dim ? 0.13 : 1) * (t.st === 0 ? 0.28 : 0.4); ctx.fillStyle = c; ctx.fill(); ctx.globalAlpha = dim ? 0.13 : 1; }
      ctx.strokeStyle = i === S.sel ? col.sel : c; if (i === S.sel) ctx.lineWidth = 3.5 / k; ctx.stroke();
      if (r * k >= 6.5) { ctx.fillStyle = t.st === 1 || t.st === 3 ? '#fff' : t.st === 0 ? col.okt : t.st === 2 ? col.ink : col.ink2; ctx.font = 'bold ' + (r * 1.05) + 'px system-ui,sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(ST[t.st][2], x, y + 0.5 / k); }
    });
    ctx.globalAlpha = 1; ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.font = (11 / k) + 'px system-ui,sans-serif';
    var boxes = [];
    order.slice().reverse().forEach(function (i) {
      var r = nodeR(L, i); if (!(r * k >= 13 || hubs[i] || (hasSel && nb[i] && k > 0.5 && (i === S.sel || vis.length < 400)))) return;
      if (hasSel && !nb[i]) return;
      var text = lab(T[i].k); text = text.length > 24 ? text.slice(0, 23) + '\u2026' : text;
      var bw = ctx.measureText(text).width, bx = L.x[i] - bw / 2, by0 = L.y[i] + r, hit = false;
      boxes.forEach(function (b) { if (bx < b[2] && bx + bw > b[0] && by0 < b[3] && by0 + 14 / k > b[1]) hit = true; });
      if (hit && i !== S.sel) return;
      boxes.push([bx, by0, bx + bw, by0 + 14 / k]);
      ctx.lineWidth = 3 / k; ctx.strokeStyle = col.surf; ctx.strokeText(text, L.x[i], L.y[i] + r + 2 / k); ctx.fillStyle = col.ink; ctx.fillText(text, L.x[i], L.y[i] + r + 2 / k);
    });
  }
  function pick(e) {
    var rc = cv.getBoundingClientRect(), wx = (e.clientX - rc.left - S.gt.x) / S.gt.k, wy = (e.clientY - rc.top - S.gt.y) / S.gt.k, best = -1, bd = Infinity;
    for (var q = 0; q < vis.length; q++) { var i = vis[q], dx = L.x[i] - wx, dy = L.y[i] - wy, d = Math.sqrt(dx * dx + dy * dy), r = nodeR(L, i) + 3 / S.gt.k; if (d <= r && d / r < bd) { bd = d / r; best = i; } }
    return best;
  }
  var drag = null;
  cv.addEventListener('wheel', function (e) { e.preventDefault(); var rc = cv.getBoundingClientRect(); gzoomFn(e.deltaY < 0 ? 1.15 : 1 / 1.15, e.clientX - rc.left, e.clientY - rc.top); }, { passive: false });
  cv.addEventListener('pointerdown', function (e) { drag = { x: e.clientX, y: e.clientY, t: S.gt, moved: false }; cv.setPointerCapture(e.pointerId); cv.classList.add('drag'); });
  cv.addEventListener('pointermove', function (e) {
    if (drag) { var dx = e.clientX - drag.x, dy = e.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true; S.gt = { k: drag.t.k, x: drag.t.x + dx, y: drag.t.y + dy }; draw(); hideTip(); return; }
    var h = pick(e); if (h >= 0) showTip(e, taskTip(h)); else hideTip();
  });
  cv.addEventListener('pointerup', function (e) { var moved = drag && drag.moved; drag = null; cv.classList.remove('drag'); if (!moved) { var h = pick(e); select(h); } });
  cv.addEventListener('pointerleave', hideTip);
  cv.addEventListener('keydown', function (e) { if (e.key === 'Escape') select(-1); });
  draw();
}
var gfitFn = null, gzoomFn = null;

/* ---- the board: tasks in sprint columns and person lanes ---- */
function renderNet(stage) {
  var vis = visibleSet(), cols = [], lanes = [];
  var hasNone = false;
  vis.forEach(function (i) { if (T[i].s === null) hasNone = true; });
  D.sprints.forEach(function (s) { if (S.sprint === -2 || S.sprint === s) cols.push(s); });
  if (hasNone && (S.sprint === -2 || S.sprint === -1)) cols.push(null);
  var laneIds = [];
  D.people.forEach(function (p, o) { if (S.person === -2 || S.person === o) laneIds.push(o); });
  var anyUn = false; vis.forEach(function (i) { if (T[i].o < 0) anyUn = true; });
  if (anyUn && (S.person === -2 || S.person === -1)) laneIds.push(-1);
  var colIx = {}, laneIx = {};
  cols.forEach(function (s, c) { colIx[s === null ? 'n' : s] = c; });
  laneIds.forEach(function (o, l) { laneIx[o] = l; });
  var units = [], unitOf = new Array(N), cellEpic = {};
  vis.forEach(function (i) {
    var t = T[i], c = colIx[t.s === null ? 'n' : t.s], l = laneIx[t.o];
    if (c === undefined || l === undefined) return;
    var collapse = t.e >= 0 && (S.collapseAll || S.collapsed[t.e]) && i !== S.sel;
    if (collapse) {
      var key = t.e + ':' + c + ':' + l, u = cellEpic[key];
      if (u === undefined) { u = units.length; cellEpic[key] = u; units.push({ col: c, lane: l, group: t.e + 1, weight: 1, epic: t.e, tasks: [], pts: 0 }); }
      units[u].tasks.push(i); units[u].pts += t.p; unitOf[i] = u;
    } else { unitOf[i] = units.length; units.push({ col: c, lane: l, group: t.e + 1, weight: 1, task: i }); }
  });
  var seen = {}, edges = [];
  vis.forEach(function (i) { if (unitOf[i] === undefined) return; need[i].forEach(function (p) { if (unitOf[p] === undefined || unitOf[p] === unitOf[i]) return; var k = unitOf[p] + '>' + unitOf[i]; if (!seen[k]) { seen[k] = 1; edges.push([unitOf[p], unitOf[i]]); } }); });
  stage.textContent = '';
  if (!units.length) { stage.appendChild(el('div', 'empty', 'No tasks match the filters.')); return; }
  var B = layoutBoard(units, edges, cols.length, laneIds.length, PER, SLOT, 20);
  var ML = 130, MT = 40;
  boardSize = { w: B.width + ML + 10, h: B.height + MT + 10 };
  svg = svgEl(stage, 'svg', { role: 'img', 'aria-label': 'Task dependency board: sprints across, people down. The Table view lists the same tasks.' });
  vp = svgEl(svg, 'g', {});
  var g = svgEl(vp, 'g', { transform: 'translate(' + ML + ',' + MT + ')' });
  laneIds.forEach(function (o, l) {
    if (l % 2 === 0) svgEl(g, 'rect', { 'class': 'band', x: -ML, y: B.laneY[l], width: B.width + ML, height: B.laneH[l] });
    svgEl(g, 'text', { x: -ML + 12, y: B.laneY[l] + 24, 'font-size': 16, 'font-weight': 650 }, pname(o));
    var pts = 0; vis.forEach(function (i) { if (T[i].o === o) pts += T[i].p; });
    svgEl(g, 'text', { 'class': 't2', x: -ML + 12, y: B.laneY[l] + 42, 'font-size': 12 }, fmt(pts) + ' pts shown');
    if (o >= 0) svgEl(g, 'rect', { x: -ML + 2, y: B.laneY[l] + 8, width: 4, height: 18, rx: 2, fill: pcol(o) });
  });
  cols.forEach(function (s, c) {
    svgEl(g, 'line', { 'class': 'sep', x1: B.colX[c], x2: B.colX[c], y1: -MT + 6, y2: B.height });
    svgEl(g, 'text', { x: B.colX[c] + 8, y: -14, 'font-size': 16, 'font-weight': 650 }, s === null ? 'Unscheduled' : 'Sprint ' + s);
  });
  var layer = svgEl(g, 'g', {}), nodes = svgEl(g, 'g', {});
  var selU = S.sel >= 0 ? unitOf[S.sel] : undefined, nbU = {};
  if (S.sel >= 0) { need[S.sel].concat(by[S.sel]).forEach(function (v) { if (unitOf[v] !== undefined) nbU[unitOf[v]] = 1; }); }
  if (S.hand) {
    var cnt = 0;
    edges.forEach(function (e) { var a = units[e[0]], b = units[e[1]]; if (a.lane !== b.lane) cnt++; });
    if (cnt <= 800) edges.forEach(function (e) { var a = units[e[0]], b = units[e[1]]; if (a.lane !== b.lane) svgEl(layer, 'path', { 'class': 'e0', d: curve(B.pos[e[0]], B.pos[e[1]]) }); });
  }
  if (S.sel >= 0) {
    need[S.sel].forEach(function (p) { if (unitOf[p] !== undefined && selU !== undefined) svgEl(layer, 'path', { 'class': 'e1', d: curve(B.pos[unitOf[p]], B.pos[selU]) }); });
    by[S.sel].forEach(function (c) { if (unitOf[c] !== undefined && selU !== undefined) svgEl(layer, 'path', { 'class': 'e2', d: curve(B.pos[selU], B.pos[unitOf[c]]) }); });
  }
  units.forEach(function (u, ui) {
    var p = B.pos[ui], dim = S.sel >= 0 && ui !== selU && !nbU[ui];
    if (u.task !== undefined) {
      var t = T[u.task], r = radius(t.p);
      var n = svgEl(nodes, 'g', { 'class': 'n s' + t.st + (u.task === S.sel ? ' cur' : '') + (nbU[ui] ? ' hl' : '') + (dim ? ' dim' : ''), 'data-i': u.task, tabindex: 0, role: 'button', 'aria-label': lab(t.k) + ', ' + ST[t.st][1] + ', ' + pname(t.o) + ', ' + sname(t.s) });
      svgEl(n, 'circle', { 'class': 'b', cx: p.x, cy: p.y, r: r });
      svgEl(n, 'text', { 'class': 'ic', x: p.x, y: p.y + 3.5, 'font-size': 10 }, ST[t.st][2]);
    } else {
      var rr = Math.min(13, 9 + Math.sqrt(u.pts) * 0.5);
      var q = svgEl(nodes, 'g', { 'class': 'ep' + (dim ? ' dim' : ''), 'data-e': u.epic, tabindex: 0, role: 'button', 'aria-label': 'Epic ' + ename(u.epic) + ', ' + u.tasks.length + ' tasks collapsed' });
      svgEl(q, 'rect', { 'class': 'b', x: p.x - rr - 2, y: p.y - rr, width: rr * 2 + 4, height: rr * 2, rx: 6 });
      svgEl(q, 'text', { x: p.x, y: p.y + 4, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700 }, '\u00D7' + u.tasks.length);
    }
  });
  attachPan(svg); fit();
  svg.addEventListener('click', function (e) {
    var n = e.target.closest && e.target.closest('.n'), ep = e.target.closest && e.target.closest('.ep');
    if (n) select(+n.getAttribute('data-i')); else if (ep) { delete S.collapsed[+ep.getAttribute('data-e')]; S.collapseAll = false; render(); }
  });
  svg.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { var n = e.target.closest && e.target.closest('.n'); if (n) { e.preventDefault(); select(+n.getAttribute('data-i')); } } });
  svg.addEventListener('mousemove', function (e) { var n = e.target.closest && e.target.closest('.n'); if (n) showTip(e, taskTip(+n.getAttribute('data-i'))); else hideTip(); });
  svg.addEventListener('mouseleave', hideTip);
}

/* ---- load: points per person per sprint against the cap ---- */
function renderLoad(stage) {
  stage.textContent = '';
  var sp = D.sprints.slice(), hasNone = T.some(function (t) { return t.s === null && t.p > 0; });
  if (hasNone) sp.push(null);
  var pe = D.people.map(function (p, o) { return o; });
  if (T.some(function (t) { return t.o < 0 && t.p > 0; })) pe.push(-1);
  if (!sp.length || !pe.length) { stage.appendChild(el('div', 'empty', 'No scheduled work to show.')); return; }
  var sum = {}, don = {}, mx = 1;
  T.forEach(function (t) { var k = t.o + '|' + t.s; sum[k] = (sum[k] || 0) + t.p; if (t.st === 0) don[k] = (don[k] || 0) + t.p; });
  D.people.forEach(function (p) { mx = Math.max(mx, p.cap); });
  for (var k in sum) mx = Math.max(mx, sum[k]);
  var CW = 74, CH = 120, ML = 120, MT = 34, TOT = 38;
  var W = ML + sp.length * CW + 10, H = MT + pe.length * (CH + 10) + TOT + 10;
  boardSize = { w: W, h: H };
  svg = svgEl(stage, 'svg', { role: 'img', 'aria-label': 'Load board: points per person per sprint against the cap. The Table view lists the same tasks.' });
  vp = svgEl(svg, 'g', {});
  var g = svgEl(vp, 'g', { transform: 'translate(' + ML + ',' + MT + ')' });
  var defs = svgEl(g, 'defs', {}), pat = svgEl(defs, 'pattern', { id: 'hatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  svgEl(pat, 'rect', { width: 6, height: 6, fill: 'var(--surface)', 'fill-opacity': 0.35 }); svgEl(pat, 'line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: 'var(--surface)', 'stroke-width': 3 });
  sp.forEach(function (s, c) { svgEl(g, 'text', { x: c * CW + CW / 2, y: -12, 'text-anchor': 'middle', 'font-weight': 650 }, s === null ? 'None' : 'S' + s); });
  var colTot = sp.map(function () { return 0; });
  pe.forEach(function (o, r) {
    var y0 = r * (CH + 10), cap = o >= 0 ? D.people[o].cap : 0, mn = o >= 0 ? D.people[o].min : 0;
    if (r % 2 === 0) svgEl(g, 'rect', { 'class': 'band', x: -ML, y: y0 - 4, width: ML + sp.length * CW, height: CH + 8 });
    svgEl(g, 'rect', { x: -ML + 2, y: y0 + 2, width: 4, height: 18, rx: 2, fill: pcol(o) });
    svgEl(g, 'text', { x: -ML + 12, y: y0 + 16, 'font-weight': 650 }, pname(o));
    if (o >= 0) svgEl(g, 'text', { 'class': 't2', x: -ML + 12, y: y0 + 32, 'font-size': 11 }, 'cap ' + cap + ' \u00B7 min ' + mn);
    var win = D.window;
    sp.forEach(function (s, c) {
      var k = o + '|' + s, v = sum[k] || 0, d = don[k] || 0, x = c * CW + 14, bw = CW - 28, base = y0 + CH - 22, hh = CH - 44;
      var scale = hh / (mx * 1.05);
      colTot[c] += v;
      if (cap > 0) { svgEl(g, 'line', { 'class': 'cap', x1: c * CW + 6, x2: c * CW + CW - 6, y1: base - cap * scale, y2: base - cap * scale }); }
      if (mn > 0) { svgEl(g, 'line', { 'class': 'min', x1: c * CW + 6, x2: c * CW + CW - 6, y1: base - mn * scale, y2: base - mn * scale }); }
      var h = v * scale;
      var cell = svgEl(g, 'g', { 'data-c': c, 'data-r': r });
      if (v > 0) { svgEl(cell, 'rect', { x: x, y: base - h, width: bw, height: h, rx: 3, fill: pcol(o) }); if (d > 0) svgEl(cell, 'rect', { x: x, y: base - d * scale, width: bw, height: d * scale, rx: 3, fill: 'url(#hatch)' }); }
      var over = cap > 0 && v > cap, inWin = s !== null && (win[0] === null || s >= win[0]) && (win[1] === null || s <= win[1]), under = mn > 0 && v < mn && inWin && !over;
      if (over) svgEl(cell, 'rect', { 'class': 'flag', x: x - 3, y: base - h - 3, width: bw + 6, height: h + 6, rx: 5 });
      if (under) svgEl(cell, 'rect', { 'class': 'flagu', x: x - 3, y: base - Math.max(h, 4) - 3, width: bw + 6, height: Math.max(h, 4) + 6, rx: 5 });
      svgEl(cell, 'rect', { x: c * CW, y: y0, width: CW, height: CH, fill: 'transparent', 'data-tip': pname(o) + ' \u00B7 ' + sname(s) + '|' + v + ' pts (' + d + ' done)' + (cap ? ' of cap ' + cap : '') + (over ? ' \u2014 OVER the cap by ' + (v - cap) : '') + (under ? ' \u2014 UNDER the minimum ' + mn + ' by ' + (mn - v) : '') });
      svgEl(cell, 'text', { x: c * CW + CW / 2, y: y0 + CH - 8, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': over || under ? 700 : 400 }, (over ? '\u25B2 ' : under ? '\u25BC ' : '') + v);
    });
  });
  var yt = pe.length * (CH + 10) + 12;
  svgEl(g, 'text', { 'class': 't2', x: -ML + 12, y: yt + 14, 'font-size': 11 }, 'All people');
  sp.forEach(function (s, c) { svgEl(g, 'text', { x: c * CW + CW / 2, y: yt + 14, 'text-anchor': 'middle', 'font-size': 11 }, fmt(colTot[c])); });
  var hx = -ML + 12, hy = yt + 30;
  svgEl(g, 'text', { 'class': 't2', x: hx, y: hy, 'font-size': 11 }, 'Dashed line: cap. Solid line: minimum. Hatched: finished. \u25B2 over the cap, \u25BC under the minimum.');
  attachPan(svg); fit();
  svg.addEventListener('mousemove', function (e) { var c = e.target.closest && e.target.closest('[data-tip]'); if (c) { var p = c.getAttribute('data-tip').split('|'); showTip(e, '<b>' + esc(p[0]) + '</b><br>' + esc(p[1])); } else hideTip(); });
  svg.addEventListener('mouseleave', hideTip);
}

/* ---- epics: one node per epic, links between epics weighted by the number of dependencies ---- */
function renderEpics(stage) {
  stage.textContent = '';
  var vis = visibleSet(), inV = {}; vis.forEach(function (i) { inV[i] = 1; });
  var cols = D.sprints.slice(); var hasNone = vis.some(function (i) { return T[i].s === null; }); if (hasNone) cols.push(null);
  var by_e = {}, E = [];
  vis.forEach(function (i) { var e = T[i].e; if (e < 0) return; var o = by_e[e]; if (!o) { o = by_e[e] = { e: e, pts: 0, n: 0, done: 0, sp: {} }; E.push(o); } o.pts += T[i].p; o.n++; if (T[i].st === 0) o.done += T[i].p; var k = T[i].s === null ? 'n' : T[i].s; o.sp[k] = (o.sp[k] || 0) + T[i].p + 0.001; });
  if (!E.length) { stage.appendChild(el('div', 'empty', 'No epics match the filters.')); return; }
  E.sort(function (a, b) { return a.e - b.e; });
  var colIx = {}; cols.forEach(function (s, c) { colIx[s === null ? 'n' : s] = c; });
  var units = E.map(function (o, i) { var best = null, bv = -1; for (var k in o.sp) if (o.sp[k] > bv) { bv = o.sp[k]; best = k; } by_e[o.e].u = i; return { col: colIx[best], lane: 0, group: 0, weight: 1 }; });
  var w = {}, edges = [];
  vis.forEach(function (i) { var a = T[i].e; if (a < 0) return; need[i].forEach(function (p) { var b = T[p].e; if (b < 0 || b === a || !inV[p]) return; var k = b + '>' + a; if (!w[k]) { w[k] = { s: by_e[b].u, t: by_e[a].u, n: 0 }; edges.push(w[k]); } w[k].n++; }); });
  var B = layoutBoard(units, edges.map(function (e) { return [e.s, e.t]; }), cols.length, 1, 1, 76, 14);
  var ML = 20, MT = 34;
  boardSize = { w: B.width + ML + 10, h: B.height + MT + 10 };
  svg = svgEl(stage, 'svg', { role: 'img', 'aria-label': 'Epic network: one node per epic, columns by the sprint where most of its points sit.' });
  vp = svgEl(svg, 'g', {});
  var g = svgEl(vp, 'g', { transform: 'translate(' + ML + ',' + MT + ')' });
  cols.forEach(function (s, c) { svgEl(g, 'line', { 'class': 'sep', x1: B.colX[c], x2: B.colX[c], y1: -MT + 6, y2: B.height }); svgEl(g, 'text', { x: B.colX[c] + 8, y: -12, 'font-weight': 650 }, s === null ? 'Unscheduled' : 'Sprint ' + s); });
  var maxw = 1; edges.forEach(function (e) { maxw = Math.max(maxw, e.n); });
  var selI = -1; E.forEach(function (o, i) { if (o.e === S.esel) selI = i; });
  var ranked = edges.slice().sort(function (a, b) { return b.n - a.n || a.s - b.s || a.t - b.t; }), top = {};
  ranked.slice(0, 40).forEach(function (e) { top[e.s + '>' + e.t] = 1; });
  edges.forEach(function (e) {
    var mine = selI >= 0 && (e.s === selI || e.t === selI);
    if (selI >= 0 ? !mine : !top[e.s + '>' + e.t]) return;
    var cls = selI < 0 ? 'ea' : e.t === selI ? 'e1' : 'e2';
    var p = svgEl(g, 'path', { 'class': cls, d: curve(B.pos[e.s], B.pos[e.t]), 'stroke-width': 1 + 5 * Math.sqrt(e.n / maxw) });
    svgEl(p, 'title', {}, ename(E[e.t].e) + ' needs ' + ename(E[e.s].e) + ': ' + e.n + ' links');
  });
  E.forEach(function (o, i) {
    var p = B.pos[i], r = Math.min(31, 11 + Math.sqrt(o.pts) * 1.1), circ = 2 * Math.PI * (r - 1);
    var q = svgEl(g, 'g', { 'class': 'ep' + (selI >= 0 && i !== selI && !edges.some(function (e) { return (e.s === i && e.t === selI) || (e.t === i && e.s === selI); }) ? ' dim' : ''), 'data-e': o.e, tabindex: 0, role: 'button', 'aria-label': 'Epic ' + ename(o.e) + ', ' + o.n + ' tasks, ' + o.pts + ' points, ' + Math.round(100 * o.done / Math.max(1, o.pts)) + ' percent done' });
    svgEl(q, 'circle', { 'class': 'b' + (o.e === S.esel ? ' cur' : ''), cx: p.x, cy: p.y, r: r });
    if (o.done > 0) svgEl(q, 'circle', { 'class': 'dn', cx: p.x, cy: p.y, r: r - 1, 'stroke-dasharray': (circ * o.done / Math.max(1, o.pts)) + ' ' + circ, transform: 'rotate(-90 ' + p.x + ' ' + p.y + ')' });
    svgEl(q, 'text', { x: p.x, y: p.y + 4, 'text-anchor': 'middle', 'font-size': 11, 'font-weight': 700 }, String(o.n));
    svgEl(q, 'text', { 'class': 't2', x: p.x, y: p.y + r + 13, 'text-anchor': 'middle', 'font-size': 10.5 }, lab(D.epics[o.e].id).length > 13 ? lab(D.epics[o.e].id).slice(0, 12) + '\u2026' : lab(D.epics[o.e].id));
    svgEl(q, 'title', {}, ename(o.e) + ': ' + o.n + ' tasks, ' + o.pts + ' pts, ' + o.done + ' done');
  });
  attachPan(svg); fit();
  svg.addEventListener('click', function (e) { var q = e.target.closest && e.target.closest('.ep'); S.esel = q ? +q.getAttribute('data-e') : -2; render(); });
  svg.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var q = e.target.closest && e.target.closest('.ep'); if (q) { S.esel = +q.getAttribute('data-e'); render(); } } });
  svg.addEventListener('mousemove', function (e) { var q = e.target.closest && e.target.closest('.ep'); if (q) { var t = q.querySelector('title'); showTip(e, esc(t ? t.textContent : '')); } else hideTip(); });
  svg.addEventListener('mouseleave', hideTip);
}

/* ---- table: the text alternative of the board ---- */
function renderTable(stage) {
  stage.textContent = '';
  var vis = visibleSet(), wrap = el('div', 'scroll'), tb = el('table'), hd = el('thead'), hr = el('tr');
  ['Key', 'Title', 'Status', 'Owner', 'Sprint', 'Pts', 'Epic', 'Needs'].forEach(function (h) { hr.appendChild(el('th', h === 'Pts' ? 'num' : '', h)); });
  hd.appendChild(hr); tb.appendChild(hd);
  var body = el('tbody');
  vis.forEach(function (i) {
    var t = T[i], r = el('tr', i === S.sel ? 'sel' : ''); r.tabIndex = 0; r.setAttribute('data-i', i);
    r.appendChild(el('td', '', lab(t.k))); r.appendChild(el('td', 't', t.t)); r.appendChild(el('td', '', ST[t.st][2] + ' ' + ST[t.st][1]));
    r.appendChild(el('td', '', pname(t.o))); r.appendChild(el('td', '', t.s === null ? '' : String(t.s))); r.appendChild(el('td', 'num', String(t.p)));
    r.appendChild(el('td', '', t.e < 0 ? '' : lab(D.epics[t.e].id))); r.appendChild(el('td', 'num', String(need[i].length)));
    body.appendChild(r);
  });
  tb.appendChild(body); wrap.appendChild(tb); stage.appendChild(wrap);
  if (!vis.length) stage.appendChild(el('div', 'empty', 'No tasks match the filters.'));
  tb.addEventListener('click', function (e) { var r = e.target.closest('tr[data-i]'); if (r) select(+r.getAttribute('data-i')); });
  tb.addEventListener('keydown', function (e) { if (e.key === 'Enter') { var r = e.target.closest('tr[data-i]'); if (r) select(+r.getAttribute('data-i')); } });
}

/* ---- the side panel ---- */
function link(i, tag) { var b = el('button', 'lk'); b.type = 'button'; b.setAttribute('data-go', i); b.appendChild(el('b', '', lab(T[i].k))); b.appendChild(document.createTextNode(' ' + ST[T[i].st][2] + ' ' + T[i].t)); return b; }
function epicSide(a) {
  var e = S.esel, pts = 0, n = 0, dn = 0, np = {}, nb = {};
  T.forEach(function (t, i) { if (t.e === e) { pts += t.p; n++; if (t.st === 0) dn += t.p; need[i].forEach(function (p) { var x = T[p].e; if (x >= 0 && x !== e) np[x] = (np[x] || 0) + 1; }); by[i].forEach(function (c) { var x = T[c].e; if (x >= 0 && x !== e) nb[x] = (nb[x] || 0) + 1; }); } });
  a.appendChild(el('h2', '', ename(e)));
  var kv = el('div', 'kv'); [['Tasks', fmt(n)], ['Points', fmt(pts) + ' (' + Math.round(100 * dn / Math.max(1, pts)) + '% done)']].forEach(function (r) { kv.appendChild(el('span', '', r[0])); kv.appendChild(el('span', '', r[1])); }); a.appendChild(kv);
  var row = el('div', 'bar'); var b = el('button', '', 'Show its tasks'); b.type = 'button'; b.id = 'showtasks'; row.appendChild(b); var x = el('button', '', 'Clear'); x.type = 'button'; x.id = 'eclear'; row.appendChild(x); a.appendChild(row);
  [['Needs (solid)', np], ['Needed by (dashed)', nb]].forEach(function (g) {
    var ks = Object.keys(g[1]).sort(function (p, q) { return g[1][q] - g[1][p] || p - q; }); a.appendChild(el('h3', '', g[0] + ' (' + ks.length + ' epics)'));
    ks.slice(0, 25).forEach(function (k) { var l = el('button', 'lk'); l.type = 'button'; l.setAttribute('data-ego', k); l.appendChild(el('b', '', String(g[1][k]))); l.appendChild(document.createTextNode(' links \u00B7 ' + ename(+k))); a.appendChild(l); });
  });
}
function renderSide() {
  var a = $('side'); a.textContent = '';
  if (S.view === 'epics' && S.esel >= 0) { epicSide(a); return; }
  if (S.sel < 0) {
    a.appendChild(el('h2', '', 'Plan overview'));
    var c = [0, 0, 0, 0, 0], pts = [0, 0, 0, 0, 0]; T.forEach(function (t) { c[t.st]++; pts[t.st] += t.p; });
    var kv = el('div', 'kv');
    ST.forEach(function (s, i) { kv.appendChild(el('span', '', s[2] + ' ' + s[1])); kv.appendChild(el('span', '', fmt(c[i]) + ' tasks \u00B7 ' + fmt(pts[i]) + ' pts')); });
    var nl = 0, np = 0, eid = {}, dg = []; D.epics.forEach(function (e) { eid[e.id] = 1; }); for (var q = 0; q < N; q++) dg.push(0); D.links.forEach(function (l) { dg[l[0]]++; dg[l[1]]++; }); dg.forEach(function (d, i) { if (d === 0) { nl++; if (eid[T[i].k]) np++; } });
    kv.appendChild(el('span', '', 'No link')); kv.appendChild(el('span', '', fmt(nl - np) + ' tasks (' + fmt(np) + ' epic parents not counted)'));
    a.appendChild(kv);
    a.appendChild(el('p', 't2', 'Click a task to see its owner, points, sprint, what it needs and what needs it. Drag to pan, wheel to zoom. In the Graph, big nodes are the tasks with the most links.'));
    return;
  }
  var t = T[S.sel];
  a.appendChild(el('h2', '', t.k)); a.appendChild(el('p', '', t.t));
  var kv2 = el('div', 'kv');
  [['Status', ST[t.st][2] + ' ' + ST[t.st][1]], ['Owner', pname(t.o)], ['Sprint', sname(t.s)], ['Points', String(t.p)], ['Epic', ename(t.e)]].forEach(function (r) { kv2.appendChild(el('span', '', r[0])); kv2.appendChild(el('span', '', r[1])); });
  a.appendChild(kv2);
  var bl = need[S.sel].filter(function (p) { return T[p].st !== 0; });
  a.appendChild(el('h3', '', 'Blocked by (' + bl.length + ' open of ' + need[S.sel].length + ')'));
  need[S.sel].slice(0, 40).forEach(function (p) { a.appendChild(link(p)); });
  if (need[S.sel].length > 40) a.appendChild(el('p', 't2', '+ ' + (need[S.sel].length - 40) + ' more'));
  a.appendChild(el('h3', '', 'Needed by (' + by[S.sel].length + ')'));
  by[S.sel].slice(0, 40).forEach(function (p) { a.appendChild(link(p)); });
  if (by[S.sel].length > 40) a.appendChild(el('p', 't2', '+ ' + (by[S.sel].length - 40) + ' more'));
  var row = el('div', 'bar');
  var f = el('button', '', 'Focus neighbourhood'); f.type = 'button'; f.setAttribute('aria-pressed', S.focus > 0 ? 'true' : 'false'); f.id = 'focus'; row.appendChild(f);
  if (t.e >= 0) { var cb = el('button', '', S.collapsed[t.e] ? 'Expand epic' : 'Collapse epic'); cb.type = 'button'; cb.id = 'collapse'; row.appendChild(cb); }
  var x = el('button', '', 'Clear'); x.type = 'button'; x.id = 'clear'; row.appendChild(x);
  a.appendChild(row);
}

/* ---- wiring ---- */
function select(i) { S.sel = i; if (i < 0) S.focus = 0; render(); }
function counts() {
  var vis = visibleSet(), pts = 0; vis.forEach(function (i) { pts += T[i].p; });
  $('sum').textContent = fmt(N) + ' tasks \u00B7 ' + fmt(D.links.length) + ' links \u00B7 ' + D.sprints.length + ' sprints \u00B7 ' + D.people.length + ' people \u00B7 showing ' + fmt(vis.length) + ' tasks, ' + fmt(pts) + ' pts';
}
function render() {
  hideTip();
  var stage = $('stage'); svg = null; vp = null;
  document.querySelectorAll('nav button').forEach(function (b) { b.setAttribute('aria-selected', b.getAttribute('data-v') === S.view ? 'true' : 'false'); });
  $('note').textContent = S.view === 'load' ? 'The load board always counts the whole plan; filters do not apply.' : '';
  if (S.view === 'graph') renderGraph(stage); else if (S.view === 'net') renderNet(stage); else if (S.view === 'load') renderLoad(stage); else if (S.view === 'epics') renderEpics(stage); else renderTable(stage);
  $('zoom').hidden = !(S.view !== 'table');
  renderSide(); counts();
}
function fill(sel, items, any) { var h = '<option value="-2">' + esc(any) + '</option>'; items.forEach(function (o) { h += '<option value="' + o[0] + '">' + esc(o[1]) + '</option>'; }); sel.innerHTML = h; }
function init() {
  fill($('fe'), D.epics.map(function (e, i) { return [i, lab(e.id) + (e.name ? ' ' + e.name : '')]; }).concat([[-1, 'No epic']]), 'All epics');
  fill($('fp'), D.people.map(function (p, i) { return [i, p.name]; }).concat([[-1, 'Unassigned']]), 'All people');
  fill($('fs'), D.sprints.map(function (s) { return [s, 'Sprint ' + s]; }).concat([[-1, 'Unscheduled']]), 'All sprints');
  var chips = $('chips');
  ST.forEach(function (s, i) { var b = el('button', 'chip'); b.type = 'button'; b.setAttribute('aria-pressed', 'true'); b.setAttribute('data-s', i); var ic = el('i', '', s[2]); b.appendChild(ic); b.appendChild(document.createTextNode(s[1])); chips.appendChild(b); });
  chips.addEventListener('click', function (e) { var b = e.target.closest('button'); if (!b) return; var i = +b.getAttribute('data-s'); S.on[i] = S.on[i] ? 0 : 1; b.setAttribute('aria-pressed', S.on[i] ? 'true' : 'false'); render(); });
  $('fe').addEventListener('change', function (e) { S.epic = +e.target.value; render(); });
  $('fp').addEventListener('change', function (e) { S.person = +e.target.value; render(); });
  $('fs').addEventListener('change', function (e) { S.sprint = +e.target.value; render(); });
  $('q').addEventListener('input', function (e) { S.q = e.target.value.trim().toLowerCase(); render(); });
  $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') { var v = visibleSet(); if (v.length) select(v[0]); } });
  $('co').addEventListener('click', function (e) { S.collapseAll = !S.collapseAll; S.collapsed = {}; e.target.setAttribute('aria-pressed', S.collapseAll ? 'true' : 'false'); render(); });
  $('ha').addEventListener('click', function (e) { S.hand = !S.hand; e.target.setAttribute('aria-pressed', S.hand ? 'true' : 'false'); render(); });
  $('reset').addEventListener('click', function () { location.reload(); });
  document.querySelector('nav').addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) { S.view = b.getAttribute('data-v'); S.gt = null; render(); } });
  $('zin').addEventListener('click', function () { if (S.view === 'graph') { gzoomFn(1.3, $('stage').clientWidth / 2, $('stage').clientHeight / 2); return; } var r = svg.getBoundingClientRect(); zoomAt(1.3, r.width / 2, r.height / 2); });
  $('zout').addEventListener('click', function () { if (S.view === 'graph') { gzoomFn(1 / 1.3, $('stage').clientWidth / 2, $('stage').clientHeight / 2); return; } var r = svg.getBoundingClientRect(); zoomAt(1 / 1.3, r.width / 2, r.height / 2); });
  $('zfit').addEventListener('click', function () { if (S.view === 'graph') { if (gfitFn) gfitFn(); } else fit(); });
  $('theme').addEventListener('click', function () { var d = document.documentElement, dark = d.getAttribute('data-theme') === 'dark' || (!d.getAttribute('data-theme') && matchMedia('(prefers-color-scheme: dark)').matches); d.setAttribute('data-theme', dark ? 'light' : 'dark'); if (S.view === 'graph') render(); });
  $('side').addEventListener('click', function (e) {
    var go = e.target.closest('[data-go]'); if (go) { select(+go.getAttribute('data-go')); return; }
    var eg = e.target.closest('[data-ego]'); if (eg) { S.esel = +eg.getAttribute('data-ego'); render(); return; }
    if (e.target.id === 'showtasks') { S.epic = S.esel; S.view = 'net'; render(); return; }
    if (e.target.id === 'eclear') { S.esel = -2; render(); return; }
    var id = e.target.id; if (id === 'clear') select(-1);
    else if (id === 'focus') { S.focus = S.focus > 0 ? 0 : 1; render(); }
    else if (id === 'collapse') { var e1 = T[S.sel].e; if (S.collapsed[e1]) delete S.collapsed[e1]; else S.collapsed[e1] = 1; render(); }
  });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && S.sel >= 0 && e.target.tagName !== 'INPUT') select(-1); });
  window.addEventListener('resize', function () { if (S.view === 'graph') { S.gt = null; render(); } else if (svg && S.view !== 'table') fit(); });
  var h = location.hash.replace('#', '').split(',');
  h.forEach(function (w) { if (w === 'graph' || w === 'net' || w === 'load' || w === 'epics' || w === 'table') S.view = w; else if (w === 'collapse') { S.collapseAll = true; $('co').setAttribute('aria-pressed', 'true'); } else if (w === 'dark' || w === 'light') document.documentElement.setAttribute('data-theme', w); else if (/^task=/.test(w)) { var k = w.slice(5); for (var i = 0; i < N; i++) if (T[i].k === k) S.sel = i; } });
  render();
}
init();
`;
