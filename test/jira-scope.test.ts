import test from 'node:test';
import assert from 'node:assert/strict';
import { projectsOfJql } from '../lib/sources/build.ts';
import { pickJiraFields } from '../lib/fetch/jira.ts';

test('projectsOfJql: the project keys a query names, none when it names none', () => {
  assert.deepEqual(projectsOfJql('project = ACME AND parent in (ACME-1)'), ['ACME']);
  assert.deepEqual(projectsOfJql('project in (web, "API") AND statusCategory != Done'), ['API', 'WEB']);
  assert.deepEqual(projectsOfJql('parent = ACME-1'), []);
});

test('pickJiraFields: the Sprint field by schema, story points by schema, else by name', () => {
  const f = (id: string, custom: string, name: string, type = 'number') => ({ id, name, schema: { custom, type } });
  assert.deepEqual(pickJiraFields([f('customfield_10020', 'com.pyxis.greenhopper.jira:gh-sprint', 'Sprint', 'array'), f('customfield_10016', 'com.pyxis.greenhopper.jira:jsw-story-points', 'Story point estimate'), f('customfield_9', 'x:number', 'Story Points')]), { sprint: 'customfield_10020', points: 'customfield_10016' });
  assert.deepEqual(pickJiraFields([f('customfield_9', 'x:number', 'Story Points')]), { points: 'customfield_9' });
  assert.deepEqual(pickJiraFields(null), {});
});
