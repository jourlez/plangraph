// sources.jira.jql: the condition is added to every issue search of a project (count, read and the key pass), inside parentheses, so a shared project can be scoped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJiraSource } from '../lib/sources/jira/index.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import { memorySink } from './helpers/memory-sink.ts';
import { context, doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';

test('a jql setting is in every issue search of the project, in parentheses, before any bound', async () => {
  const d = jiraDouble(), people = context(), sink = memorySink();
  const src = createJiraSource({ client: doubleClient(d), siteUrl: SITE, tenant: 'acme', jql: 'cf[10045] = "Acme"' });
  await src.load({ id: 'project:ACME', label: 'ACME' }, sink, people.ctx);
  const searches = d.bodies.map((b) => String(b.jql ?? '')).filter((q) => q.includes('project = "ACME"'));
  assert.ok(searches.length >= 2);
  for (const q of searches) assert.match(q, /^project = "ACME" AND \(cf\[10045\] = "Acme"\)/, q);
});

test('without a jql setting the search is the plain project query', async () => {
  const d = jiraDouble(), people = context(), sink = memorySink();
  await createJiraSource({ client: doubleClient(d), siteUrl: SITE, tenant: 'acme' }).load({ id: 'project:ACME', label: 'ACME' }, sink, people.ctx);
  assert.ok(d.bodies.map((b) => String(b.jql ?? '')).filter((q) => q.includes('project = "ACME"')).every((q) => q.startsWith('project = "ACME" ORDER BY') || q.startsWith('project = "ACME"')));
  assert.equal(d.bodies.some((q) => String(q.jql ?? '').includes('AND (')), false);
});

test('config: jql is a string condition without ORDER BY and at most 1000 characters', () => {
  const ok = parseSourcesConfig({ sources: { jira: { jql: 'cf[10045] = "Acme"' } } } as never);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.sources.jira?.jql, 'cf[10045] = "Acme"');
  assert.deepEqual(parseSourcesConfig({ sources: { jira: {} } } as never).problems, [], 'jql is optional');
  assert.deepEqual(parseSourcesConfig({ sources: { jira: { site_url: 'https://a.atlassian.net' } } } as never).problems, []);
  for (const bad of ['', 'a = 1 ORDER BY key', 'x'.repeat(1001), 'a\nb']) assert.notEqual(parseSourcesConfig({ sources: { jira: { jql: bad } } } as never).problems.length, 0, JSON.stringify(bad));
});

test('a stored ticket that left the jql scope is marked gone; without a jql it stays and is reported as unverified', async () => {
  const run = async (jql: string | undefined): Promise<{ gone: string[]; open: string[] }> => {
    const people = context(), sink = memorySink();
    await createJiraSource({ client: doubleClient(jiraDouble()), siteUrl: SITE, tenant: 'acme' }).load({ id: 'project:ACME', label: 'ACME' }, sink, people.ctx);
    const second = await createJiraSource({ client: doubleClient(jiraDouble({ hidden: ['ACME-1'] })), siteUrl: SITE, tenant: 'acme', ...(jql ? { jql } : {}) }).load({ id: 'project:ACME', label: 'ACME' }, sink, people.ctx);
    return { gone: sink.gone('work_item'), open: second.openItems.map((i) => i.subject).filter((x) => x.startsWith('jira:')) };
  };
  const scoped = await run('cf[10045] = "Acme"'), plain = await run(undefined);
  assert.deepEqual(scoped.gone, ['jira:ACME-1']);
  assert.equal(scoped.open.includes('jira:ACME-1'), false);
  assert.deepEqual(plain.gone, []);
  assert.deepEqual(plain.open, ['jira:ACME-1']);
});
