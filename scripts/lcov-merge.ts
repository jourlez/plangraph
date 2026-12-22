// Merges lcov reports (the Node V8 coverage reporter's output) of test shards into one: per source file, line hits, function hits and branch hits are added,
// the totals are recomputed. A file that no shard loaded is absent from every report, so it stays absent (the per-file floor counts it as 0 and 0).
// Used by scripts/test-coverage.ts --merge: the CI `unit` shards each write one report, and the floors are checked once on the merged result.

interface FileRec { fns: Map<string, number>; fnda: Map<string, number>; da: Map<number, number>; brda: Map<string, number | null> }

const toInt = (s: string | undefined): number => { const n = Number(s); return Number.isFinite(n) ? n : 0; };

function parse(text: string, into: Map<string, FileRec>): void {
  let cur: FileRec | null = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      cur = into.get(sf) ?? { fns: new Map(), fnda: new Map(), da: new Map(), brda: new Map() };
      into.set(sf, cur);
    } else if (line === 'end_of_record') cur = null;
    else if (!cur) continue;
    else if (line.startsWith('FN:')) { const i = line.indexOf(','); const name = line.slice(i + 1); if (!cur.fns.has(name)) cur.fns.set(name, toInt(line.slice(3, i))); }
    else if (line.startsWith('FNDA:')) { const i = line.indexOf(','); const name = line.slice(i + 1); cur.fnda.set(name, (cur.fnda.get(name) ?? 0) + toInt(line.slice(5, i))); }
    else if (line.startsWith('DA:')) { const [ln, hits] = line.slice(3).split(','); cur.da.set(toInt(ln), (cur.da.get(toInt(ln)) ?? 0) + toInt(hits)); }
    else if (line.startsWith('BRDA:')) {
      const [ln, block, branch, taken] = line.slice(5).split(','), key = `${ln},${block},${branch}`;
      const prev = cur.brda.get(key), add = taken === '-' ? null : toInt(taken);
      cur.brda.set(key, prev === undefined ? add : add === null ? prev : (prev ?? 0) + add);
    }
  }
}

/** The merged report of `texts`, files in path order. Deterministic: the same inputs give the same bytes. */
export function mergeLcov(texts: readonly string[]): string {
  const files = new Map<string, FileRec>();
  for (const t of texts) parse(t, files);
  const out: string[] = [];
  for (const sf of [...files.keys()].sort()) {
    const r = files.get(sf) as FileRec;
    out.push('TN:', `SF:${sf}`);
    const names = [...r.fns.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));
    for (const [name, line] of names) out.push(`FN:${line},${name}`);
    let fnh = 0;
    for (const [name] of names) { const hits = r.fnda.get(name) ?? 0; if (hits > 0) fnh++; out.push(`FNDA:${hits},${name}`); }
    out.push(`FNF:${names.length}`, `FNH:${fnh}`);
    const brs = [...r.brda.entries()].sort((a, b) => { const [al, ab, ar] = a[0].split(',').map(Number), [bl, bb, br] = b[0].split(',').map(Number); return (al as number) - (bl as number) || (ab as number) - (bb as number) || (ar as number) - (br as number); });
    let brh = 0;
    for (const [k, taken] of brs) { if (taken !== null && taken > 0) brh++; out.push(`BRDA:${k},${taken === null ? '-' : taken}`); }
    out.push(`BRF:${brs.length}`, `BRH:${brh}`);
    const das = [...r.da.entries()].sort((a, b) => a[0] - b[0]);
    let lh = 0;
    for (const [ln, hits] of das) { if (hits > 0) lh++; out.push(`DA:${ln},${hits}`); }
    out.push(`LF:${das.length}`, `LH:${lh}`, 'end_of_record');
  }
  return `${out.join('\n')}\n`;
}

/** Totals over a report: lines, functions and branches found and hit, as the global thresholds read them. */
export function totalsOf(lcov: string): { lines: number; functions: number; branches: number } {
  let lf = 0, lh = 0, fnf = 0, fnh = 0, brf = 0, brh = 0;
  for (const raw of lcov.split('\n')) {
    const l = raw.trim(), v = (p: string): number => toInt(l.slice(p.length));
    if (l.startsWith('LF:')) lf += v('LF:'); else if (l.startsWith('LH:')) lh += v('LH:');
    else if (l.startsWith('FNF:')) fnf += v('FNF:'); else if (l.startsWith('FNH:')) fnh += v('FNH:');
    else if (l.startsWith('BRF:')) brf += v('BRF:'); else if (l.startsWith('BRH:')) brh += v('BRH:');
  }
  const pct = (h: number, f: number): number => (f === 0 ? 100 : (100 * h) / f);
  return { lines: pct(lh, lf), functions: pct(fnh, fnf), branches: pct(brh, brf) };
}
