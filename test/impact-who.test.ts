// `check --stale --impact` says who is affected (2.7.1): assignee, sprint and status per ticket (from the schedule, else from the observation of
// the tracker key that tracks the task), a DONE marker on a finished task whose requirement changed, and exit 1 when a ticket needs review.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { made, run, tmp, git, jl } from './helpers/cli-fixture.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const lines = (r: { out: string[] }): string[] => r.out.flatMap((l) => l.split('\n'));
const SPEC_PATH = 'docs/specs/notify.md', PLAN_PATH = 'docs/superpowers/plans/2026-10-05-notify.md';
const SPEC = ['# Notify', '', 'Users are notified.', '', '## Acceptance criteria', '', '| Id | Criterion |', '|----|-----------|', '| CA1 | A notice shows its level. |', '| CA2 | A notice names its sender. |', ''].join('\n');
const PLAN = `# Notify Implementation Plan\n\n**Goal:** Notify.\n\n**Spec:** ${SPEC_PATH}\n\n---\n\n### Task 1: Levels\n\n**Covers:** CA1\n\n- [ ] **Step 1: Levels**\n\n### Task 2: Sender\n\n**Covers:** CA2\n\n- [ ] **Step 1: Sender**\n`;
const T1 = 'sp:2026-10-05-notify/1', T2 = 'sp:2026-10-05-notify/2';

/** A stamped workspace with NO schedule rows: task 1 is tracked by ECO-1 (the tracker says Done, Ana Test, Sprint 4), task 2 is not tracked. */
async function workspace() {
  const root = tmp();
  for (const [p, t] of [[SPEC_PATH, SPEC], [PLAN_PATH, PLAN]] as const) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 'spec and plan');
  const ok = async (argv: string[]): Promise<string[]> => { const r = await run(root, argv); assert.equal(r.code, 0, `${argv.join(' ')}\n${[...r.out, ...r.err].join('\n')}`); return lines(r); };
  await ok(['setup', 'init']);
  await ok(['ingest', 'requirements', SPEC_PATH]);
  for (const argv of [['ingest', 'plan', PLAN_PATH, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['record', 'link', 'plan', T1, '--track', 'ECO-1'], ['record', 'link', 'person', 'jira:eco:Ana Test', 'ana-impact', '--name', 'Ana Test'], ['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) await ok(argv);
  fs.mkdirSync(path.join(root, '.plangraph/cache'), { recursive: true });
  fs.writeFileSync(path.join(root, '.plangraph/cache/jira.jsonl'), jl([{ sys: 'jira:eco', xid: 'ECO-1', type: 'ticket', fields: { assignee: 'Ana Test', sprint: '36', sprint_name: 'Team Sprint 4', status: 'Done', summary: 'Levels' }, links: [], fp: '0123456789abcdef', seen: '2026-12-01' }]));
  const edit = (from: string, to: string): void => { const f = path.join(root, SPEC_PATH), t = fs.readFileSync(f, 'utf8'); assert.ok(t.includes(from), from); fs.writeFileSync(f, t.replace(from, to)); };
  return { root, ok, edit };
}

test('a done task whose requirement changed shows its tracker status, sprint, owner and the DONE marker, and the command exits 1', async () => {
  const w = await workspace();
  w.edit('| CA1 | A notice shows its level. |', '| CA1 | A notice shows its level and icon. |');
  const r = await run(w.root, ['check', '--stale', '--impact']), out = lines(r);
  assert.equal(r.code, 1, out.join('\n'));
  const line = out.find((l) => l.includes(T1) && l.includes('epic'));
  assert.ok(line, out.join('\n'));
  assert.match(line, /\[ECO-1\] "Levels" Done S4 ana-impact DONE \(done task invalidated\)/);
  assert.ok(out.some((l) => /^impact: 1 changed requirement\(s\), 1 ticket\(s\) to review.*1 done task\(s\) invalidated/.test(l)), out.join('\n'));
  const env = JSON.parse((await run(w.root, ['check', '--stale', '--impact', '--json'])).out.join('\n')) as { data: { impact: { tickets: Record<string, unknown>[]; counts: Record<string, number> } } };
  const t = env.data.impact.tickets.find((x) => x.key === T1);
  assert.deepEqual({ status: t?.status, owner: t?.owner, sprint: t?.sprint, done: t?.done, invalidated: t?.invalidated }, { status: 'Done', owner: 'ana-impact', sprint: 4, done: true, invalidated: 'done task invalidated' });
  assert.equal(env.data.impact.counts.doneInvalidated, 1);
});

test('a task with no tracker key and no schedule row shows its plan state, no owner or sprint, and no DONE marker; exit 1', async () => {
  const w = await workspace();
  w.edit('| CA2 | A notice names its sender. |', '| CA2 | A notice names its sender and time. |');
  const r = await run(w.root, ['check', '--stale', '--impact']), out = lines(r);
  assert.equal(r.code, 1, out.join('\n'));
  const line = out.find((l) => l.includes(T2) && l.includes('epic'));
  assert.ok(line, out.join('\n'));
  assert.ok(line.includes('"Sender" ready') && !/ S\d| DONE/.test(line), line);
});

test('exit codes: 0 when nothing needs review; plain check --stale keeps its exit code when a requirement changed', async () => {
  const w = await workspace();
  assert.equal((await run(w.root, ['check', '--stale', '--impact'])).code, 0);
  w.edit('| CA1 | A notice shows its level. |', '| CA1 | A notice shows its level and icon. |');
  assert.equal((await run(w.root, ['check', '--stale'])).code, 0, 'plain check --stale is unchanged');
  assert.equal((await run(w.root, ['check', '--stale', '--impact'])).code, 1);
  await w.ok(['record', 'fingerprints']);
  assert.equal((await run(w.root, ['check', '--stale', '--impact'])).code, 0, 'reviewed: nothing to review');
});
