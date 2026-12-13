// lib/bootstrap/policy.ts: what the automation may do. Pure: literal environments, an injected reader.
import test from 'node:test';
import assert from 'node:assert/strict';
import { killedEarly } from '../src/floor.js';
import { INJECT_VALIDATED, INTENT_MIN_TICKETS, intentSizeOk, mayInject, policyOf } from '../lib/bootstrap/policy.ts';

const none = (): string | null => null;
const graph = (leafTickets: number, modules = 10, finishedSprints = 2) => ({ hasGraph: true, leafTickets, modules, finishedSprints });
const ON = { card: true, intent: true };

test('an empty environment is the manifest defaults', () => {
  const p = policyOf({}, none);
  assert.deepEqual(p, { activation: true, card: 'auto', promptHook: 'auto', autoRefresh: true, killedBy: null });
});

test('every kill switch turns everything off and is named; even card on injects nothing', () => {
  const cases: Array<[Record<string, string>, (n: string) => string | null, string]> = [
    [{ CLAUDE_PLUGIN_OPTION_ACTIVATION: 'off' }, none, 'option activation=off'], [{ PLANGRAPH_AUTO: 'off' }, none, 'env PLANGRAPH_AUTO=off'],
    [{}, () => 'off\n', 'user file ~/.config/plangraph/auto'], [{ CI: '1' }, none, 'env CI'],
  ];
  for (const [env, reader, why] of cases) {
    const p = policyOf({ ...env, CLAUDE_PLUGIN_OPTION_CARD: 'on', CLAUDE_PLUGIN_OPTION_PROMPT_HOOK: 'on' }, reader);
    assert.equal(p.activation, false); assert.equal(p.autoRefresh, false); assert.equal(p.killedBy, why);
    assert.equal(mayInject(p, graph(5000), 'card', ON), false); assert.equal(mayInject(p, graph(5000), 'intent', ON), false);
  }
  assert.equal(policyOf({}, () => { throw new Error('x'); }).killedBy, null, 'an unreadable user file is no kill');
});

test('intentSizeOk: 150 tickets and either 5 modules or a finished sprint', () => {
  assert.equal(INTENT_MIN_TICKETS, 150);
  assert.equal(intentSizeOk({ leafTickets: 30, modules: 9, finishedSprints: 3 }), false);
  assert.equal(intentSizeOk({ leafTickets: 149, modules: 9, finishedSprints: 3 }), false);
  assert.equal(intentSizeOk({ leafTickets: 1500, modules: 2, finishedSprints: 0 }), false);
  assert.equal(intentSizeOk({ leafTickets: 150, modules: 5, finishedSprints: 0 }), true);
  assert.equal(intentSizeOk({ leafTickets: 150, modules: 1, finishedSprints: 1 }), true);
});

test('shipped on (2.13.0): auto injects the card on any graph and the intent facts only above the size rule; card on and prompt_hook on need no size test', () => {
  assert.deepEqual(INJECT_VALIDATED, { card: true, intent: true });
  const auto = policyOf({}, none), cardOn = policyOf({ PLANGRAPH_CARD: 'on' }, none), hookOn = policyOf({ PLANGRAPH_PROMPT_HOOK: 'on' }, none);
  for (const n of [3, 30, 1500]) assert.equal(mayInject(auto, graph(n), 'card'), true);
  for (const [n, want] of [[3, false], [30, false], [1500, true]] as const) assert.equal(mayInject(auto, graph(n), 'intent'), want);
  for (const n of [3, 30, 1500]) assert.equal(mayInject(cardOn, graph(n), 'card'), true);
  assert.equal(mayInject(cardOn, { ...graph(30), hasGraph: false }, 'card'), false);
  assert.equal(mayInject(hookOn, graph(30, 0, 0), 'intent'), true);
  assert.equal(mayInject(policyOf({ PLANGRAPH_CARD: 'off' }, none), graph(30), 'card', ON), false);
});

test('with the constants true: card on any graph under auto; intent only on a large one', () => {
  const auto = policyOf({}, none);
  assert.equal(mayInject(auto, graph(3), 'card', ON), true);
  assert.equal(mayInject(auto, graph(30), 'intent', ON), false);
  assert.equal(mayInject(auto, graph(1500), 'intent', ON), true);
  assert.equal(mayInject(auto, graph(1500), 'intent', { card: true, intent: false }), false);
});

test('an unknown or odd option value reads as the default', () => {
  const p = policyOf({ CLAUDE_PLUGIN_OPTION_CARD: 'ON ', CLAUDE_PLUGIN_OPTION_PROMPT_HOOK: 'yes', CLAUDE_PLUGIN_OPTION_AUTO_REFRESH: 'maybe', CLAUDE_PLUGIN_OPTION_ACTIVATION: 'sure' }, none);
  assert.deepEqual([p.card, p.promptHook, p.autoRefresh, p.activation], ['on', 'auto', true, true]); // 'ON ' is trimmed and lowercased; the others are unknown
});

test('the plain-JS early gate in src/floor.js and policyOf agree on every kill switch', () => {
  const files: Array<string | null> = [null, 'off', 'OFF\n', 'on', ''];
  for (const env of [{}, { CLAUDE_PLUGIN_OPTION_ACTIVATION: 'off' }, { CLAUDE_PLUGIN_OPTION_ACTIVATION: 'on' }, { PLANGRAPH_AUTO: 'off' }, { PLANGRAPH_AUTO: 'x' }, { CI: '' }, { CI: 'true' }])
    for (const f of files) assert.equal(killedEarly(env, () => f), policyOf(env, () => f).killedBy !== null, `${JSON.stringify(env)} ${f}`);
});
