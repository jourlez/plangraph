// Behaviours that already work and had no test of their own (the 2.7.0 audit gaps). Pinned here so a later change cannot lose them.
// Already covered elsewhere, not repeated: the consent gate refusing two gated actions (test/consent-hook.test.ts:64), DOUBLE_CLAIM
// (test/flow-state.test.ts:52, test/flow-command.test.ts:58), try --find (test/plan-branches.test.ts:24, test/whatif-find.test.ts),
// docs check (test/docs-command.test.ts:35, :51).
// New: (1) maintain units sends nothing, (2) ingest jira text writes each issue's text into KEY.txt, fenced,
// (3) change impact prints a real tracker key shape beside the epic and the downstream ticket.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { fixture, copy, state, made, run as cliRun } from './helpers/cli-fixture.ts';
import { styleProject, writeStyleConfig } from './helpers/styles.ts';

before(async () => { state.FIX = await fixture(); });
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const boom = (what: string) => () => { throw new Error(`${what} must not be called`); };
// the same in-process runner as the cli fixture, with a throwing fetch and a throwing exec injected into the context
async function runWith(d: string, argv: string[], extra: Partial<ContextOptions>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const env = { PATH: process.env.PATH as string, HOME: path.join(d, 'home'), CLAUDE_PLUGIN_DATA: path.join(d, 'data'), PLANGRAPH_DIR: '', LC_ALL: 'C', TZ: 'UTC', PLANGRAPH_STRICT_OUT: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const prev = process.cwd();
  process.chdir(d);
  try {
    const code = await main(argv, { io, env, cwd: d, makeContext: (o: ContextOptions) => makeContext({ ...o, ...extra }) } as never);
    return { code, out: out.flatMap((l) => l.split('\n')), err };
  } finally { process.chdir(prev); }
}

test('maintain units sends nothing: a throwing fetch and a throwing exec stay unused, the cost preview and the no-send line print', async () => {
  const d = copy();
  const r = await runWith(d, ['maintain', 'units', '--keys', 'T-1,T-2,T-3', '--size', '2', '--out', path.join(d, 'u')], { fetch: boom('fetch') as never, exec: boom('exec') as never });
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  const text = r.out.join('\n');
  assert.match(text, /Cost preview: 2 units x 130,000 tokens/);
  assert.match(text, /Nothing was sent anywhere\./);
  assert.ok(fs.existsSync(path.join(d, 'u', 'units.json')));
});

test('ingest jira text writes each issue into KEY.txt, and the file holds the issue summary inside a fence', async () => {
  const d = copy();
  const issue = (key: string, summary: string) => ({ key, fields: { summary, description: 'body of ' + key, status: { name: 'To Do' }, updated: '2026-11-20T10:00:00.000+0000', comment: { comments: [] } } });
  fs.writeFileSync(path.join(d, 'map.json'), JSON.stringify({ 'ABC-1': issue('ABC-1', 'Export the quarterly report'), 'ABC-2': issue('ABC-2', 'Retry a failed charge') }));
  const r = await runWith(d, ['ingest', 'jira', 'text', 'ABC-1', 'ABC-2', '--out', 'jt', '--from-json', 'map.json'], { fetch: boom('fetch') as never, exec: boom('exec') as never });
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  for (const [k, summary] of [['ABC-1', 'Export the quarterly report'], ['ABC-2', 'Retry a failed charge']]) {
    const t = fs.readFileSync(path.join(d, 'jt', `${k}.txt`), 'utf8');
    assert.ok(t.length > 0, `${k}.txt is empty`);
    assert.match(t, /<untrusted /, `${k}.txt has no fence`);
    assert.match(t, /<\/untrusted>/);
    const open = t.indexOf('<untrusted '), close = t.lastIndexOf('</untrusted>');
    assert.ok(t.indexOf(summary) > open && t.indexOf(summary) < close, `${k}.txt: the summary is not inside the fence\n${t}`);
  }
});

test('change impact with a real tracker key shape prints PRJ-123 beside the epic and the downstream ticket', async () => {
  const p = styleProject('b');
  const plan = path.join(p.root, p.plans[0] as string);
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('### Task 2: Date range\n\n', '### Task 2: Date range\n\n**Ticket:** PRJ-124\n\n**Interfaces:**\n- Consumes: Task 1\n\n').replace('**Covers:** AC-1, AC-3', '**Ticket:** PRJ-123\n\n**Covers:** AC-1, AC-3'));
  const ok = async (argv: string[]): Promise<string[]> => { const r = await cliRun(p.root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return r.out.flatMap((l) => l.split('\n')); };
  await ok(['setup', 'init']);
  writeStyleConfig(p.root, p.config);
  await ok(['ingest', 'requirements', ...p.specs]);
  for (const pl of p.plans) await ok(['ingest', 'plan', pl, '--ledger', 'none']);
  await ok(['maintain', 'build']); await ok(['ingest', 'trace']);
  for (const argv of [['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  const spec = path.join(p.root, p.specs[0] as string);
  fs.writeFileSync(spec, fs.readFileSync(spec, 'utf8').replace('A report exports to CSV.', 'A report exports to CSV with a header row.'));
  await ok(['ingest', 'requirements', p.specs[0] as string]); await ok(['maintain', 'build']);
  const impact = await cliRun(p.root, ['check', '--stale', '--impact']), out = impact.out.flatMap((l) => l.split('\n'));
  assert.equal(impact.code, 1, out.join('\n')); // a ticket needs review (2.7.1)
  assert.ok(out.some((l) => /^ {2}epic \S+: \S+\/1 \[PRJ-123\] "/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => /^ {2}\S+\/2 \[PRJ-124\] "Date range" blocked via \S+\/1 \(level 1\)$/.test(l)), out.join('\n'));
});
