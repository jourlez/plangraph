// Document classifier (lib/ingest/classify.ts): kinds from synthetic Spanish and English paths and headings, config overrides, census wiring.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { classify, readDocumentSets, globMatch, refineCensus, unusedSets, MINED_KINDS, EXTRA_RULES } from '../lib/ingest/classify.ts';
import { RULES, roleOf } from '../lib/ingest/census.ts';
import { commands } from '../src/commands/ingest.ts';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const kindIs = (p: string, kind: string | null, head?: string, sets: Array<{ path: string; kind: never }> = []) => assert.equal(classify(p, head, sets).kind, kind, `${p} ${head ?? ''}`);
const GEN_ES = ['Este archivo no se edita', 'a mano.'].join(' ');

test('each kind from synthetic Spanish and English fixtures', () => {
  kindIs('docs/specs/billing.md', 'requirements'); kindIs('docs/requirements/x.md', 'requirements'); kindIs('docs/requisitos-clientes.md', 'requirements'); kindIs('docs/notes.md', 'requirements', '# Requirements for the portal\n');
  kindIs('docs/decisiones-pendientes.md', 'openitems'); kindIs('docs/pending-decisions.md', 'openitems'); kindIs('docs/open-decisions-legal.md', 'openitems'); kindIs('docs/q.md', 'openitems', '# Decisiones pendientes del área legal\n');
  kindIs('docs/q2.md', 'openitems', '# Open questions\n');
  kindIs('docs/adr/0001-x.md', 'decisions'); kindIs('docs/decisions-made.md', 'decisions'); kindIs('docs/decisiones-tomadas.md', 'decisions'); kindIs('docs/d.md', 'decisions', '# Decisiones tomadas\n');
  kindIs('docs/errata.md', 'errata'); kindIs('docs/e.md', 'errata', '# Fe de erratas\n'); kindIs('docs/e2.md', 'errata', '# Errata\n');
  kindIs('AGENTS.md', 'rules'); kindIs('docs/reglas-negocio.md', 'rules'); kindIs('docs/r.md', 'rules', '# Reglas del proyecto\n'); kindIs('docs/r2.md', 'rules', '# Conventions\n');
  kindIs('docs/pdfs/tender.pdf', 'source'); kindIs('docs/old/tender.docx', 'source');
  kindIs('docs/esquema.md', 'generated', `# Esquema\n${GEN_ES}\n`);
});
test('files that are not these kinds have kind null; a plan keeps its role', () => {
  kindIs('lib/a.ts', null); kindIs('test/a.test.ts', null); kindIs('package.json', null); kindIs('docs/guide.md', null, '# Guide\n');
  const p = classify('docs/superpowers/plans/2026-01-01-x.md');
  assert.deepEqual([p.kind, p.role, p.mined], [null, 'plan', true]);
});
test('mined only for the kinds a reader in this build reads', () => {
  assert.deepEqual([...MINED_KINDS].sort(), ['decisions', 'errata', 'openitems', 'requirements', 'rules']);
  assert.equal(classify('docs/decisiones-pendientes.md').mined, true);
  assert.equal(classify('docs/specs/a.md').mined, true);
  for (const p of ['docs/errata.md', 'docs/adr/1.md', 'AGENTS.md']) assert.equal(classify(p).mined, true, p); // decisions, errata and rules have readers (ingest docs, errata, rules)
  assert.equal(classify('docs/a.pdf').mined, false);
  const g = classify('docs/specs/decisiones-pendientes.md', `${GEN_ES}\n`);
  assert.equal(g.kind, 'requirements'); // the census rule order stands: a spec path is read as a spec
  const g2 = classify('docs/decisiones.md', `# D\n${GEN_ES}\n`);
  assert.deepEqual([g2.kind, g2.mined, g2.rule], ['generated', false, 'generated-head']);
  const g3 = classify('docs/decisiones-tomadas.md', `# Decisiones tomadas\n${GEN_ES}\n`);
  assert.deepEqual([g3.kind, g3.mined, g3.rule], ['decisions', true, 'name-decisions-made'], 'a generated decisions-made list is the list');
  for (const n of ['docs/decisions-made-policy.md', 'docs/decisiones-tomadas-2025-notas.md']) assert.equal(classify(n, `# X\n${GEN_ES}\n`).kind, 'generated', n);
  assert.equal(classify('docs/decisions-made-2.md', `# X\n${GEN_ES}\n`).kind, 'decisions');
});
test('a pending-decisions register is not read as decisions made', () => {
  kindIs('docs/decisions-pending-owner.md', 'openitems'); kindIs('docs/pending-decisions.md', 'openitems');
  kindIs('docs/x.md', 'openitems', '# Decisiones pendientes\n');
});
test('the census rule list is reused: the classifier names the census rule', () => {
  const r = classify('docs/errata.md');
  assert.equal(r.rule, 'errata');
  assert.ok(RULES.some((x) => x.id === r.rule));
});

test('config override wins over every rule', () => {
  const { sets, bad } = readDocumentSets([{ path: 'docs/specs/**', kind: 'errata' }, { path: 'notes/*.md', kind: 'openitems' }]);
  assert.equal(bad, false);
  const c = classify('docs/specs/billing.md', undefined, sets);
  assert.deepEqual([c.kind, c.rule, c.mined], ['errata', 'config', true]);
  const n = classify('notes/q.md', '# Guide\n', sets);
  assert.deepEqual([n.kind, n.mined, n.role], ['openitems', true, 'register']);
  assert.equal(classify('notes/sub/q.md', undefined, sets).kind, null);
});
test('config validation: any bad entry makes the key bad, nothing is echoed', () => {
  for (const raw of ['x', 5, {}, [{}], [{ path: 'a', kind: 'nope' }], [{ path: '../a', kind: 'rules' }], [{ path: 'a/../b', kind: 'rules' }], [{ path: '/etc/a', kind: 'rules' }], [{ path: 'a\\b', kind: 'rules' }], [{ path: '', kind: 'rules' }], [{ path: 5, kind: 'rules' }], [null], [{ path: 'a', kind: 'rules' }, 3], new Array(201).fill({ path: 'a', kind: 'rules' })]) {
    assert.deepEqual(readDocumentSets(raw), { sets: [], bad: true }, JSON.stringify(raw)?.slice(0, 40));
  }
  assert.deepEqual(readDocumentSets(undefined), { sets: [], bad: false });
  assert.deepEqual(readDocumentSets([{ path: './docs/a.md', kind: 'rules' }]).sets, [{ path: 'docs/a.md', kind: 'rules' }]);
});
test('globs are anchored, case sensitive and never expanded by a shell', () => {
  const m = globMatch;
  assert.ok(m('docs/*.md', 'docs/a.md')); assert.ok(!m('docs/*.md', 'docs/x/a.md')); assert.ok(!m('docs/*.md', 'xdocs/a.md')); assert.ok(!m('docs/*.md', 'docs/a.md.bak'));
  assert.ok(m('docs/**/a.md', 'docs/a.md')); assert.ok(m('docs/**/a.md', 'docs/x/y/a.md')); assert.ok(m('**/a.md', 'a.md')); assert.ok(m('docs/**', 'docs/x/y.md'));
  assert.ok(m('a?.md', 'ab.md')); assert.ok(!m('a?.md', 'a.md')); assert.ok(!m('Docs/*.md', 'docs/a.md'));
  assert.ok(m('docs/{a,b}.md', 'docs/{a,b}.md')); assert.ok(!m('docs/{a,b}.md', 'docs/a.md')); assert.ok(m('docs/[a].md', 'docs/[a].md')); assert.ok(m('docs/$HOME.md', 'docs/$HOME.md'));
  assert.ok(!m('*a*a*a*a*a*a*a*a*b', 'a'.repeat(3000))); // no catastrophic backtracking
});

test('a 500-file tree classifies inside a time guard', () => {
  const t0 = Date.now();
  const sets = readDocumentSets([{ path: 'docs/legal/**', kind: 'rules' }]).sets;
  for (let i = 0; i < 500; i++) classify(`docs/${i % 7 === 0 ? 'adr' : 'misc'}/file-${i}.md`, `# Title ${i}\n`, sets);
  assert.ok(Date.now() - t0 < 1000);
});

test('refineCensus sets mined from the kind and leaves code and ignored paths alone', () => {
  const rows = [
    { path: 'docs/decisiones-pendientes.md', role: 'register', mined: false, why: 'x' },
    { path: 'docs/q.md', role: 'doc', mined: false, why: 'x' },
    { path: 'docs/errata.md', role: 'errata', mined: false, why: 'x' },
    { path: 'lib/a.ts', role: 'code', mined: false, why: 'x' },
    { path: 'docs/ign.md', role: 'vendored', mined: false, why: 'ignored by git' },
    { path: 'docs/link.md', role: 'other', mined: false, why: 'symlink, not read' },
    { path: 'docs/bad.md', role: 'unaccounted', mined: false, why: 'cannot be read: EACCES' },
    { path: 'docs/specs/a.md', role: 'spec', mined: true, why: 'x' },
  ];
  const heads: Record<string, string> = { 'docs/q.md': '# Decisiones pendientes\n' };
  const out = refineCensus(rows, readDocumentSets([{ path: 'docs/ign.md', kind: 'rules' }, { path: 'docs/link.md', kind: 'rules' }, { path: 'docs/bad.md', kind: 'rules' }]).sets, (p) => { if (p === 'docs/errata.md') throw new Error('x'); return heads[p] ?? null; });
  const by = Object.fromEntries(out.map((r) => [r.path, [r.role, r.mined]]));
  assert.deepEqual(by, { 'docs/decisiones-pendientes.md': ['register', true], 'docs/q.md': ['register', true], 'docs/errata.md': ['errata', true], 'lib/a.ts': ['code', false], 'docs/ign.md': ['vendored', false], 'docs/link.md': ['other', false], 'docs/bad.md': ['unaccounted', false], 'docs/specs/a.md': ['spec', true] });
});

// ---- ingest census uses the classifier ----
const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
async function census(config: object) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-classify-'))); bases.push(root);
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir); adoptPlanDir(dir);
  const put = (rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
  put('docs/decisiones-pendientes.md', '# Registro\n'); put('docs/errata.md', '# Errata\n'); put('docs/guide.md', '# Guide\n'); put('notes/q.md', '# Notes\n'); put('lib/a.ts', 'export {};\n');
  execFileSync('git', ['-C', root, 'init', '-q']); execFileSync('git', ['-C', root, 'add', '-A']);
  const out: string[] = [];
  const ctx = { root, cwd: root, dir, flags: {}, env: {}, config: () => config, now: () => new Date('2026-11-29T00:00:00Z'), io: { out: (s: string) => out.push(s), err: () => {}, raw: (s: string) => out.push(s), outBlock: (l: string[]) => out.push(...l) } } as never;
  assert.equal(await (commands.ingest as { run: (c: never, a: never) => unknown }).run(ctx, { values: {}, positionals: ['census'] } as never), 0);
  const rows = (JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'census.json'), 'utf8')) as { rows: Array<{ path: string; role: string; mined: boolean }> }).rows;
  return { out, by: Object.fromEntries(rows.map((r) => [r.path, `${r.role}:${r.mined}`])) };
}
test('ingest census: mined follows the classifier, the config override moves a file', async () => {
  const a = await census({});
  assert.equal(a.by['docs/decisiones-pendientes.md'], 'register:true');
  assert.equal(a.by['docs/errata.md'], 'errata:true');
  assert.equal(a.by['notes/q.md'], 'doc:false');
  assert.ok(!a.out.some((l) => l.startsWith('BAD_CONFIG')));
  const b = await census({ documents: [{ path: 'notes/*.md', kind: 'openitems' }] });
  assert.equal(b.by['notes/q.md'], 'register:true');
});
test('ingest census: a bad documents key is reported once, by name, and no override is used', async () => {
  const r = await census({ documents: [{ path: '../x', kind: 'secret-value-kind' }] });
  assert.deepEqual(r.out.filter((l) => l.startsWith('BAD_CONFIG')), ['BAD_CONFIG documents']);
  assert.ok(!r.out.join('\n').includes('secret-value-kind'));
  assert.equal(r.by['notes/q.md'], 'doc:false');
});

// ---- review fixes ----
const extra = (id: string, p: string, title = '') => (EXTRA_RULES.find((x) => x.id === id) as { test: (l: string, t: string, h: undefined) => boolean }).test(p.toLowerCase(), title, undefined);
test('Spanish spec folders at any depth, and the heading rule', () => {
  kindIs('docs/especificaciones/pagos.md', 'requirements'); kindIs('docs/especificacion/pagos.md', 'requirements'); kindIs('packages/api/docs/especificaciones/x.md', 'requirements');
  kindIs('docs/funcional.md', 'requirements', '# Especificación funcional del portal\n'); kindIs('docs/f2.md', 'requirements', '# Specifications\n');
  assert.ok(extra('name-requirements', 'docs/especificacion-pagos.md'));
});
test('a register inside a decisions or ADR folder is a register, mined', () => {
  for (const p of ['docs/decisiones/decisiones-pendientes.md', 'docs/adr/open-items.md', 'docs/decisions/pending-decisions.md']) { const c = classify(p); assert.deepEqual([c.kind, c.mined, c.rule], ['openitems', true, 'register'], p); }
  kindIs('docs/adr/0002-x.md', 'decisions');
});
test('a register of decisions MADE is not a register of open items', () => {
  for (const p of ['docs/registro-de-decisiones-tomadas.md', 'docs/decisions-made.md', 'docs/registro-decisions-made.md']) { const c = classify(p); assert.notEqual(c.kind, 'openitems', p); assert.equal(c.mined, c.kind !== null, p); }
  assert.equal(roleOf('docs/registro-de-decisiones-tomadas.md').role, 'doc'); // the census rule itself, not only the classifier
  assert.equal(roleOf('docs/registro-de-pendientes.md').role, 'register'); assert.equal(roleOf('docs/register.md').role, 'register');
});
test('a header marker never hides a requirements or register document; the marker counts only in the first lines', () => {
  const gen = `<!-- ${['generated', 'by'].join(' ')} tool -->\n# X\n`;
  const r = classify('docs/requisitos-clientes.md', gen); assert.deepEqual([r.kind, r.mined], ['requirements', true]);
  const o = classify('docs/open-items.md', gen); assert.deepEqual([o.kind, o.mined], ['openitems', true]);
  assert.equal(classify('docs/specs/x.md', gen).kind, 'requirements');
  assert.equal(classify('docs/esquema.md', gen).kind, 'generated');
  assert.equal(classify('docs/notes.md', `# Notes\n\nSome text.\nMore text.\n${['generated', 'by'].join(' ')} someone\n`).kind, null);
});
test('Spanish name pairs and headings for open items (EXTRA rules tested directly, not through the census rule)', () => {
  for (const p of ['docs/decisiones-pendientes.md', 'docs/puntos-pendientes.md', 'docs/preguntas-abiertas.md', 'docs/decisiones-abiertas.md', 'docs/open-questions.md', 'docs/pending-decisions.md', 'docs/open-decisions.md']) assert.ok(extra('name-openitems', p), p);
  assert.ok(!extra('name-openitems', 'docs/decisiones-tomadas.md')); assert.ok(!extra('name-openitems', 'docs/registro-de-decisiones-tomadas.md'));
  for (const t of ['# Decisiones abiertas', '# Preguntas abiertas', '# Puntos pendientes', '# Open decisions', '# Open questions', '# Decisiones pendientes']) kindIs('docs/zz.md', 'openitems', `${t}\n`);
  kindIs('docs/zz.md', 'decisions', '# Decisiones tomadas\n'); kindIs('docs/zz.md', 'decisions', '# Decisions\n');
});
test('a glob with ** inside a segment is rejected', () => {
  for (const g of ['docs/**.md', 'docs/a**/b.md', '**a', 'x/***']) assert.deepEqual(readDocumentSets([{ path: g, kind: 'rules' }]), { sets: [], bad: true }, g);
  assert.equal(readDocumentSets([{ path: 'docs/**/a.md', kind: 'rules' }]).bad, false);
});
test('an override matching no file is reported; matching stays case sensitive', () => {
  const { sets } = readDocumentSets([{ path: 'Docs/*.md', kind: 'rules' }, { path: 'notes/*.md', kind: 'rules' }]);
  assert.deepEqual(unusedSets(sets, ['docs/a.md', 'notes/b.md']).map((s) => s.path), ['Docs/*.md']);
});
test('an override applies to a file whose head cannot be read', () => {
  const sets = readDocumentSets([{ path: 'docs/locked.md', kind: 'errata' }]).sets;
  const out = refineCensus([{ path: 'docs/locked.md', role: 'doc', mined: false, why: 'x' }, { path: 'docs/other.md', role: 'doc', mined: false, why: 'x' }], sets, () => { throw new Error('EACCES'); });
  assert.deepEqual(out.map((r) => r.role), ['errata', 'doc']);
});
function cli(config: object) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-classify-cli-'))); bases.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const root = path.join(base, 'repo'), bin = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
  const env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [bin, ...a], { cwd: root, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: root, env });
  assert.equal(run('setup', 'init').status, 0);
  const cfg = path.join(root, '.plangraph', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...(JSON.parse(fs.readFileSync(cfg, 'utf8')) as object), ...config }));
  fs.mkdirSync(path.join(root, 'docs')); fs.writeFileSync(path.join(root, 'docs', 'a.md'), '# A\n');
  execFileSync('git', ['add', '-A'], { cwd: root, env });
  return run;
}
test('census: DOCUMENTS_UNUSED is fenced; under --json the whole stdout is one JSON envelope carrying it', () => {
  const run = cli({ documents: [{ path: 'nope/*.md', kind: 'rules' }, { path: 'docs/*.md', kind: 'rules' }] });
  const t = run('ingest', 'census');
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /^<untrusted src="census-documents"/m); assert.match(t.stdout, /^DOCUMENTS_UNUSED nope\/\*\.md rules$/m);
  const j = run('ingest', 'census', '--json'); assert.equal(j.status, 0, j.stderr);
  const env = JSON.parse(j.stdout) as { data: { documentsUnused: string[] } };
  assert.deepEqual(env.data.documentsUnused, ['DOCUMENTS_UNUSED nope/*.md rules']);
});
test('census --json with a bad documents key: the whole stdout parses and names the key', () => {
  const run = cli({ documents: 'x' });
  const j = run('ingest', 'census', '--json'); assert.equal(j.status, 0, j.stderr);
  const env = JSON.parse(j.stdout) as { data: { badConfig: string[] } };
  assert.deepEqual(env.data.badConfig, ['documents']);
  assert.ok(run('ingest', 'census').stdout.split('\n').includes('BAD_CONFIG documents'));
});

// 2.3.4: headings are read by a linear scan (lib/ingest/heading.ts) with the results of the regexes it replaced
test('atxHeading reads level, text and a closing # run like the old heading regexes', async () => {
  const { atxHeading } = await import('../lib/ingest/heading.ts');
  assert.deepEqual(atxHeading('## Title ##', 2, 6), { level: 2, text: 'Title' });
  assert.deepEqual(atxHeading('## Title ##  ', 1, 6, { closeWs: false }), { level: 2, text: 'Title ##' }, 'without closeWs a space after the run stays text');
  assert.deepEqual(atxHeading('   # Errata', 1, 3, { indent: 3 }), { level: 1, text: 'Errata' });
  assert.equal(atxHeading('    # Code', 1, 3, { indent: 3 }), null, 'four spaces of indent is not a heading');
  assert.equal(atxHeading('####### seven', 1, 6), null);
  assert.equal(atxHeading('#NoSpace', 1, 6), null);
  assert.deepEqual(atxHeading('##   ', 2, 6), { level: 2, text: '' });
  assert.equal(atxHeading('# Ti\rtle', 1, 6), null, 'a line break inside the text was never a heading');
  kindIs('docs/x.md', 'errata', `#${' '.repeat(3000)}\n# Errata`);
});
