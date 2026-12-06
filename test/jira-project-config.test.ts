import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { effectiveJira } from '../src/jira-tenant.ts';
import type { JiraSettings } from '../src/jira-tenant.ts';
import { parseSiteRegistry } from '../lib/jira.ts';

function envWith(obj: unknown): Record<string, string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-cfg-'));
  fs.writeFileSync(path.join(dir, 'jira-sites.json'), JSON.stringify(obj));
  return { PLANGRAPH_CONFIG_DIR: dir };
}

test('an alias entry supplies the tenant; the committed config can stay empty', () => {
  const j = effectiveJira({ base_url: '', jql: '' }, { alias: { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = A' } });
  assert.equal(j.base_url, 'https://acme.atlassian.net'); assert.equal(j.jql, 'project = A'); assert.equal((j.auth as { mode: string }).mode, 'site-token'); /* the entry sets auth */ assert.equal(j.userTenant, true);
});

test('with no alias the committed config is used and its host is not trusted', () => {
  const j = effectiveJira({ base_url: 'https://evil.atlassian.net', jql: 'project = X' });
  assert.equal(j.base_url, 'https://evil.atlassian.net'); assert.equal(j.userTenant, false);
});

test('the registry\'s old projects map is not parsed into tenant entries: only its absolute paths are kept, to say it is not read', () => {
  const r = parseSiteRegistry(JSON.stringify({ projects: { rel: { jql: 'x' }, '/ok/': { jql: 'project = Z', evil: 'drop', auth: { mode: 'nope' } } } }));
  assert.deepEqual(r.legacyProjects, ['/ok']); assert.deepEqual(r.problems, []); assert.equal('projects' in r, false);
});

import { resolveTenant } from '../src/jira-tenant.ts';

test('resolveTenant is the single trust rule: committed site hosts are untrusted, user-chosen and pinned ones are trusted', () => {
  const none = envWith({ sites: {} });
  const committed: JiraSettings = { auth: { mode: 'site-token' }, base_url: 'https://evil.atlassian.net' };
  assert.equal(resolveTenant(committed, '/r', none).allowGeneric, false);
  assert.equal(resolveTenant(committed, '/r', { ...none, PLANGRAPH_JIRA_SITES: 'evil.atlassian.net' }).allowGeneric, true);
  assert.equal(resolveTenant({ cloud_id: 'abc' }, '/r', none).allowGeneric, true); // scoped: fixed gateway host
  // an old projects entry for the checkout decides nothing: the site stays the committed (untrusted) one
  const old = envWith({ projects: { '/r': { auth: { mode: 'site-token' }, base_url: 'https://mine.atlassian.net' } } });
  const r = resolveTenant({}, '/r', old);
  assert.deepEqual([r.tenant, r.jira.userTenant, r.source, r.legacyEntry], ['', false, 'none', true]);
});

test('an alias that names any tenant field replaces every committed tenant field; non-tenant committed fields still merge', () => {
  const committed: JiraSettings = { auth: { mode: 'site-token' }, base_url: 'https://evil.atlassian.net', cloud_id: 'attacker-cloud-0001', jql: 'project = C', sprint_field: 'customfield_9', full_reconcile_every: 5 };
  const byCloud = effectiveJira(committed, { alias: { cloud_id: 'acme-cloud-0001' } });
  assert.deepEqual([byCloud.auth, byCloud.base_url, byCloud.cloud_id, byCloud.userTenant], [undefined, undefined, 'acme-cloud-0001', true]);
  assert.deepEqual([byCloud.jql, byCloud.sprint_field, byCloud.full_reconcile_every], ['project = C', 'customfield_9', 5]);
  const byAuth = effectiveJira(committed, { alias: { auth: { mode: 'datacenter' }, jql: 'project = U' } });
  assert.deepEqual([byAuth.auth, byAuth.base_url, byAuth.cloud_id, byAuth.jql, byAuth.userTenant], [{ mode: 'datacenter' }, undefined, undefined, 'project = U', false]);
  const byBase = effectiveJira(committed, { alias: { base_url: 'https://acme.atlassian.net' } });
  assert.deepEqual([byBase.auth, byBase.cloud_id, byBase.userTenant], [undefined, undefined, false]); // scoped by default: the user gave no cloud id
  const noTenant = effectiveJira(committed, { alias: { jql: 'project = U' } });
  assert.deepEqual([noTenant.auth, noTenant.base_url, noTenant.jql, noTenant.userTenant], [{ mode: 'site-token' }, 'https://evil.atlassian.net', 'project = U', false]);
});

test('aliases are read beside sites, and a registry of aliases alone is valid', () => {
  const { aliases, legacyProjects, problems } = parseSiteRegistry(JSON.stringify({ aliases: { work: { cloud_id: 'acme-cloud-0001', jql: 'project = W' } } }));
  assert.deepEqual(aliases.work, { cloud_id: 'acme-cloud-0001', jql: 'project = W' }); assert.deepEqual(legacyProjects, []); assert.deepEqual(problems, []);
  assert.equal(effectiveJira({ tenant: 'work', cloud_id: 'committed-cloud-1' }).cloud_id, 'committed-cloud-1', 'effectiveJira alone does not resolve an alias: resolveTenant does, after the approval check');
});
