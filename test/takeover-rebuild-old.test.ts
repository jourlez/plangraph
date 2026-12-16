// setup takeover is the one remedy for a graph older than format 4 (TOO_OLD): it rebuilds the graph from the sources instead of being refused first.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, made } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const text = (r: { out: string[] }): string => r.out.join('\n');

test('takeover rebuilds a format 3 graph from its sources; other commands still refuse it', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":3,"min_reader":3,"storage":"entity"}\n');
  fs.mkdirSync(path.join(dir, 'nodes', 'ticket'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'nodes', 'ticket', 'STALE-1.json'), '{"id":"STALE-1"}\n');
  const refused = await run(d, ['status']);
  assert.equal(refused.code, 2); assert.match(text(refused) + refused.err.join('\n'), /rebuild it with plangraph setup takeover/);
  const r = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(r.code, 0, text(r) + r.err.join('\n'));
  assert.match(text(r), /data format 3 is older than the format 4: rebuilt the graph from its sources/);
  assert.ok(!fs.existsSync(path.join(dir, 'nodes', 'ticket', 'STALE-1.json')), 'the old content is gone');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')).format_version, 4);
  assert.equal((await run(d, ['status'])).code, 0);
});

test('takeover still refuses a graph newer than the tool', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":9,"min_reader":9,"storage":"entity"}\n');
  assert.equal((await run(d, ['setup', 'takeover', '--no-fetch'])).code, 2);
});

test('doctor on an older graph names the real remedy (rebuild with takeover), never maintain fmt', async () => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  fs.writeFileSync(path.join(dir, 'format.json'), '{"format_version":3,"min_reader":3,"storage":"entity"}\n');
  const r = await run(d, ['setup', 'doctor']), all = text(r);
  assert.match(all, /^data format v3; tool supports v4$/m);
  assert.match(all, /rebuild it with plangraph setup takeover/);
  assert.doesNotMatch(all, /maintain fmt|readable here/);
  assert.equal(r.code, 1);
});
