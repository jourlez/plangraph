// ingest infra: resources described by repository files. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { infraOf, envOfPath, infraCandidate } from '../lib/infra.ts';

test('terraform resources and modules are read; names only', () => {
  const r = infraOf('infra/prod/main.tf', 'resource "aws_instance" "api" {\n  password = "hunter2"\n}\nmodule "net" {\n}\n');
  assert.deepEqual(r.map((x) => [x.type, x.name, x.env]), [['terraform:aws_instance', 'api', 'prod'], ['terraform:module', 'net', 'prod']]);
  assert.ok(!JSON.stringify(r).includes('hunter2'));
});

test('kubernetes manifests give kind, name, hosts and image; other yaml gives nothing', () => {
  const y = 'apiVersion: v1\nkind: Ingress\nmetadata:\n  name: web\nspec:\n  rules:\n    - host: app.example.test\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata:\n  labels:\n    name: not-me\n  name: api\nspec:\n  template:\n    spec:\n      containers:\n        - image: registry.example.test/api:1.2\n';
  const r = infraOf('k8s/staging/app.yaml', y);
  assert.deepEqual(r.map((x) => [x.type, x.name, x.env]), [['kubernetes:Ingress', 'web', 'nonprod'], ['kubernetes:Deployment', 'api', 'nonprod']]);
  assert.deepEqual(r[0]?.hostnames, ['app.example.test']);
  assert.equal(r[1]?.image, 'registry.example.test/api:1.2');
  assert.deepEqual(infraOf('config/app.yaml', 'kind: thing\nname: x\n'), []);
});

test('compose services and CI environments', () => {
  assert.deepEqual(infraOf('docker-compose.yml', 'services:\n  db:\n    image: postgres:17\n  web:\n    build: .\nvolumes:\n  x:\n').map((x) => [x.name, x.image]), [['db', 'postgres:17'], ['web', undefined]]);
  assert.deepEqual(infraOf('.github/workflows/deploy.yml', 'jobs:\n  d:\n    environment: production\n').map((x) => [x.type, x.name, x.env]), [['ci:environment', 'production', 'prod']]);
});

test('paths: env is never guessed, vendored files are not candidates', () => {
  assert.equal(envOfPath('a/b.yaml'), 'unknown');
  assert.equal(infraCandidate('node_modules/x/a.yaml'), false);
  assert.equal(infraCandidate('deploy/a.yaml'), true);
});

// ---- tickets and resources: only a commit that names the key and changes the file links them ----
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeHistoryRows, readHistory } from '../lib/history/shards.ts';

test('ingest infra links a ticket to a resource through the commit that names it', () => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-infra-')));
  const env = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(d, '.data') };
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...a], { cwd: d, env });
  const run = (...a: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../bin/plangraph'), ...a], { cwd: d, env, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(d, 'main.tf'), 'resource "aws_instance" "api" {\n}\n'); git('add', '-A'); git('commit', '-qm', 'PRJ-7 add the api host');
  fs.writeFileSync(path.join(d, 'other.tf'), 'resource "aws_instance" "web" {\n}\n'); git('add', '-A'); git('commit', '-qm', 'add a host');
  assert.equal(run('setup', 'init').status, 0);
  writeHistoryRows(path.join(d, '.plangraph'), 'work_item', [{ v: 1, kind: 'work_item', id: 'jira:PRJ-7', src: { system: 'jira' }, tracker: 'jira', key: 'PRJ-7', project: 'PRJ', type: 'Task', summary: 'host', status: 'Done', status_category: 'done', created: '2026-11-01T00:00:00.000Z', updated: '2026-11-02T00:00:00.000Z', labels: [], components: [], sprints: [], links: [], fix_versions: [], subtasks: [], affects_versions: [], custom: {}, counts: { comments: 0, changes: 0, attachments: 0, worklogs: 0, remote_links: 0 } } as never], { seen: '2026-12-01T00:00:00.000Z' });
  const r = run('ingest', 'infra');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 of them from tickets/);
  const links = readHistory(path.join(d, '.plangraph'), 'edge').filter((e) => e.type === 'touches' && String(e.from).startsWith('jira:'));
  assert.deepEqual(links.map((e) => [e.from, String(e.to).endsWith('/api')]), [['jira:PRJ-7', true]]);
  fs.rmSync(d, { recursive: true, force: true });
});
