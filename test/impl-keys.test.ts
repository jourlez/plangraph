// The implementation layer (src/commands/impl.ts) is keyed by the public command name wherever the public command is a 1:1 wrapper.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/registry.ts';
import { IMPL } from '../src/commands/impl.ts';

const REMOVED = ['flow-claim', 'flow-progress', 'flow-done', 'flow-link', 'docs-build', 'identity-map', 'jira-pull', 'jira-import', 'jira-text', 'sp-ingest', 'sp-link', 'sync-fetch', 'schedule-load', 'githooks-install', 'refs-update', 'hook-prompt'];
const ONE_TO_ONE = [
  'flow', 'flow claim', 'flow progress', 'flow done', 'flow link', 'docs', 'docs build', 'docs report', 'graph', 'explain',
  'record link person', 'record link plan', 'record learning', 'record fingerprints',
  'ingest', 'ingest plan', 'ingest jira pull', 'ingest jira import', 'ingest jira text', 'ingest fetch', 'ingest saved',
  'setup init', 'setup takeover', 'setup trust', 'setup githooks', 'setup uninstall',
  'maintain build', 'maintain export', 'maintain refresh', 'maintain compact', 'maintain fmt', 'maintain scrub', 'maintain resolve', 'maintain schedule', 'maintain card', 'maintain hook',
];

test('IMPL holds none of the removed hyphenated command names', () => {
  for (const k of REMOVED) assert.equal(k in IMPL, false, k);
});

test('every 1:1 public command has an IMPL entry of the same name', () => {
  for (const k of ONE_TO_ONE) {
    assert.ok(registry.has(k), `registry ${k}`);
    assert.ok(IMPL[k], `IMPL ${k}`);
  }
});
