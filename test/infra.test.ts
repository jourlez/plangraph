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
