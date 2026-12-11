// 2.10.0 acceptance: `setup takeover --no-fetch` on a repository with NO graph directory initialises one (the init step, printed as the first
// line), then reads a small synthetic project (2 superpowers plans, 1 spec, 1 ADR, 1 register; 3 commits) into known counts. A second `--redo` run
// leaves every node file byte-equal (apart from `closed_at` lines and the sqlite index), and `check` exits 0 with 0 strict-rule violations.
// Neutral fixture (Acme, Alex Rivera); no network, no tracker.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { run, tmp, git, made } from './helpers/cli-fixture.ts';
import { openStore } from '../lib/planstore.ts';
import { readNodeKind } from '../lib/ingest/write.ts';

after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const text = (r: { out: string[] }): string => r.out.join('\n');
const plan = (title: string, tasks: string[]): string => `# ${title} Implementation Plan\n\n**Goal:** ${title}.\n\n**Spec:** docs/specs/export-reports.md\n\n---\n\n${tasks.map((t, i) => `### Task ${i + 1}: ${t}`).join('\n\n')}\n`;

/** The fixture: no .plangraph. Three commits: (1) spec and ADR, (2) the two plans, (3) the register. */
function repo(): string {
  const d = tmp();
  const put = (rel: string, body: string): void => { fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); fs.writeFileSync(path.join(d, rel), body); };
  git(d, 'init', '-q'); git(d, 'checkout', '-q', '-b', 'main');
  put('docs/specs/export-reports.md', '# Export reports\n\nAcme teams export their reports.\n\n## Acceptance criteria\n\n| Id | Criterion |\n|----|-----------|\n| AC-1 | A report exports to CSV. |\n| AC-2 | An export names its date range. |\n| AC-3 | An empty report exports a header row only. |\n');
  put('docs/adr/0001-use-csv.md', '---\nstatus: accepted\ndate: 2026-11-02\ndecision-makers: Alex Rivera\n---\n# 1. Use CSV for exports\n\n## Decision\n\nReports export as CSV.\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'spec and decision');
  put('docs/superpowers/plans/2026-11-05-export.md', plan('Export', ['CSV writer\n\n**Covers:** AC-1, AC-3\n\n- [ ] **Step 1: Write rows**', 'Date range\n\n**Covers:** AC-2\n\n- [ ] **Step 1: Name the range**']));
  put('docs/superpowers/plans/2026-11-06-cleanup.md', plan('Cleanup', ['Remove the old exporter\n\n- [ ] **Step 1: Remove it**']));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'plans');
  put('docs/pending-decisions.md', '# Pending decisions\n\n| Id | Question | Status |\n|----|----------|--------|\n| EXP-01 | Which delimiter do partner tools expect? | Open |\n| EXP-02 | Should exports be paged? | Resolved |\n');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'register');
  return d;
}

/** sha256 of every file under .plangraph/nodes/ by relative path; `closed_at` lines are dropped (a close time is the one field a re-run may restamp). */
function hashes(d: string): Map<string, string> {
  const m = new Map<string, string>(), root = path.join(d, '.plangraph', 'nodes');
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (!e.name.endsWith('.sqlite')) m.set(path.relative(root, p).split(path.sep).join('/'), crypto.createHash('sha256').update(fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/^closed_at(\s|$)/.test(l)).join('\n')).digest('hex'));
    }
  };
  walk(root); return m;
}
/** Counts per kind, from the stored nodes. */
function counts(d: string): Record<string, number> {
  const dir = path.join(d, '.plangraph'), st = openStore({ dir, root: d } as never);
  const tickets = st.readKind('ticket', { defaults: false }), items = st.readKind('openitem', { defaults: false });
  return {
    // Each plan is one epic ticket (key `sp:<slug>`, no slash) plus one ticket per `### Task` heading (key `sp:<slug>/<n>`).
    epics: tickets.filter((t) => !String(t.key).includes('/')).length,
    tickets: tickets.filter((t) => String(t.key).includes('/')).length,
    requirements: readNodeKind({ dir }, 'requirement').filter((r) => r.status !== 'dropped').length,
    decisions: readNodeKind({ dir }, 'decision').length,
    openItems: items.length,
    openItemsOpen: items.filter((i) => i.status !== 'done').length,
  };
}

test('takeover with no graph directory initialises first, reads the fixture into its known counts, repeats byte-equal and checks clean', async () => {
  const d = repo();
  assert.ok(!fs.existsSync(path.join(d, '.plangraph')), 'the fixture starts with no graph directory');
  const first = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(first.code, 0, text(first) + first.err.join('\n'));
  assert.equal(text(first).split('\n')[0], 'no graph directory: initialised one');
  // Derivation of the known numbers:
  //   epics 2         the two plan files (export, cleanup), one epic ticket each
  //   tickets 3       `### Task` headings: export has 2, cleanup has 1
  //   requirements 3  the spec's acceptance table: AC-1, AC-2, AC-3
  //   decisions 1     one ADR file (docs/adr/0001-use-csv.md)
  //   open items 2    two register rows (EXP-01 Open, EXP-02 Resolved), of which 1 is open
  assert.deepEqual(counts(d), { epics: 2, tickets: 3, requirements: 3, decisions: 1, openItems: 2, openItemsOpen: 1 });
  const before = hashes(d);
  assert.ok(before.size > 0);
  // every node kind the run wrote is present in the hash map (a kind with no file would make the comparison vacuous for it)
  const kinds = new Set([...before.keys()].map((k) => k.split('/')[0]));
  for (const k of ['ticket', 'epic', 'requirement', 'decision']) assert.ok(kinds.has(k), `a ${k} node file exists: ${[...kinds].join(', ')}`);
  const again = await run(d, ['setup', 'takeover', '--no-fetch', '--redo']);
  assert.equal(again.code, 0, text(again) + again.err.join('\n'));
  assert.ok(!text(again).startsWith('no graph directory'), 'a graph directory exists now: no init line');
  const after2 = hashes(d);
  assert.deepEqual([...after2.keys()], [...before.keys()], 'the same node files');
  for (const [k, h] of before) assert.equal(after2.get(k), h, `content of ${k} is unchanged by --redo`);
  assert.deepEqual(counts(d), { epics: 2, tickets: 3, requirements: 3, decisions: 1, openItems: 2, openItemsOpen: 1 });
  const chk = await run(d, ['check']);
  assert.equal(chk.code, 0, text(chk) + chk.err.join('\n'));
  assert.match(text(chk), /strict-rule violations 0 /);
});

test('takeover with a graph directory already there prints no init line', async () => {
  const d = repo();
  assert.equal((await run(d, ['setup', 'init'])).code, 0);
  const r = await run(d, ['setup', 'takeover', '--no-fetch']);
  assert.equal(r.code, 0, text(r) + r.err.join('\n'));
  assert.ok(!text(r).includes('no graph directory: initialised one'));
});
