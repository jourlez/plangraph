// intentOf: the word-list matcher that decides whether a prompt asks about the plan. Pure; one asserted prompt per answer and per refusal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { intentOf } from '../lib/intent.ts';

test('a prompt that asks about progress, eta, scope, a module or a ticket gets that intent', () => {
  assert.equal(intentOf('how much is done?', false), 'progress');
  assert.equal(intentOf('how far are we', false), null, 'how far alone names nothing done or complete');
  assert.equal(intentOf('what percent is complete', false), 'progress');
  assert.equal(intentOf('how much work is complete overall', false), 'progress');
  assert.equal(intentOf('when will we finish this sprint', false), 'eta');
  assert.equal(intentOf('how long until it is done', false), 'eta');
  assert.equal(intentOf('what changed in scope since sprint 3', false), 'scope');
  assert.equal(intentOf('has there been scope creep', false), 'scope');
  assert.equal(intentOf('which team is behind', false), 'module');
  assert.equal(intentOf('how much of the billing module is done', false), 'module');
  assert.equal(intentOf('how is progress per module', false), 'progress', 'a per-module phrase falls through to progress');
  assert.equal(intentOf('who owns PRJ-12', true), 'ticket');
  assert.equal(intentOf('explain the weather', false), null);
});

test('code and unusable prompts are not about the plan', () => {
  assert.equal(intentOf('const done = true; percent', false), null);
  assert.equal(intentOf('const done = true; how much', false), 'progress', 'how much plus done still reads as a progress question');
  assert.equal(intentOf('', false), null);
  assert.equal(intentOf('x'.repeat(4001), true), null);
  assert.equal(intentOf(undefined as never, false), null);
});
