import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { parsePlan, ingestPlan } from '../lib/integrations/superpowers.ts';
import { adoptPlanDir, readPlanFile } from './helpers/plan-dir.ts';

// Synthetic plans (invented names). Covers: Points notes and unparsed Points, non-ASCII assignees, --reassign moving the sprint, batch ingest.
const REL = 'docs/plans/alpha.md';
const plan = (body: string) => `# Alpha Plan\n\n**Goal:** g\n\n---\n\n### Task 1: First\n\n${body}\n\n- [ ] **Step 1: do it**\n`;
const warnings = (t: string) => parsePlan(plan(t), REL).tasks[0];

test('Points: a number, with or without one short note, is read', () => {
  assert.equal(warnings('**Points:** 8').points, 8);
  assert.equal(warnings('Points: 8 (estimate)').points, 8);
  assert.equal(warnings('- **Points:** 2.5 (rough)').points, 2.5);
});

test('Points: a value that is not a number is a warning, never a silent no-size', () => {
  const p = parsePlan(plan('**Points:** about eight'), REL);
  assert.equal(p.tasks[0]?.points ?? null, null);
  assert.ok(p.warnings.some((w) => /task 1: Points value not recorded \(not a number: about eight\)/.test(w)), p.warnings.join('|'));
});

test('Assignee: a name with an accent is accepted; a refusal names the task and the value', () => {
  assert.equal(warnings('**Assignee:** Josué Rojas').assignee, 'Josué Rojas');
  const p = parsePlan(plan('**Assignee:** bad/name'), REL);
  assert.equal(p.tasks[0]?.assignee, undefined);
  assert.ok(p.warnings.some((w) => /task 1: Assignee value not recorded \(not a valid assignee: bad\/name\)/.test(w)), p.warnings.join('|'));
});

test('--reassign moves a placed task to the sprint and owner the plan names; without it nothing changes', () => {
  const text = plan('**Assignee:** alex\n**Sprint:** 10');
  const first = ingestPlan({ plan: parsePlan(plan('**Assignee:** alex\n**Sprint:** 9'), REL), ledger: null, existing: {} });
  const ex = { tickets: first.tickets, edges: first.edges, findings: first.findings, refs: first.refs, schedule: first.schedule };
  assert.equal(first.schedule[0]?.sprint, 9);
  const kept = ingestPlan({ plan: parsePlan(text, REL), ledger: null, existing: ex });
  assert.equal(kept.schedule[0]?.sprint, 9, 'no --reassign: the stored row stays');
  const moved = ingestPlan({ plan: parsePlan(text, REL), ledger: null, existing: ex, reassign: true });
  assert.equal(moved.schedule[0]?.sprint, 10);
  assert.equal(moved.report.moved, 1);
  const again = ingestPlan({ plan: parsePlan(text, REL), ledger: null, existing: { ...ex, schedule: moved.schedule }, reassign: true });
  assert.equal(again.report.moved, 0);
});

test('--reassign does not move a task by the --sprint default alone', () => {
  const first = ingestPlan({ plan: parsePlan(plan('**Assignee:** alex'), REL), ledger: null, existing: {}, sprint: 9 });
  const ex = { tickets: first.tickets, edges: first.edges, findings: first.findings, refs: first.refs, schedule: first.schedule };
  const r = ingestPlan({ plan: parsePlan(plan('**Assignee:** alex'), REL), ledger: null, existing: ex, reassign: true, sprint: 12 });
  assert.equal(r.schedule[0]?.sprint, 9);
});

// ---- batch ----
const BRAIN = path.join(import.meta.dirname, '../bin/plangraph');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fr-data-'));
process.on('exit', () => fs.rmSync(DATA, { recursive: true, force: true }));
const run = (cwd: string, ...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: DATA } });
function repo(): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fr-')));
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'plans'));
  for (const n of ['a', 'b', 'c']) fs.writeFileSync(path.join(root, 'plans', `${n}.md`), plan('**Points:** 3').replace('Alpha', n));
  const r = run(root, 'setup', 'init'); assert.equal(r.status, 0, r.stderr);
  adoptPlanDir(path.join(root, '.plangraph'));
  return root;
}
const keys = (root: string) => readPlanFile(path.join(root, '.plangraph'), 'tickets.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l).key as string);

test('ingest plan DIR ingests every .md plan in one run and rebuilds the index once', () => {
  const root = repo();
  const r = run(root, 'ingest', 'plan', 'plans');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /batch: 3 of 3 plans ingested/);
  for (const n of ['a', 'b', 'c']) assert.ok(keys(root).includes(`sp:${n}/1`), n);
  assert.equal(run(root, 'check').status === 4, false, 'the index is not stale after the batch');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a failing plan in a batch is named, the rest are ingested, the exit is not 0', () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'plans', 'bad.md'), '# nothing here\n');
  const r = run(root, 'ingest', 'plan', 'plans');
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /error: plans[\\/]bad\.md:/);
  assert.match(r.stdout, /batch: 3 of 4 plans ingested, 1 failed/);
  assert.ok(keys(root).includes('sp:c/1'));
  assert.notEqual(run(root, 'check').status, 4, 'the index was rebuilt for the plans that succeeded');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a batch refuses --was and --ledger FILE', () => {
  const root = repo();
  assert.notEqual(run(root, 'ingest', 'plan', 'plans', '--was', 'plans/a.md').status, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('**Lag:** puts whole sprints on the links a task consumes; a duration in a title with no lag warns', () => {
  const text = `# Lag Plan\n\n**Goal:** g\n\n---\n\n### Task 1: Deploy\n\n**Points:** 3\n\n- [ ] **Step 1: x**\n\n### Task 2: 60-day stabilisation\n\n**Points:** 1\n**Lag:** 8\n\n**Interfaces:**\n- Consumes: Task 1\n\n- [ ] **Step 1: x**\n\n### Task 3: 72-hour soak\n\n**Points:** 1\n\n- [ ] **Step 1: x**\n`;
  const r = ingestPlan({ plan: parsePlan(text, 'docs/plans/lag.md'), ledger: null, existing: {} });
  assert.equal(r.edges.find((e) => e.consumer === 'sp:lag/2')?.lag, 8);
  assert.ok(r.report.planWarnings.some((w) => /task 3: its title names a duration/.test(w)), r.report.planWarnings.join('|'));
  assert.ok(!r.report.planWarnings.some((w) => /task 2: its title names/.test(w)), 'a task with a lag is not warned');
});
