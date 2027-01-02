// The `sources` and `identity` keys of config.json (lib/sources/config.ts): what they accept, what they default to, and that a problem names the key and never the value.
import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCE_IDS, parseSourcesConfig } from '../lib/sources/config.ts';

const G1 = '875e4e61-beb3-4392-a4b7-f207d0a83614', G2 = '8C5F4EA9-4050-4861-A8D9-9A9F2D3178E8', G3 = '11111111-2222-3333-4444-555555555555';

test('no keys at all: nothing configured, the most private identity policy, no problem', () => {
  for (const cfg of [undefined, null, {}, [], 'x', { sources: {} }]) {
    const p = parseSourcesConfig(cfg);
    assert.deepEqual(p.sources, {});
    assert.deepEqual(p.problems, []);
    assert.equal(p.identity.storeIdentifiers, false);
    assert.deepEqual(p.identity.config, {});
    assert.deepEqual(p.identity.overrides, {});
  }
  assert.deepEqual([...SOURCE_IDS], ['jira', 'git', 'docs', 'settings', 'openapi', 'sql', 'catalog', 'symbols', 'confluence', 'sharepoint', 'ado', 'github', 'azure', 'entra']);
});

test('a complete configuration: snake_case keys become the settings the adapters take', () => {
  const p = parseSourcesConfig({
    sources: {
      jira: { site_url: 'https://acme.atlassian.net/', projects: ['ACME', 'WEB'], remote_links: false, reconcile: true, overlap_minutes: 20 },
      git: { roots: ['../clones'], stats: 'files', projects: ['ACME'], tracker: 'jira' },
      docs: { roots: ['docs-clones'], max_docs: 50, max_text_bytes: 4096, text_kinds: ['adr', 'readme'], last_modified: false },
      ado: { org: 'acme', projects: ['platform'], branch_stats: false, definitions: true, caps: { threads: 10, comments_per_thread: 20, comment_chars: 300, commits_per_pr: 40, recent_runs: 5, definition_bytes: 1024, description_chars: 500 }, keys: { pattern: '\\b[A-Z]{2,5}-\\d+\\b', tracker: 'jira', ignore: ['UTF', 'ISO'] } },
      azure: { subscriptions: [G2, G1, G1], env_rules: [{ match: 'tag', tag: 'env', pattern: '^prd$', env: 'prod' }, { match: 'group', pattern: 'test', env: 'nonprod' }], concurrency: 2 },
      entra: { tenants: [{ tenant: G3.toUpperCase(), label: 'Acme retail', brand: 'retail', env: 'prod', status: 'active', kind: 'customer', roles: { [G1.toUpperCase()]: 'spa' } }] },
    },
    identity: { store_identifiers: true, domains: ['acme.example'], bot_patterns: ['^ci-'], generic_local_parts: ['info'], merge: [['a@x.example', 'b@x.example']], keep_separate: [['c', 'd']], external: ['pat'], bot: ['ci'] },
  });
  assert.deepEqual(p.problems, []);
  assert.deepEqual(p.sources.jira, { siteUrl: 'https://acme.atlassian.net', projects: ['ACME', 'WEB'], remoteLinks: false, reconcile: true, overlapMinutes: 20 });
  assert.deepEqual(p.sources.git, { roots: ['../clones'], stats: 'files', projects: ['ACME'], tracker: 'jira' });
  assert.deepEqual(p.sources.docs, { roots: ['docs-clones'], maxDocs: 50, maxTextBytes: 4096, textKinds: ['adr', 'readme'], lastModified: false });
  assert.deepEqual(p.sources.ado, { org: 'acme', projects: ['platform'], branchStats: false, definitions: true, caps: { threads: 10, commentsPerThread: 20, commentChars: 300, commitsPerPr: 40, recentRuns: 5, definitionBytes: 1024, descriptionChars: 500 }, keys: { pattern: '\\b[A-Z]{2,5}-\\d+\\b', tracker: 'jira', ignore: ['UTF', 'ISO'] } });
  assert.deepEqual(p.sources.azure, { subscriptions: [G1, G2.toLowerCase()].sort(), envRules: [{ match: 'tag', pattern: '^prd$', env: 'prod', tag: 'env' }, { match: 'group', pattern: 'test', env: 'nonprod' }], concurrency: 2 });
  assert.deepEqual(p.sources.entra?.tenants, [{ tenant: G3, label: 'Acme retail', brand: 'retail', env: 'prod', status: 'active', kind: 'customer', roles: { [G1]: 'spa' } }]);
  assert.equal(p.identity.storeIdentifiers, true);
  assert.deepEqual(p.identity.config, { domains: ['acme.example'], botPatterns: ['^ci-'], genericLocalParts: ['info'] });
  assert.deepEqual(p.identity.overrides, { merge: [['a@x.example', 'b@x.example']], keepSeparate: [['c', 'd']], external: ['pat'], bot: ['ci'] });
});

test('an empty section is a configured source (git and docs need none), an absent one is not', () => {
  const p = parseSourcesConfig({ sources: { git: {}, jira: {} } });
  assert.deepEqual(p.problems, []);
  assert.deepEqual(Object.keys(p.sources).sort(), ['git', 'jira']);
});

test('a typo is a problem, not a setting that silently does nothing: unknown keys are named at every level', () => {
  const p = parseSourcesConfig({ sources: { jra: {}, git: { rots: [] }, azure: { subscriptions: [G1], env_rules: [{ match: 'name', pattern: 'x', env: 'dev', colour: 1 }] }, entra: { tenants: [{ tenant: G3, brnd: 'x' }], extra: 1 } }, identity: { store_identifier: true } });
  assert.deepEqual(p.problems.map((x) => x.split(':')[0]).sort(), ['identity.store_identifier', 'sources.azure.env_rules[0].colour', 'sources.entra.extra', 'sources.entra.tenants[0].brnd', 'sources.git.rots', 'sources.jra']);
});

test('every bad value is refused with the key path, and the value is never echoed', () => {
  const SECRET = 'S3CR3T-VALUE-ECHO';
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ sources: SECRET }, 'sources'], [{ sources: { jira: SECRET } }, 'sources.jira'],
    [{ sources: { jira: { site_url: `http://${SECRET}.example` } } }, 'sources.jira.site_url'],
    [{ sources: { jira: { site_url: `https://user:${SECRET}@acme.atlassian.net` } } }, 'sources.jira.site_url'],
    [{ sources: { jira: { site_url: `https://acme.atlassian.net/${SECRET}` } } }, 'sources.jira.site_url'],
    [{ sources: { jira: { site_url: `https://acme.atlassian.net:8443` } } }, 'sources.jira.site_url'],
    [{ sources: { jira: { projects: [SECRET.toLowerCase()] } } }, 'sources.jira.projects[0]'],
    [{ sources: { jira: { projects: SECRET } } }, 'sources.jira.projects'],
    [{ sources: { jira: { remote_links: SECRET } } }, 'sources.jira.remote_links'],
    [{ sources: { jira: { overlap_minutes: -1 } } }, 'sources.jira.overlap_minutes'],
    [{ sources: { git: { stats: SECRET } } }, 'sources.git.stats'],
    [{ sources: { git: { roots: [5] } } }, 'sources.git.roots[0]'],
    [{ sources: { git: { roots: [`a${'\0'}${SECRET}`] } } }, 'sources.git.roots[0]'],
    [{ sources: { git: { tracker: SECRET } } }, 'sources.git.tracker'],
    [{ sources: { docs: { text_kinds: [SECRET] } } }, 'sources.docs.text_kinds[0]'],
    [{ sources: { docs: { max_docs: 0 } } }, 'sources.docs.max_docs'],
    [{ sources: { ado: {} } }, 'sources.ado.org'],
    [{ sources: { ado: { org: `${SECRET} !` } } }, 'sources.ado.org'],
    [{ sources: { ado: { org: 'acme', caps: { threads: 0 } } } }, 'sources.ado.caps.threads'],
    [{ sources: { ado: { org: 'acme', caps: { threads: 1_000_000 } } } }, 'sources.ado.caps.threads'],
    [{ sources: { ado: { org: 'acme', caps: { thread: 5 } } } }, 'sources.ado.caps.thread'],
    [{ sources: { ado: { org: 'acme', keys: { pattern: '(a+)+$' } } } }, 'sources.ado.keys.pattern'],
    [{ sources: { ado: { org: 'acme', keys: { tracker: SECRET } } } }, 'sources.ado.keys.tracker'],
    [{ sources: { ado: { org: 'acme', keys: { ignore: [SECRET.toLowerCase()] } } } }, 'sources.ado.keys.ignore[0]'],
    [{ sources: { azure: {} } }, 'sources.azure.subscriptions'],
    [{ sources: { azure: { subscriptions: [] } } }, 'sources.azure.subscriptions'],
    [{ sources: { azure: { subscriptions: [SECRET] } } }, 'sources.azure.subscriptions[0]'],
    [{ sources: { azure: { subscriptions: [G1], concurrency: 99 } } }, 'sources.azure.concurrency'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: SECRET, pattern: 'x', env: 'dev' }] } } }, 'sources.azure.env_rules[0].match'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: 'name', pattern: '(a+)+$', env: 'dev' }] } } }, 'sources.azure.env_rules[0].pattern'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: 'name', pattern: '(', env: 'dev' }] } } }, 'sources.azure.env_rules[0].pattern'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: 'name', pattern: 'x', env: SECRET }] } } }, 'sources.azure.env_rules[0].env'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: 'tag', pattern: 'x', env: 'dev' }] } } }, 'sources.azure.env_rules[0].tag'],
    [{ sources: { azure: { subscriptions: [G1], env_rules: [{ match: 'name', tag: 'x', pattern: 'x', env: 'dev' }] } } }, 'sources.azure.env_rules[0].tag'],
    [{ sources: { entra: {} } }, 'sources.entra.tenants'],
    [{ sources: { entra: { tenants: [{ tenant: SECRET }] } } }, 'sources.entra.tenants[0].tenant'],
    [{ sources: { entra: { tenants: [{ tenant: G3, status: SECRET }] } } }, 'sources.entra.tenants[0].status'],
    [{ sources: { entra: { tenants: [{ tenant: G3, roles: { [SECRET]: 'spa' } }] } } }, 'sources.entra.tenants[0].roles'],
    [{ sources: { entra: { tenants: [{ tenant: G3, roles: { [G1]: `${SECRET}!` } }] } } }, `sources.entra.tenants[0].roles.${G1}`],
    [{ sources: { entra: { tenants: [{ tenant: G3 }, { tenant: G3.toUpperCase() }] } } }, 'sources.entra.tenants'],
    [{ identity: SECRET }, 'identity'], [{ identity: { store_identifiers: SECRET } }, 'identity.store_identifiers'],
    [{ identity: { domains: [SECRET] } }, 'identity.domains[0]'], [{ identity: { bot_patterns: ['(a+)+$'] } }, 'identity.bot_patterns[0]'],
    [{ identity: { merge: [['a']] } }, 'identity.merge[0]'], [{ identity: { merge: [['a', 5]] } }, 'identity.merge[0]'], [{ identity: { external: [''] } }, 'identity.external[0]'],
  ];
  for (const [cfg, path] of cases) {
    const p = parseSourcesConfig(cfg);
    assert.ok(p.problems.some((x) => x.startsWith(`${path}:`)), `${path}: ${JSON.stringify(p.problems)}`);
    assert.ok(!p.problems.some((x) => x.includes(SECRET)), `the value leaked: ${JSON.stringify(p.problems)}`);
  }
});

test('lists are bounded', () => {
  const p = parseSourcesConfig({ sources: { git: { roots: Array.from({ length: 51 }, (_, i) => `r${i}`) }, jira: { projects: Array.from({ length: 501 }, (_, i) => `P${i + 10}`) } } });
  assert.deepEqual(p.problems.map((x) => x.split(':')[0]).sort(), ['sources.git.roots', 'sources.jira.projects']);
});

test('a site address with a query or a fragment, or that is not an address at all, is refused; a regular expression that is not text is refused without being compiled', () => {
  for (const url of ['https://acme.atlassian.net/?q=1', 'https://acme.atlassian.net/#top', 'not an address', 5]) {
    const p = parseSourcesConfig({ sources: { jira: { site_url: url } } });
    assert.ok(p.problems.some((x) => x.startsWith('sources.jira.site_url:')), `${String(url)}: ${JSON.stringify(p.problems)}`);
    assert.equal(p.sources.jira?.siteUrl, undefined);
  }
  for (const bad of [5, '', 'x'.repeat(201), 'a\u0001b']) {
    const p = parseSourcesConfig({ sources: { ado: { org: 'acme', keys: { pattern: bad } } } });
    assert.ok(p.problems.some((x) => x.startsWith('sources.ado.keys.pattern:')), JSON.stringify(p.problems));
    assert.equal(p.sources.ado?.keys?.pattern, undefined, 'a refused pattern is not kept');
  }
});

test('an environment rule must be an object and must say what it matches and which environment it sets; a tenant entry must be an object', () => {
  const p = parseSourcesConfig({ sources: { azure: { subscriptions: [G1], env_rules: [5, { pattern: 'x' }, { match: 'name', pattern: 'x' }, { match: 'name', env: 'dev' }] }, entra: { tenants: ['text', 7, { tenant: G3 }] } } });
  assert.deepEqual(p.problems, [
    'sources.azure.env_rules[0]: must be an object',
    'sources.azure.env_rules[1].match: is required',
    'sources.azure.env_rules[1].env: is required',
    'sources.azure.env_rules[2].env: is required',
    'sources.azure.env_rules[3].pattern: must be a regular expression of at most 200 characters',
    'sources.entra.tenants[0]: must be an object',
    'sources.entra.tenants[1]: must be an object',
  ]);
  assert.deepEqual(p.sources.azure?.envRules, [], 'no incomplete rule is kept');
  const roles = parseSourcesConfig({ sources: { entra: { tenants: [{ tenant: G3, roles: 'spa' }] } } });
  assert.deepEqual(roles.problems, ['sources.entra.tenants[0].roles: must be an object of client id to role']);
  assert.deepEqual(p.sources.entra?.tenants, [{ tenant: G3 }], 'the valid tenant is kept');
});

test('openapi: a spec entry may name its provider and a prefix clients leave out; aspnet_routes names providers to read', () => {
  const ok = parseSourcesConfig({ sources: { openapi: { specs: ['a.json', { path: 'b.json', provider: 'orders-api', strip_prefix: '/api' }], aspnet_routes: [{ provider: 'billing-api', strip_prefix: 'api/' }, { provider: 'x' }] } } });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.sources.openapi, { specs: ['a.json', { path: 'b.json', provider: 'orders-api', stripPrefix: '/api' }], aspnetRoutes: [{ provider: 'billing-api', stripPrefix: '/api' }, { provider: 'x' }] });
  const bad = parseSourcesConfig({ sources: { openapi: { specs: [{ provider: 'x', extra: 1 }, 5, { path: 'a.json', strip_prefix: 'SECRET VALUE?' }], aspnet_routes: [{ strip_prefix: '/api' }, 'billing-api'] } } });
  const msg = bad.problems.join('\n');
  for (const at of ['specs[0].path', 'specs[0].extra', 'specs[1]', 'specs[2].strip_prefix', 'aspnet_routes[0].provider', 'aspnet_routes[1]']) assert.ok(msg.includes(`sources.openapi.${at}`), at);
  assert.equal(msg.includes('SECRET'), false);
});
