// Edge answers of the module commands: no module list, links older than the list, a bad row limit, tickets in no module, nothing open, a brief without code
// evidence, a document tied to a module by its path, and the usage errors of the sprint and ready views. Each test asserts the printed line or the exit code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeWorld } from './helpers/world.ts';

const layout = ['apps/web/package.json', 'apps/web/a.ts', 'packages/core/package.json', 'packages/core/b.ts'];
const text = (r: { out: string[]; err: string[] }): string => [...r.out, ...r.err].join('\n');

test('no module list, then a module list without links: every module command says what to run', async () => {
  const w = await makeWorld({ commits: [{ subject: 'layout', files: layout }], tickets: [{ key: 'sp:p/0', sp: 1, files: ['apps/web/a.ts'] }] });
  const none = await w.run(['status', '--modules']);
  assert.equal(none.code, 1);
  assert.match(text(none), /no modules: run plangraph ingest modules/);
  assert.equal((await w.run(['ingest', 'modules'])).code, 0);
  fs.rmSync(path.join(w.dir, 'cache', 'module-links.jsonl'));
  for (const argv of [['status', '--modules'], ['status', '--module', 'apps-web'], ['forecast', '--by', 'module']]) {
    const r = await w.run(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.match(text(r), /module links are missing or older than modules\.jsonl: run plangraph ingest modules/, argv.join(' '));
  }
});

test('status --modules: a bad row limit is a usage error; tickets in no module are the unmapped row', async () => {
  const w = await makeWorld({ commits: [{ subject: 'layout', files: layout }], tickets: [{ key: 'sp:p/0', sp: 2, files: ['apps/web/a.ts'] }, { key: 'sp:p/1', sp: 3 }] });
  await w.run(['ingest', 'modules']);
  for (const bad of ['0', '-3', 'x']) assert.equal((await w.run(['status', '--modules', '--limit', bad])).code, 2, `--limit ${bad}`);
  const r = await w.run(['status', '--modules']);
  assert.equal(r.code, 0, text(r));
  assert.match(r.out.join('\n'), /^unmapped +0% pts/m);
  assert.match(r.out.join('\n'), /^modules: 1, 50% mapped at any confidence \(1 of 2 tickets\), unsized 0%$/m);
  const f = await w.run(['forecast', '--by', 'module']);
  assert.match(f.out.join('\n'), /^not in any module: 3 open pts \(not part of the module ETAs above\)$/m);
});

test('forecast --by module with every ticket done says nothing is open', async () => {
  const done = { jira_status: 'Done' };
  const w = await makeWorld({ commits: [{ subject: 'layout', files: layout }], tickets: [{ key: 'sp:p/0', sp: 2, files: ['apps/web/a.ts'], ...done }] });
  await w.run(['ingest', 'modules']);
  const f = await w.run(['forecast', '--by', 'module']);
  assert.match(f.out.join('\n'), /^nothing is open in any module$/m);
});

test('status --module: a document is tied to the module by its path, the brief shows no code evidence without commits, and no module list says what to run', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:p/0', sp: 2, files: ['apps/web/a.ts'] }], modulesJsonl: [{ id: 'mod:web', name: 'web', source: 'owner', conf: 'high', paths: ['apps/web/**'], owners: [], tickets: ['sp:p/0'] }] });
  await w.run(['ingest', 'modules']);
  fs.writeFileSync(path.join(w.dir, 'cache', 'confluence.jsonl'), `${JSON.stringify({ sys: 'confluence:t', xid: '77', type: 'x-confluence.page', seen: '2026-12-02', fields: { title: 'Runbook', path: 'apps/web/docs/runbook' }, links: [], fp: '0123456789abcdef' })}\n${JSON.stringify({ sys: 'confluence:t', xid: '78', type: 'x-confluence.page', seen: '2026-12-02', fields: { title: 'Elsewhere', path: 'infra/x' }, links: [], fp: '0123456789abcdef' })}\n`);
  await w.run(['maintain', 'build']);
  const r = await w.run(['status', '--module', 'web']);
  assert.equal(r.code, 0, text(r));
  const out = r.out.join('\n');
  assert.match(out, /documents: confluence 77 "Runbook" fetched 2026-12-02$/m);
  assert.doesNotMatch(out, /Elsewhere/);
  assert.match(out, /^owners: none known|^owners: .*\(100% of tickets\)/m);
  const empty = await makeWorld({ tickets: [{ key: 'sp:p/0' }] });
  const unknown = await empty.run(['status', '--module', 'web']);
  assert.equal(unknown.code, 1);
  assert.match(text(unknown), /no modules: run plangraph ingest modules/);
});

test('ingest modules: a repository id with a space or a slash is refused before anything is read', async () => {
  const w = await makeWorld({ commits: [{ subject: 'layout', files: layout }], tickets: [{ key: 'sp:p/0' }] });
  for (const bad of ['a b', 'a/b', 'x'.repeat(70)]) {
    const r = await w.run(['ingest', 'modules', '--repo', bad]);
    assert.equal(r.code, 2, bad);
    assert.match(text(r), /--repo: an id of letters, digits/);
  }
});

test('sprint and ready views refuse a bad number or limit', async () => {
  const w = await makeWorld({ tickets: [{ key: 'sp:p/0', sp: 1 }] });
  const s = await w.run(['status', '--sprint', 'abc']);
  assert.equal(s.code, 2);
  assert.match(text(s), /--sprint: expected an integer/);
  const l = await w.run(['status', '--ready', '--limit', '0']);
  assert.equal(l.code, 2);
  assert.match(text(l), /--limit must be a whole number from 1 to 200/);
  const d = await w.run(['graph', 'sp:p/0', '--depth', '99']);
  assert.equal(d.code, 2);
  assert.match(text(d), /--depth must be a whole number from 1 to 20/);
});
