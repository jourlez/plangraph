// fmtStore migrates the audit stamps that releases up to 2.10.x kept inside ticket and epic nodes into runs/fingerprints/ (docs/FORMAT.md section 11).
import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkStore, fmtStore } from '../lib/store2/check.ts';
import { readFingerprints } from '../lib/store2/fingerprints.ts';
import { nodePath } from '../lib/store2/layout.ts';

let root = '';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-migrate-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
const put = (kind: string, id: string, text: string) => { const p = nodePath(root, kind, id); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const OLD_TICKET = 'id "T-1"\naudited_at "511fea2e"\nfp_files "aaaa"\nfp_prods {"T-0":"x|y"}\njira_status "To Do"\njira_updated "2026-12-01"\nowner "ana"\nsummary "keep me"\n';
const NOW = new Date('2026-12-13T01:02:03Z');

test('old stamps in a ticket and an epic move to runs/fingerprints/ and the node keeps everything else; check passes and a second run changes nothing', () => {
  const t = put('ticket', 'T-1', OLD_TICKET), e = put('epic', 'E-1', 'id "E-1"\naudited_at "9"\nfp_reqs "rr"\nname "an epic"\n');
  assert.deepEqual(checkStore(root).map((v) => v.code), ['BAD_SCHEMA', 'BAD_SCHEMA']);
  const r = fmtStore(root, NOW);
  assert.equal(r.migrated, 2);
  const ticket = fs.readFileSync(t, 'utf8'), epic = fs.readFileSync(e, 'utf8');
  assert.equal(ticket, 'id "T-1"\nowner "ana"\nsummary "keep me"\n');
  assert.equal(epic, 'id "E-1"\nname "an epic"\n');
  const rows = readFingerprints(root);
  assert.deepEqual(rows.get('ref\0T-1'), { at: '2026-12-13T01:02:03Z', key: 'T-1', kind: 'ref', audited_at: '511fea2e', fp_files: 'aaaa', fp_prods: { 'T-0': 'x|y' }, jira_updated: '2026-12-01' });
  assert.deepEqual(rows.get('ticket\0T-1'), { at: '2026-12-13T01:02:03Z', key: 'T-1', kind: 'ticket', jira_status: 'To Do' });
  assert.deepEqual(rows.get('ref\0E-1'), { at: '2026-12-13T01:02:03Z', key: 'E-1', kind: 'ref', audited_at: '9', fp_reqs: 'rr' });
  assert.equal(rows.has('ticket\0E-1'), false, 'an epic has no ticket row');
  assert.deepEqual(checkStore(root), []);
  assert.deepEqual(fmtStore(root, NOW), { rewritten: [], migrated: 0, formatRaised: false });
});

test('the fingerprint of each plans entry moves too, and the plan and task stay in the node', () => {
  const t = put('ticket', 'T-2', 'id "T-2"\nplans [{"fp":"f1","plan":"docs/p.md","task":"3"}]\n');
  assert.equal(fmtStore(root, NOW).migrated, 1);
  assert.equal(fs.readFileSync(t, 'utf8'), 'id "T-2"\nplans [{"plan":"docs/p.md","task":"3"}]\n');
  assert.deepEqual(readFingerprints(root).get('ref\0T-2')?.plan_fp, [['docs/p.md', '3', 'f1']]);
  assert.deepEqual(checkStore(root), []);
});

test('a fingerprint row that already exists is never overridden by the older values of the node', () => {
  const t = put('ticket', 'T-1', OLD_TICKET);
  fmtStore(root, NOW);
  const first = readFingerprints(root).get('ref\0T-1');
  fs.writeFileSync(t, 'id "T-1"\naudited_at "stale"\nfp_files "bbbb"\njira_status "Done"\n');
  const r = fmtStore(root, new Date('2026-12-14T00:00:00Z'));
  assert.equal(r.migrated, 1, 'the node is cleaned');
  assert.equal(fs.readFileSync(t, 'utf8'), 'id "T-1"\n');
  assert.deepEqual(readFingerprints(root).get('ref\0T-1'), first, 'the winning row keeps its values');
  assert.equal(readFingerprints(root).get('ticket\0T-1')?.jira_status, 'To Do');
});

test('a node without stamps and a node that is damaged are not touched', () => {
  const ok = put('ticket', 'T-3', 'id "T-3"\nowner "ana"\n'), bad = put('ticket', 'T-4', 'id "T-4"\naudited_at nope\n');
  const before = [fs.readFileSync(ok, 'utf8'), fs.readFileSync(bad, 'utf8')];
  assert.equal(fmtStore(root, NOW).migrated, 0);
  assert.deepEqual([fs.readFileSync(ok, 'utf8'), fs.readFileSync(bad, 'utf8')], before);
  assert.equal(fs.existsSync(path.join(root, 'runs', 'fingerprints')), false);
});

test('maintain fmt says how many nodes it migrated and points to build then check; with nothing to migrate the output is the old one', async () => {
  const { makeWorld } = await import('./helpers/world.ts');
  const w = await makeWorld({ tickets: [{ key: 'sp:p/0' }] });
  const t = path.join(w.dir, 'nodes');
  const files: string[] = [];
  const walk = (d: string): void => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (p.includes(`${path.sep}ticket${path.sep}`)) files.push(p); } };
  walk(t);
  fs.writeFileSync(files[0] as string, `${fs.readFileSync(files[0] as string, 'utf8')}audited_at "abc"\n`);
  const r = await w.run(['maintain', 'fmt', '--json']);
  assert.equal(r.code, 0, r.err.join('\n'));
  const d = JSON.parse(r.out.join('\n')) as { data: { migrated: number }; next: string[] };
  assert.equal(d.data.migrated, 1);
  assert.deepEqual(d.next, ['plangraph maintain build', 'plangraph check']);
  assert.match((await w.run(['maintain', 'fmt'])).out.join('\n'), /^fmt: nothing to rewrite$/m);
});

test('check names old stamps in one line, and -v names each node; fmt then clears both', async () => {
  const { makeWorld } = await import('./helpers/world.ts');
  const w = await makeWorld({ tickets: [{ key: 'sp:p/0' }, { key: 'sp:p/1' }] });
  const files: string[] = [];
  const walk = (d: string): void => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (p.includes(`${path.sep}ticket${path.sep}`)) files.push(p); } };
  walk(path.join(w.dir, 'nodes'));
  for (const f of files) fs.writeFileSync(f, `${fs.readFileSync(f, 'utf8')}audited_at "abc"\n`);
  const quiet = (await w.run(['check'])).out.join('\n');
  assert.equal(quiet.split('\n').filter((l) => l.startsWith('error: BAD_SCHEMA')).length, 1, quiet);
  assert.match(quiet, /error: BAD_SCHEMA 2 node\(s\) written by an older plangraph keep audit stamps inside the node: run plangraph maintain fmt, which moves them/);
  const loud = (await w.run(['check', '-v'])).out.join('\n');
  assert.equal(loud.split('\n').filter((l) => l.startsWith('error: BAD_SCHEMA')).length, 2, loud);
  await w.run(['maintain', 'fmt']);
  assert.doesNotMatch((await w.run(['check'])).out.join('\n'), /BAD_SCHEMA/);
});

test('fmt raises the data format once no stamp is left, and a tool of the earlier format then refuses the data instead of misreading it', async () => {
  const { checkFormat, readFormat, FORMAT_VERSION } = await import('../lib/store.ts');
  fs.writeFileSync(path.join(root, 'format.json'), '{"format_version":2,"min_reader":2,"storage":"entity"}\n');
  put('ticket', 'T-1', OLD_TICKET);
  assert.equal(checkFormat(root).status, 'ok', 'format 2 data stays readable for this tool');
  const r = fmtStore(root, NOW);
  assert.deepEqual([r.migrated, r.formatRaised], [1, true]);
  assert.deepEqual([readFormat(root).format_version, readFormat(root).min_reader, FORMAT_VERSION], [3, 3, 3]);
  assert.throws(() => checkFormat(root, { version: 2 }), (e: Error & { code?: string }) => e.code === 'TOO_NEW' && /upgrade the plangraph tool/.test(e.message), 'a tool that knows format 2 only refuses');
  assert.throws(() => checkFormat(root, { version: 2 }, { mode: 'read' }), (e: Error & { code?: string }) => e.code === 'TOO_NEW', 'and refuses to read it too');
  assert.equal(fmtStore(root, NOW).formatRaised, false, 'a second run raises nothing');
});

test('fmt raises the format of data that holds no stamp, and creates no format.json where there is none', async () => {
  const { readFormat } = await import('../lib/store.ts');
  fs.writeFileSync(path.join(root, 'format.json'), '{"format_version":2,"min_reader":2,"storage":"entity"}\n');
  put('ticket', 'T-2', 'id "T-2"\nowner "ana"\n');
  assert.equal(fmtStore(root, NOW).formatRaised, true);
  assert.equal(readFormat(root).format_version, 3);
  fs.rmSync(path.join(root, 'format.json'));
  assert.equal(fmtStore(root, NOW).formatRaised, false, 'no format.json: nothing is created');
  assert.equal(fs.existsSync(path.join(root, 'format.json')), false);
  fs.writeFileSync(path.join(root, 'format.json'), '{ not json');
  assert.equal(fmtStore(root, NOW).formatRaised, false, 'a damaged format.json is left to check, never overwritten');
  assert.equal(fs.readFileSync(path.join(root, 'format.json'), 'utf8'), '{ not json');
});
