// maintain card --hook-json EVENT: the card as one hook JSON object for a subagent (SubagentStart does not run SessionStart).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, git, run, tmp, world } from './helpers/hook-world.ts';
import { estTokens } from '../lib/render.ts';

after(cleanup);
const CARD = ['maintain', 'card', '--if-present', '--hook-json', 'SubagentStart'];

test('card on: exactly one JSON line with additionalContext within 250 tokens and 10,000 characters', async () => {
  const w = world(); await run(w.root, ['maintain', 'build']);
  const r = await run(w.root, CARD);
  assert.equal(r.code, 0); assert.deepEqual(r.err, []);
  const lines = r.out.filter(Boolean); assert.equal(lines.length, 1);
  const o = JSON.parse(lines[0] as string) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.deepEqual(Object.keys(o), ['hookSpecificOutput']); assert.equal(o.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.match(o.hookSpecificOutput.additionalContext, /^plangraph \w+ \| 6 tickets/);
  assert.ok(estTokens(o.hookSpecificOutput.additionalContext) <= 250 && o.hookSpecificOutput.additionalContext.length <= 10_000);
  assert.ok(!lines[0]?.includes('<'), 'no raw angle bracket');
});

test('auto prints the card; off and kill switches print nothing; no graph directory and an unknown event are silent with --if-present', async () => {
  const w = world(); await run(w.root, ['maintain', 'build']);
  assert.equal((await run(w.root, CARD, { env: { PLANGRAPH_CARD: 'auto' } })).out.filter(Boolean).length, 1, 'auto prints the card once');
  for (const env of [{ PLANGRAPH_CARD: 'off' }, { CLAUDE_PLUGIN_OPTION_CARD: 'off' }, { PLANGRAPH_AUTO: 'off' }]) assert.deepEqual((await run(w.root, CARD, { env })).out.filter(Boolean), [], JSON.stringify(env));
  const empty = tmp(); git(empty, 'init', '-q');
  const none = await run(empty, CARD); assert.deepEqual([none.code, none.out.filter(Boolean)], [0, []]);
  const bogus = await run(w.root, ['maintain', 'card', '--if-present', '--hook-json', 'Bogus']); assert.deepEqual([bogus.code, bogus.out.filter(Boolean)], [0, []]);
  assert.equal((await run(w.root, ['maintain', 'card', '--hook-json', 'Bogus'])).code, 2, 'without --if-present an unknown event is a usage error');
});
