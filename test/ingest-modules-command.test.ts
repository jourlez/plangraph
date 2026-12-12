// plangraph ingest modules, end to end on a temporary project: modules.jsonl, cache/module-links.jsonl and the coverage line.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const commits = [{ subject: 'add packages', files: ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'] }];

test('ingest modules writes the modules and the links, prints coverage, and is byte-stable', async () => {
  const w = await makeWorld({ commits, tickets: [
    { key: 'sp:p/0', files: ['apps/web/a.ts'] }, { key: 'sp:p/1', files: ['packages/core/b.ts'] }, { key: 'sp:p/2' }] });
  const dry = await w.run(['ingest', 'modules', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.equal(fs.existsSync(path.join(w.dir, 'modules.jsonl')), false);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache', 'module-links.jsonl')), false);
  const r = await w.run(['ingest', 'modules']);
  assert.equal(r.code, 0);
  const out = r.out.join('\n');
  assert.match(out, /modules: 2 derived \(manifest 2, codeowners 0, directory 0, cochange 0\)/);
  assert.match(out, /module links: 2 of 3 tickets mapped at medium confidence or better \(67%\), 0 low-confidence, 1 unknown, 0 span several modules/);
  const links = fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8');
  assert.match(links, /"key":"sp:p\/0","module":"mod:apps-web","conf":"high"/);
  assert.match(links, /"key":"sp:p\/2","module":"","conf":"unknown"/);
  const before = [fs.readFileSync(path.join(w.dir, 'modules.jsonl'), 'utf8'), links];
  await w.run(['ingest', 'modules']);
  assert.deepEqual([fs.readFileSync(path.join(w.dir, 'modules.jsonl'), 'utf8'), fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8')], before);
});

test('an owner edit of modules.jsonl survives and its ticket link is used', async () => {
  const w = await makeWorld({ commits, tickets: [{ key: 'sp:p/0', files: ['apps/web/a.ts'] }] });
  await w.run(['ingest', 'modules']);
  const f = path.join(w.dir, 'modules.jsonl');
  const rows = fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  fs.writeFileSync(f, `${rows.map((r) => JSON.stringify(r.id === 'mod:packages-core' ? { ...r, name: 'Core', tickets: ['sp:p/0'] } : r)).join('\n')}\n`);
  const r = await w.run(['ingest', 'modules']);
  assert.match(r.out.join('\n'), /1 kept from the owner/);
  assert.match(fs.readFileSync(f, 'utf8'), /"name":"Core"/);
  assert.match(fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8'), /"module":"mod:packages-core","conf":"high","why":"owner"/);
});

test('ingest modules --repo with an unknown repository is a usage error', async () => {
  const w = await makeWorld({ commits, tickets: [{ key: 'sp:p/0' }] });
  const r = await w.run(['ingest', 'modules', '--repo', 'nope']);
  assert.equal(r.code, 2);
});

test('with repositories declared: --repo picks one, a single one is used, the manifests of the tree are read; merged pull request files in several fields reach the ticket', async () => {
  const w = await makeWorld({ commits, tickets: [{ key: 'sp:p/0', files: ['apps/web/a.ts'], tracker: { xid: 'ECO-9', status: 'To Do' } }],
    prs: [{ number: 7, title: 'ECO-9 web', merged: true, files: ['apps/web/a.ts'], head: 'ECO-9-web' }] });
  const gh = path.join(w.dir, 'cache', 'github.jsonl');
  fs.writeFileSync(gh, fs.readFileSync(gh, 'utf8').replace('"files":"apps/web/a.ts"', '"files_2":"packages/core/b.ts","files":"apps/web/a.ts","files_10":"apps/web/c.ts"'));
  fs.writeFileSync(path.join(w.dir, 'repos.jsonl'), `${JSON.stringify({ id: 'repo:one', owners: [], paths: [] })}\n${JSON.stringify({ id: 'repo:two', owners: [], paths: [] })}\n`);
  adoptPlanDir(w.dir);
  const bad = await w.run(['ingest', 'modules', '--repo', 'three']);
  assert.equal(bad.code, 2);
  assert.match([...bad.out, ...bad.err].join('\n'), /unknown repository repo:three/);
  const none = await w.run(['ingest', 'modules']); // several repositories and none named like the folder: the modules carry no repository
  assert.equal(none.code, 0, none.err.join('\n'));
  const one = await w.run(['ingest', 'modules', '--repo', 'two']);
  assert.equal(one.code, 0, one.err.join('\n'));
  assert.match(fs.readFileSync(path.join(w.dir, 'modules.jsonl'), 'utf8'), /"repo":"repo:two"/);
  const links = fs.readFileSync(path.join(w.dir, 'cache', 'module-links.jsonl'), 'utf8');
  assert.match(links, /"key":"sp:p\/0"/);
});
