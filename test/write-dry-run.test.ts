// maintain export --dry-run and its per-kind summary; options match what commands honour (Task 14).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { world, run, git, cleanup } from './helpers/hook-world.ts';

after(cleanup);
const KINDS = ['ticket', 'schedule', 'edge', 'evidence', 'finding', 'meta'];
const snapshot = (dir: string): Record<string, string> => {
  const o: Record<string, string> = {};
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!['cache', '.txn'].includes(e.name)) walk(p); } else if (!/sqlite/.test(e.name)) o[path.relative(dir, p)] = fs.readFileSync(p, 'utf8'); } };
  walk(dir); return o;
};
const built = async () => { const w = world(); assert.equal((await run(w.root, ['maintain', 'build'])).code, 0); return w; };

test('export --dry-run writes nothing and leaves a stale index stale', async () => {
  const w = await built();
  const before = snapshot(w.dir);
  const r = await run(w.root, ['maintain', 'export', '--dry-run']);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(snapshot(w.dir), before);
  for (const k of KINDS) assert.ok(r.out.some((l) => l.startsWith(`would rewrite ${k}: `)), r.out.join('\n'));
  assert.ok(r.out.every((l) => !/exported canonical text/.test(l)));
  // edit the text so the index is stale: the dry run refuses like a real export, and still writes nothing
  const f = Object.keys(before).find((n) => /ticket/.test(n));
  assert.ok(f, Object.keys(before).join(' '));
  fs.appendFileSync(path.join(w.dir, f), '\n');
  const stale = snapshot(w.dir);
  const d = await run(w.root, ['maintain', 'export', '--dry-run']);
  assert.equal(d.code, 4);
  assert.deepEqual(snapshot(w.dir), stale);
});

test('a repair writes the schedule itself, so the dry run of an export finds nothing changed and a real export rewrites no schedule row', async () => {
  const w = await built();
  const rep = await run(w.root, ['record', 'repair', 'ABC-6', '--sprint', '3', '--slip', '--earlier']);
  assert.equal(rep.code, 0, rep.out.join('\n') + rep.err.join('\n'));
  const before = snapshot(w.dir);
  const d = await run(w.root, ['maintain', 'export', '--dry-run']);
  assert.equal(d.code, 0, d.err.join('\n'));
  const sched = d.out.find((l) => l.startsWith('would rewrite schedule: '));
  assert.match(sched ?? '', /\(0 changed\)/);
  assert.deepEqual(snapshot(w.dir), before);
  const again = await run(w.root, ['maintain', 'export', '--dry-run']);
  assert.deepEqual(again.out, d.out, 'a dry run does not re-stamp the fingerprint');
  const real = await run(w.root, ['maintain', 'export']);
  assert.equal(real.code, 0);
  assert.ok(real.out.some((l) => /schedule/.test(l) && /\(0 changed\)/.test(l)), real.out.join('\n'));
});

test('a plain export prints one summary line per kind', async () => {
  const w = await built();
  const r = await run(w.root, ['maintain', 'export']);
  assert.equal(r.code, 0, r.err.join('\n'));
  for (const k of KINDS) assert.equal(r.out.filter((l) => new RegExp(`^rewrote ${k}: \\d+ rows \\(\\d+ changed\\)$`).test(l)).length, 1, r.out.join('\n'));
  assert.ok(r.out.every((l) => !/^exported canonical text$/.test(l)));
});

test('ingest repos --write and record link repo --check exit 2', async () => {
  const w = await built();
  assert.equal((await run(w.root, ['ingest', 'repos', '--write'])).code, 2);
  assert.equal((await run(w.root, ['record', 'link', 'repo', 'ABC-1', 'x', '--check'])).code, 2);
});

test('setup githooks --dry-run lists the files and writes none', async () => {
  const w = world();
  const r = await run(w.root, ['setup', 'githooks', '--dry-run']);
  assert.equal(r.code, 0);
  assert.ok(r.out.some((l) => l.startsWith('would write .githooks/post-commit')));
  assert.equal(fs.existsSync(path.join(w.root, '.githooks')), false);
  assert.equal(git(w.root, 'status', '--porcelain'), '');
});
