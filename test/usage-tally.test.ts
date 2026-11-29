import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { commandForms, render, tallyText, type Tally } from '../scripts/usage-tally.ts';

// A synthetic transcript: invented ids, timestamps and text, no real data.
const ev = (ts: string, ...content: object[]) => JSON.stringify({ type: 'assistant', timestamp: ts, message: { content } });
const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input });
const TRANSCRIPT = [
  ev('2026-01-05T10:00:00Z', { type: 'text', text: 'SECRET PROMPT TEXT' }, use('a1', 'Skill', { skill: 'plangraph:ask' }), use('a2', 'Bash', { command: 'plangraph ticket DEMO-1 && plangraph status --blockers' })),
  ev('2026-01-05T10:01:00Z', use('a2', 'Bash', { command: 'plangraph status --blockers' })), // same id again: counted once
  ev('2026-01-06T10:00:00Z', use('a3', 'Bash', { command: 'node /x/bin/plangraph flow next' }), use('a4', 'Bash', { command: 'ls; plangraph status --blockers | head' }), use('a5', 'Skill', { skill: 'other:thing' })),
  ev('2026-02-01T10:00:00Z', use('a6', 'Skill', { skill: 'plangraph:ask' }), use('a7', 'Bash', { command: 'echo plangraphx ticket' })),
  'not json tool_use', JSON.stringify({ type: 'user', message: { content: 'plangraph check' } }),
].join('\n');
const fresh = (): Tally => ({ commands: new Map(), skills: new Map(), used: new Set() });

test('commandForms: registry key, first flag, flow subcommand; arguments dropped; no false match', () => {
  assert.deepEqual(commandForms('plangraph ticket DEMO-1 && plangraph status --blockers').map((f) => f.form), ['ticket', 'status --blockers']);
  assert.deepEqual(commandForms('node /a/b/bin/plangraph flow next'), [{ form: 'flow next', key: 'flow' }]);
  assert.deepEqual(commandForms('echo plangraphx ticket'), []);
  assert.deepEqual(commandForms('plangraph nosuchcommand'), []);
});

test('tallyText counts commands and skills once per tool_use and ignores everything else', () => {
  const t = fresh();
  tallyText(TRANSCRIPT, t);
  assert.equal(t.commands.get('status --blockers'), 2);
  assert.equal(t.commands.get('ticket'), 1);
  assert.equal(t.commands.get('flow next'), 1);
  assert.equal(t.skills.get('ask'), 2);
  assert.equal(t.skills.size, 1);
});

test('since skips earlier lines', () => {
  const t = fresh();
  tallyText(TRANSCRIPT, t, new Set(), Date.parse('2026-01-06T00:00:00Z'));
  assert.equal(t.commands.get('status --blockers'), 1);
  assert.equal(t.commands.get('ticket'), undefined);
  assert.equal(t.skills.get('ask'), 1);
});

test('render sorts by count, lists never-used commands and prints no transcript text', () => {
  const t = fresh();
  tallyText(TRANSCRIPT, t);
  const out = render(t, 1);
  assert.ok(out.indexOf('status --blockers') < out.indexOf('flow next'));
  assert.match(out, /commands never used: .*\bdocs\b/);
  assert.doesNotMatch(out.split('commands never used')[1] as string, /\bticket\b/);
  assert.match(out, /skills never used: plan, report, setup, work/);
  assert.ok(!out.includes('SECRET'));
});

test('the script reads a --dir recursively and rejects a bad --since', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-tally-'));
  try {
    fs.mkdirSync(path.join(d, 'proj'));
    fs.writeFileSync(path.join(d, 'proj', 's.jsonl'), TRANSCRIPT);
    const script = path.join(import.meta.dirname, '../scripts/usage-tally.ts');
    const ok = spawnSync('node', [script, '--dir', d], { encoding: 'utf8' });
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /transcripts read: 1/);
    assert.match(ok.stdout, /status --blockers/);
    assert.equal(spawnSync('node', [script, '--dir', d, '--since', 'yesterday'], { encoding: 'utf8' }).status, 2);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
