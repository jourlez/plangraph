// lib/graph/viz-force.ts: the force layout of the "Graph" view of `plangraph graph --html`: linked tasks pull together, every task pushes the
// others away (Barnes-Hut quadtree, so 2,000 tasks cost milliseconds per step, not seconds), tasks of one epic are drawn gently to each other,
// and a weak pull to the middle keeps islands in view. Deterministic: tasks start on a fixed spiral and nothing is random, so one plan gives
// one drawing in every browser. Shipped into the page as source (Function.prototype.toString): self-contained, no import, no outer helper.

export interface Force { x: number[]; y: number[]; iso: number[] | null }

/**
 * Positions for n nodes joined by `edges` (index pairs), `group[i]` the epic of node i (-1 none), after `steps` cooling steps. Tasks with no
 * link at all are not part of the simulation (nothing holds them, so they would drift out in a ring): they sit in a tidy grid below the
 * rest, and `iso` is the box of that grid, or null when every task has a link.
 */
export function forceLayout(n: number, edges: Array<[number, number]>, group: number[], steps: number): Force {
  const x = new Float64Array(n), y = new Float64Array(n), vx = new Float64Array(n), vy = new Float64Array(n), deg = new Float64Array(n);
  for (let i = 0; i < n; i++) { const r = 16 * Math.sqrt(i + 0.5), a = i * 2.399963229728653; x[i] = r * Math.cos(a); y[i] = r * Math.sin(a); }
  const ok: Array<[number, number]> = [];
  for (const e of edges) if (e[0] !== e[1] && e[0] >= 0 && e[1] >= 0 && e[0] < n && e[1] < n) { ok.push(e); deg[e[0]] = (deg[e[0]] as number) + 1; deg[e[1]] = (deg[e[1]] as number) + 1; }
  const act: number[] = [];
  for (let i = 0; i < n; i++) if ((deg[i] as number) > 0) act.push(i);
  if (act.length < n) {
    const map = new Int32Array(n).fill(-1);
    act.forEach((o, k) => { map[o] = k; });
    const sub = forceLayout(act.length, ok.map((e) => [map[e[0]] as number, map[e[1]] as number] as [number, number]), act.map((i) => group[i] ?? -1), steps);
    const X = new Array<number>(n).fill(0), Y = new Array<number>(n).fill(0);
    let x0 = 0, y1 = 0, x1 = 0;
    act.forEach((o, k) => { X[o] = sub.x[k] as number; Y[o] = sub.y[k] as number; x0 = Math.min(x0, sub.x[k] as number); x1 = Math.max(x1, sub.x[k] as number); y1 = Math.max(y1, sub.y[k] as number); });
    const lone: number[] = [];
    for (let i = 0; i < n; i++) if ((deg[i] as number) === 0) lone.push(i);
    lone.sort((a, b) => (group[a] ?? -1) - (group[b] ?? -1) || a - b);
    const cols = Math.max(1, Math.min(lone.length, Math.max(8, Math.ceil(Math.sqrt(lone.length * 3))))), top = y1 + 70;
    lone.forEach((o, k) => { X[o] = x0 + (k % cols) * 15; Y[o] = top + Math.floor(k / cols) * 15; });
    return { x: X, y: Y, iso: [x0 - 8, top - 8, x0 + (cols - 1) * 15 + 8, top + Math.floor((lone.length - 1) / cols) * 15 + 8] };
  }
  let ng = 0;
  for (let i = 0; i < n; i++) ng = Math.max(ng, (group[i] ?? -1) + 1);
  const cap = 4 * n + 16, cmx = new Float64Array(cap), cmy = new Float64Array(cap), mass = new Float64Array(cap), body = new Int32Array(cap), child = new Int32Array(cap * 4);
  const stack = new Int32Array(256 * 3 + 8), sizes = new Float64Array(256 * 3 + 8);
  for (let s = 0; s < steps; s++) {
    const alpha = Math.max(0.02, 1 - s / steps) ** 2;
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (let i = 0; i < n; i++) { const xi = x[i] as number, yi = y[i] as number; if (xi < minx) minx = xi; if (xi > maxx) maxx = xi; if (yi < miny) miny = yi; if (yi > maxy) maxy = yi; }
    const size = Math.max(maxx - minx, maxy - miny, 1) + 1;
    let used = 1;
    mass[0] = 0; cmx[0] = 0; cmy[0] = 0; body[0] = -1; child.fill(-1, 0, 4);
    for (let i = 0; i < n; i++) {
      let node = 0, bx = minx, by = miny, bs = size, depth = 0;
      for (;;) {
        const m = mass[node] as number;
        mass[node] = m + 1; cmx[node] = (cmx[node] as number) + (x[i] as number); cmy[node] = (cmy[node] as number) + (y[i] as number);
        if (m === 0) { body[node] = i; break; }
        if (depth >= 30) break;
        const j = body[node] as number;
        if (j >= 0) {
          body[node] = -1;
          const qj = ((x[j] as number) >= bx + bs / 2 ? 1 : 0) + ((y[j] as number) >= by + bs / 2 ? 2 : 0), c = used++;
          mass[c] = 1; cmx[c] = x[j] as number; cmy[c] = y[j] as number; body[c] = j; child.fill(-1, c * 4, c * 4 + 4); child[node * 4 + qj] = c;
        }
        const q = ((x[i] as number) >= bx + bs / 2 ? 1 : 0) + ((y[i] as number) >= by + bs / 2 ? 2 : 0);
        let c = child[node * 4 + q] as number;
        if (c < 0) { c = used++; mass[c] = 0; cmx[c] = 0; cmy[c] = 0; body[c] = -1; child.fill(-1, c * 4, c * 4 + 4); child[node * 4 + q] = c; }
        bs /= 2; if (q & 1) bx += bs; if (q & 2) by += bs; node = c; depth++;
      }
    }
    for (let i = 0; i < n; i++) {
      const xi = x[i] as number, yi = y[i] as number;
      let top = 0; stack[0] = 0; sizes[0] = size;
      while (top >= 0) {
        const node = stack[top] as number, bs = sizes[top] as number; top--;
        const m = mass[node] as number; if (m === 0) continue;
        const b = body[node] as number;
        if (b === i && m === 1) continue;
        let dx = (cmx[node] as number) / m - xi, dy = (cmy[node] as number) / m - yi, d2 = dx * dx + dy * dy;
        if (b >= 0 || bs * bs < 0.81 * d2) {
          if (d2 < 1) { dx = ((i * 7) % 5) - 2 + 0.5; dy = ((i * 3) % 5) - 2 + 0.5; d2 = dx * dx + dy * dy; }
          const f = (-34 * alpha * m) / d2;
          vx[i] = (vx[i] as number) + dx * f; vy[i] = (vy[i] as number) + dy * f;
        } else for (let q = 0; q < 4; q++) { const c = child[node * 4 + q] as number; if (c >= 0 && top < 250 * 3) { top++; stack[top] = c; sizes[top] = bs / 2; } }
      }
    }
    for (const [a, b] of ok) {
      const dx = (x[b] as number) + (vx[b] as number) - (x[a] as number) - (vx[a] as number), dy = (y[b] as number) + (vy[b] as number) - (y[a] as number) - (vy[a] as number);
      const d = Math.sqrt(dx * dx + dy * dy) || 1, k = ((d - 34) / d) * alpha / Math.min(deg[a] as number, deg[b] as number), w = (deg[b] as number) / ((deg[a] as number) + (deg[b] as number));
      vx[a] = (vx[a] as number) + dx * k * w; vy[a] = (vy[a] as number) + dy * k * w; vx[b] = (vx[b] as number) - dx * k * (1 - w); vy[b] = (vy[b] as number) - dy * k * (1 - w);
    }
    if (ng > 0) {
      const gx = new Float64Array(ng), gy = new Float64Array(ng), gc = new Float64Array(ng);
      for (let i = 0; i < n; i++) { const g = group[i] ?? -1; if (g >= 0) { gx[g] = (gx[g] as number) + (x[i] as number); gy[g] = (gy[g] as number) + (y[i] as number); gc[g] = (gc[g] as number) + 1; } }
      for (let i = 0; i < n; i++) { const g = group[i] ?? -1; if (g >= 0 && (gc[g] as number) > 1) { vx[i] = (vx[i] as number) + ((gx[g] as number) / (gc[g] as number) - (x[i] as number)) * 0.06 * alpha; vy[i] = (vy[i] as number) + ((gy[g] as number) / (gc[g] as number) - (y[i] as number)) * 0.06 * alpha; } }
    }
    for (let i = 0; i < n; i++) {
      vx[i] = ((vx[i] as number) - (x[i] as number) * 0.012 * alpha) * 0.62; vy[i] = ((vy[i] as number) - (y[i] as number) * 0.012 * alpha) * 0.62;
      x[i] = (x[i] as number) + (vx[i] as number); y[i] = (y[i] as number) + (vy[i] as number);
    }
  }
  return { x: Array.from(x), y: Array.from(y), iso: null };
}
