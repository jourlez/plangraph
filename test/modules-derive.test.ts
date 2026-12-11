// lib/modules/derive.ts and store.ts: product modules from manifests, CODEOWNERS, directories and co-change. Pure: literal inputs, no I/O except one temp dir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveModules } from '../lib/modules/derive.ts';
import { mergeModules, readModules, writeModules } from '../lib/modules/store.ts';
import { subUnits } from '../lib/graph/repo.ts';
import type { DeriveInput } from '../lib/modules/derive.ts';

const base = (o: Partial<DeriveInput>): DeriveInput => ({ repo: 'repo:x', paths: [], manifests: new Map(), people: new Set(), ...o });
const PNPM = 'packages:\n  - apps/*\n  - packages/*\n';

test('pnpm workspace: one high-confidence manifest module per package directory', () => {
  const m = deriveModules(base({
    manifests: new Map([['pnpm-workspace.yaml', PNPM]]),
    paths: ['pnpm-workspace.yaml', 'apps/web/package.json', 'apps/web/src/a.ts', 'apps/worker/package.json', 'packages/core/package.json', 'packages/core/index.ts'],
  }));
  assert.deepEqual(m.map((x) => x.id), ['mod:apps-web', 'mod:apps-worker', 'mod:packages-core']);
  for (const x of m) { assert.equal(x.source, 'manifest'); assert.equal(x.conf, 'high'); }
  assert.deepEqual(m.map((x) => x.paths), [['apps/web/**'], ['apps/worker/**'], ['packages/core/**']]);
});

test('a recursive glob finds nested packages; a one-level glob does not', () => {
  const paths = ['packages/ui/button/package.json', 'packages/ui/card/package.json'];
  assert.equal(subUnits(['packages/**'], paths).length, 2);
  assert.equal(subUnits(['packages/*'], ['packages/ui/button/package.json']).length, 0);
  const m = deriveModules(base({ manifests: new Map([['pnpm-workspace.yaml', 'packages:\n  - packages/**\n']]), paths }));
  assert.deepEqual(m.map((x) => x.id), ['mod:packages-ui-button', 'mod:packages-ui-card']);
});

test('package.json workspaces in the object form is read as the list', () => {
  const m = deriveModules(base({ manifests: new Map([['package.json', JSON.stringify({ workspaces: { packages: ['apps/*'] } })]]), paths: ['apps/web/package.json', 'apps/web/a.ts'] }));
  assert.deepEqual(m.map((x) => [x.id, x.source]), [['mod:apps-web', 'manifest']]);
});

test('CODEOWNERS directory without a manifest: medium, owners that exist as people only', () => {
  const m = deriveModules(base({ codeowners: '/apps/web/ @ana @ghost\n', people: new Set(['ana']), paths: ['apps/web/a.ts'] }));
  assert.equal(m.length, 1);
  assert.deepEqual([m[0]?.id, m[0]?.source, m[0]?.conf, m[0]?.owners], ['mod:apps-web', 'codeowners', 'medium', ['ana']]);
});

test('directory rule: five files make a module, one file does not', () => {
  const five = ['a', 'b', 'c', 'd', 'e'].map((n) => `apps/admin/${n}.ts`);
  const m = deriveModules(base({ paths: [...five, 'scripts/x.sh'] }));
  assert.deepEqual(m.map((x) => [x.id, x.source]), [['mod:apps-admin', 'directory']]);
  const other = deriveModules(base({ paths: [...['a', 'b', 'c', 'd', 'e'].map((n) => `tools/gen/${n}.ts`)] }));
  assert.deepEqual(other.map((x) => [x.id, x.source, x.conf]), [['mod:tools-gen', 'directory', 'low']]);
  assert.deepEqual(deriveModules(base({ paths: ['tools/gen/a.ts', 'tools/gen/b.ts'] })), []);
});

test('docs, scripts, research notes and marketing directories are no default module', () => {
  const five = (d: string): string[] => ['a', 'b', 'c', 'd', 'e'].map((n) => `${d}/${n}.ts`);
  const paths = [...five('docs/site'), ...five('scripts/ci'), ...five('marketing/web'), ...five('research_notes/x'), ...five('apps/docs-site'), ...five('apps/scripts-x'), ...five('apps/marketing-site'), ...five('apps/research-notes-q'), ...five('tools/gen')];
  assert.deepEqual(deriveModules(base({ paths })).map((x) => x.id), ['mod:tools-gen']);
  assert.deepEqual(deriveModules(base({ paths: ['apps/docsly/a.ts'] })).map((x) => x.id), ['mod:apps-docsly']); // a prefix inside a word is not the name
});

test('a manifest in a docs, scripts, marketing or research directory is no module either (marketing/package.json, a video workspace)', () => {
  const paths = ['marketing/package.json', 'marketing/shared/a.ts', 'docs/site/package.json', 'docs/site/a.ts', 'apps/web/package.json', 'apps/web/a.ts'];
  assert.deepEqual(deriveModules(base({ paths })).map((x) => x.id), ['mod:apps-web']);
  assert.deepEqual(deriveModules(base({ codeowners: '/marketing/ @ana\n', people: new Set(['ana']), paths: ['marketing/a.ts'] })).map((x) => [x.id, x.source]), [['mod:marketing', 'codeowners']]); // an owner's own CODEOWNERS rule still names one
});

test('directory rule counts code files: deployment files (Dockerfile, shell, SQL, YAML, markdown) make no module (deploy/onprem, deploy/railway)', () => {
  const files = (d: string, names: string[]): string[] => names.map((n) => `${d}/${n}`);
  const deploy = [...files('deploy/onprem', ['app.Dockerfile', 'compose.yaml', 'migrate.sh', 'crear-base.sql', 'README.md', 'nginx.conf']), ...files('deploy/railway', ['web.Dockerfile', 'a.sh', 'b.sh', 'c.sh', 'd.sh'])];
  assert.deepEqual(deriveModules(base({ paths: deploy })), []);
  assert.deepEqual(deriveModules(base({ paths: [...deploy, ...files('tools/gen', ['a.ts', 'b.py', 'c.go', 'd.rs', 'e.js'])] })).map((x) => x.id), ['mod:tools-gen']);
  assert.deepEqual(deriveModules(base({ paths: ['apps/ops/README.md'] })).map((x) => x.id), ['mod:apps-ops']); // apps/ and packages/ keep the one-file rule
});

test('manifest and directory naming the same path give one row, the manifest wins', () => {
  const m = deriveModules(base({ manifests: new Map([['pnpm-workspace.yaml', PNPM]]), codeowners: '/apps/web/ @ana\n', paths: ['apps/web/package.json', 'apps/web/a.ts'] }));
  assert.deepEqual(m.map((x) => [x.id, x.source]), [['mod:apps-web', 'manifest']]);
});

test('co-change: a cluster of three files that change together; a huge commit never counts', () => {
  const small = { files: ['a/x.ts', 'a/y.ts', 'b/z.ts'] }, big = { files: Array.from({ length: 90 }, (_, i) => `big/f${i}.ts`) };
  const commits = [...Array(5).fill(small), ...Array(9).fill(big)];
  const paths = [...small.files, ...big.files];
  const m = deriveModules(base({ paths, commits, maxCommitFiles: 40 }));
  const co = m.filter((x) => x.source === 'cochange');
  assert.equal(co.length, 1);
  assert.equal(co[0]?.conf, 'low');
  assert.deepEqual(co[0]?.paths, ['a/x.ts', 'a/y.ts', 'b/z.ts']);
  assert.equal(deriveModules(base({ paths })).some((x) => x.source === 'cochange'), false);
});

test('mergeModules: an owner row survives, a vanished derived row turns stale, derivation is deterministic', () => {
  const input = base({ manifests: new Map([['pnpm-workspace.yaml', PNPM]]), paths: ['apps/web/package.json', 'apps/api/package.json'] });
  const first = mergeModules([], deriveModules(input));
  const edited = first.map((r) => (r.id === 'mod:apps-web' ? { ...r, name: 'Web app' } : r));
  const gone = deriveModules(base({ manifests: new Map([['pnpm-workspace.yaml', PNPM]]), paths: ['apps/web/package.json'] }));
  const next = mergeModules(edited, gone);
  const web = next.find((r) => r.id === 'mod:apps-web'), api = next.find((r) => r.id === 'mod:apps-api');
  assert.equal(web?.name, 'Web app');
  assert.equal(web?.source, 'owner');
  assert.equal(api?.stale, true);
  const explicit = mergeModules([{ id: 'mod:apps-web', name: 'Web app', paths: ['apps/web/**'], source: 'owner', conf: 'high', owners: [] }], deriveModules(input));
  assert.equal(explicit.find((r) => r.id === 'mod:apps-web')?.name, 'Web app');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mods-'));
  try {
    writeModules(dir, mergeModules([], deriveModules(input)));
    const a = fs.readFileSync(path.join(dir, 'modules.jsonl'), 'utf8');
    writeModules(dir, mergeModules(readModules(dir), deriveModules(input)));
    assert.equal(fs.readFileSync(path.join(dir, 'modules.jsonl'), 'utf8'), a);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readModules refuses a bad row with its line number', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mods-'));
  try {
    fs.writeFileSync(path.join(dir, 'modules.jsonl'), '{"id":"mod:a","name":"a","paths":["a/**"],"source":"owner","conf":"high","owners":[]}\n{"id":7}\n');
    assert.throws(() => readModules(dir), /modules\.jsonl:2/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hostile directory names give slug ids only; 300 manifest directories give at most 200 rows', () => {
  const m = deriveModules(base({ paths: ['apps/evil\n## x/package.json', 'apps/a b/package.json', 'apps/a b/x.ts'] }));
  for (const x of m) { assert.match(x.id, /^mod:[a-z0-9-]+$/); for (const p of x.paths) assert.doesNotMatch(p, /[\u0000-\u001f]/); }
  const many = deriveModules(base({ paths: Array.from({ length: 300 }, (_, i) => `pkg/p${i}/package.json`) }));
  assert.ok(many.length <= 200 && many.length > 100);
});
