import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = path.resolve('bin/plangraph');
function run(dir: string, env: Record<string, string>, args: string[]) {
  const clean = { PATH: process.env.PATH, HOME: dir, ...env };
  return spawnSync(process.execPath, [BIN, ...args], { cwd: dir, env: clean, encoding: 'utf8' });
}
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-doctor-jira-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  assert.equal(run(dir, {}, ['setup', 'init']).status, 0);
  return dir;
}
const cfgPath = (dir: string) => path.join(dir, '.plangraph', 'config.json');
const setJira = (dir: string, jira: unknown) => { const c = JSON.parse(fs.readFileSync(cfgPath(dir), 'utf8')); c.jira = jira; fs.writeFileSync(cfgPath(dir), JSON.stringify(c)); };
const jiraLine = (r: { stdout: string }) => r.stdout.split('\n').find((l) => l.startsWith('jira:')) || '';

test('doctor says jira is not configured when the config is empty', () => {
  const dir = repo();
  assert.match(jiraLine(run(dir, {}, ['setup', 'doctor'])), /^jira: not configured/);
});

test('doctor reports credential presence without printing any secret', () => {
  const dir = repo();
  setJira(dir, { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net', jql: 'project = ABC' });
  const none = jiraLine(run(dir, {}, ['setup', 'doctor']));
  assert.match(none, /NO credential bound to acme\.atlassian\.net/);
  const secret = 'tok-SECRET-123';
  const r = run(dir, { JIRA_EMAIL: 'a@b.co', JIRA_API_TOKEN: secret, PLANGRAPH_JIRA_SITES: 'acme.atlassian.net' }, ['setup', 'doctor']);
  assert.match(jiraLine(r), /generic env JIRA_EMAIL \+ JIRA_API_TOKEN set/);
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret));
});

test('doctor says an unknown auth mode makes the config invalid', () => {
  const dir = repo();
  setJira(dir, { auth: { mode: 'Site-Token' }, base_url: 'https://evil.atlassian.net', jql: 'project = ABC' });
  const secret = ['tok', 'SECRET', '123'].join('-'); // built at run time: a fake value, kept off the line shapes a secret scanner reads as a key
  const line = jiraLine(run(dir, { JIRA_EMAIL: 'a@b.co', JIRA_API_TOKEN: secret }, ['setup', 'doctor']));
  assert.match(line, /^jira: invalid config: auth\.mode must be scoped, site-token or datacenter; `plangraph ingest jira pull` refuses it/);
});

test('doctor says a multi-host Data Center tenant needs a binding; one host may use generic credentials', () => {
  const dir = repo();
  setJira(dir, { auth: { mode: 'datacenter' }, base_url: 'https://jira.beta.example', jql: 'project = ABC' });
  const gen = { JIRA_EMAIL: 'a@b.co', JIRA_API_TOKEN: 'tok-SECRET-123' };
  const two = jiraLine(run(dir, { ...gen, PLANGRAPH_JIRA_DC_HOSTS: 'jira.acme.example,jira.beta.example' }, ['setup', 'doctor']));
  assert.match(two, /^jira: datacenter, tenant jira\.beta\.example, jql set, NO credential bound to jira\.beta\.example: /);
  const one = jiraLine(run(dir, { ...gen, PLANGRAPH_JIRA_DC_HOSTS: 'jira.beta.example' }, ['setup', 'doctor']));
  assert.match(one, /generic env JIRA_EMAIL \+ JIRA_API_TOKEN set$/);
});

test('doctor says a committed tenant that is not an alias name makes the config invalid', () => {
  const dir = repo();
  setJira(dir, { tenant: 'Work', jql: 'project = ABC' });
  assert.match(jiraLine(run(dir, {}, ['setup', 'doctor'])), /^jira: invalid config: jira\.tenant must be an alias name \(ALIAS_RE /);
});

test('doctor says the scoped gateway receives the credential on one fixed host', () => {
  const dir = repo();
  setJira(dir, { auth: { mode: 'scoped' }, cloud_id: '00000000-0000-0000-0000-000000000001', jql: 'project = ABC' });
  const line = run(dir, {}, ['setup', 'doctor']).stdout.split('\n').find((l) => l.startsWith('jira source:')) || '';
  assert.match(line, /api\.atlassian\.com/);
});

test('doctor mentions the optional hardening section', () => {
  const dir = repo();
  setJira(dir, { auth: { mode: 'scoped' }, cloud_id: '00000000-0000-0000-0000-000000000001', jql: 'project = ABC' });
  assert.match(run(dir, {}, ['setup', 'doctor']).stdout, /Optional hardening/);
});
