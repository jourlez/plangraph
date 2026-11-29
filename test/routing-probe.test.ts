import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStream, grade } from '../scripts/routing-probe.ts';

const ev = (...content: object[]) => JSON.stringify({ type: 'assistant', message: { content } });
test('parseStream takes the first plangraph skill and the first plangraph command', () => {
  const t = [ev({ type: 'text', text: 'hi' }), ev({ type: 'tool_use', name: 'Skill', input: { skill: 'plangraph:ask' } }), ev({ type: 'tool_use', name: 'Bash', input: { command: 'ls; plangraph ticket ABC-1' } }), ev({ type: 'tool_use', name: 'Bash', input: { command: 'plangraph status' } })].join('\n');
  assert.deepEqual(parseStream(t), { skill: 'ask', cmd: 'ticket' });
  assert.deepEqual(parseStream('not json\n{"type":"user"}\n'), { skill: null, cmd: null });
  assert.deepEqual(parseStream(ev({ type: 'tool_use', name: 'Bash', input: { command: 'node /x/bin/plangraph check --all' } })), { skill: null, cmd: 'check' });
  assert.deepEqual(parseStream(ev({ type: 'tool_use', name: 'Skill', input: { skill: 'superpowers:systematic-debugging' } })), { skill: null, cmd: null });
  assert.deepEqual(parseStream(ev({ type: 'tool_use', name: 'Bash', input: { command: 'echo plangraphx ticket' } })), { skill: null, cmd: null });
});
test('grade: a skill must be expected; without a skill the command decides; a negative case needs neither', () => {
  assert.equal(grade({ skill: ['ask'] }, { skill: 'ask', cmd: 'status' }), true);
  assert.equal(grade({ skill: ['ask'], cmd: ['ticket'] }, { skill: 'plan', cmd: 'ticket' }), false);
  assert.equal(grade({ skill: ['ask'], cmd: ['ticket'] }, { skill: null, cmd: 'ticket' }), true);
  assert.equal(grade({ skill: ['ask'] }, { skill: null, cmd: 'ticket' }), false);
  assert.equal(grade({ none: true }, { skill: null, cmd: null }), true);
  assert.equal(grade({ none: true }, { skill: 'ask', cmd: null }), false);
});
test('the fixture: unique ids, a sentence and a new-design expectation per case, at least 40 cases, a case may omit old', async () => {
  const fs = await import('node:fs');
  const fx = JSON.parse(fs.readFileSync(new URL('./fixtures/routing-probe.json', import.meta.url), 'utf8')) as { cases: { id: string; say: string; new: object; old?: object }[] };
  assert.ok(fx.cases.length >= 40);
  assert.equal(new Set(fx.cases.map((c) => c.id)).size, fx.cases.length);
  for (const c of fx.cases) { assert.ok(c.say.length > 10 && c.new, c.id); assert.ok(c.old === undefined || typeof c.old === 'object'); }
  assert.ok(fx.cases.filter((c) => (c.new as { none?: boolean }).none).length >= 5);
});
