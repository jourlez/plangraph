// lib/graph/viz-html.ts: the one self-contained page of `plangraph graph --html`. No network, no external script, font or image; the data is
// embedded as JSON; a Content-Security-Policy names the hash of the one script and the one stylesheet, so nothing else can run. Deterministic:
// no clock and no random value, so one plan gives one file.
import { createHash } from 'node:crypto';
import { VIZ_CSS } from './viz-css.ts';
import { VIZ_JS } from './viz-js.ts';
import { forceLayout } from './viz-force.ts';
import { countCrossings, layoutBoard } from './viz-layout.ts';
import type { VizModel } from './viz-model.ts';

/** JSON that is safe inside <script type="application/json">: `<` (so `</script>` and `<!--` cannot occur), `&` and the two line separators are escaped. */
export const embedJson = (v: unknown): string => JSON.stringify(v).replace(/[<>&\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const sha = (s: string): string => `'sha256-${createHash('sha256').update(s).digest('base64')}'`;

/** The layout functions as page source: the very functions the tests run, with the type annotations already gone. */
export const layoutSource = (): string => `${countCrossings.toString()}\n${layoutBoard.toString()}\n${forceLayout.toString()}\n`;

const ICONS = ['\u2713', '\u25D0', '\u25B8', '\u2715', '\u00B7'], NAMES = ['Done', 'In progress', 'Ready', 'Blocked', 'Waiting'];

export function renderVizHtml(m: VizModel): string {
  const script = `\n${layoutSource()}${VIZ_JS}`, css = VIZ_CSS;
  const csp = `default-src 'none'; script-src ${sha(script)}; style-src ${sha(css)}; base-uri 'none'; form-action 'none'`;
  const legend = ICONS.map((ic, i) => `<span><b>${ic}</b> ${NAMES[i]}</span>`).join('') + '<span>Board: size is points. Graph: size is connections.</span><span>Solid line: needs. Dashed line: needed by.</span>';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="generator" content="plangraph graph --html">
<title>plangraph plan map</title>
<style>${css}</style>
</head>
<body>
<header><h1>Plan map</h1><span class="sum" id="sum" aria-live="polite"></span><button type="button" id="theme">Light / dark</button></header>
<nav aria-label="Views"><button type="button" data-v="graph" aria-selected="true">Graph</button><button type="button" data-v="net" aria-selected="false">Sprint board</button><button type="button" data-v="load" aria-selected="false">Load by person and sprint</button><button type="button" data-v="epics" aria-selected="false">Epics</button><button type="button" data-v="table" aria-selected="false">Table</button></nav>
<div class="bar" role="search"><input type="search" id="q" placeholder="Search key or title" aria-label="Search key or title"><label>Epic <select id="fe"></select></label><label>Person <select id="fp"></select></label><label>Sprint <select id="fs"></select></label><span id="chips" class="bar" role="group" aria-label="Status filter"></span><button type="button" id="co" aria-pressed="false">Collapse epics</button><button type="button" id="ha" aria-pressed="false">Show handoffs</button><button type="button" id="reset">Reset</button></div>
<div class="legend">${legend}</div>
<div class="note" id="note"></div>
<div class="main"><div class="sw"><div class="stage" id="stage"></div><div class="zoom" id="zoom"><button type="button" id="zin" aria-label="Zoom in">+</button><button type="button" id="zout" aria-label="Zoom out">\u2212</button><button type="button" id="zfit">Fit</button></div></div><aside id="side" aria-live="polite"></aside></div>
<div class="tip" id="tip" hidden></div>
<script type="application/json" id="plan">${embedJson(m)}</script>
<script>${script}</script>
</body>
</html>
`;
}
