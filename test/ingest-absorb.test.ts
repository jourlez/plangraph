// plangraph ingest absorb PATH (3.0 P1, spec 4.4): the parent reads a descendant child graph read-only and merges its nodes by id with absorbed_from;
// a different version of the same id stays the parent's and becomes an open item of class conflict naming both hashes. Nothing in the child changes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp } from './helpers/cli-fixture.ts';
import { readStoreAt } from '../lib/planstore.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const out = (r: { out: string[]; err: string[] }): string => `${r.out.join('\n')}\n${r.err.join('\n')}`;
const T = 'x-client.stakeholder';
const node = (cwd: string, id: string, name: string) => run(cwd, ['record', 'node', T, id, '--set', `name=${name}`]);
/** every file under dir (not the index or the lock) with its bytes */
function tree(dir: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const e of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || /sqlite|\.lock$|[\\/]cache[\\/]/.test(path.join(e.parentPath, e.name))) continue;
    o[path.relative(dir, path.join(e.parentPath, e.name))] = fs.readFileSync(path.join(e.parentPath, e.name), 'utf8');
  }
  return o;
}
/** a workspace folder with a child graph at ws/svc (made first, so it is its own root) and the parent graph at ws */
async function world() {
  const ws = tmp(), svc = path.join(ws, 'svc'); fs.mkdirSync(svc);
  assert.equal((await run(svc, ['setup', 'init'])).code, 0);
  assert.equal((await node(svc, 'acme', 'Acme')).code, 0);
  assert.equal((await node(svc, 'beta', 'Beta')).code, 0);
  assert.equal((await run(ws, ['setup', 'init'])).code, 0);
  return { ws, svc, child: path.join(svc, '.plangraph'), parent: path.join(ws, '.plangraph') };
}
const ids = (dir: string) => readStoreAt(dir).readExtNodes().map((n) => `${n.type}/${n.id}`);

test('new ids are added with absorbed_from; the child is not touched and still works alone', async () => {
  const w = await world(), before = tree(w.child);
  const r = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /absorbed svc\/\.plangraph: 2 added, 0 unchanged, 0 conflicts/);
  assert.deepEqual(ids(w.parent), [`${T}/acme`, `${T}/beta`]);
  assert.equal(readStoreAt(w.parent).readExtNodes()[0]?.fields.absorbed_from, 'svc/.plangraph');
  assert.deepEqual(tree(w.child), before, 'the child is byte-identical');
  assert.equal((await run(w.svc, ['maintain', 'build'])).code, 0);
  assert.equal((await run(w.svc, ['check'])).code, 0);
  assert.deepEqual(tree(w.child), before, 'and still after it ran on its own');
});

test('a second run changes nothing in the parent or the child', async () => {
  const w = await world();
  await run(w.ws, ['ingest', 'absorb', 'svc']);
  const p = tree(w.parent), c = tree(w.child);
  const again = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(again.code, 0, out(again));
  assert.match(out(again), /0 added, 2 unchanged, 0 conflicts/);
  assert.deepEqual(tree(w.parent), p); assert.deepEqual(tree(w.child), c);
});

test('same id and same content: nothing changes and no provenance is added', async () => {
  const w = await world();
  await node(w.ws, 'acme', 'Acme');
  const r = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.match(out(r), /1 added, 1 unchanged, 0 conflicts/);
  assert.equal(readStoreAt(w.parent).readExtNodes().find((n) => n.id === 'acme')?.fields.absorbed_from, undefined);
});

test('same id and different content: the parent row stays and an open item of class conflict names both hashes; a re-run adds nothing', async () => {
  const w = await world();
  await node(w.ws, 'acme', 'Acme Corporation');
  const r = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /1 added, 0 unchanged, 1 conflict/);
  assert.equal(readStoreAt(w.parent).readExtNodes().find((n) => n.id === 'acme')?.fields.name, 'Acme Corporation');
  const items = readStoreAt(w.parent).readKind('openitem').filter((i) => i.kind === 'conflict');
  assert.equal(items.length, 1);
  assert.equal(items[0]?.key, 'ext:pg:x-client.stakeholder/acme');
  assert.equal(items[0]?.status, 'open');
  assert.match(String(items[0]?.text), /svc\/\.plangraph.*[0-9a-f]{12}.*[0-9a-f]{12}/);
  const p = tree(w.parent);
  await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.deepEqual(tree(w.parent), p);
});

test('refusals: the graph itself, a path with no graph, a path outside the workspace; nothing is written', async () => {
  const w = await world(), p = tree(w.parent);
  const self = await run(w.ws, ['ingest', 'absorb', '.']);
  assert.equal(self.code, 2, out(self)); assert.match(out(self), /cannot absorb itself/);
  const none = await run(w.ws, ['ingest', 'absorb', 'nope']);
  assert.equal(none.code, 2, out(none)); assert.match(out(none), /no graph at/);
  const other = tmp(); const o = path.join(other, 'x'); fs.mkdirSync(o);
  assert.equal((await run(o, ['setup', 'init'])).code, 0);
  const outside = await run(w.ws, ['ingest', 'absorb', o]);
  assert.equal(outside.code, 4, out(outside)); assert.match(out(outside), /outside the workspace/);
  assert.deepEqual(tree(w.parent), p);
});

test('absorbed tickets keep the parent buildable and checkable', async () => {
  const ws = tmp(), svc = path.join(ws, 'svc'); fs.mkdirSync(path.join(svc, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(svc, 'docs/plan.md'), '# Plan\n\n### Task 1: first\nbuild a\n\n### Task 2: second\nbuild b using a\n');
  assert.equal((await run(svc, ['setup', 'init'])).code, 0);
  const ing = await run(svc, ['ingest', 'plan', 'docs/plan.md']);
  assert.equal(ing.code, 0, out(ing));
  assert.equal((await run(ws, ['setup', 'init'])).code, 0);
  const r = await run(ws, ['ingest', 'absorb', 'svc']);
  assert.equal(r.code, 0, out(r));
  const b = await run(ws, ['maintain', 'build']);
  assert.equal(b.code, 0, out(b));
  const c = await run(ws, ['check']);
  assert.equal(c.code, 0, out(c));
  assert.ok(readStoreAt(path.join(ws, '.plangraph')).readKind('ticket', { defaults: false }).length > 0);
});

test('PATH may name the graph directory itself', async () => {
  const w = await world();
  const r = await run(w.ws, ['ingest', 'absorb', path.join('svc', '.plangraph')]);
  assert.equal(r.code, 0, out(r));
  assert.match(out(r), /absorbed svc\/\.plangraph: 2 added/);
  assert.deepEqual(ids(w.parent), [`${T}/acme`, `${T}/beta`]);
});

test('a child whose data format is newer than this tool is a data error naming the child, and nothing is written', async () => {
  const w = await world();
  fs.writeFileSync(path.join(w.child, 'format.json'), '{"format_version":999,"min_reader":999,"storage":"entity","history":1}');
  const p = tree(w.parent);
  const r = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(r.code, 2, out(r)); assert.match(out(r), /the child graph: \.: this plangraph \(\S+\) reads data format 5 and the graph is format 999/);
  assert.ok(!out(r).includes(w.child), 'the child path is not echoed');
  assert.deepEqual(tree(w.parent), p);
});

test('a graph directory inside this graph directory is refused', async () => {
  const w = await world();
  const inner = path.join(w.parent, 'inner'); fs.mkdirSync(inner);
  fs.copyFileSync(path.join(w.child, 'format.json'), path.join(inner, 'format.json'));
  const r = await run(w.ws, ['ingest', 'absorb', path.join('.plangraph', 'inner')]);
  assert.equal(r.code, 2, out(r)); assert.match(out(r), /inside this graph directory/);
});

test('a symlinked child graph directory is refused', async (t) => {
  const w = await world(), link = path.join(w.ws, 'lnk');
  try { fs.symlinkSync(w.child, link, 'junction'); } catch { t.skip('symlinks are not available here'); return; }
  const r = await run(w.ws, ['ingest', 'absorb', link]);
  assert.equal(r.code, 4, out(r)); assert.match(out(r), /symlink/);
  assert.deepEqual(ids(w.parent), []);
});

test('damaged child files are skipped and counted (singular, then plural); the rest is still absorbed', async () => {
  const w = await world();
  const files = fs.readdirSync(path.join(w.child, 'nodes', 'ext'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.pg'));
  fs.writeFileSync(path.join(files[0]!.parentPath, files[0]!.name), 'not a node file\n\0\0');
  const one = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(one.code, 0, out(one));
  assert.match(out(one), /1 added, 0 unchanged, 0 conflicts, 1 damaged file skipped \(run plangraph check in the child\)/);
  fs.writeFileSync(path.join(files[1]!.parentPath, files[1]!.name), 'not a node file either\n\0\0');
  const two = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.match(out(two), /0 added, 0 unchanged, 0 conflicts, 2 damaged files skipped/);
});

test('conflicts: the open item is rewritten only when its text changes; more than 20 are listed as 20 plus a count', async () => {
  const w = await world();
  await node(w.ws, 'acme', 'Parent One');
  await run(w.ws, ['ingest', 'absorb', 'svc']);
  const first = readStoreAt(w.parent).readKind('openitem').filter((i) => i.kind === 'conflict');
  assert.equal(first.length, 1);
  assert.equal((await run(w.svc, ['record', 'node', T, 'acme', '--set', 'name=Child Two'])).code, 0);
  const again = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.match(out(again), /1 conflict/);
  const second = readStoreAt(w.parent).readKind('openitem').filter((i) => i.kind === 'conflict' && i.key === first[0]?.key);
  assert.notEqual(second.at(-1)?.text, first[0]?.text, 'the new child version is named in the item');
  for (let i = 0; i < 21; i++) {
    assert.equal((await node(w.svc, `n${String(i).padStart(2, '0')}`, `Child ${i}`)).code, 0);
    assert.equal((await node(w.ws, `n${String(i).padStart(2, '0')}`, `Parent ${i}`)).code, 0);
  }
  const many = await run(w.ws, ['ingest', 'absorb', 'svc']);
  assert.equal(many.code, 0, out(many));
  assert.match(out(many), /22 conflicts/);
  assert.equal(out(many).split('\n').filter((l) => l.startsWith('conflict ')).length, 20);
  assert.match(out(many), /\.\.\. 2 more conflicts \(see plangraph status --open\)/);
});
