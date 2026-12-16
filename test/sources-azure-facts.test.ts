// The pure parts of the Azure source (lib/sources/azure/env.ts, facts.ts): environment classification, runtime and configuration facts,
// tags, metric sums, ARM ids and repository references.
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyEnv, envWordIn } from '../lib/sources/azure/env.ts';
import { canonicalType, cleanTags, defaultRepoId, executionSummary, parentArmId, parseArmId, repoFromUrl, runtimeOf, siteConfig, toTime } from '../lib/sources/azure/facts.ts';

test('environment: organization rules first, then tags, resource group, resource name, subscription name; the rule names how sure it is', () => {
  assert.deepEqual(classifyEnv({ name: 'api', tags: { Environment: 'Production' } }), { env: 'prod', detail: 'prod', rule: 'deterministic:tag:environment' });
  assert.deepEqual(classifyEnv({ name: 'api', tags: { env: 'uat' } }), { env: 'nonprod', detail: 'uat', rule: 'deterministic:tag:env' });
  assert.deepEqual(classifyEnv({ name: 'api', tags: { env: 'nonprod' } }), { env: 'nonprod', detail: 'nonprod', rule: 'deterministic:tag:env' });
  assert.deepEqual(classifyEnv({ name: 'x', group: 'rg-acme-prod' }), { env: 'prod', detail: 'prod', rule: 'inferred:resource-group-name:prod' });
  assert.deepEqual(classifyEnv({ name: 'QA-acme-jobs', group: 'rg-misc' }), { env: 'nonprod', detail: 'qa', rule: 'inferred:resource-name:qa' });
  assert.deepEqual(classifyEnv({ name: 'x', group: 'rg-misc', subscriptionName: 'SD Depository DevTest' }), { env: 'nonprod', detail: 'dev', rule: 'inferred:subscription-name:dev' });
  assert.deepEqual(classifyEnv({ name: 'acmeprodstore001', group: 'rg-x', subscriptionName: 'SD Depository' }), { env: 'unknown' });
  // the tag beats the name: a deterministic declaration is stronger than a word in a name
  assert.equal(classifyEnv({ name: 'prod-thing', tags: { env: 'dev' } }).rule, 'deterministic:tag:env');
  // an unrecognized tag value decides nothing, the name still can
  assert.equal(classifyEnv({ name: 'prod-thing', tags: { env: 'blue' } }).rule, 'inferred:resource-name:prod');
  // organization rules win over everything, in order
  const rules = [{ match: 'group', pattern: '^rg-core-', env: 'prod' }, { match: 'tag', tag: 'Tier', pattern: '^gold$', env: 'prod' }, { match: 'subscription', pattern: 'sandbox', env: 'sandbox' }] as const;
  assert.deepEqual(classifyEnv({ name: 'qa-a', group: 'rg-core-1', tags: { env: 'qa' } }, rules), { env: 'prod', detail: 'prod', rule: 'deterministic:config-group' });
  assert.equal(classifyEnv({ name: 'a', tags: { tier: 'gold' } }, rules).rule, 'deterministic:config-tag:tier');
  assert.equal(classifyEnv({ name: 'a', subscriptionName: 'Team Sandbox' }, rules).env, 'nonprod');
  assert.equal(classifyEnv({ name: 'a-prod' }, [{ match: 'name', pattern: '([', env: 'dev' }]).rule, 'inferred:resource-name:prod', 'a broken pattern decides nothing');
});

test('environment words: whole tokens only, digits allowed, camelCase split, two different words decide nothing', () => {
  assert.equal(envWordIn('prod-acme-api'), 'prod');
  assert.equal(envWordIn('st-api-prod1'), 'prod');
  assert.equal(envWordIn('idm-staging12'), 'staging');
  assert.equal(envWordIn('rgAcmeProd'), 'prod');
  assert.equal(envWordIn('latest-contest-product'), null, 'words that merely contain prod or test are not environments');
  assert.equal(envWordIn('prod-copy-qa'), null);
  assert.equal(envWordIn('prod-and-production'), 'prod', 'two spellings of one environment agree');
  assert.equal(envWordIn('sbx-1'), 'sandbox');
});

test('runtime: Linux stack strings, Windows version fields, and the worker model from the functions language, never from app settings', () => {
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'DOTNET-ISOLATED|8.0' }, { functionApp: true }), { runtime: { stack: 'dotnet', version: '8.0', model: 'isolated' }, modelSource: 'linuxFxVersion' });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'DOTNET|6.0' }, { functionApp: true }), { runtime: { stack: 'dotnet', version: '6.0', model: 'in-process' }, modelSource: 'linuxFxVersion' });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'DOTNETCORE|6.0' }, { functionApp: false }), { runtime: { stack: 'dotnet', version: '6.0' } });
  assert.deepEqual(runtimeOf({ linuxFxVersion: 'NODE|18-lts' }, { functionApp: false }), { runtime: { stack: 'node', version: '18-lts' } });
  assert.deepEqual(runtimeOf({ nodeVersion: '~18', netFrameworkVersion: 'v4.0' }, { functionApp: true }), { runtime: { stack: 'node', version: '18' } });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v6.0' }, { functionApp: true, functionLanguage: 'DotNetAssembly' }), { runtime: { stack: 'dotnet', version: '6.0', model: 'in-process' }, modelSource: 'functions-language' });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v8.0' }, { functionApp: true, functionLanguage: 'dotnet-isolated' }), { runtime: { stack: 'dotnet', version: '8.0', model: 'isolated' }, modelSource: 'functions-language' });
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v6.0' }, { functionApp: true }), { runtime: { stack: 'dotnet', version: '6.0' } }, 'the model stays unknown');
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v6.0' }, { functionApp: false, functionLanguage: 'DotNetAssembly' }), { runtime: { stack: 'dotnet', version: '6.0' } }, 'a web app has no worker model');
  assert.deepEqual(runtimeOf({ netFrameworkVersion: 'v4.0' }, { functionApp: false }), {}, 'v4.0 is the default of every Windows app and says nothing');
  assert.deepEqual(runtimeOf(undefined, { functionApp: true }), {});
});

test('site configuration: only whitelisted, plain, non-secret keys; https_only comes from the site', () => {
  const cfg = siteConfig({ alwaysOn: true, ftpsState: 'Disabled', minTlsVersion: '1.2', numberOfWorkers: 2, linuxFxVersion: 'DOTNETCORE|6.0', connectionStrings: [{ name: 'x' }], appSettings: { A: 'b' }, scmType: 'None', publishingPassword: 'hunter2', nodeVersion: 'a b; rm -rf', defaultDocuments: ['index.html'] }, true);
  assert.deepEqual(cfg, { always_on: true, ftps_state: 'Disabled', https_only: true, linux_fx_version: 'DOTNETCORE|6.0', min_tls_version: '1.2', number_of_workers: 2, scm_type: 'None' });
  assert.equal(JSON.stringify(cfg).includes('hunter2'), false);
  assert.equal(siteConfig(undefined, undefined), undefined);
});

test('tags: secret-named tags are dropped, email values are replaced, the rest is kept sorted', () => {
  assert.deepEqual(cleanTags({ owner: 'platform', author: 'dara@acme.example', apiKey: 'abc', 'client-secret': 'x', 'hidden-link: /a/b': 'c', env: 'prod', n: 3 }), { 'hidden-link: /a/b': 'c', author: '[email omitted]', env: 'prod', owner: 'platform' });
  assert.equal(cleanTags({ password: 'x' }), undefined);
  assert.equal(cleanTags(null), undefined);
});

test('ARM ids: subscription, group, type chain; a child resource has a parent id', () => {
  const slot = '/subscriptions/ABC/resourceGroups/Rg-1/providers/Microsoft.Web/sites/app1/slots/stg';
  assert.deepEqual(parseArmId(slot), { subscription: 'abc', group: 'Rg-1', provider: 'Microsoft.Web', types: ['sites', 'slots'], names: ['app1', 'stg'] });
  assert.equal(parentArmId(slot), '/subscriptions/ABC/resourceGroups/Rg-1/providers/Microsoft.Web/sites/app1');
  assert.equal(parentArmId('/subscriptions/a/resourceGroups/g/providers/Microsoft.Sql/servers/s/databases/d'), '/subscriptions/a/resourceGroups/g/providers/Microsoft.Sql/servers/s');
  assert.equal(parentArmId('/subscriptions/a/resourceGroups/g/providers/Microsoft.Web/sites/x'), null);
  assert.equal(canonicalType('microsoft.insights/components'), 'Microsoft.Insights/components');
  assert.equal(canonicalType('Vendor.Thing/things'), 'Vendor.Thing/things');
});

test('times: any ISO text with an offset becomes UTC with Z; nonsense is undefined', () => {
  assert.equal(toTime('2025-05-28T22:52:24.437921+00:00'), '2025-05-28T22:52:24.437Z');
  assert.equal(toTime('2026-06-03T09:00:00.000Z'), '2026-06-03T09:00:00.000Z');
  assert.equal(toTime('2026-06-03T09:00:00'), '2026-06-03T09:00:00.000Z');
  assert.equal(toTime('not a time'), undefined);
  assert.equal(toTime(5), undefined);
});

test('executions: only the 30 days before now count (the service keeps about 31), last_active is the latest day with a count, no series is undefined', () => {
  const now = new Date('2026-12-15T12:00:00Z'), day = (n: number): string => new Date(Date.parse('2026-12-15T00:00:00Z') - n * 86_400_000).toISOString();
  const pts = Array.from({ length: 31 }, (_, i) => ({ timeStamp: day(30 - i), total: i === 0 ? 1000 : i === 30 ? 0 : 10 }));
  const body = { value: [{ timeseries: [{ data: pts }] }] };
  assert.deepEqual(executionSummary(body, now), { executions_30d: 290, window_days: 30, last_active: day(1).slice(0, 10) });
  assert.equal(executionSummary({ value: [] }, now), undefined);
  assert.equal(executionSummary({ value: [{ timeseries: [{ data: [{ timeStamp: day(80), total: 5 }] }] }] }, now), undefined, 'a point outside the window is not a window');
  assert.deepEqual(executionSummary({ value: [{ timeseries: [{ data: [{ timeStamp: day(2), total: 0 }] }] }] }, now), { executions_30d: 0, window_days: 30 });
});

test('repositories: Azure DevOps and GitHub URLs are recognized, credentials in a URL are dropped, other hosts are not repositories', () => {
  const ado = repoFromUrl('https://acme-org:SECRETTOKEN@dev.azure.com/acme/Platform%20Apis/_git/Acme.Api');
  assert.deepEqual(ado, { host: 'azure-devops', org: 'acme', project: 'Platform Apis', repo: 'Acme.Api', url: 'https://dev.azure.com/acme/Platform%20Apis/_git/Acme.Api' });
  assert.equal(JSON.stringify(ado).includes('SECRETTOKEN'), false);
  assert.equal(defaultRepoId(ado!), 'azure-devops/acme/platform-apis/acme.api');
  assert.deepEqual(repoFromUrl('https://acme.visualstudio.com/Proj/_git/repo1'), { host: 'azure-devops', org: 'acme', project: 'Proj', repo: 'repo1', url: 'https://acme.visualstudio.com/Proj/_git/repo1' });
  const gh = repoFromUrl('https://github.com/Acme/web.git');
  assert.equal(defaultRepoId(gh!), 'github/acme/web');
  assert.equal(repoFromUrl('https://gitlab.example/a/b'), null);
  assert.equal(repoFromUrl('acme-api'), null);
  assert.equal(repoFromUrl('ssh://git@github.com/a/b'), null);
  assert.equal(repoFromUrl('https://dev.azure.com/acme/_git/only'), null);
});
