// record link person REF ID --name NAME: creates the plan person when it does not exist yet (the repositories that name no people), then maps the ref.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands as idMapCmds } from '../src/commands/identity-map.ts';
import { openStore } from '../lib/planstore.ts';
import { readIdentityMap } from '../lib/identity.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { PlangraphError } from '../src/errors.ts';

const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
function world(people = '') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-idcreate-'))); tmps.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'people.jsonl'), people);
  adoptPlanDir(dir);
  const out: string[] = [];
  const ctx = { root, dir, flags: {}, env: {}, io: { out: (s: string) => out.push(s), err: () => undefined, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  return { ctx, out, dir, root };
}
const link = (w: { ctx: never }, pos: string[], values: object = {}) => (idMapCmds['record link person'] as unknown as { run: (c: never, a: never) => unknown }).run(w.ctx, { values, positionals: pos } as never);
const people = (w: { ctx: never }) => openStore(w.ctx as never).readKind('person', { defaults: false }).map((p) => [p.id, p.name, p.active]);
const usage = (re: RegExp) => (e: unknown) => e instanceof PlangraphError && e.exitCode === 2 && re.test(e.message);

test('--name creates the person (active) and maps the ref', async () => {
  const w = world();
  assert.equal(await link(w, ['jira:eco:Gabriel Carranza', 'gabriel'], { name: 'Gabriel Carranza' }), 0);
  assert.deepEqual(people(w), [['gabriel', 'Gabriel Carranza', true]]);
  assert.equal(readIdentityMap(w.dir).byRef['jira:eco:Gabriel Carranza'], 'gabriel');
  assert.match(w.out.join('\n'), /added person gabriel/);
});

test('a second ref for the same person reuses it: --name may repeat the same name, no duplicate row', async () => {
  const w = world();
  await link(w, ['jira:eco:Gabriel Carranza', 'gabriel'], { name: 'Gabriel Carranza' });
  assert.equal(await link(w, ['git:0123456789abcdef', 'gabriel'], { name: 'Gabriel Carranza' }), 0);
  assert.equal(await link(w, ['git:fedcba9876543210', 'gabriel']), 0);
  assert.equal(people(w).length, 1);
  assert.equal(Object.keys(readIdentityMap(w.dir).byRef).length, 3);
});

test('an existing person is never renamed, and an unknown person without --name still says how to add one', async () => {
  const w = world('{"id":"ana","name":"Ana Lopez","active":true}\n');
  await assert.rejects(async () => link(w, ['jira:a', 'ana'], { name: 'Somebody Else' }), usage(/ana already exists as "Ana Lopez"/));
  await assert.rejects(async () => link(w, ['jira:a', 'nobody']), usage(/unknown person nobody.*--name/));
  assert.deepEqual(people(w), [['ana', 'Ana Lopez', true]]);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache/identities.json')), false);
});

test('a bad id or name is refused before anything is written', async () => {
  const w = world();
  for (const [id, name] of [['Bad Id', 'X Y'], ['', 'X Y'], ['a'.repeat(61), 'X Y'], ['ok', ''], ['ok', 'n'.repeat(81)], ['ok', 'a\nb']] as const) {
    await assert.rejects(async () => link(w, ['jira:a', id], { name }), (e: unknown) => e instanceof PlangraphError && e.exitCode === 2, `${id}|${name}`);
  }
  assert.deepEqual(people(w), []);
  assert.equal(fs.existsSync(path.join(w.dir, 'cache/identities.json')), false);
});
