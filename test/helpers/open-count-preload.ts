// Preload for `node --import`: counts every open of a `.pg` node file (fs.openSync, the path readCapped uses, and fs.readFileSync of a path) and writes
// {"opens":N,"files":M,"max":K} to the file named by PLANGRAPH_OPEN_COUNT_FILE when the process exits (K: the most opens of any one file).
import fs from 'node:fs';

const out = process.env.PLANGRAPH_OPEN_COUNT_FILE;
if (out) {
  const counts = new Map<string, number>();
  const bump = (p: unknown): void => { if (typeof p === 'string' && p.endsWith('.pg')) counts.set(p, (counts.get(p) ?? 0) + 1); };
  const open = fs.openSync, read = fs.readFileSync;
  (fs as { openSync: unknown }).openSync = function (this: unknown, p: unknown, ...rest: unknown[]) { bump(p); return (open as (...a: unknown[]) => number).call(this, p, ...rest); };
  (fs as { readFileSync: unknown }).readFileSync = function (this: unknown, p: unknown, ...rest: unknown[]) { bump(p); return (read as (...a: unknown[]) => unknown).call(this, p, ...rest); };
  process.on('exit', () => {
    let opens = 0, max = 0;
    for (const n of counts.values()) { opens += n; if (n > max) max = n; }
    fs.writeFileSync(out, `${JSON.stringify({ opens, files: counts.size, max })}\n`);
  });
}
