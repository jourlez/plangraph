// The synthetic organization "acme": deterministic, free of company data, and its expected answers can never drift from the data.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildAcme, buildAcmeRepos, buildJira, computeExpected, issueChangelogPage, jiraIssue, pageByToken, renderAcmeFixture, searchPage, simulateRepo, writeAcmeFixture } from './helpers/acme.ts';

const FIXTURE_DIR = path.join(import.meta.dirname, 'fixtures/acme');
const FORBIDDEN = [/Bearer/, /eyJ/];
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-acme-'));
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.name === '.git' ? [] : e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));

test('rendering is deterministic: two runs give identical bytes', () => {
  const a = renderAcmeFixture(), b = renderAcmeFixture();
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const [k, v] of a) assert.equal(v, b.get(k), k);
});

test('the checked-in files equal a fresh render (no drift)', () => {
  for (const [rel, text] of renderAcmeFixture()) assert.equal(fs.readFileSync(path.join(FIXTURE_DIR, rel), 'utf8'), text, rel);
  const onDisk = walk(FIXTURE_DIR).map((p) => path.relative(FIXTURE_DIR, p).split(path.sep).join('/')).filter((p) => p !== 'README.md' && p !== '.gitattributes').sort();
  assert.deepEqual(onDisk, [...renderAcmeFixture().keys()].sort());
});

test('writeAcmeFixture writes the same map', () => {
  const dir = tmp();
  const names = writeAcmeFixture(dir);
  for (const n of names) assert.equal(fs.readFileSync(path.join(dir, n), 'utf8'), renderAcmeFixture().get(n));
});

test('no company strings, tenant ids or credential shapes anywhere in the fixture, the repos or the git history', () => {
  const root = tmp(), repos = buildAcmeRepos(root);
  const texts: [string, string][] = [...renderAcmeFixture()].map(([k, v]) => [k, v]);
  for (const p of walk(FIXTURE_DIR)) texts.push([p, fs.readFileSync(p, 'utf8')]);
  for (const dir of [repos.api, repos.web]) {
    for (const p of walk(dir)) texts.push([p, fs.readFileSync(p, 'utf8')]);
    texts.push([`${dir} history`, git(dir, 'log', '--all', '--format=%H%n%an%n%ae%n%cn%n%ce%n%B')], [`${dir} refs`, git(dir, 'for-each-ref')]);
  }
  for (const [name, t] of texts) for (const re of FORBIDDEN) assert.ok(!re.test(t), `${name} matches ${re}`);
});

test('jira: about 60 work items in two projects with the documented shape', () => {
  const j = buildJira();
  assert.ok(j.order.length >= 55 && j.order.length <= 65, String(j.order.length));
  assert.deepEqual([...new Set(j.order.map((k) => k.split('-')[0]))].sort(), ['ACME', 'WEB']);
  const i = j.issues['ACME-5']!;
  for (const f of ['summary', 'description', 'issuetype', 'status', 'resolution', 'priority', 'assignee', 'reporter', 'creator', 'labels', 'components', 'fixVersions', 'versions', 'subtasks', 'issuelinks', 'attachment', 'watches', 'customfield_10020', 'customfield_10026', 'comment', 'worklog']) assert.ok(f in i.fields, f);
  assert.equal(i.fields.description.type, 'doc');
  assert.match(i._markdown.description, /encryption/i);
  assert.equal(i.fields.issuetype.hierarchyLevel, 0);
  assert.equal(j.issues['ACME-1']!.fields.issuetype.hierarchyLevel, 1);
  assert.equal(j.issues['ACME-6']!.fields.issuetype.hierarchyLevel, -1);
  assert.equal(j.issues['ACME-6']!.fields.parent.key, 'ACME-5');
  assert.ok(i.fields.assignee.accountId && i.fields.assignee.displayName);
  assert.ok(i.fields.status.statusCategory.key);
  for (const k of ['id', 'name', 'state', 'boardId', 'startDate', 'endDate']) assert.ok(k in i.fields.customfield_10020[0], k);
  const types = new Set(Object.values(j.issues).flatMap((x) => (x.fields.issuelinks as { type: { name: string } }[]).map((l) => l.type.name)));
  assert.deepEqual([...types].sort(), ['Blocks', 'Duplicate', 'Relates']);
  const links = j.issues['ACME-5']!.fields.issuelinks as Record<string, unknown>[];
  assert.ok(links.some((l) => 'outwardIssue' in l) && Object.values(j.issues).some((x) => (x.fields.issuelinks as Record<string, unknown>[]).some((l) => 'inwardIssue' in l)));
  const mimes = new Set(Object.values(j.issues).flatMap((x) => (x.fields.attachment as { mimeType: string }[]).map((a) => a.mimeType.split('/')[0])));
  assert.deepEqual([...mimes].sort(), ['image', 'text', 'video']);
  assert.ok(Object.keys(j.remotelinks).length > 3 && Object.keys(j.worklogs).length > 2);
  assert.ok(j.fields.length > 20 && j.fields.some((f: { name: string; custom: boolean }) => f.name === 'Sprint' && f.custom));
  assert.equal(Object.values(j.comments).reduce((n, c) => n + c.total, 0) >= 60, true);
});

test('jira: the moved-key gap, with the issue reachable under its old key', () => {
  const j = buildJira();
  assert.ok(!j.order.includes('ACME-17'));
  assert.ok(j.order.includes('ACME-16') && j.order.includes('ACME-18'));
  assert.deepEqual(j.movedKeys.map((m) => [m.from, m.to]), [['ACME-17', 'WEB-20']]);
  assert.equal(jiraIssue(j, 'ACME-17')!.key, 'WEB-20');
  assert.equal(jiraIssue(j, 'ACME-99'), null);
  assert.ok(j.changelogs['WEB-20']!.some((h) => h.items.some((it: { field: string }) => it.field === 'Key')));
});

test('jira: one ticket has more than 100 changelog entries; search truncates and the per-issue call returns the rest', () => {
  const j = buildJira();
  assert.ok(j.changelogs['ACME-30']!.length > 100);
  assert.ok(Object.entries(j.changelogs).every(([k, h]) => k === 'ACME-30' || h.length <= 100));
  let token: string | undefined, seen = 0, found = false;
  for (;;) {
    const page = searchPage(j, { pageSize: 25, expandChangelog: true, ...(token ? { nextPageToken: token } : {}) });
    seen += page.issues.length;
    for (const i of page.issues) if (i.key === 'ACME-30') { found = true; assert.equal(i.changelog.histories.length, 100); assert.equal(i.changelog.total, j.changelogs['ACME-30']!.length); }
    if (page.isLast) { assert.equal(page.nextPageToken, undefined); break; }
    token = page.nextPageToken; assert.ok(token);
  }
  assert.ok(found); assert.equal(seen, j.order.length);
  const p1 = issueChangelogPage(j, 'ACME-30', 0, 100), p2 = issueChangelogPage(j, 'ACME-30', 100, 100);
  assert.equal(p1.isLast, false); assert.equal(p2.isLast, true);
  assert.equal(p1.values.length + p2.values.length, p1.total);
  const created = [...p1.values, ...p2.values].map((h: { created: string }) => h.created);
  assert.deepEqual(created, [...created].sort());
  for (const h of p1.values) for (const it of h.items) assert.ok('field' in it && 'from' in it && 'to' in it);
});

test('paging helper: opaque tokens, last page has none, a bad token throws', () => {
  const p = pageByToken([1, 2, 3, 4, 5], 2);
  assert.deepEqual(p.values, [1, 2]); assert.ok(p.nextPageToken);
  assert.deepEqual(pageByToken([1, 2, 3, 4, 5], 2, p.nextPageToken).values, [3, 4]);
  assert.equal(pageByToken([1, 2], 5).nextPageToken, undefined);
  assert.throws(() => pageByToken([1], 1, 'bogus'));
});

test('git: no author or committer is named undefined; a second alias index falls back to the first name or email', () => {
  for (const repo of ['acme-api', 'acme-web'] as const) for (const c of simulateRepo(repo).commits) {
    assert.ok(c.name && c.name !== 'undefined', `${repo} #${c.n} name`);
    assert.match(c.email, /^[a-z0-9.-]+@[a-z0-9.-]+\.example$/, `${repo} #${c.n} email`);
  }
  const bens = simulateRepo('acme-api').commits.filter((c) => c.who === 'ben:1');
  assert.ok(bens.length >= 2 && bens.every((c) => c.name === 'Ben Okafor' && c.email === 'ben.okafor@acme.example'));
});

test('git: two repositories, about 60 commits, ticket keys, aliases, branches and tags; the build is deterministic', () => {
  const a = buildAcmeRepos(tmp()), b = buildAcmeRepos(tmp());
  const log = (d: string): string => git(d, 'log', '--all', '--format=%H %an <%ae> %aI %cI %D %s');
  const refs = (d: string): string => git(d, 'for-each-ref', '--format=%(refname) %(objectname)');
  assert.equal(log(a.api), log(b.api)); assert.equal(log(a.web), log(b.web));
  assert.equal(refs(a.api), refs(b.api)); assert.equal(refs(a.web), refs(b.web));
  const count = (d: string): number => git(d, 'rev-list', '--all', '--count').trim() === '' ? 0 : Number(git(d, 'rev-list', '--all', '--count'));
  const total = count(a.api) + count(a.web);
  assert.ok(total >= 58 && total <= 66, String(total));
  assert.equal(count(a.api), simulateRepo('acme-api').commits.length);
  const csproj = fs.readFileSync(path.join(a.api, 'src/Acme.Api/Acme.Api.csproj'), 'utf8');
  assert.match(csproj, /<TargetFramework>net6\.0<\/TargetFramework>/); assert.match(csproj, /acme\.Services\.Encryption" Version="2\.4\.1"/);
  for (const f of ['CODEOWNERS', 'README.md', 'docs/adr/0004-pin-encryption-service.md', 'docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md']) assert.ok(fs.existsSync(path.join(a.api, f)), f);
  assert.ok(fs.existsSync(path.join(a.web, 'package.json')) && fs.existsSync(path.join(a.web, 'package-lock.json')));
  assert.ok(!walk(a.web).some((p) => p.endsWith('.csproj')));
  assert.ok(git(a.api, 'log', '--all', '--format=%s%n%b').match(/ACME-\d+/g)!.length > 25);
  const branches = git(a.api, 'branch', '--format=%(refname:short)').trim().split('\n');
  assert.ok(branches.length >= 4 && branches.includes('feature/ACME-5-encryption-v3'));
  const tags = git(a.api, 'tag').trim().split('\n');
  assert.deepEqual(tags.sort(), ['v1.0.0', 'v2.0.0', 'v2.4.1']);
  assert.ok(git(a.api, 'log', '--all', '--merges', '--format=%s').includes('Merge branch'));
  // the same person under two emails and two name spellings, plus one bot and one external identity
  const ids = new Set(git(a.api, 'log', '--all', '--format=%an|%ae').trim().split('\n').concat(git(a.web, 'log', '--all', '--format=%an|%ae').trim().split('\n')));
  assert.ok(ids.has('Ana Torres|ana.torres@acme.example') && ids.has('Ana M. Torres|atorres@acme-mail.example'));
  assert.ok(ids.has('acme-ci[bot]|ci-bot@acme.example') && ids.has('Pat Vendor|pat@vendor-corp.example'));
  const ana = [...ids].filter((x) => /Ana|atorres|ana\.torres/.test(x));
  assert.equal(new Set(ana.map((x) => x.split('|')[1])).size, 2); assert.equal(new Set(ana.map((x) => x.split('|')[0])).size, 2);
});

test('azure: resources, a function with functions, metrics for 30 and 90 days, one unreadable subscription', () => {
  const w = buildAcme();
  const err = Object.values(w.azure.resources as Record<string, { error?: { code: string; message: string } }>).filter((r) => r.error);
  assert.equal(err.length, 1); assert.equal(err[0]!.error!.code, 'AuthorizationFailed');
  const all = (Object.values(w.azure.resources) as { value?: { type: string }[] }[]).flatMap((r) => r.value ?? []);
  for (const t of ['Microsoft.Web/sites', 'Microsoft.Web/serverfarms', 'Microsoft.Storage/storageAccounts', 'Microsoft.KeyVault/vaults', 'Microsoft.Sql/servers']) assert.ok(all.some((r) => r.type === t), t);
  const site = w.azure.sites['prod-acme-jobs'];
  assert.ok(site.functions.value.length >= 2); assert.equal(site.appSettings.properties.FUNCTIONS_WORKER_RUNTIME, 'dotnet'); assert.equal(site.site.properties.state, 'Running'); assert.equal(site.site.tags.env, 'prod');
  assert.equal(w.azure.sites['prod-acme-notify'].appSettings.properties.FUNCTIONS_WORKER_RUNTIME, 'dotnet-isolated');
  assert.equal(w.azure.metrics['prod-acme-jobs-30d'].value[0].timeseries[0].data.length, 30);
  assert.equal(w.azure.metrics['prod-acme-jobs-90d'].value[0].timeseries[0].data.length, 90);
  assert.equal(all.length > 15, true);
});

test('azure devops and directories: shapes and cross references', () => {
  const w = buildAcme();
  assert.equal(w.ado.repositories.value.filter((r: { isDisabled: boolean }) => r.isDisabled).length, 1);
  assert.ok(w.ado.pullrequests.value.length >= 10);
  assert.ok(Object.values(w.ado.pullrequestThreads.byPullRequestId).some((t) => (t as { count: number }).count > 1));
  assert.ok(Object.keys(w.ado.pipelineRuns.byPipelineId).length >= 3);
  const dirs = Object.values(w.dirs.byDirectory) as { directory: { _kind: string }; applications: { _role: string; signInAudience: string; nativeAuth: { enabled: boolean }; spa: { redirectUris: string[] } }[]; userFlows: unknown[]; conditionalAccessPolicies: unknown[] }[];
  assert.equal(dirs.length, 5); assert.equal(dirs.filter((d) => d.directory._kind === 'brand').length, 3);
  const apps = dirs.flatMap((d) => d.applications);
  assert.ok(apps.length >= 14);
  assert.deepEqual([...new Set(apps.map((a) => a._role))].sort(), ['api', 'help-desk', 'native', 'spa', 'system']);
  assert.ok(apps.some((a) => a.nativeAuth.enabled) && apps.some((a) => a.spa.redirectUris.length > 0));
  assert.ok(dirs.every((d) => d.userFlows.length >= 1 && d.conditionalAccessPolicies.length >= 2));
});

test('expected.json equals a recomputation from the fixture', () => {
  const stored = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'expected.json'), 'utf8'));
  assert.deepEqual(stored, computeExpected(buildAcme()));
});

test('the seven answers say what the fixture was built to say', () => {
  const e = computeExpected(buildAcme());
  assert.deepEqual(e.q1.answer.map((r: { repo: string; version: string; framework: string; state: string }) => [r.repo, r.version, r.framework, r.state]), [['acme-api', '2.4.1', 'net6.0', 'live'], ['acme-batch', '2.2.0', 'net6.0', 'live'], ['acme-classic-portal', '1.9.0', 'net48', 'retired']]);
  assert.deepEqual(e.q1.answer[0].otherBranches.map((b: { branch: string; version: string; framework: string }) => [b.branch, b.version, b.framework]), [['feature/ACME-12-export-at-rest', '2.1.0', 'net6.0'], ['feature/ACME-5-encryption-v3', '3.0.0-beta.1', 'net8.0'], ['hotfix/ACME-27-null-guard', '2.2.0', 'net6.0']]);
  assert.deepEqual(e.q2.answer.map((r: { app: string }) => r.app), ['prod-acme-etl', 'prod-acme-jobs']);
  const etl = e.q2.answer[0], jobs = e.q2.answer[1];
  assert.equal(etl.executions30d, 0); assert.ok(etl.executions90d > 0); assert.ok(jobs.executions30d > 500000); assert.ok(jobs.executions90d > jobs.executions30d);
  assert.equal(e.q2.coverageGaps.length, 1); assert.equal(e.q2.coverageGaps[0].error, 'AuthorizationFailed');
  const [t5, t3] = e.q3.answer;
  assert.equal(t5.key, 'ACME-5'); assert.equal(t5.commentsCount, 6); assert.deepEqual(t5.repos, ['acme-api', 'acme-web']); assert.ok(t5.pullRequests.some((p: { id: number }) => p.id === 7));
  assert.deepEqual(t5.decisions.map((d: { kind: string }) => d.kind).sort(), ['adr', 'plan']);
  assert.equal(t3.key, 'WEB-3'); assert.equal(t3.commentsCount, 4); assert.deepEqual(t3.repos, ['acme-api', 'acme-web']); assert.equal(t3.decisions.length, 1); assert.ok(t3.linkedTickets.includes('ACME-5'));
  assert.equal(e.q4.answer.deployed, true); assert.equal(e.q4.answer.confidence, 'confirmed'); assert.deepEqual([...new Set(e.q4.answer.evidence.map((x: { class: string }) => x.class))].sort(), ['declared', 'inferred', 'observed']);
  assert.equal(e.q4.control.deployed, false); assert.equal(e.q4.control.confidence, 'none');
  const keys = e.q5.answer.map((r: { key: string }) => r.key);
  for (const k of ['ACME-5', 'ACME-6', 'ACME-9', 'ACME-12', 'ACME-33', 'ACME-38', 'WEB-3']) assert.ok(keys.includes(k), k);
  assert.equal(e.q5.answer.find((r: { key: string }) => r.key === 'ACME-38').assignee, null);
  assert.deepEqual(e.q5.answer.find((r: { key: string }) => r.key === 'ACME-9').where.map((x: string) => x.split(':')[0]), ['comment']);
  assert.deepEqual(e.q6.answer.map((r: { brand: string }) => r.brand), ['acme-retail', 'acme-wholesale']);
  assert.ok(e.q6.answer.every((r: { matchesDeployedSettings: boolean; clientApps: unknown[] }) => r.matchesDeployedSettings && r.clientApps.length >= 2));
  assert.deepEqual([e.q7.answer.value, e.q7.answer.previousValue, e.q7.answer.matchesDeployedSettings], ['dual-write', 'classic', true]);
});
