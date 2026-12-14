// 2.7.5: one definition per counted concept. A requirement is live unless dropped; an orphan is a live criterion no task satisfies (a
// cross-cutting rule is named apart); `flow status`, `status` and the takeover gap list say the same number and label what they count.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { commands as flow } from '../src/commands/flow.ts';
import { genPlan } from './fixtures/gen.ts';
import { loadExtras } from '../lib/extras.ts';
import { buildMap, render } from '../lib/digest.ts';
import { buildModel } from '../lib/model.ts';
import { flowFixture, run, cleanup } from './helpers/flow-ctx.ts';

after(cleanup);

function fixture() {
  const plan = genPlan({ n: 3, people: 1, density: 0, seed: 3 });
  const sat = (t: string, r: string) => ({ from: t, from_type: 'ticket', rel: 'satisfies', to: r, to_type: 'requirement' });
  return flowFixture({ plan, extras: {
    requirement: [
      { id: 'R-1', text: 'met', status: 'accepted' }, { id: 'R-2', text: 'nobody', status: 'proposed' },
      { id: 'R-3', text: 'old', status: 'dropped' }, { id: 'R-4', text: 'old too', status: 'dropped' },
      { id: 'RULE-1', text: 'a rule', status: 'accepted', scope: 'cross-cutting' },
    ],
    link: [sat('T-1', 'R-1')] } });
}

test('flow status counts orphans like status: a dropped requirement and a cross-cutting rule are not orphans', async () => {
  const f = fixture();
  assert.equal(await run(f, flow, 'flow', ['status']), 0);
  const text = f.out.join('\n');
  assert.doesNotMatch(text, /^R-[34] /m, 'a dropped requirement is no row of the live matrix');
  const sum = f.out.find((l) => l.startsWith('requirements: '));
  assert.ok(sum, text);
  const x = loadExtras({ dir: f.dir, root: f.root } as never, { model: buildModel(f.plan as never) });
  const map = render(buildMap(buildModel(f.plan as never), { extras: { requirements: x.requirements } as never, fresh: { fp: 'abcdef01' } }), 500).text;
  const line = map.split('\n').find((l) => l.startsWith('requirements: ')) as string;
  assert.equal(sum, line, 'status and flow status print the same requirement summary');
  assert.match(sum, /orphan 1\b/);
  assert.match(sum, /cross-cutting rules 1/);
  assert.match(sum, /dropped 2/);
});

test('open items: one open rule; the compact head says how many of them came from a register document', async () => {
  const { openCounts, renderCompact } = await import('../lib/openitems.ts');
  const items = [
    { key: 'ACU-1', kind: 'register', status: 'open' }, { key: 'ACU-2', kind: 'register', status: 'done' }, { key: 'ACU-3', kind: 'register' },
    { key: 'T-1', kind: 'question', status: 'open' }, { key: 'T-2', kind: 'risk', status: 'done' },
  ];
  assert.deepEqual(openCounts(items), { open: 3, register: 2 }, 'a row with no status is open, as `record open-item` and `ready` read it');
  assert.equal((renderCompact(items as never, {}) as string).split('\n')[0], 'open items: 3 (2 from register documents)');
  assert.equal((renderCompact([items[3]] as never, {}) as string).split('\n')[0], 'open items: 1', 'no register item: the head is unchanged');
});

// ---- check: the counts name what they count (real runs of bin/plangraph in mkdtemp repos) ----
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { adoptPlanDir } from './helpers/plan-dir.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph'), made: string[] = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
function cliPlan() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-counts-'))); made.push(base);
  for (const d of ['home', 'data', 'repo']) fs.mkdirSync(path.join(base, d));
  const repo = path.join(base, 'repo'), env = { PATH: process.env.PATH, HOME: path.join(base, 'home'), CLAUDE_PLUGIN_DATA: path.join(base, 'data'), LC_ALL: 'C', PLANGRAPH_DIR: '', TMPDIR: base, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...a: string[]) => spawnSync(process.execPath, [BRAIN, ...a], { cwd: repo, env, encoding: 'utf8', timeout: 60000 });
  execFileSync('git', ['init', '-q'], { cwd: repo, env });
  assert.equal(run('setup', 'init').status, 0);
  const B = path.join(repo, '.plangraph'), cfg = JSON.parse(fs.readFileSync(path.join(B, 'config.json'), 'utf8'));
  fs.writeFileSync(path.join(B, 'config.json'), JSON.stringify({ ...cfg, caps: { default: 5 } }));
  const tk = (key: string, sp: number) => ({ key, summary: `s ${key}`, epic: 'E', sp, verdict: 'READY' });
  fs.writeFileSync(path.join(B, 'tickets.jsonl'), jl([tk('A-1', 8), tk('A-2', 3), tk('A-3', 3)]));
  fs.writeFileSync(path.join(B, 'edges.jsonl'), jl([{ consumer: 'A-2', producer: 'A-1', kind: 'plan_need', note: '' }, { consumer: 'A-3', producer: 'A-1', kind: 'plan_need', note: '' }]));
  fs.writeFileSync(path.join(B, 'schedule.jsonl'), jl([{ version: 'current', key: 'A-1', owner: 'Ana', sprint: 2 }, { version: 'current', key: 'A-2', owner: 'Ben', sprint: 1 }, { version: 'current', key: 'A-3', owner: 'Ben', sprint: 2 }]));
  adoptPlanDir(B);
  const b = run('maintain', 'build'); assert.equal(b.status, 0, b.stderr);
  return run;
}

test('check -v lists the strict-rule violations and the person-sprints over cap that the summary counts', () => {
  const run = cliPlan();
  const plain = run('check');
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /strict-rule violations 2 \| person-sprints over cap 1 /);
  assert.match(plain.stdout, /\ndetail: plangraph check -v lists the 2 strict-rule violations and the 1 person-sprint over cap\n/, 'without -v one line says where the detail is');
  const v = run('check', '-v').stdout.split('\n');
  assert.equal(v.filter((l) => l.startsWith('STRICT_RULE ')).length, 2, v.join('\n'));
  assert.ok(v.some((l) => /^STRICT_RULE A-2 \(Ben S1\) needs A-1 \(Ana S2\)/.test(l)));
  assert.deepEqual(v.filter((l) => l.startsWith('OVER_CAP ')), ['OVER_CAP Ana S2: 8 points, cap 5']);
  assert.ok(!v.some((l) => l.startsWith('detail:')));
  const j = JSON.parse(run('check', '--json').stdout).data;
  assert.equal(j.violationList.length, j.violations); assert.equal(j.overCapList.length, j.overCap);
});

test('check --strict is refused with where it goes, in words that do not contradict the options list', () => {
  const run = cliPlan(), r = run('check', '--strict');
  assert.equal(r.status, 2);
  assert.match(r.stderr, /check does not take --strict here; it goes with --independent/);
  assert.equal(run('check', '--independent', '--strict').status, 1);
});

// ---- maintain units --stale after a spec edit that moves a criterion id ----
import { made as madeCli, run as runCli, tmp, git } from './helpers/cli-fixture.ts';
after(() => { for (const d of madeCli) fs.rmSync(d, { recursive: true, force: true }); });

test('maintain units --stale and check --stale say so when the spec ids moved, never "0 tickets -> 0 units"', async () => {
  const root = tmp(), SPEC = 'docs/specs/x.md', PLAN = 'docs/superpowers/plans/2026-10-05-x.md';
  const spec = '# X\n\n## Acceptance criteria\n\n| Id | Criterion |\n|----|-----------|\n| AC-1 | A report exports. |\n| AC-2 | A range. |\n';
  const plan = `# X Plan\n\n**Goal:** X.\n\n**Spec:** ${SPEC}\n\n---\n\n### Task 1: A\n\n**Covers:** AC-1\n\n- [ ] **Step 1: a**\n\n### Task 2: B\n\n**Covers:** AC-2\n\n- [ ] **Step 1: b**\n`;
  for (const [p, t] of [[SPEC, spec], [PLAN, plan]] as const) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), t); }
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main'); git(root, 'add', '--', 'docs'); git(root, 'commit', '-qm', 's');
  for (const a of [['setup', 'init'], ['ingest', 'requirements', SPEC], ['ingest', 'plan', PLAN, '--ledger', 'none'], ['maintain', 'build'], ['ingest', 'trace'], ['maintain', 'build'], ['record', 'fingerprints'], ['maintain', 'build']]) assert.equal((await runCli(root, a)).code, 0, a.join(' '));
  fs.writeFileSync(path.join(root, SPEC), spec.replace('AC-2', 'AC-9'));
  const u = await runCli(root, ['maintain', 'units', '--stale', '--out', path.join(root, 'u')]), text = [...u.out, ...u.err].join('\n');
  assert.equal(u.code, 1, text);
  assert.match(text, /spec changed ids: run ingest requirements\n\s+docs\/specs\/x\.md/);
  assert.doesNotMatch(text, /0 tickets -> 0 units/);
  assert.ok(!fs.existsSync(path.join(root, 'u')), 'nothing is written');
  const c = (await runCli(root, ['check', '--stale'])).out.join('\n');
  assert.match(c, /spec changed ids: run ingest requirements/, 'the stale count is not offered as an all-clear');
});
