// lib/graph/viz-layout.ts: the board layout of `plangraph graph --html`. A plan already fixes the hard part of a layered drawing: the
// schedule is the rank (a sprint is a column) and the owner is the lane. What is left is the order inside a cell (barycentre sweeps over the
// links) and the coordinates (a grid inside each cell). Pure, deterministic: the same input gives the same drawing.
// Both functions are shipped into the page as source (Function.prototype.toString), side by side, so layoutBoard may call countCrossings
// and nothing else: no import, no outer helper.

export interface Unit { col: number; lane: number; group: number; weight: number }
export interface Board {
  pos: Array<{ x: number; y: number }>;
  colX: number[]; colW: number[]; laneY: number[]; laneH: number[];
  width: number; height: number; crossings: number;
}

/** Counts the crossings of the links between two neighbouring columns by their row order: the measure the sweeps lower. Pure. */
export function countCrossings(units: Unit[], edges: Array<[number, number]>, order: number[]): number {
  let total = 0;
  const byGap = new Map<number, Array<[number, number]>>();
  for (const [a, b] of edges) {
    const ua = units[a], ub = units[b];
    if (ua === undefined || ub === undefined || Math.abs(ua.col - ub.col) !== 1) continue;
    const left = ua.col < ub.col ? a : b, right = left === a ? b : a, gap = Math.min(ua.col, ub.col);
    const list = byGap.get(gap) ?? []; list.push([order[left] as number, order[right] as number]); byGap.set(gap, list);
  }
  for (const list of byGap.values()) {
    list.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) if ((list[i] as [number, number])[0] < (list[j] as [number, number])[0] && (list[i] as [number, number])[1] > (list[j] as [number, number])[1]) total++;
  }
  return total;
}

/**
 * Places units on a grid of columns (sprints) and lanes (people). Inside one cell the units wrap into rows of `perRow`, grouped by
 * `group` (the epic) first, then ordered by the mean row of their neighbours (two sweeps, left to right then right to left), ties by index.
 * A column whose fullest cell would pass `maxRows` rows is made wider (more units per row), so a dense sprint stays a block, not a tower.
 */
export function layoutBoard(units: Unit[], edges: Array<[number, number]>, ncols: number, nlanes: number, perRow: number, slot: number, maxRows: number): Board {
  const n = units.length;
  const cells = new Map<number, number[]>();
  for (let i = 0; i < n; i++) { const u = units[i] as Unit, c = u.lane * ncols + u.col; const l = cells.get(c); if (l) l.push(i); else cells.set(c, [i]); }
  const nbr: number[][] = Array.from({ length: n }, () => []);
  for (const [a, b] of edges) if (units[a] !== undefined && units[b] !== undefined && a !== b) { (nbr[a] as number[]).push(b); (nbr[b] as number[]).push(a); }
  const rank = new Array<number>(n).fill(0), y = new Array<number>(n).fill(0);
  const cellKeys = [...cells.keys()].sort((a, b) => a - b);
  for (const k of cellKeys) (cells.get(k) as number[]).sort((a, b) => (units[a] as Unit).group - (units[b] as Unit).group || a - b);
  const per = new Array<number>(ncols).fill(perRow);
  for (const k of cellKeys) { const c = k % ncols; per[c] = Math.max(per[c] as number, Math.ceil((cells.get(k) as number[]).length / maxRows)); }
  const place = (): void => { for (const k of cellKeys) { const pr = per[k % ncols] as number; (cells.get(k) as number[]).forEach((u, i) => { rank[u] = i; y[u] = Math.floor(i / pr); }); } };
  place();
  const sweep = (forward: boolean): void => {
    const ks = forward ? cellKeys : [...cellKeys].reverse();
    for (const k of ks) {
      const list = cells.get(k) as number[], col = k % ncols, bary = new Map<number, number>();
      for (const u of list) {
        let s = 0, c = 0;
        for (const v of nbr[u] as number[]) { const vc = (units[v] as Unit).col; if (forward ? vc < col : vc > col) { s += y[v] as number; c++; } }
        bary.set(u, c === 0 ? (y[u] as number) : s / c);
      }
      list.sort((a, b) => (units[a] as Unit).group - (units[b] as Unit).group || (bary.get(a) as number) - (bary.get(b) as number) || a - b);
    }
    place();
  };
  const before = countCrossings(units, edges, rank);
  sweep(true); sweep(false);
  const after = countCrossings(units, edges, rank);
  if (after > before) { for (const k of cellKeys) (cells.get(k) as number[]).sort((a, b) => (units[a] as Unit).group - (units[b] as Unit).group || a - b); place(); }
  const colW = per.map((pr) => (pr + 1.5) * slot), laneH = new Array<number>(nlanes).fill(slot * 2.5);
  for (const k of cellKeys) { const rows = Math.ceil((cells.get(k) as number[]).length / (per[k % ncols] as number)), lane = Math.floor(k / ncols); laneH[lane] = Math.max(laneH[lane] as number, rows * slot + slot * 1.5); }
  const colX: number[] = [], laneY: number[] = [];
  let x = 0, yy = 0;
  for (let c = 0; c < ncols; c++) { colX.push(x); x += colW[c] as number; }
  for (let l = 0; l < nlanes; l++) { laneY.push(yy); yy += laneH[l] as number; }
  const pos = units.map((u, i) => { const r = rank[i] as number, pr = per[u.col] as number; return { x: (colX[u.col] as number) + ((r % pr) + 1) * slot, y: (laneY[u.lane] as number) + (Math.floor(r / pr) + 1) * slot }; });
  return { pos, colX, colW, laneY, laneH, width: x, height: yy, crossings: Math.min(before, after) };
}
