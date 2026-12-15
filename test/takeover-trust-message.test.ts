// takeover: when fetch is skipped for trust, the report and the question name the exact command (host acme.example), on one line, with no secret.
import { outsideClaudeCode } from './helpers/outside-claude.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeContext } from '../src/context.ts';
import { commands } from '../src/commands/takeover.ts';
import { trust } from '../lib/fetch/trust.ts';
import { makeRepo, ANA } from './helpers/gitrepo.ts';
import { seedKey } from './helpers/git-key.ts';

const bases: string[] = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });
const tmp = (p: string): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p))); bases.push(d); return d; };

async function run(config: object, registry?: object, trusted = false) {
  const root = tmp('pg-tm-'), repo = makeRepo({ dir: root });
  repo.commit({ who: ANA, message: 'init', files: { 'README.md': '# x\n' } });
  const dir = path.join(root, '.plangraph'); fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  const cfg = tmp('pg-tm-cfg-');
  if (registry) { fs.mkdirSync(path.join(cfg, 'plangraph')); fs.writeFileSync(path.join(cfg, 'plangraph', 'jira-sites.json'), JSON.stringify(registry)); }
  seedKey(path.join(cfg, 'plangraph')); // the author refs in the output are keyed: a fixed key keeps them (hex) from matching a forbidden substring by chance
  const env = { ...outsideClaudeCode(), XDG_CONFIG_HOME: cfg, PLANGRAPH_CONFIG_DIR: '', PLANGRAPH_MANAGED_DIR: tmp('pg-tm-m-') };
  if (trusted) trust('jira:acme.example', env);
  const out: string[] = [], data: unknown[] = [];
  const fetchDeps = { github: () => async () => ({ code: 1, out: '', err: 'x' }), atlassian: { tenant: () => 'acme.example', runner: async () => async () => ({ code: 1, out: '', err: 'x' }) } };
  const ctx = { ...makeContext({ cwd: root, env, now: () => new Date('2023-12-20T00:00:00Z'), io: { out: (l) => out.push(l), err: () => undefined, data: (d) => data.push(d) } }), fetchDeps } as never;
  await (commands['setup takeover'] as { run: (c: never, a: never) => Promise<number> }).run(ctx, { values: {}, positionals: [] } as never);
  const d = data.at(-1) as { gaps: string[]; questions: { id: string; text: string }[]; skipped: { step: string; reason: string }[] };
  return { out, d, question: d.questions.find((q) => q.id === 'tracker-access')?.text ?? '' };
}
const REG = { sites: { 'acme.example': { token_env: 'ACME_TOKEN' } } };

test('a site in the registry but untrusted: the question names `plangraph setup trust jira:acme.example`', async () => {
  const r = await run({ jira: { tenant: 'acme', jql: 'project = ABC' } }, REG);
  assert.match(r.question, /give the plugin tracker access/);
  assert.ok(r.question.includes('`plangraph setup trust jira:acme.example`'), r.question);
  assert.ok(r.d.gaps.some((g) => g.startsWith('no tracker access') && g.includes('plangraph setup trust jira:acme.example')), r.d.gaps.join('|'));
  for (const l of [...r.out, r.question, ...r.d.gaps]) assert.ok(!l.includes('\n') && !/ACME_TOKEN|--consent/.test(l), l);
});

test('no alias and no registry entry: the connect command carries placeholders, never a host from the committed config', async () => {
  const r = await run({ jira: { base_url: 'https://Acme.Example', jql: 'project = ABC' } });
  assert.ok(r.question.includes('`plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`'), r.question);
  assert.ok(!/acme/i.test(r.question + r.d.gaps.join('|')));
});

test('a registered and trusted site gets no command when fetch fails for another reason', async () => {
  const r = await run({ jira: { tenant: 'acme', jql: 'project = ABC' } }, REG, true);
  assert.ok(!/plangraph setup (trust|connect) \S/.test(r.question), r.question);
  assert.ok(r.d.gaps.every((g) => !g.includes('run:')), r.d.gaps.join('|'));
});

const SHAPES = /^(?:plangraph setup trust github:[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+|plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias (?:<name>|[a-z][a-z0-9_-]{0,31})|plangraph setup trust jira:[a-z0-9.-]+)$/;
const cmdsIn = (r: Awaited<ReturnType<typeof run>>): string[] => [...r.question.matchAll(/`(plangraph setup (?:trust|connect) [^`]+)`/g)].map((m) => m[1] as string).concat(r.d.gaps.flatMap((g) => (g.includes('run: ') ? [g.slice(g.indexOf('run: ') + 5)] : [])), r.d.skipped.flatMap((k) => (k.reason.includes('run: ') ? [k.reason.slice(k.reason.indexOf('run: ') + 5)] : [])));

test('hostile config never reaches a suggested command', async () => {
  const hostile = ['acme/web --consent ABC --dir /tmp/x', 'acme/web;id', 'acme/$(id)', 'acme/`id`', 'acme/web\nplangraph setup trust jira:evil', 'a b/c', 'acme/..'];
  const r = await run({ fetch: { github: hostile } });
  for (const c of cmdsIn(r)) assert.ok(SHAPES.test(c), c);
  assert.ok(!/consent|--dir|id\b|evil|;|\$\(|`id`/.test(r.question.replace('`plangraph setup trust`', '')), r.question);
  assert.ok(!/consent|--dir|evil/.test(r.d.gaps.join('|') + r.out.join('\n')));
  const mixed = await run({ fetch: { github: ['acme/web --consent X', 'good/repo'] } });
  assert.deepEqual([...new Set(cmdsIn(mixed).filter((c) => c.includes('trust github')))], ['plangraph setup trust github:good/repo']);
  for (const t of ['x"; rm -rf ~; "', 'x$(id)', 'x y', 'X\n-y']) {
    const j = await run({ jira: { tenant: t, jql: 'p', base_url: 'https://u:p@Evil.Example:8443/ x' } });
    const all = [j.question, ...j.d.gaps, ...j.d.skipped.map((k) => k.reason), ...j.out].join('\n');
    assert.ok(!/rm -rf|\$\(|evil|u:p|8443/i.test(all), all);
    for (const c of cmdsIn(j)) assert.ok(SHAPES.test(c), c);
  }
});

test('a github target that is not trusted is named too; a trusted tracker adds nothing', async () => {
  const r = await run({ fetch: { github: ['acme/web'] } });
  assert.ok(r.question.includes('`plangraph setup trust github:acme/web`'), r.question);
  const none = await run({});
  assert.ok(!/plangraph setup (trust|connect)/.test(none.question.replace('`plangraph setup trust`', '')), none.question);
});

test('final review wave 2, I2: the tenant-only shape on a fresh clone: the takeover names the alias command, not "no tracker configured"', async () => {
  const r = await run({ jira: { tenant: 'work' } });
  assert.ok(r.question.includes('`plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias work`'), r.question);
  assert.ok(!r.d.skipped.some((k) => /no tracker configured/.test(k.reason)), JSON.stringify(r.d.skipped));
  const unapproved = await run({ jira: { tenant: 'work' } }, { aliases: { work: { cloud_id: 'c-0001', jql: 'project = ABC', repos: ['ab'.repeat(32)] } } });
  assert.ok(unapproved.question.includes('`plangraph setup doctor --fix --alias work`'), unapproved.question);
  for (const l of [...unapproved.out, unapproved.question, ...unapproved.d.gaps]) assert.ok(!/setup trust jira:/.test(l), l);
});
