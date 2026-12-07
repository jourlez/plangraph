// Story Points read from the Atlassian connector's fields.customFields (keyed by display name, each { id, value }).
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeIssue } from '../lib/jira.ts';

test('reads Story Points from customFields by display name', () => {
  const raw = { key: 'T-1', fields: { summary: 's', status: { name: 'To Do' }, customFields: { 'Story Points': { id: 'customfield_10026', value: 2 } } } };
  assert.equal(normalizeIssue(raw as never, {})?.story_points, 2);
});
test('reads Story Points from customFields by configured id', () => {
  const raw = { key: 'T-1', fields: { summary: 's', status: { name: 'To Do' }, customFields: { Estimate: { id: 'customfield_10026', value: 3 } } } };
  assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_10026' })?.story_points, 3);
});
test('a null, string or NaN Story Points value is dropped', () => {
  for (const value of [null, '5', Number.NaN]) {
    const raw = { key: 'T-1', fields: { summary: 's', status: { name: 'To Do' }, customFields: { 'Story Points': { id: 'customfield_10026', value } } } };
    assert.equal(normalizeIssue(raw as never, {})?.story_points, undefined);
  }
});
