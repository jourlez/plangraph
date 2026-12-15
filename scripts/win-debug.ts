// TEMPORARY (Windows debugging): prints what the incremental index sees on this host. Removed once the output is read.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { planWorld } from '../test/helpers/open-count.ts';
import { buildIndex, INDEX_FILE, syncIndexAfterWrite } from '../src/db.ts';
import { openStore } from '../lib/planstore.ts';

const w = planWorld(20), dir = w.dir, file = path.join(dir, INDEX_FILE);
const say = (k: string, v: unknown) => console.log(`WDBG ${k} ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const db = new DatabaseSync(file, { readOnly: true });
const rows = db.prepare('SELECT path, size, mtime, ino, ctime FROM source_file ORDER BY path LIMIT 3').all() as Array<{ path: string; size: number; mtime: number; ino: number; ctime: number }>;
const idxM = fs.lstatSync(file).mtimeMs;
say('indexMtime', idxM);
for (const r of rows) { const st = fs.lstatSync(path.join(dir, r.path)); say('row', { r, now: { size: st.size, mtime: Math.trunc(st.mtimeMs), ino: Number(st.ino), ctime: Math.trunc(st.ctimeMs) }, racyOk: Math.trunc(st.mtimeMs) < idxM - 2000 }); }
db.close();
const again = buildIndex({ dir }); say('rebuild-nothing-changed', { rebuilt: again.rebuilt, patched: again.patched });
const s = openStore({ dir, root: path.dirname(dir) });
const t = s.readKind('ticket', { defaults: false }); t[2] = { ...t[2]!, summary: 'edited' }; s.writeKind('ticket', t);
try { const r = buildIndex({ dir }); say('rebuild-after-edit', { rebuilt: r.rebuilt, patched: r.patched }); } catch (e) { say('rebuild-after-edit-ERROR', String((e as Error).stack)); }
say('sync', syncIndexAfterWrite(dir));
