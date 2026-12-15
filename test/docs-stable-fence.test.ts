// A generated document must be the same on every run: the inline fences in it carry a nonce taken from the text, not the random one of the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { fenceStable, idText } from '../lib/docs/fence.ts';

const FENCE = pathToFileURL(path.join(import.meta.dirname, '../lib/docs/fence.ts')).href;
const inNewProcess = (expr: string): string => {
  const r = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(FENCE)}).then((m) => process.stdout.write(${expr}))`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test('idText and fenceStable give the same text in every process, and a different text gets a different nonce', () => {
  const a = inNewProcess("m.idText('an id with spaces')"), b = inNewProcess("m.idText('an id with spaces')");
  assert.equal(a, b);
  assert.equal(a, idText('an id with spaces'));
  assert.match(a, /^<untrusted n="[0-9a-f]{8}">an id with spaces<\/untrusted>$/);
  assert.equal(inNewProcess("m.fenceStable('Widget Export', 80)"), fenceStable('Widget Export', 80));
  assert.notEqual(fenceStable('one text', 80), fenceStable('another text', 80));
  assert.equal(idText('plain-id'), 'plain-id');
});
