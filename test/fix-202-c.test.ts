// 2.0.2 fixes, worker C: sp: keys in `maintain units` and the prompt hook, the flow claim/progress/done gates, the seeding warning,
// removed command names in messages, and plan epics out of the ready list. Every test drives the real binary in a scratch project.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { isTicketKey, ticketKeysIn } from '../src/commands/keys.ts';

const BRAIN = path.join(import.meta.dirname, '..', 'bin', 'plangraph');
const REL = 'docs/superpowers/plans/x.md';
const DATA = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fix202c-data-')));
const MADE: string[] = [DATA];
process.on('exit', () => { for (const d of MADE) fs.rmSync(d, { recursive: true, force: true }); });

const PLAN = '# X Plan\n\n**Goal:** g\n\n### Task 1: First\n\n- [ ] **Step 1: a**\n\n### Task 2: Second\n\n**Interfaces:**\n- Consumes: Task 1\n\n- [ ] **Step 1: a**\n\n### Task 3: Third\n\n**Interfaces:**\n- Consumes: Task 2\n\n- [ ] **Step 1: a**\n';

function project(plan = PLAN) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fix202c-')));
  MADE.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(root, REL), plan);
  const pg = (args: string[], o: { input?: string; env?: Record<string, string> } = {}) => spawnSync(process.execPath, [BRAIN, ...args], { cwd: root, encoding: 'utf8', input: o.input, env: { ...process.env, CI: '', PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: DATA, ...o.env } });
  assert.equal(pg(['setup', 'init']).status, 0);
  const r = pg(['ingest', 'plan', REL, '--ledger', 'none']); assert.equal(r.status, 0, r.stdout + r.stderr);
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'plan'], { cwd: root });
  const b = pg(['maintain', 'build']); assert.equal(b.status, 0, b.stdout + b.stderr);
  return { root, pg };
}
const all = (r: { stdout: string; stderr: string }) => r.stdout + r.stderr;

test('the shared key matcher takes Jira and sp: keys and nothing else', () => {
  for (const k of ['ABC-123', 'sp:x', 'sp:x/1', 'sp:my-plan.v2/3.1']) assert.equal(isTicketKey(k), true, k);
  for (const k of ['abc-1', 'sp:', 'sp:x/', 'sp:x/1/2', 'sp:../a', 'sp:a..b/1', 'ABC', '', 'sp:x/1 ']) assert.equal(isTicketKey(k), false, k);
  assert.deepEqual(ticketKeysIn('see ABC-12, sp:slug/2. and sp:slug/3.1; not xsp:y/1'), ['ABC-12', 'sp:slug/2', 'sp:slug/3.1']);
});

test('maintain units over an sp:-only plan reports its tickets (--stale and --keys), and --bundle prints sp: tickets', () => {
  const { root, pg } = project();
  const out = path.join(root, 'units-out');
  const s = pg(['maintain', 'units', '--stale', '--out', out]);
  assert.equal(s.status, 0, all(s));
  assert.match(s.stdout, /4 tickets -> 1 units/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(out, 'u001.in.json'), 'utf8')).includes('sp:x/2'));
  const k = pg(['maintain', 'units', '--keys', 'sp:x/1,sp:x/2', '--out', path.join(root, 'u2')]);
  assert.match(k.stdout, /2 tickets -> 1 units/);
  const b = pg(['maintain', 'units', '--bundle', 'sp:x/2']);
  assert.equal(b.status, 0, all(b));
  assert.match(b.stdout, /TICKET sp:x\/2/);
});

test('maintain units refuses with a reason when no key is accepted, never an empty success', () => {
  const { root, pg } = project();
  const k = pg(['maintain', 'units', '--keys', 'nonsense,more', '--out', path.join(root, 'u3')]);
  assert.equal(k.status, 2, all(k));
  assert.match(k.stderr, /none of the 2 given keys is a ticket key/);
  const b = pg(['maintain', 'units', '--bundle']);
  assert.equal(b.status, 2, all(b));
  assert.match(b.stderr, /no ticket keys: name them as arguments or with --keys A,B/);
  const kk = pg(['maintain', 'units', '--bundle', '--keys', 'sp:x/1']);
  assert.equal(kk.status, 0, all(kk));
  assert.match(kk.stdout, /TICKET sp:x\/1/);
  const st = pg(['maintain', 'units', '--bundle', '--stale']);
  assert.equal(st.status, 2, all(st));
  assert.match(st.stderr, /use maintain units --stale for a stale set/);
  const c = pg(['maintain', 'units', '--bundle', 'junk']);
  assert.equal(c.status, 2);
  assert.match(c.stderr, /none of the 1 given keys/);
});

test('flow claim refuses a blocked task, with --force it goes through', () => {
  const { pg } = project();
  const r = pg(['flow', 'claim', 'sp:x/3', '--by', 'ana']);
  assert.equal(r.status, 2, all(r));
  assert.match(r.stderr, /BLOCKED sp:x\/3: cannot be claimed while blocked \(producers not done: sp:x\/2\)/);
  assert.match(r.stderr, /finish the producers first, or pass --force/);
  const f = pg(['flow', 'claim', 'sp:x/3', '--by', 'ana', '--force']);
  assert.equal(f.status, 0, all(f));
});

test('flow progress --to done is refused with a pointer to flow done', () => {
  const { pg } = project();
  assert.equal(pg(['flow', 'claim', 'sp:x/1', '--by', 'ana']).status, 0);
  const r = pg(['flow', 'progress', 'sp:x/1', '--to', 'done', '--by', 'ana', '--evidence', 'pr:o/r#1']);
  assert.equal(r.status, 2, all(r));
  assert.match(r.stderr, /use plangraph flow done/);
  assert.equal(pg(['flow', 'next']).stdout.includes('sp:x/2'), false); // still not done, so the consumer stays blocked
});

test('flow done needs the task claimed by the same actor and its producers done (or --force)', () => {
  const { pg } = project();
  const unclaimed = pg(['flow', 'done', 'sp:x/1', '--by', 'ana', '--evidence', 'test:suite']);
  assert.equal(unclaimed.status, 2, all(unclaimed));
  assert.match(unclaimed.stderr, /NOT_CLAIMED sp:x\/1/);
  assert.equal(pg(['flow', 'claim', 'sp:x/1', '--by', 'ana']).status, 0);
  const other = pg(['flow', 'done', 'sp:x/1', '--by', 'ben', '--evidence', 'test:suite']);
  assert.equal(other.status, 2, all(other));
  assert.match(other.stderr, /held by ana/);
  // a forced claim of a blocked task, then done while its producer is open
  assert.equal(pg(['flow', 'claim', 'sp:x/2', '--by', 'ana', '--force']).status, 0);
  const open = pg(['flow', 'done', 'sp:x/2', '--by', 'ana', '--evidence', 'test:suite']);
  assert.equal(open.status, 2, all(open));
  assert.match(open.stderr, /cannot be done while producers not done: sp:x\/1/);
  const forced = pg(['flow', 'done', 'sp:x/2', '--by', 'ana', '--evidence', 'test:suite', '--force']);
  assert.equal(forced.status, 0, all(forced));
});

test('flow happy path: claim, in_progress, in_review, done with evidence, and the consumer becomes ready', () => {
  const { pg } = project();
  for (const a of [['flow', 'claim', 'sp:x/1', '--by', 'ana'], ['flow', 'progress', 'sp:x/1', '--to', 'in_progress', '--by', 'ana'], ['flow', 'progress', 'sp:x/1', '--to', 'in_review', '--by', 'ana'], ['flow', 'done', 'sp:x/1', '--by', 'ana', '--evidence', 'pr:o/r#1']]) {
    const r = pg(a); assert.equal(r.status, 0, a.join(' ') + all(r));
  }
  assert.match(pg(['flow', 'next']).stdout, /sp:x\/2/);
  const c = pg(['flow', 'claim', 'sp:x/2', '--by', 'ana']); // its producer is done by an event, so no refusal
  assert.equal(c.status, 0, all(c));
});

test('ingest plan prints the seeding warning only when an owner and a sprint are given', () => {
  const plan = PLAN.replace('### Task 1: First\n', '### Task 1: First\n\n**Assignee:** ana\n**Sprint:** 2\n**Points:** 3\n');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-fix202c-')));
  MADE.push(root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  fs.mkdirSync(path.join(root, 'docs/superpowers/plans'), { recursive: true });
  fs.writeFileSync(path.join(root, REL), plan);
  const pg = (args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '', CLAUDE_PLUGIN_DATA: DATA } });
  assert.equal(pg(['setup', 'init']).status, 0);
  const a = pg(['ingest', 'plan', REL, '--ledger', 'none']);
  assert.equal(a.status, 0, all(a));
  assert.doesNotMatch(a.stdout, /warning: seeded/);
  assert.doesNotMatch(a.stdout, /NaN/);
  fs.rmSync(path.join(root, '.plangraph'), { recursive: true, force: true });
  assert.equal(pg(['setup', 'init']).status, 0);
  const b = pg(['ingest', 'plan', REL, '--ledger', 'none', '--owner', 'bo', '--sprint', '4']);
  assert.equal(b.status, 0, all(b));
  assert.match(b.stdout, /warning: seeded \d+ tasks? for bo in sprint 4: .*story point/);
});

test('the prompt hook fires for an sp: key with owner and blockers, and is silent when off', () => {
  const { pg } = project();
  const prompt = JSON.stringify({ session_id: 's1', prompt: 'what blocks sp:x/2 now?' });
  const on = pg(['maintain', 'hook'], { input: prompt, env: { PLANGRAPH_PROMPT_HOOK: 'on' } });
  assert.equal(on.status, 0, all(on));
  const ctx = JSON.parse(on.stdout).hookSpecificOutput.additionalContext as string;
  assert.match(ctx, /sp:x\/2: .*blocked by sp:x\/1/);
  assert.match(ctx, /needed by 1/);
  const off = pg(['maintain', 'hook'], { input: JSON.stringify({ session_id: 's2', prompt: 'what blocks sp:x/2 now?' }), env: { PLANGRAPH_PROMPT_HOOK: '', CLAUDE_PLUGIN_OPTION_PROMPT_HOOK: '' } });
  assert.equal(off.status, 0);
  assert.equal(off.stdout, '');
});

test('plan epics are not ready work: flow next, status --ready and flow brief leave sp:SLUG out, ticket and graph still show it', () => {
  const { pg } = project();
  const next = pg(['flow', 'next']).stdout.split('\n').map((l) => l.split(' ')[0]);
  assert.deepEqual(next.filter(Boolean), ['sp:x/1']);
  assert.deepEqual(pg(['status', '--ready']).stdout.split('\n').map((l) => l.split(' ')[0]).filter(Boolean), ['sp:x/1']);
  const brief = pg(['flow', 'brief', 'sp:x']);
  assert.equal(brief.status, 2, all(brief));
  assert.match(brief.stderr, /plan epic, not a task/);
  assert.equal(pg(['flow', 'brief', 'sp:x/1']).status, 0);
  assert.match(pg(['ticket', 'sp:x']).stdout, /sp:x \|/);
  assert.equal(pg(['graph', 'sp:x', '--type', 'ticket']).status, 0);
});

test('messages name the 2.0 command forms, not the removed ones', () => {
  const { pg } = project();
  const link = pg(['record', 'link', 'plan']);
  assert.match(all(link), /plangraph record link plan TICKET PLAN \[--tasks 1,3\] \| plangraph record link plan sp:SLUG\/N --track ABC-123/);
  const repoUsage = pg(['record', 'link', 'repo']);
  assert.match(all(repoUsage), /plangraph record link repo TICKET REPO .* \| plangraph record link repo --auto/);
  const bad = pg(['record', 'link', 'repo', 'bad..key', 'r']);
  assert.match(all(bad), /record link repo needs a ticket key/);
  const unknown = pg(['record', 'link', 'repo', 'ABC-1', 'zzz']);
  assert.match(all(unknown), /run plangraph ingest repos first/);
  const auto = pg(['record', 'link', 'repo', '--auto', 'ABC-1']);
  assert.match(all(auto), /record link repo --auto takes no TICKET/);
  const done = pg(['flow', 'done', 'sp:x/1']);
  assert.equal(done.status, 2);
  assert.match(done.stderr, /flow done needs --evidence/);
  const ing = pg(['ingest', 'zzz']);
  assert.match(all(ing), /ingest git\|links\|docs\|requirements\|registers\|trace\|census\|history-reqs\|errata\|rules .*ingest plan, ingest jira pull\|import\|text, ingest fetch, ingest saved and ingest repos are separate commands: plangraph explain ingest/);
  assert.match(all(pg(['explain', 'setup', 'trust'])), /allow ingest fetch to read/);
  assert.match(all(pg(['explain', 'setup', 'uninstall'])), /setup init and setup githooks added/);
});

// ---- no removed command name in a message ----
const REMOVED = ['flow-claim', 'flow-progress', 'flow-done', 'flow-link', 'docs-build', 'identity-map', 'jira-pull', 'jira-import', 'jira-text', 'sp-ingest', 'sp-link', 'sync-fetch', 'schedule-load', 'githooks-install', 'refs-update', 'hook-prompt'];
const NAME = new RegExp(`(?<![\\w-])(?:${REMOVED.join('|')})(?![\\w-])`);

/** The string literals of a TypeScript source (comments skipped, `${}` of a template read as part of it). Good enough for this code base, not a parser. */
function literals(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  const str = (q: string): string => {
    let s = '';
    for (i++; i < src.length && src[i] !== q; i++) {
      if (src[i] === '\\') { s += src[i + 1]; i++; continue; }
      if (q === '`' && src[i] === '$' && src[i + 1] === '{') { // a nested expression: its own literals count, its code does not
        let depth = 1; i += 2;
        while (i < src.length && depth) {
          const c = src[i];
          if (c === '{') depth++; else if (c === '}') depth--;
          else if (c === "'" || c === '"' || c === '`') { out.push(str(c)); }
          if (depth) i++;
        }
        s += ' ';
        continue;
      }
      s += src[i];
    }
    return s;
  };
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && d === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? src.length : i + 2; continue; }
    if (c === "'" || c === '"' || c === '`') { out.push(str(c)); i++; continue; }
    if (c === '/' && /[=(,:!&|?{};\n]\s*$/.test(src.slice(Math.max(0, i - 3), i))) { // a regex literal: skip it, quotes inside are not strings
      i++; while (i < src.length && src[i] !== '/' && src[i] !== '\n') { if (src[i] === '\\') i++; else if (src[i] === '[') { while (i < src.length && src[i] !== ']') { if (src[i] === '\\') i++; i++; } } i++; }
      i++; continue;
    }
    i++;
  }
  return out;
}

test('literals() reads strings and skips comments', () => {
  assert.deepEqual(literals("const a = 'x y'; // 'no'\n/* \"no\" */ const b = `t ${f('in')} u`;"), ['x y', 'in', 't   u']);
});

test('no string literal in src/ or lib/ names a removed command (a bare registry key is allowed, a message is not)', () => {
  const root = path.join(import.meta.dirname, '..');
  const files: string[] = [];
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.ts')) files.push(p); } };
  walk(path.join(root, 'src')); walk(path.join(root, 'lib'));
  const bad: string[] = [];
  const STEP_IDS = /^\[--from STEP\] \[--skip STEP\]/; // takeover's step ids (--from docs-build) are not command names
  for (const f of files) for (const s of literals(fs.readFileSync(f, 'utf8'))) if (NAME.test(s) && /\s/.test(s) && !STEP_IDS.test(s)) bad.push(`${path.relative(root, f)}: ${s.slice(0, 100)}`);
  assert.deepEqual(bad, []);
});

test('keys: a hyphenated task id is part of an sp key', () => {
  assert.equal(isTicketKey('sp:x/GEN-1'), true);
  assert.equal(isTicketKey('sp:x/GEN-1-'), false);
  assert.deepEqual(ticketKeysIn('see sp:x/GEN-1 and sp:y/GEN-2.1.'), ['sp:x/GEN-1', 'sp:y/GEN-2.1']);
});
