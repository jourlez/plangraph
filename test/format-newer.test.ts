// A graph written by a newer plangraph: this plangraph says so in one line (format.json `written_by`), from every command, and never reads a graph it cannot.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run, made } from './helpers/cli-fixture.ts';
import { styleProject } from './helpers/styles.ts';
import { TOOL_VERSION } from '../lib/version.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const stamp = (dir: string, fields: object): void => fs.writeFileSync(path.join(dir, 'format.json'), `${JSON.stringify({ storage: 'entity', history: 1, ...fields })}\n`);
const newer = async (fields: object) => {
  const d = styleProject('a').root, dir = path.join(d, '.plangraph');
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  stamp(dir, fields);
  return { d, dir };
};

test('a graph written by a newer plangraph is refused with one line naming both versions, and nothing is written', async () => {
  const { d, dir } = await newer({ format_version: 7, min_reader: 7, written_by: '9.9.9' }), before = fs.readFileSync(path.join(dir, 'format.json'), 'utf8');
  for (const args of [['status'], ['check'], ['forecast'], ['maintain', 'migrate'], ['record', 'open-item', '--write']]) {
    const r = await run(d, args), err = r.err.join('\n');
    assert.equal(r.code, 2, args.join(' '));
    assert.match(err, new RegExp(`this plangraph \\(${TOOL_VERSION.replace(/\./g, '\\.')}\\) is older than the graph \\(written by 9\\.9\\.9\\): update the plugin`), args.join(' ') + err);
    assert.doesNotMatch(err, /hint:|upgrade the plangraph|WRONG_SHARD|different plangraph/, args.join(' '));
  }
  assert.equal(fs.readFileSync(path.join(dir, 'format.json'), 'utf8'), before, 'the format file is untouched');
});

test('a newer graph that names no writer still gets one clear line with both data formats; a bad stamp is not echoed', async () => {
  const { d } = await newer({ format_version: 7, min_reader: 7 });
  assert.match((await run(d, ['status'])).err.join('\n'), /this plangraph \(\S+\) reads data format 6 and the graph is format 7 \(needs reader >= 7\): update the plugin/);
  const { d: e } = await newer({ format_version: 7, min_reader: 7, written_by: 'x'.repeat(50) });
  const r = (await run(e, ['status'])).err.join('\n');
  assert.match(r, /the graph is format 7/); assert.ok(!r.includes('xxxx'), r);
});

test('setup doctor names the same line for a newer graph', async () => {
  const { d } = await newer({ format_version: 7, min_reader: 7, written_by: '9.9.9' });
  const r = await run(d, ['setup', 'doctor']);
  assert.match([...r.out, ...r.err].join('\n'), /^data format v7; tool supports v6$/m);
  assert.match([...r.out, ...r.err].join('\n'), /this plangraph \(\S+\) is older than the graph \(written by 9\.9\.9\): update the plugin/);
});

test('check warns once when the graph is at this data format but was written by a newer plangraph; an older or equal writer says nothing', async () => {
  const { d } = await newer({ format_version: 6, min_reader: 6, written_by: '9.9.9' });
  const w = (await run(d, ['check'])).out.filter((l) => /older than the graph/.test(l));
  assert.deepEqual(w, [`warning: this plangraph (${TOOL_VERSION}) is older than the graph (written by 9.9.9): update the plugin; findings below may come from that`]);
  for (const by of ['0.0.1', TOOL_VERSION]) { stamp(path.join(d, '.plangraph'), { format_version: 6, min_reader: 6, written_by: by }); assert.ok(!(await run(d, ['check'])).out.some((l) => /older than the graph/.test(l)), by); }
  stamp(path.join(d, '.plangraph'), { format_version: 6, min_reader: 6, written_by: 'not a version' }); assert.ok(!(await run(d, ['check'])).out.some((l) => /older than the graph/.test(l)));
});

test('a format 4 graph (written by 3.0 to 3.1.4) is not migrated unattended (the 5 to 6 step removes the stored status copy); maintain migrate converts it to 6 and stamps this version', async () => {
  const { d, dir } = await newer({ format_version: 4, min_reader: 4 });
  const r = await run(d, ['status']);
  assert.notEqual(r.code, 0);
  assert.match(r.err.join('\n'), /needs a migration that removes stored data, so it is never run automatically: run plangraph maintain migrate --dry-run/);
  const bk = path.join(d, '..', `restore-${path.basename(d)}`);
  const m = await run(d, ['maintain', 'migrate', '--backup', bk]);
  assert.equal(m.code, 0, m.err.join('\n'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'format.json'), 'utf8')), { format_version: 6, min_reader: 6, storage: 'entity', history: 1, written_by: TOOL_VERSION });
  assert.equal((await run(d, ['status'])).code, 0);
  fs.rmSync(bk, { recursive: true, force: true });
});
