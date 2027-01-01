// The settings source and the two kinds of answer built on it, through main(): a workspace of two clones and an extra document outside them.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, idOf, space } from './ingest-source-kit.ts';
import type { Json, Space } from './ingest-source-kit.ts';
import { commit } from './sources-git-kit.ts';
import './helpers/account-home.ts';
import { writeHistoryRows } from '../lib/history/index.ts';

const M = 'Zq9PLANTEDmarker';
let s: Space;
const repoDir = (i: number): string => path.join(s.ws, `repo-${i}`);
const who = { name: 'Ana Torres', email: 'ana.torres@acme.example' };
const addTo = (i: number, files: Record<string, string>): void => { commit(repoDir(i), 'more', files, who); };
const setSources = (sources: Json): void => { const f = path.join(s.dir, 'config.json'); fs.writeFileSync(f, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), sources }, null, 2)}\n`); };

before(async () => {
  s = await space(2);
  addTo(0, {
    'CLAUDE.md': '# repo-0\n\n## Gotchas\n\n- The export job must not run twice.\n- Change `a.txt` only with the lock held.\n',
    'appsettings.json': `{"Smtp": {"Host": "${M}"}, "Unused": "${M}"}`,
  });
  addTo(1, { 'src/App.cs': `var h = Configuration["Smtp:Host"] ?? "${M}";\n`, '.env.example': `Smtp__Host=${M}\n`, '.env': `NEVER=${M}\n` });
  fs.writeFileSync(path.join(s.ws, 'map.md'), '# Map\n\n## Landmines\n\n- `repo-0` and repo-1-service share a queue.\n- Nothing about anybody else.\n');
  fs.mkdirSync(path.join(s.ws, 'docs', 'superpowers', 'plans'), { recursive: true });
  fs.writeFileSync(path.join(s.ws, 'docs', 'superpowers', 'plans', 'p.md'), '# Plan\n\n### Task 1: first\n\n**Files:**\n- Modify: `a.txt`\n\n- [ ] Step 1: build a\n');
  setSources({ git: {}, docs: { files: [{ path: 'map.md', as: 'ecosystem-map.md' }] }, settings: {} });
  const r = await s.run(['ingest', 'source', 'all']);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
});
after(cleanup);

test('a document outside a clone is stored under its alias, with no path of the machine', () => {
  const doc = s.live('doc').find((d) => d.repo === 'local/files') as Json;
  assert.equal(doc.id, 'local/files:ecosystem-map.md');
  assert.equal(JSON.stringify(doc).includes(s.ws), false);
});

test('a document is linked to the repositories it names', () => {
  const m = s.live('edge').filter((e) => e.type === 'mentions');
  assert.deepEqual(m.map((e) => [e.from, e.to, e.confidence]), [['local/files:ecosystem-map.md', idOf(0), 'inferred']]);
});

test('setting names are stored with declares and reads, and no value reaches any file of the graph', () => {
  assert.deepEqual(s.live('setting').map((r) => r.name).sort(), ['Smtp:Host', 'Unused']);
  assert.deepEqual(s.live('edge').filter((e) => e.type === 'declares' || e.type === 'reads').map((e) => e.id).sort(),
    [`declares|${idOf(0)}|setting:Smtp:Host`, `declares|${idOf(0)}|setting:Unused`, `declares|${idOf(1)}|setting:Smtp:Host`, `reads|${idOf(1)}|setting:Smtp:Host`]);
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  assert.deepEqual(walk(s.dir).filter((f) => fs.readFileSync(f).includes(M)), []);
});

test('trace, impact and find answer a setting by its name and say which homes are not covered', async () => {
  for (const argv of [['trace', 'Smtp:Host'], ['impact', 'Smtp:Host'], ['find', 'Smtp:Host']]) {
    const r = await s.run(argv), text = [...r.out, ...r.err].join('\n');
    assert.equal(r.code, 0, text);
    assert.match(text, /not covered: .*App Configuration.*database/, argv.join(' '));
    assert.equal(text.includes(M), false);
  }
  const t = await s.run(['trace', 'Smtp:Host', '--json']);
  assert.match(String(t.data.not_covered), /Key Vault/);
  assert.match((await s.run(['trace', 'Unused'])).out.join('\n'), /no read found/);
});

test('the trace of a repository leaves its settings out unless a type asks for them', async () => {
  assert.equal((await s.run(['trace', idOf(0)])).out.some((l) => l.includes('declares')), false);
  assert.equal((await s.run(['trace', idOf(0), '--type', 'declares'])).out.some((l) => l.includes('setting:Unused')), true);
});

test('ticket, flow brief and impact show the watch-outs of the repositories the task touches, fenced, at most five', async () => {
  assert.equal((await s.run(['ingest', 'plan', 'docs/superpowers/plans/p.md'])).code, 0);
  const scan = await s.run(['ingest', 'repos', repoDir(0)]);
  assert.equal(scan.code, 0, [...scan.out, ...scan.err].join('\n'));
  const link = await s.run(['record', 'link', 'repo', 'sp:p/1', 'repo-0']);
  assert.equal(link.code, 0, [...link.out, ...link.err].join('\n'));
  for (const argv of [['ticket', 'sp:p/1'], ['flow', 'brief', 'sp:p/1'], ['impact', 'sp:p/1', '--plan'], ['impact', idOf(0)]]) {
    const r = await s.run(argv), text = r.out.join('\n');
    assert.equal(r.code, 0, [text, ...r.err].join('\n'));
    assert.match(text, /watch-outs \(3 of 3\)/, `${argv.join(' ')}\n${text}`);
    assert.match(text, /<untrusted [^>]*>[\s\S]*The export job must not run twice[\s\S]*<\/untrusted>/, argv.join(' '));
    assert.match(text, /share a queue/);
    assert.equal(text.includes('anybody else'), false);
    assert.equal(text.includes(s.ws), false);
  }
  for (const argv of [['ticket', 'sp:p/1'], ['flow', 'brief', 'sp:p/1']]) { // near the top: a long answer is cut at its end
    const text = (await s.run(argv)).out.join('\n');
    assert.ok(text.indexOf('watch-outs (') < text.indexOf(argv[0] === 'ticket' ? '== ready' : 'files:'), text);
  }
  addTo(0, { 'AGENTS.md': '# a\n\n## Never do this\n\n- a rule under a heading that only forbids\n', 'README.md': `# r\n\n## Caveats\n\n${[1, 2, 3, 4, 5].map((n) => `- readme caveat number ${n}`).join('\n')}\n` });
  assert.equal((await s.run(['ingest', 'source', 'docs'])).code, 0);
  const many = (await s.run(['ticket', 'sp:p/1'])).out;
  assert.ok(many.some((l) => l.includes('watch-outs (5 of 9)')), many.join('\n'));
  assert.equal(many.filter((l) => l.startsWith('- ')).length, 5);
  assert.equal(many.some((l) => l.includes('only forbids')), false, 'gotchas and caveats come before plain prohibitions');
  const j = await s.run(['ticket', 'sp:p/1', '--json']);
  assert.equal((j.data.watchouts as Json).total, 9);
});

test('a long answer is cut at the output limit, never the watch-outs or the homes that were not looked at', async () => {
  const dependents = Array.from({ length: 60 }, (_, n) => ({ v: 1, kind: 'edge', id: `uses|local/dependent-${n}|${idOf(0)}`, src: { system: 'plangraph' }, type: 'uses', from: `local/dependent-${n}`, to: idOf(0), evidence: [{ kind: 'test', ref: String(n), weight: 1 }], confidence: 'declared', confidence_history: [] }));
  writeHistoryRows(s.dir, 'edge', dependents, { seen: '2026-11-04T00:00:00.000Z' });
  assert.equal((await s.run(['maintain', 'build'])).code, 0);
  const impact = (await s.run(['impact', idOf(0)])).out.join('\n');
  assert.match(impact, /^\.\.\. \d+ more$/m, impact);
  assert.match(impact, /watch-outs \(\d of \d+\):[\s\S]*<\/untrusted>/, impact);
  const trace = (await s.run(['trace', idOf(0), '--type', 'declares', '--type', 'uses'])).out.join('\n');
  assert.match(trace, /^\.\.\. \d+ more$/m, trace);
  assert.match(trace, /not covered/, trace);
});

test('a setting that left a repository is marked gone for that repository', async () => {
  addTo(0, { 'appsettings.json': '{"Smtp": {"Host": "x"}}' });
  assert.equal((await s.run(['ingest', 'source', 'settings'])).code, 0);
  assert.equal(s.live('edge').some((e) => e.id === `declares|${idOf(0)}|setting:Unused`), false);
});
