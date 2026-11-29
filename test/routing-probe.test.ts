import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStream, grade } from '../scripts/routing-probe.ts';

const ev = (...content: object[]) => JSON.stringify({ type: 'assistant', message: { content } });
test('parseStream takes the first plangraph skill and the first plangraph command', () => {
  const t = [ev({ type: 'text', text: 'hi' }), ev({ type: 'tool_use', name: 'Skill', input: { skill: 'plangraph:ask' } }), ev({ type: 'tool_use', name: 'Bash', input: { command: 'ls; plangraph ticket ABC-1' } }), ev({ type: 'tool_use', name: 'Bash', input: { command: 'plangraph status' } })].join('\n');
  assert.deepEqual(parseStream(t), { skill: 'ask', cmd: 'ticket' });
  assert.deepEqual(parseStream('not json\n{"type":"user"}\n'), { skill: null, cmd: null });
  assert.deepEqual(parseStream(ev({ type: 'tool_use', name: 'Bash', input: { command: 'node /x/bin/plangraph check --all' } })), { skill: null, cmd: 'check' });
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
