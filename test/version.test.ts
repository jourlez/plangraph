// lib/version.ts: the version of this plangraph and the comparison an older plangraph uses to say a graph is newer than it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_VERSION, compareVersions, isVersion, versionOf } from '../lib/version.ts';

test('TOOL_VERSION is the version in package.json', () => {
  const v = (JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }).version;
  assert.equal(TOOL_VERSION, v);
  assert.equal(isVersion(TOOL_VERSION), true);
});

test('isVersion accepts X.Y.Z and X.Y.Z-pre only, and bounded text', () => {
  for (const ok of ['3.1.5', '10.20.30', '3.2.0-dev']) assert.equal(isVersion(ok), true, ok);
  for (const bad of ['3.1', 'v3.1.5', '3.1.5 ', '', 'x.y.z', `1.2.3-${'a'.repeat(60)}`, 3, null, undefined, {}]) assert.equal(isVersion(bad), false, String(bad));
});

test('compareVersions orders numerically, not as text, and a pre-release sorts below its release', () => {
  assert.ok(compareVersions('3.1.5', '3.1.4') > 0);
  assert.ok(compareVersions('3.1.4', '3.1.5') < 0);
  assert.equal(compareVersions('3.1.5', '3.1.5'), 0);
  assert.ok(compareVersions('3.10.0', '3.9.9') > 0, 'ten is more than nine');
  assert.ok(compareVersions('4.0.0', '3.99.99') > 0);
  assert.ok(compareVersions('3.2.0-dev', '3.2.0') < 0);
  assert.ok(compareVersions('3.2.0', '3.2.0-dev') > 0);
  assert.equal(compareVersions('3.2.0-dev', '3.2.0-dev'), 0);
});

test('versionOf reads package.json and falls back to 0.0.0 for a missing file, bad JSON or a version that is not a release', () => {
  const dir = (text: string | null): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-version-')); if (text !== null) fs.writeFileSync(path.join(d, 'package.json'), text); return d; };
  assert.equal(versionOf(dir('{"version":"4.5.6"}')), '4.5.6');
  for (const bad of [null, '{', '{}', '{"version":7}', '{"version":"latest"}']) assert.equal(versionOf(dir(bad)), '0.0.0', String(bad));
});
