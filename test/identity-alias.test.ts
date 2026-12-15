// One identity decision for a tracker assignee (lib/identity.ts resolve): a Jira alias is a local label for a site, so a mapping made under one alias
// (`jira:alpha:Ana A`) still holds after the alias is renamed or a second alias is added (`jira:beta`), and `record link person` accepts the people
// that `status --person` lists (the schedule names them) as well as the rows of people.jsonl.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drift } from '../lib/graph/drift.ts';
import type { DriftInput } from '../lib/graph/drift.ts';
import { resolve, identityQuestions } from '../lib/identity.ts';
import { commands as idMapCmds } from '../src/commands/identity-map.ts';
import { readIdentityMap } from '../lib/identity.ts';
import { openStore } from '../lib/planstore.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { PlangraphError } from '../src/errors.ts';

const SAME = { alpha: 'host:jira.example', beta: 'host:jira.example', old: 'host:jira.example' }; // the registry says these aliases are one site
const m = (byRef: Record<string, string>, sites: Record<string, string> = SAME) => ({ version: 1 as const, byRef, sites });
const ob = (xid: string, who: string, sys: string) => ({ sys, xid, type: 'ticket', fields: JSON.stringify({ assignee: who }), links: '[]', seen: '2026-11-25' });
const input = (byRef: Record<string, string>, who: string, sys: string): DriftInput => ({
  tickets: [{ key: 'T-1' }], schedule: [{ key: 'T-1', owner: 'ana', sprint: 1 }], edges: [], xrefs: [], obs: [ob('T-1', who, sys)], closed: new Set(['Done']), staleDays: 14, today: '2026-11-26', identities: m(byRef),
});
const codes = (byRef: Record<string, string>, who: string, sys: string) => drift(input(byRef, who, sys)).map((f) => f.code);

test('a mapping under another alias of the same provider holds: jira:alpha:NAME resolves for jira:beta', () => {
  assert.deepEqual(codes({ 'jira:alpha:Ana A': 'ana' }, 'Ana A', 'jira:beta'), []);
  assert.deepEqual(codes({ 'jira:alpha:Ana A': 'ben' }, 'Ana A', 'jira:beta'), ['DRIFT_ASSIGNEE']);
});
test('a plain jira:NAME mapping holds for every alias, ignoring case and edge spaces of the name', () => {
  assert.deepEqual(codes({ 'jira:Ana A': 'ana' }, 'Ana A', 'jira:beta'), []);
  assert.deepEqual(codes({ 'jira:ana a': 'ana' }, ' Ana A ', 'jira:beta'), []);
});
test('the exact ref wins over another alias, and two other aliases that disagree decide nothing (unmapped, never a guess)', () => {
  assert.equal(resolve(m({ 'jira:beta:Ana A': 'ana', 'jira:alpha:Ana A': 'ben' }), 'jira:beta:Ana A', 'Ana A'), 'ana');
  assert.equal(resolve(m({ 'jira:old:Ana A': 'ana', 'jira:alpha:Ana A': 'ben' }), 'jira:beta:Ana A', 'Ana A'), null);
  assert.deepEqual(codes({ 'jira:old:Ana A': 'ana', 'jira:alpha:Ana A': 'ben' }, 'Ana A', 'jira:beta'), ['UNMAPPED_ASSIGNEE']);
});
test('an alias is never read across providers, and a git ref is exact only', () => {
  assert.equal(resolve(m({ 'gh:alpha:Ana A': 'ana' }), 'jira:beta:Ana A', 'Ana A'), null);
  assert.equal(resolve(m({ 'git:ab12': 'ana' }), 'git:ab12', 'Ana A'), 'ana');
  assert.equal(resolve(m({ 'git:ab12': 'ana' }), 'git:cd34', 'Ana A'), null);
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }), 'jira:beta:Ben B', 'Ben B'), null);
});
test('with no display the lookup is the exact ref, as before', () => {
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }), 'jira:beta:Ana A'), null);
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }), 'jira:alpha:Ana A'), 'ana');
});
test('identityQuestions asks nothing for a ref that another alias already maps', () => {
  const people = [{ id: 'ana', name: 'Ana A' }];
  const q = identityQuestions([{ ref: 'jira:beta:Ana A', display: 'Ana A' }, { ref: 'jira:beta:Ben B', display: 'Ben B' }], people, m({ 'jira:alpha:Ana A': 'ana' }));
  assert.deepEqual(q.map((x) => x.id), ['identity:jira:beta:Ben B']);
});

const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
function world(people: string, schedule: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-idalias-'))); tmps.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'people.jsonl'), people);
  fs.writeFileSync(path.join(dir, 'schedule.jsonl'), schedule);
  adoptPlanDir(dir);
  const out: string[] = [];
  const ctx = { root, dir, flags: {}, env: {}, io: { out: (s: string) => out.push(s), err: () => undefined, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  return { ctx, out, dir };
}
const link = (w: { ctx: never }, pos: string[], values: object = {}) => (idMapCmds['record link person'] as unknown as { run: (c: never, a: never) => unknown }).run(w.ctx, { values, positionals: pos } as never);

test('record link person accepts a person the schedule names (status --person lists it) without adding a people row', async () => {
  const w = world('', '{"version":"current","key":"T-1","owner":"felix","sprint":1}\n');
  assert.equal(await link(w, ['jira:beta:Felix R', 'felix']), 0);
  assert.equal(readIdentityMap(w.dir).byRef['jira:beta:Felix R'], 'felix');
  assert.equal(openStore(w.ctx as never).readKind('person', { defaults: false }).length, 0);
});
test('an unknown person is told what was searched: people and the schedule owners', async () => {
  const w = world('{"id":"ana","name":"Ana","active":true}\n', '{"version":"current","key":"T-1","owner":"ana","sprint":1}\n');
  await assert.rejects(async () => link(w, ['jira:a', 'nobody']), (e: unknown) => e instanceof PlangraphError && e.exitCode === 2 && /unknown person nobody: not in people and not an owner in the schedule.*--name/.test(e.message));
});

test('two aliases of DIFFERENT sites that share a display name never share a mapping (the wrong owner is never written)', () => {
  const sites = { alpha: 'host:alpha.example', beta: 'host:beta.example' };
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }, sites), 'jira:beta:Ana A', 'Ana A'), null);
});
test('an alias the registry does not know, or a map with no site table, is never read for another alias (explicit mapping only)', () => {
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }, {}), 'jira:beta:Ana A', 'Ana A'), null);
  assert.equal(resolve({ version: 1, byRef: { 'jira:alpha:Ana A': 'ana' } }, 'jira:beta:Ana A', 'Ana A'), null);
  assert.equal(resolve(m({ 'jira:alpha:Ana A': 'ana' }, { beta: 'host:jira.example' }), 'jira:beta:Ana A', 'Ana A'), null);
});
test('a plain jira:NAME mapping (no alias, made by hand) still holds for every alias with or without a site table', () => {
  assert.equal(resolve({ version: 1, byRef: { 'jira:Ana A': 'ana' } }, 'jira:beta:Ana A', 'Ana A'), 'ana');
});

test('identityMapOf reads which aliases are one site from the registry: same host shares mappings, another host does not', async () => {
  const { identityMapOf } = await import('../src/commands/shared.ts');
  const w = world('', '');
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-idsites-')); tmps.push(cfg);
  const alias = (host: string) => ({ base_url: `https://${host}`, auth: { mode: 'site-token' } });
  fs.writeFileSync(path.join(cfg, 'jira-sites.json'), JSON.stringify({ sites: {}, aliases: { alpha: alias('a.example.net'), beta: alias('A.example.net'), other: alias('b.example.net') } }));
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'identities.json'), JSON.stringify({ version: 1, byRef: { 'jira:alpha:Ana A': 'ana' } }));
  const ctx = { ...(w.ctx as object), env: { PLANGRAPH_CONFIG_DIR: cfg } } as never;
  const map = identityMapOf(ctx);
  assert.equal(resolve(map, 'jira:beta:Ana A', 'Ana A'), 'ana');
  assert.equal(resolve(map, 'jira:other:Ana A', 'Ana A'), null);
  assert.equal(resolve(identityMapOf({ ...(w.ctx as object), env: { PLANGRAPH_CONFIG_DIR: path.join(cfg, 'missing') } } as never), 'jira:beta:Ana A', 'Ana A'), null);
});
