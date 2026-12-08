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

// Rule: a configured id is authoritative. Present on the issue: its value wins, or is dropped when not a finite number (no name fallback).
// Absent from the issue: fall back to the entry named exactly "Story Points". No id configured: that name, then top-level.
const spIssue = (customFields: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ key: 'T-1', fields: { summary: 's', status: { name: 'To Do' }, customFields, ...extra } });
test('a configured id that is present wins over an entry named Story Points', () => {
  const raw = spIssue({ Estimate: { id: 'customfield_1', value: 5 }, 'Story Points': { id: 'customfield_2', value: 8 } });
  assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_1' })?.story_points, 5);
});
test('a configured id that is present but not a finite number drops the value, no name fallback', () => {
  for (const value of [null, '5', Number.NaN, Number.POSITIVE_INFINITY]) {
    const raw = spIssue({ Estimate: { id: 'customfield_1', value }, 'Story Points': { id: 'customfield_2', value: 8 } });
    assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_1' })?.story_points, undefined);
  }
});
test('a configured id absent from the issue falls back to the entry named exactly Story Points', () => {
  const raw = spIssue({ 'Story Points': { id: 'customfield_2', value: 8 }, 'story points': { id: 'customfield_3', value: 9 } });
  assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_1' })?.story_points, 8);
});
test('no configured id: the Story Points name, then nothing from other entries', () => {
  assert.equal(normalizeIssue(spIssue({ 'Story Points': { id: 'customfield_2', value: 8 } }) as never, {})?.story_points, 8);
  assert.equal(normalizeIssue(spIssue({ Estimate: { id: 'customfield_1', value: 5 } }) as never, {})?.story_points, undefined);
});
test('a configured id absent from customFields reads the top-level field', () => {
  const raw = spIssue({}, { customfield_1: 4 });
  assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_1' })?.story_points, 4);
});
test('a configured id present as a top-level field is authoritative over an entry named Story Points', () => {
  const raw = spIssue({ 'Story Points': { id: 'customfield_2', value: 8 } }, { customfield_1: 4 });
  assert.equal(normalizeIssue(raw as never, { storyPointsField: 'customfield_1' })?.story_points, 4);
  const bad = spIssue({ 'Story Points': { id: 'customfield_2', value: 8 } }, { customfield_1: 'x' });
  assert.equal(normalizeIssue(bad as never, { storyPointsField: 'customfield_1' })?.story_points, undefined);
});
