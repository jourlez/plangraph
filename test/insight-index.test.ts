// lib/insight/index.ts is the one door to the insight logic: the public surface is pinned here, and the defaults are checked once.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as insight from '../lib/insight/index.ts';
import type { HistoryEntry, Identifier, IdentitySystem, Merge, MergeClass, ExclusionLine, SourceLine, SourceStatus } from '../lib/insight/index.ts';

test('the public surface (values) is exactly this list', () => {
  assert.deepEqual(Object.keys(insight).sort(), [
    'CONFIDENCE_CLASSES', 'DEFAULT_BOT_PATTERNS', 'DEFAULT_GENERIC_LOCAL_PARTS', 'DEFAULT_NICKNAMES', 'OPEN_ITEM_CLASSES',
    'addEvidence', 'buildCoverage', 'closeOpenItem', 'confirmEdge', 'evaluate', 'familyOf', 'identityKeyOf', 'mergeOpenItems', 'namesAgree', 'newEdge',
    'openItemFrom', 'openItemId', 'reconcile', 'reconcileSets', 'removeEvidence', 'renderCoverageMarkdown', 'resolveIdentities', 'revokeConfirmation', 'slugOf', 'targetConfidence',
  ]);
});

test('the classes run weakest to strongest', () => {
  assert.deepEqual([...insight.CONFIDENCE_CLASSES], ['inferred', 'deterministic', 'declared']);
});

test('the default tables are small and explicit', () => {
  assert.ok(Object.keys(insight.DEFAULT_NICKNAMES).length <= 15);
  assert.ok(insight.DEFAULT_BOT_PATTERNS.length < 10);
  assert.ok(insight.DEFAULT_GENERIC_LOCAL_PARTS.includes('noreply'));
});

test('the types compile together (a value of each exported shape)', () => {
  const h: HistoryEntry = { at: 't', from: 'inferred', to: 'declared', reason: 'r', evidence_refs: [], by: 'auto' };
  const sys: IdentitySystem = 'git', cls: MergeClass = 'declared', st: SourceStatus = 'ok';
  const m: Merge = { a: 'a', b: 'b', class: cls, evidence: 'override' };
  const i: Identifier = { system: sys, id_kind: 'email', value: 'v' };
  const sl: SourceLine = { source: 's', run: 'r', finished: 'f', mode: 'full', status: st, expected: null, actual: null, errors: 0 };
  const el: ExclusionLine = { source: 's', key: null, count: 1, reason: 'r' };
  assert.equal([h, m, i, sl, el].length, 5);
});
