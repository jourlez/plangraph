// identity propose on a repository whose plan names no people: Jira assignees and git authors are paired by name into proposed new people,
// each printed with the refs to link. Git authors that match a plan person are proposed for that person.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commands as idCmds } from '../src/commands/identity.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';
import { writeGitPeople } from '../lib/history/people.ts';
import { KEY } from './helpers/git-key.ts';
import { writeIdentityMap, emptyIdentityMap } from '../lib/identity.ts';

const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
const H1 = 'git:1111111111111111', H2 = 'git:2222222222222222', H3 = 'git:3333333333333333';
function world(rows: object[], gitNames: Record<string, string>, people = '', activity?: Record<string, Record<string, number>>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-idderive-'))); tmps.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'people.jsonl'), people);
  adoptPlanDir(dir);
  if (Object.keys(gitNames).length || activity) writeGitPeople(root, dir, KEY, new Map(Object.entries(gitNames)), activity);
  const out: string[] = [];
  const ctx = { root, dir, flags: {}, env: {}, io: { out: (s: string) => out.push(s), err: () => undefined, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) }, db: () => ({ older: false, all: () => rows }) } as never;
  return { ctx, out, dir, root };
}
const propose = (w: { ctx: never }) => (idCmds.identity as unknown as { run: (c: never, a: never) => unknown }).run(w.ctx, { values: {}, positionals: ['propose'] } as never);
const jira = (n: string) => ({ sys: 'jira:eco', fields: { assignee: n } });

test('no plan people: a Jira assignee and a git author with the same name become one proposed person with both refs', async () => {
  const w = world([jira('Gabriel Carranza'), jira('Nalyd Costa')], { [H1]: 'gabriel carranza', [H2]: 'dylanpersonguy' });
  assert.equal(await propose(w), 0);
  assert.equal(w.out[0], '0 proposed, 0 ambiguous, 1 unmatched, 2 new people'); // Nalyd and dylanpersonguy are separate; only dylanpersonguy has a git ref
  const text = w.out.join('\n');
  assert.match(text, /gabriel Gabriel Carranza name git:1111111111111111 jira:eco:Gabriel Carranza/);
  assert.match(text, /dylanpersonguy dylanpersonguy name git:2222222222222222/);
  assert.match(text, /jira:eco:Nalyd Costa no match/);
  assert.match(w.out.at(-1) as string, /record link person REF ID --name NAME/);
});

test('a git author that matches a plan person is proposed for that person', async () => {
  const w = world([], { [H3]: 'Ana Lopez' }, '{"id":"ana","name":"Ana Lopez","active":true}\n');
  await propose(w);
  assert.equal(w.out[0], '1 proposed, 0 ambiguous');
  assert.match(w.out.join('\n'), /git:3333333333333333 ana exact name/);
});

test('refs already in the identity map are not proposed again', async () => {
  const w = world([jira('Gabriel Carranza')], { [H1]: 'Gabriel Carranza' }, '{"id":"gabriel","name":"Gabriel Carranza","active":true}\n');
  writeIdentityMap(w.dir, { version: 1, byRef: { [H1]: 'gabriel', 'jira:eco:Gabriel Carranza': 'gabriel' } });
  await propose(w);
  assert.equal(w.out[0], '0 proposed, 0 ambiguous');
});

test('with no git names file the output is what it was: an unmatched assignee is "no match"', async () => {
  const w = world([jira('Zed Nobody')], {});
  await propose(w);
  assert.equal(w.out[0], '0 proposed, 0 ambiguous, 1 unmatched');
  assert.ok(w.out.includes('jira:eco:Zed Nobody no match'));
  void emptyIdentityMap;
});

test('git shows handles: the tickets a handle names pair it with the assignee who holds them, with no name in common', async () => {
  const rows = [{ sys: 'jira:eco', xid: 'ECO-1', fields: { assignee: 'Fabrizio Mattei' } }, { sys: 'jira:eco', xid: 'ECO-2', fields: { assignee: 'Fabrizio Mattei' } }, { sys: 'jira:eco', xid: 'ECO-3', fields: { assignee: 'Nalyd Costa' } }];
  const w = world(rows, { [H1]: '33imattei33', [H2]: 'dylanpersonguy' }, '', { [H1]: { 'ECO-1': 4, 'ECO-2': 3, 'ECO-3': 1 }, [H2]: { 'ECO-3': 6 } });
  await propose(w);
  assert.equal(w.out[0], '0 proposed, 0 ambiguous, 2 new people');
  const text = w.out.join('\n');
  assert.match(text, /fabrizio Fabrizio Mattei activity git:1111111111111111 jira:eco:Fabrizio Mattei/);
  assert.match(text, /nalyd Nalyd Costa activity git:2222222222222222 jira:eco:Nalyd Costa/);
});
