// `plangraph setup init --agents [FILE]` writes the plan-question steer between two marker lines; the five skill descriptions name one job each.
// Real runs of bin/plangraph in mkdtemp repositories (removed in `after`); no network.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { AGENTS_END, AGENTS_START, agentsSnippet } from '../lib/steer.ts';

const ROOT = path.join(import.meta.dirname, '..'), BRAIN = path.join(ROOT, 'bin/plangraph');
const ENV = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const tmps: string[] = [];
after(() => { for (const d of tmps) fs.rmSync(d, { recursive: true, force: true }); });
function repo(): string { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-agents-'))); tmps.push(d); execFileSync('git', ['init', '-q'], { cwd: d, env: ENV }); return d; }
const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, encoding: 'utf8', env: { ...ENV, HOME: path.join(cwd, '.home'), CLAUDE_PLUGIN_DATA: path.join(cwd, '.data') } });
const BLOCK = [AGENTS_START, ...agentsSnippet(), AGENTS_END].join('\n');
const THREE = '# Agents\nUse tabs.\nRun the tests.\n';

test('the snippet document is the text init writes, under 20 lines, and the markers are the fixed lines', () => {
  assert.equal(AGENTS_START, '<!-- plangraph:start -->');
  assert.equal(AGENTS_END, '<!-- plangraph:end -->');
  assert.equal(fs.readFileSync(path.join(ROOT, 'docs/AGENTS-snippet.md'), 'utf8'), `${agentsSnippet().join('\n')}\n`);
  assert.ok(agentsSnippet().length < 20);
});

test('--agents keeps an existing three-line AGENTS.md and appends one marked block', () => {
  const d = repo(); fs.writeFileSync(path.join(d, 'AGENTS.md'), THREE);
  const r = run(d, ['setup', 'init', '--agents']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^wrote the plangraph block to AGENTS\.md \(added at the end; the other lines are unchanged\)$/m);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), `${THREE}\n${BLOCK}\n`);
});

test('a second run leaves one block and byte-identical content', () => {
  const d = repo(); fs.writeFileSync(path.join(d, 'AGENTS.md'), THREE);
  run(d, ['setup', 'init', '--agents']);
  const first = fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8');
  const r = run(d, ['setup', 'init', '--agents']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^AGENTS\.md already has the current plangraph block \(no changes\)$/m);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), first);
  assert.equal(first.split(AGENTS_START).length - 1, 1);
});

test('an old block between the markers is replaced and the lines around it are kept', () => {
  const d = repo(); fs.writeFileSync(path.join(d, 'AGENTS.md'), `top\n${AGENTS_START}\nold text\n${AGENTS_END}\nbottom\n`);
  const r = run(d, ['setup', 'init', '--agents']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^updated the plangraph block in AGENTS\.md$/m);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), `top\n${BLOCK}\nbottom\n`);
});

test('no AGENTS.md: it is created; FILE names another file; CRLF files keep CRLF', () => {
  const d = repo();
  assert.equal(run(d, ['setup', 'init', '--agents']).status, 0);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), `${BLOCK}\n`);
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'a\r\nb\r\n');
  const r = run(d, ['setup', 'init', '--agents', 'CLAUDE.md']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), `a\r\nb\r\n\r\n${BLOCK.replace(/\n/g, '\r\n')}\r\n`);
});

test('without --agents nothing is written and init prints one line naming the flag', () => {
  const d = repo(); fs.writeFileSync(path.join(d, 'AGENTS.md'), THREE);
  const r = run(d, ['setup', 'init']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(d, 'AGENTS.md'), 'utf8'), THREE);
  assert.equal(r.stdout.split('\n').filter((l) => l === 'to write the steer into AGENTS.md, run `plangraph setup init --agents`').length, 1);
});

test('the pointer line goes once the block is in AGENTS.md, and with a steered CLAUDE.md it is never printed', () => {
  const d = repo();
  assert.ok(run(d, ['setup', 'init']).stdout.includes('plangraph setup init --agents'));
  run(d, ['setup', 'init', '--agents']);
  assert.ok(!run(d, ['setup', 'init']).stdout.includes('plangraph setup init --agents'));
  const e = repo(); fs.writeFileSync(path.join(e, 'CLAUDE.md'), '# Rules\nread .plangraph/*.jsonl never\n');
  assert.ok(!run(e, ['setup', 'init']).stdout.includes('plangraph setup init --agents'));
});

test('refusals come before any write: unpaired markers (exit 2), a FILE without --agents (exit 2), a symlink or a path outside the repository (exit 4)', () => {
  const d = repo(); fs.writeFileSync(path.join(d, 'AGENTS.md'), `${AGENTS_START}\nx\n`);
  let r = run(d, ['setup', 'init', '--agents']);
  assert.equal(r.status, 2); assert.match(r.stderr, /has a plangraph marker without its pair, or more than one block; fix the file by hand\. Nothing was written/);
  assert.equal(fs.existsSync(path.join(d, '.plangraph')), false, 'init wrote nothing');
  fs.writeFileSync(path.join(d, 'AGENTS.md'), `${AGENTS_START}\n${AGENTS_END}\n${AGENTS_START}\n${AGENTS_END}\n`);
  assert.equal(run(d, ['setup', 'init', '--agents']).status, 2, 'two blocks');
  r = run(d, ['setup', 'init', 'AGENTS.md']);
  assert.equal(r.status, 2); assert.match(r.stderr, /setup init: FILE is only valid with --agents/);
  fs.rmSync(path.join(d, 'AGENTS.md')); fs.writeFileSync(path.join(d, 'real.md'), 'x\n'); fs.symlinkSync('real.md', path.join(d, 'AGENTS.md'));
  assert.equal(run(d, ['setup', 'init', '--agents']).status, 4, 'symlink');
  assert.equal(fs.readFileSync(path.join(d, 'real.md'), 'utf8'), 'x\n');
  assert.equal(run(d, ['setup', 'init', '--agents', '../outside.md']).status, 4, 'outside the repository');
  assert.equal(fs.existsSync(path.join(d, '.plangraph')), false);
});

// ---- the five skill descriptions: one job each ----
const names = ['ask', 'plan', 'report', 'setup', 'work'];
const desc = Object.fromEntries(names.map((n) => [n, /^description: (.*)$/m.exec(fs.readFileSync(path.join(ROOT, 'skills', n, 'SKILL.md'), 'utf8'))?.[1] ?? '']));
const PHRASE: Record<string, string> = { plan: 'sprint plan', work: 'ticket work', setup: 'project takeover', ask: 'plan question', report: 'status document' };

test('each description names its own job in its first 80 characters and no other description contains that phrase', () => {
  for (const n of names) {
    assert.ok(desc[n].slice(0, 80).toLowerCase().includes(PHRASE[n] as string), `${n}: "${PHRASE[n]}" is not in the first 80 characters: ${desc[n].slice(0, 80)}`);
    for (const o of names) if (o !== n) assert.ok(!desc[o].toLowerCase().includes(PHRASE[n] as string), `${o} contains the phrase of ${n}: ${PHRASE[n]}`);
  }
});
test('"requirements document" appears in the plan description only; every description is at most 600 characters', () => {
  assert.deepEqual(names.filter((n) => desc[n].toLowerCase().includes('requirements document')), ['plan']);
  for (const n of names) assert.ok(desc[n].length <= 600, `${n}: ${desc[n].length} characters`);
  for (const n of names) assert.ok(!/load it before/i.test(desc[n]), `${n}: the "Load it before replying" tail is gone`);
});
