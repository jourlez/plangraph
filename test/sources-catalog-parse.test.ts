// The pure readers of the catalog source: Backstage descriptors, CODEOWNERS ownership, CycloneDX SBOMs, edge files, and the settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerKind, ownership } from '../lib/sources/catalog/codeowners.ts';
import { entityId, parseCatalogInfo, parseEntityRef } from '../lib/sources/catalog/descriptor.ts';
import { EDGE_FILE_TYPES, isRefId, MAX_EDGE_ROWS, parseEdgeLines } from '../lib/sources/catalog/edges.ts';
import { parseCycloneDx, purlPackage } from '../lib/sources/catalog/sbom.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';

const DESCRIPTOR = `apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: Orders-Service
  description: Takes orders
spec:
  type: service
  lifecycle: production
  owner: team-a
  system: shop
  subcomponentOf: component:default/platform
  providesApis: [orders-api]
  consumesApis:
    - payments-api
    - api:other/billing-api
  dependsOn:
    - resource:orders-db
    - component:default/queue
---
apiVersion: backstage.io/v1alpha1
kind: Group
metadata:
  name: ignored
---
apiVersion: backstage.io/v1alpha1
kind: API
metadata:
  name: orders-api
spec:
  type: openapi
  owner: user:default/ana
`;

test('descriptor: entities, defaults of the entity reference, ids in lower case, other kinds skipped', () => {
  const r = parseCatalogInfo(DESCRIPTOR);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.entities.map((e) => e.id), ['catalog:component:default/orders-service', 'catalog:api:default/orders-api']);
  const c = r.entities[0];
  assert.equal(c?.owner, 'group:default/team-a');
  assert.equal(entityId(c?.system as never), 'catalog:system:default/shop');
  assert.equal(entityId(c?.subcomponentOf as never), 'catalog:component:default/platform');
  assert.deepEqual(c?.providesApis.map(entityId), ['catalog:api:default/orders-api']);
  assert.deepEqual(c?.consumesApis.map(entityId), ['catalog:api:default/payments-api', 'catalog:api:other/billing-api']);
  assert.deepEqual(c?.dependsOn.map(entityId), ['catalog:resource:default/orders-db', 'catalog:component:default/queue']);
  assert.equal(r.entities[1]?.owner, 'user:default/ana');
});

test('descriptor: a document the YAML reader refuses is a problem naming the line, whatever its kind', () => {
  const r = parseCatalogInfo('apiVersion: backstage.io/v1alpha1\nkind: Group\nmetadata: {name: g}\n');
  assert.match(r.problems.join(), /^line 3: a flow mapping with content/);
});

test('descriptor: bad references, bad names, wrong apiVersion, anchors, duplicates, caps are problems, the rest still reads', () => {
  const r = parseCatalogInfo(`apiVersion: backstage.io/v1alpha1
kind: Component
metadata: {}
---
apiVersion: other.io/v1
kind: Component
metadata:
  name: a
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ok
spec:
  owner: "not a ref!"
  consumesApis: [x, "y z"]
  dependsOn: nope
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: ok
---
apiVersion: backstage.io/v1alpha1
kind: Component
metadata: &a
  name: z
`);
  assert.deepEqual(r.entities.map((e) => e.id), ['catalog:component:default/ok']);
  const all = r.problems.join(' | ');
  for (const m of [/valid entity name/, /not a backstage\.io\/v1 version/, /spec\.owner is not an entity reference/, /item of spec\.consumesApis/, /spec\.dependsOn is not a list/, /declared twice/, /anchors/]) assert.match(all, m);
});

test('descriptor: entity reference parsing', () => {
  assert.deepEqual(parseEntityRef('Component:Acme/Orders', 'api', 'default'), { kind: 'component', namespace: 'acme', name: 'orders' });
  assert.deepEqual(parseEntityRef('orders', 'api', 'ns'), { kind: 'api', namespace: 'ns', name: 'orders' });
  for (const bad of ['', 'a b', 'a:b:c', '../x', '-x', 'x/', 'k:/n', 'https://a.example/x']) assert.equal(parseEntityRef(bad, 'api', 'default'), null, bad);
});

test('descriptor: the document cap of the YAML reader bounds the entities, and hostile YAML never throws', () => {
  const many = Array.from({ length: 203 }, (_, i) => `apiVersion: backstage.io/v1alpha1\nkind: Component\nmetadata:\n  name: c${i}`).join('\n---\n');
  const r = parseCatalogInfo(many);
  assert.equal(r.entities.length, 200);
  assert.match(r.problems.join(), /more than 200 documents/);
  for (const hostile of ['\t\t', 'a: b: c', '- - - -', '{', 'kind: Component\nkind: API', '\u0000\u0001', 'a: &x\n  b: *x']) assert.doesNotThrow(() => parseCatalogInfo(hostile));
});

test('CODEOWNERS: the last matching rule wins, a rule with no owner unowns, sections are skipped, owners are counted per pattern', () => {
  const text = `# owners
* @acme/everyone
/src/ @acme/core @ana
*.md @acme/docs
/src/vendor/ 
[Section] @acme/nobody
/src/api/** ana@acme.example
`;
  const paths = ['README.md', 'src/a.ts', 'src/api/x.ts', 'src/vendor/v.ts', 'src/notes.md', 'lib/z.ts'];
  const o = ownership(text, paths);
  const by = Object.fromEntries(o.owners.map((s) => [s.owner, s.files]));
  assert.deepEqual(by, { '@acme/everyone': 1, '@acme/core': 1, '@ana': 1, '@acme/docs': 2, 'ana@acme.example': 1 });
  assert.equal(o.unowned, 1, 'src/vendor/v.ts has a rule with no owner');
  assert.equal(o.complete, true);
  assert.deepEqual(o.owners.find((s) => s.owner === '@acme/docs')?.patterns, [{ pattern: '*.md', files: 2 }]);
});

test('CODEOWNERS: the work budget stops a hostile list and says so', () => {
  const rules = Array.from({ length: 900 }, (_, i) => `/nomatch${i}/** @a/b`).join('\n');
  const paths = Array.from({ length: 5000 }, (_, i) => `dir/file${i}.txt`);
  const t0 = Date.now(), o = ownership(rules, paths, 50_000);
  assert.equal(o.complete, false);
  assert.ok(Date.now() - t0 < 5000);
});

test('CODEOWNERS: owner kinds', () => {
  assert.deepEqual(ownerKind('ana@acme.example'), { kind: 'email', email: 'ana@acme.example' });
  assert.deepEqual(ownerKind('@Ana'), { kind: 'login', login: 'Ana' });
  assert.deepEqual(ownerKind('@Acme/Team-A'), { kind: 'team', id: 'owner:@acme/team-a' });
  assert.equal(ownerKind('nobody'), null);
  assert.equal(ownerKind('@a/b/c'), null);
});

const BOM = JSON.stringify({
  bomFormat: 'CycloneDX', specVersion: '1.5', metadata: { component: { name: 'app', type: 'application' } },
  components: [
    { type: 'library', 'bom-ref': 'a', name: 'express', version: '4.18.2', purl: 'pkg:npm/express@4.18.2' },
    { type: 'library', 'bom-ref': 'b', name: 'core', version: '1.0.0', purl: 'pkg:npm/%40acme/core@1.0.0', components: [{ type: 'library', 'bom-ref': 'n', name: 'nested', purl: 'pkg:pypi/requests@2.31.0' }] },
    { type: 'library', 'bom-ref': 'c', name: 'Newtonsoft.Json', version: '13.0.3', purl: 'pkg:nuget/Newtonsoft.Json@13.0.3?arch=x' },
    { type: 'library', 'bom-ref': 'd', name: 'guava', version: '32', purl: 'pkg:maven/com.google.guava/guava@32' },
    { type: 'library', 'bom-ref': 'e', name: 'mux', purl: 'pkg:golang/github.com/gorilla/mux@v1.8.0' },
    { type: 'operating-system', name: 'debian' },
    { type: 'library', name: 'badpurl', purl: 'not-a-purl' },
  ],
  dependencies: [{ ref: 'a', dependsOn: ['b', 'c', 'zzz', 'a'] }, { ref: 'zzz', dependsOn: ['a'] }, { ref: 'b', dependsOn: [] }],
  services: [{ name: 's1' }, { name: 's2' }],
});

test('SBOM: components become ecosystem:name packages (the git source names), pairs stay inside the document, services are counted', () => {
  const r = parseCycloneDx(BOM);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.bom.packages.map((p) => `${p.id}@${p.version}`), ['go:github.com/gorilla/mux@v1.8.0', 'maven:com.google.guava:guava@32', 'npm:@acme/core@1.0.0', 'npm:express@4.18.2', 'nuget:Newtonsoft.Json@13.0.3', 'pip:requests@2.31.0']);
  assert.deepEqual(r.bom.pairs, [['npm:express', 'npm:@acme/core'], ['npm:express', 'nuget:Newtonsoft.Json']]);
  assert.equal(r.bom.withoutPurl, 2);
  assert.equal(r.bom.services, 2);
});

test('SBOM: purl parsing and refusals', () => {
  assert.equal(purlPackage('pkg:npm/%40scope/name@1.2.3?x=y#z')?.id, 'npm:@scope/name');
  assert.equal(purlPackage('pkg:deb/debian/curl@7?arch=amd64')?.id, 'deb:debian/curl');
  assert.equal(purlPackage('pkg:cargo/serde@1.0.1')?.version, '1.0.1');
  for (const bad of ['pkg:', 'pkg:npm', 'pkg:npm/', 'pkg:/x', 'pkg:Bad Type/x', 'pkg:npm/%ZZ', 'npm/x', `pkg:npm/${'a'.repeat(400)}`, 'pkg:npm/a|b']) assert.equal(purlPackage(bad), null, bad);
  assert.equal(parseCycloneDx('not json').ok, false);
  assert.equal(parseCycloneDx('{"bomFormat":"SPDX"}').ok, false);
  assert.equal(parseCycloneDx('{"bomFormat":"CycloneDX"}').ok, false);
  const empty = parseCycloneDx('{"bomFormat":"CycloneDX","specVersion":"1.6","components":"x","dependencies":[1,{"ref":1}]}');
  assert.ok(empty.ok && empty.bom.packages.length === 0);
});

test('SBOM: a version seen twice keeps the greater, nesting stops at the cap, cycles and self pairs are harmless', () => {
  let nested: unknown = { type: 'library', 'bom-ref': 'deep', name: 'deep', purl: 'pkg:npm/deep@1' };
  for (let i = 0; i < 50; i++) nested = { type: 'library', name: `l${i}`, purl: `pkg:npm/l${i}@1`, components: [nested] };
  const r = parseCycloneDx(JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [nested, { type: 'library', name: 'x', purl: 'pkg:npm/x@1' }, { type: 'library', name: 'x', purl: 'pkg:npm/x@2' }] }));
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.bom.packages.find((p) => p.id === 'npm:x')?.version, '2');
  assert.ok(!r.bom.packages.some((p) => p.id === 'npm:deep'));
});

test('edge file: the documented line format, strict', () => {
  const good = '{"v":1,"from":"azure:0000aaaa/web","to":"azure:0000aaaa/api","type":"uses","evidence":"12 calls/min","confidence":"inferred","source":"otel"}\n\n{"v":1,"from":"a","to":"b","type":"uses","confidence":"declared","source":"appmap"}\n';
  const r = parseEdgeLines(good);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.rows.map((x) => [x.from, x.to, x.confidence, x.source, x.evidence]), [['azure:0000aaaa/web', 'azure:0000aaaa/api', 'inferred', 'otel', '12 calls/min'], ['a', 'b', 'declared', 'appmap', '']]);
  const bad = [
    'not json', '[1]', '{"v":2,"from":"a","to":"b","type":"uses","confidence":"declared","source":"otel"}',
    '{"v":1,"from":"a","to":"b","type":"uses","confidence":"declared","source":"otel","extra":1}',
    '{"v":1,"from":"a|b","to":"c","type":"uses","confidence":"declared","source":"otel"}',
    '{"v":1,"from":"a","to":"a","type":"uses","confidence":"declared","source":"otel"}',
    '{"v":1,"from":"a","to":"b","type":"pins","confidence":"declared","source":"otel"}',
    '{"v":1,"from":"a","to":"b","type":"uses","confidence":"deterministic","source":"otel"}',
    '{"v":1,"from":"a","to":"b","type":"uses","confidence":"declared","source":"jaeger"}',
    '{"v":1,"from":"a","to":"b","type":"uses","confidence":"declared","source":"otel","evidence":5}',
    '{"v":1,"from":" a","to":"b","type":"uses","confidence":"declared","source":"otel"}',
    '{"v":1,"from":"a\\u0000","to":"b","type":"uses","confidence":"declared","source":"otel"}',
    `{"v":1,"from":"${'a'.repeat(5000)}","to":"b","type":"uses","confidence":"declared","source":"otel"}`,
    '{"v":1,"to":"b","type":"uses","confidence":"declared","source":"otel"}',
  ];
  const r2 = parseEdgeLines(bad.join('\n'));
  assert.equal(r2.rows.length, 0);
  assert.equal(r2.refused, bad.length);
  assert.ok(r2.problems.length <= 20);
  assert.match(r2.problems[0] ?? '', /^line 1:/);
  assert.deepEqual([...EDGE_FILE_TYPES], ['uses', 'relates', 'in', 'owns']);
  assert.equal(isRefId('owner:@acme/team'), true);
  assert.equal(isRefId(''), false);
});

test('edge file: the row cap', () => {
  const line = (i: number): string => JSON.stringify({ v: 1, from: `a${i}`, to: 'b', type: 'uses', confidence: 'inferred', source: 'other' });
  const r = parseEdgeLines(Array.from({ length: MAX_EDGE_ROWS + 5 }, (_, i) => line(i)).join('\n'));
  assert.equal(r.rows.length, MAX_EDGE_ROWS);
  assert.equal(r.truncated, true);
});

test('settings: sources.catalog', () => {
  const ok = parseSourcesConfig({ sources: { catalog: { files: ['a/catalog-info.yaml'], roots: ['/r'], sbom: ['b.cdx.json'], edge_files: ['e.jsonl'] } } });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.sources.catalog, { files: ['a/catalog-info.yaml'], roots: ['/r'], sbom: ['b.cdx.json'], edgeFiles: ['e.jsonl'] });
  assert.deepEqual(parseSourcesConfig({ sources: { catalog: {} } }).sources.catalog, {});
  const bad = parseSourcesConfig({ sources: { catalog: { files: 'x', sbom: [1], edge_files: ['a\u0000'], nope: 1 } } });
  assert.equal(bad.problems.length, 4);
  assert.ok(bad.problems.some((p) => p.startsWith('sources.catalog.nope')));
});
