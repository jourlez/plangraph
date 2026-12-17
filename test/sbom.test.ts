// scripts/sbom.ts: a CycloneDX 1.6 SBOM from package-lock.json, attached to the release and attested by the same action as the tarball. No schema file is
// vendored: the test checks the fields the CycloneDX 1.6 and 1.7 JSON schemas require (bomFormat, specVersion; component type and name; hash algorithm and length;
// unique bom-ref; dependency refs that exist) and the shapes the generator promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildSbom, stampOf, SPEC_VERSION } from '../scripts/sbom.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]): string => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const COMPONENT_TYPES = new Set(['application', 'framework', 'library', 'container', 'platform', 'operating-system', 'device', 'device-driver', 'firmware', 'file', 'machine-learning-model', 'data', 'cryptographic-asset']);
const HASH_LEN: Record<string, number> = { 'SHA-1': 40, 'SHA-256': 64, 'SHA-384': 96, 'SHA-512': 128 };

type Doc = { bomFormat: string; specVersion: string; serialNumber: string; version: number; metadata: { timestamp?: string; component: Json }; components: Json[]; dependencies: Array<{ ref: string; dependsOn: string[] }> };
type Json = Record<string, unknown>;
/** The required-field checks of CycloneDX 1.6 and 1.7 that apply to what the generator writes. */
function checkCycloneDx(d: Doc): void {
  assert.equal(d.bomFormat, 'CycloneDX');
  assert.match(d.specVersion, /^1\.[67]$/);
  assert.match(d.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(Number.isInteger(d.version) && d.version >= 1);
  if (d.metadata.timestamp !== undefined) assert.match(d.metadata.timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const refs = new Set<string>();
  for (const c of [d.metadata.component, ...d.components]) {
    assert.ok(COMPONENT_TYPES.has(c.type as string), `component type ${String(c.type)}`);
    assert.equal(typeof c.name, 'string');
    assert.ok((c.name as string).length > 0);
    const r = c['bom-ref'] as string;
    assert.equal(typeof r, 'string');
    assert.ok(!refs.has(r), `bom-ref ${r} is unique`);
    refs.add(r);
    for (const h of (c.hashes ?? []) as Array<{ alg: string; content: string }>) { assert.ok(h.alg in HASH_LEN, `hash alg ${h.alg}`); assert.match(h.content, new RegExp(`^[0-9a-f]{${HASH_LEN[h.alg]}}$`)); }
    if (c.scope !== undefined) assert.ok(['required', 'optional', 'excluded'].includes(c.scope as string));
    for (const l of (c.licenses ?? []) as Json[]) assert.ok(('license' in l && typeof (l.license as Json).name === 'string') || typeof l.expression === 'string');
  }
  for (const dep of d.dependencies) { assert.ok(refs.has(dep.ref), `dependency ref ${dep.ref} names a component`); for (const x of dep.dependsOn) assert.ok(refs.has(x), `${x} names a component`); }
}

const LOCK = {
  name: 'demo', version: '1.2.3', lockfileVersion: 3,
  packages: {
    '': { name: 'demo', version: '1.2.3', license: 'MIT', dependencies: { left: '^1.0.0' }, devDependencies: { '@sc/tool': '2.0.0' } },
    'node_modules/left': { version: '1.0.1', integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}`, license: 'ISC', dependencies: { right: '^2.0.0' } },
    'node_modules/right': { version: '2.0.0', integrity: `sha1-${Buffer.alloc(20, 2).toString('base64')}`, license: 'MIT' },
    'node_modules/left/node_modules/right': { version: '2.5.0', integrity: `sha256-${Buffer.alloc(32, 3).toString('base64')}`, license: '(MIT OR Apache-2.0)' },
    'node_modules/@sc/tool': { version: '2.0.0', dev: true, license: 'MIT' },
    'node_modules/linked': { link: true, version: '9.9.9' },
  },
};
const RAW = JSON.stringify(LOCK);

test('a small lock gives a valid document: scoped purl, hashes in hex, nested resolution, dev scope, licence forms', () => {
  const d = buildSbom(LOCK, RAW, { timestamp: '2026-12-01T00:00:00Z' }) as unknown as Doc;
  checkCycloneDx(d);
  assert.equal(d.specVersion, SPEC_VERSION);
  assert.equal(d.metadata.component['bom-ref'], 'pkg:npm/demo@1.2.3');
  assert.deepEqual(d.components.map((c) => c['bom-ref']), ['pkg:npm/%40sc/tool@2.0.0', 'pkg:npm/left@1.0.1', 'pkg:npm/right@2.0.0', 'pkg:npm/right@2.5.0']);
  const left = d.components.find((c) => c.name === 'left') as Json;
  assert.deepEqual(left.hashes, [{ alg: 'SHA-512', content: '01'.repeat(64) }]);
  assert.equal(left.scope, 'required');
  assert.equal((d.components.find((c) => c.name === '@sc/tool') as Json).scope, 'optional');
  assert.deepEqual((d.components.find((c) => c['bom-ref'] === 'pkg:npm/right@2.5.0') as Json).licenses, [{ expression: '(MIT OR Apache-2.0)' }]);
  const dep = (r: string) => d.dependencies.find((x) => x.ref === r)?.dependsOn;
  assert.deepEqual(dep('pkg:npm/demo@1.2.3'), ['pkg:npm/%40sc/tool@2.0.0', 'pkg:npm/left@1.0.1']);
  assert.deepEqual(dep('pkg:npm/left@1.0.1'), ['pkg:npm/right@2.5.0'], 'the nested copy is the one left resolves');
  assert.ok(!d.components.some((c) => c.name === 'linked'), 'a workspace link is not a component');
});

test('the output is deterministic, the serial number follows the lock bytes, and the timestamp is optional', () => {
  const a = JSON.stringify(buildSbom(LOCK, RAW)), b = JSON.stringify(buildSbom(LOCK, RAW));
  assert.equal(a, b);
  assert.equal('timestamp' in (buildSbom(LOCK, RAW) as unknown as Doc).metadata, false);
  assert.notEqual((buildSbom(LOCK, `${RAW} `) as unknown as Doc).serialNumber, (buildSbom(LOCK, RAW) as unknown as Doc).serialNumber);
  assert.equal(stampOf({ SOURCE_DATE_EPOCH: '1795305600' }), '2026-11-22T00:00:00Z');
  assert.equal(stampOf({ SOURCE_DATE_EPOCH: 'x' }), undefined);
  assert.equal(stampOf({}), undefined);
});

test("this repository's package-lock.json gives a valid SBOM through the command", () => {
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts/sbom.ts')], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, SOURCE_DATE_EPOCH: '1795305600' } });
  assert.equal(run.status, 0, run.stderr);
  const d = JSON.parse(run.stdout) as Doc;
  checkCycloneDx(d);
  const lock = JSON.parse(read('package-lock.json')) as { packages: Record<string, unknown> };
  assert.equal(d.components.length, Object.keys(lock.packages).filter((p) => p !== '').length, 'one component per locked package');
  assert.equal(d.metadata.component.name, 'plangraph');
  assert.equal(d.metadata.component.version, JSON.parse(read('package.json')).version);
  assert.equal(d.metadata.timestamp, '2026-11-22T00:00:00Z');
});

test('release.yml generates the SBOM before the attestations, attests it with the same SHA-pinned action, and attaches it next to the checksum', () => {
  const t = read('.github/workflows/release.yml');
  const gen = t.indexOf('node scripts/sbom.ts'), first = t.indexOf('actions/attest@'), second = t.lastIndexOf('actions/attest@');
  assert.ok(gen > 0 && gen < first, 'the SBOM is generated before the first attestation');
  assert.ok(second > first, 'a second attestation step carries the SBOM');
  assert.match(t.slice(second), /sbom-path: plangraph-sbom\.cdx\.json/);
  assert.match(t.slice(second), /subject-path: plangraph-\*\.tar\.gz/);
  const pins = [...t.matchAll(/uses: (actions\/attest@\S+)/g)].map((m) => m[1]);
  assert.equal(pins.length, 2);
  assert.equal(new Set(pins).size, 1, 'both steps use one pinned version of the one action');
  assert.match(pins[0] as string, /^actions\/attest@[0-9a-f]{40}$/);
  assert.match(t, /gh release create [^\n]*plangraph-\*\.tar\.gz\.sha256 plangraph-sbom\.cdx\.json plangraph-sbom\.cdx\.json\.sha256/);
  assert.match(read('.github/workflows/ci.yml'), /node scripts\/sbom\.ts --out "\$RUNNER_TEMP\/plangraph-sbom\.cdx\.json"/, 'the dry run proves the generator works on every pull request');
});

test('dependabot covers npm and github-actions weekly, and SECURITY.md documents it with the SBOM', () => {
  const y = read('.github/dependabot.yml');
  for (const eco of ['npm', 'github-actions']) assert.match(y, new RegExp(`package-ecosystem: ${eco}\\n\\s+directory: /\\n\\s+schedule:\\n\\s+interval: weekly`));
  const s = read('SECURITY.md');
  assert.match(s, /Dependabot opens weekly update pull requests/);
  assert.match(s, /CycloneDX/);
  assert.match(s, /plangraph-sbom\.cdx\.json/);
  assert.match(s, /gh attestation verify/);
});
