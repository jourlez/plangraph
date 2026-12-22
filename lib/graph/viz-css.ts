// lib/graph/viz-css.ts: the stylesheet of the `graph --html` page. Palette: the validated reference palette (dataviz skill, references/palette.md);
// status uses green, blue and red (validated together in both modes) and always carries an icon and a label; person colours are the first
// categorical slots in fixed order. Dark values are their own steps, selected by the OS setting or the page toggle.
export const VIZ_CSS = `
:root{color-scheme:light;--bg:#f9f9f9;--surface:#fff;--ink:#191919;--ink2:#666;--grid:#e7e7e7;--axis:#c2c2c2;--ring:rgba(11,11,11,.1);
--done:#0aac23;--prog:#257de0;--block:#dc3c3d;--ok-text:#006c10;--wait:#9a9a9a;--sel:#191919;--band:#f1f1f1;--warnbg:#fff4d6;
--p1:#257de0;--p2:#f47230;--p3:#00b894;--p4:#f2a600;--p5:#ee7fac;--p6:#008a17;--p7:#6a4ce2;--p8:#ec4647;--pn:#8a8a8a}
@media(prefers-color-scheme:dark){:root:where(:not([data-theme=light])){color-scheme:dark;--bg:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--ring:rgba(255,255,255,.1);
--done:#0aac23;--prog:#338ced;--block:#dc3c3d;--ok-text:#53c556;--wait:#7c7c7c;--sel:#efefef;--band:#202020;--warnbg:#3a3000;
--p1:#338ced;--p2:#e76624;--p3:#00a888;--p4:#d28e05;--p5:#e24d8b;--p6:#0aac23;--p7:#9887ef;--p8:#eb6263;--pn:#7c7c7c}}
:root[data-theme=dark]{color-scheme:dark;--bg:#0b0b0b;--surface:#191919;--ink:#efefef;--ink2:#9c9c9c;--grid:#303030;--axis:#474747;--ring:rgba(255,255,255,.1);
--done:#0aac23;--prog:#338ced;--block:#dc3c3d;--ok-text:#53c556;--wait:#7c7c7c;--sel:#efefef;--band:#202020;--warnbg:#3a3000;
--p1:#338ced;--p2:#e76624;--p3:#00a888;--p4:#d28e05;--p5:#e24d8b;--p6:#0aac23;--p7:#9887ef;--p8:#eb6263;--pn:#7c7c7c}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{font:13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--ink);display:flex;flex-direction:column}
header{display:flex;align-items:baseline;gap:16px;padding:10px 16px 6px;flex-wrap:wrap}
h1{font-size:16px;margin:0;font-weight:650}
.sum{color:var(--ink2);flex:1}
button,select,input{font:inherit;color:var(--ink);background:var(--surface);border:1px solid var(--axis);border-radius:6px;padding:4px 9px}
button{cursor:pointer}
button:hover{border-color:var(--ink2)}
button:focus-visible,select:focus-visible,input:focus-visible,tr:focus-visible,.n:focus-visible{outline:2px solid var(--prog);outline-offset:1px}
button[aria-pressed=true],button[aria-selected=true]{background:var(--ink);color:var(--surface);border-color:var(--ink)}
nav{display:flex;gap:6px;padding:0 16px 8px}
.bar{display:flex;gap:8px;align-items:center;padding:0 16px 8px;flex-wrap:wrap}
.bar label{color:var(--ink2);display:flex;gap:4px;align-items:center}
input[type=search]{width:190px}
.chip{display:inline-flex;gap:5px;align-items:center}
.chip i{font-style:normal;font-weight:700;width:14px;text-align:center}
.main{flex:1;display:flex;min-height:0;gap:10px;padding:0 16px 14px}
.sw{flex:1;position:relative;min-width:0;display:flex}
.stage{flex:1;position:relative;background:var(--surface);border:1px solid var(--ring);border-radius:10px;overflow:hidden;min-width:0}
.stage svg{width:100%;height:100%;display:block;cursor:grab;touch-action:none}
.stage svg.drag{cursor:grabbing}
.gcv{width:100%;height:100%;display:block;cursor:grab;touch-action:none}
.gcv.drag{cursor:grabbing}
.scroll{overflow:auto;height:100%}
.zoom{position:absolute;right:12px;bottom:12px;display:flex;gap:4px}
.zoom[hidden]{display:none}
aside{width:300px;background:var(--surface);border:1px solid var(--ring);border-radius:10px;padding:12px;overflow:auto;flex:none}
aside h2{font-size:14px;margin:0 0 4px;word-break:break-word}
aside h3{font-size:12px;margin:12px 0 4px;color:var(--ink2);font-weight:600;text-transform:uppercase;letter-spacing:.04em}
aside p{margin:2px 0}
.kv{display:grid;grid-template-columns:78px 1fr;gap:2px 8px}
.kv span:nth-child(odd){color:var(--ink2)}
.lk{display:block;width:100%;text-align:left;border:0;background:none;padding:2px 0;color:var(--ink);cursor:pointer}
.lk:hover{text-decoration:underline}
.lk b{font-weight:650}
.tip{position:fixed;z-index:5;pointer-events:none;background:var(--ink);color:var(--surface);padding:6px 9px;border-radius:6px;max-width:320px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.3)}
.tip[hidden]{display:none}
.legend{display:flex;gap:12px;flex-wrap:wrap;color:var(--ink2);padding:0 16px 6px}
table{border-collapse:collapse;width:100%}
th,td{padding:5px 9px;text-align:left;border-bottom:1px solid var(--grid);white-space:nowrap}
td.t{white-space:normal;min-width:260px}
th{position:sticky;top:0;background:var(--surface);color:var(--ink2);font-weight:600}
tr[tabindex]{cursor:pointer}
tr[tabindex]:hover,tr.sel{background:var(--band)}
.num{text-align:right;font-variant-numeric:tabular-nums}
.empty{padding:40px;color:var(--ink2);text-align:center}
.note{color:var(--ink2);padding:6px 16px 0}
svg text{font-family:inherit;fill:var(--ink)}
.t2{fill:var(--ink2)!important}
.n{cursor:pointer}
.n .b{stroke-width:1.5}
.s0 .b{fill:var(--done);fill-opacity:.2;stroke:var(--done)}
.s1 .b{fill:var(--prog);stroke:var(--prog)}
.s2 .b{fill:var(--surface);stroke:var(--ink);stroke-width:2}
.s3 .b{fill:var(--block);stroke:var(--block)}
.s4 .b{fill:var(--wait);fill-opacity:.35;stroke:var(--wait)}
.s1 .ic,.s3 .ic{fill:#fff}
.s0 .ic{fill:var(--ok-text)}
.s2 .ic{fill:var(--ink)}
.s4 .ic{fill:var(--ink2)}
.ic{font-weight:700;text-anchor:middle;pointer-events:none}
.dim{opacity:.18}
.hl .b{stroke:var(--sel);stroke-width:3}
.n.cur .b{stroke:var(--sel);stroke-width:3.5}
.e1{fill:none;stroke:var(--ink);stroke-width:1.6;opacity:.85}
.e2{fill:none;stroke:var(--ink);stroke-width:1.6;stroke-dasharray:5 4;opacity:.85}
.e0{fill:none;stroke:var(--ink2);stroke-width:1;opacity:.35}
.ea{fill:none;stroke:var(--ink2);opacity:.45}
.band{fill:var(--band)}
.sep{stroke:var(--grid)}
.cap{stroke:var(--ink);stroke-width:1.5;stroke-dasharray:4 3}
.min{stroke:var(--ink2);stroke-width:1.5}
.flag{fill:none;stroke:var(--block);stroke-width:2}
.flagu{fill:none;stroke:var(--ink2);stroke-width:1.5;stroke-dasharray:3 3}
.ep{cursor:pointer}
.ep .b{fill:var(--surface);stroke:var(--ink2);stroke-width:2}
.ep .b.cur{stroke:var(--sel);stroke-width:3.5}
.ep .dn{fill:none;stroke:var(--done);stroke-width:5}
@media(forced-colors:active){.s0 .b,.s4 .b{fill:Canvas}.s1 .b,.s3 .b{fill:Highlight}}
@media(max-width:900px){.main{flex-direction:column}aside{width:auto;max-height:40%}}
`;
