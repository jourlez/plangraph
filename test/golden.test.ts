// Golden characterization tests: freeze the CURRENT stdout, stderr and exit code of every `plangraph` command (default and --json)
// before bin/plangraph is restructured. Compare against test/golden/<name>.txt; UPDATE_GOLDEN=1 rewrites the files (review them by eye).
// Everything runs in throwaway temp dirs with a private HOME, CLAUDE_PLUGIN_DATA and GIT_CONFIG_GLOBAL=/dev/null; nothing touches the real
// home or data dir, the network, or the clock (temp paths, shas and timestamps are normalized in the captured text).
// Not covered: jira-pull (needs live Jira credentials and network; only its refusal without credentials is frozen) and `-v` of every command.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { genPlan } from './fixtures/gen.ts';
import { adoptPlanDir, normalizeGolden } from './helpers/plan-dir.ts';
import { readStoreAt, kindOfFile } from '../lib/planstore.ts';
import { serializeItems } from './helpers/open-items-text.ts';
import type { OpenItem } from '../lib/openitems.ts';
import { seedKey } from './helpers/git-key.ts';
import { privatePath, winBase } from './helpers/private-path.ts';

const HERE = import.meta.dirname, BRAIN = path.join(HERE, '../bin/plangraph'), GOLD = path.join(HERE, 'golden'), FX = path.join(HERE, 'fixtures');
const UPDATE = process.env.UPDATE_GOLDEN === '1';
const jl = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const put = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const fx = (rel: string) => fs.readFileSync(path.join(FX, rel), 'utf8');

let PATHDIR: string, BASE: string, TEMPLATE: string, HOME: string, DATA: string, SPREPO: string, EMPTY: string;
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'tester', GIT_AUTHOR_EMAIL: 'tester@example.invalid', GIT_COMMITTER_NAME: 'tester', GIT_COMMITTER_EMAIL: 'tester@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const env = () => ({ ...winBase(), PATH: PATHDIR, HOME, CLAUDE_PLUGIN_DATA: DATA, LC_ALL: 'C', TZ: 'UTC', NO_COLOR: '1', PLANGRAPH_DIR: '', SOURCE_DATE_EPOCH: '1795305600', PLANGRAPH_STRICT_OUT: '1', PLANGRAPH_PROMPT_HOOK: 'on', PLANGRAPH_CARD: 'auto', ...GIT_ENV }); // strict: a multi-line ctx.io.out fails here
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
const run = (cwd: string, args: string[], input?: string) => spawnSync(process.execPath, [BRAIN, ...args], { cwd, env: env(), encoding: 'utf8', input, timeout: 60000 });

function makeFixture(root: string): void {
  const p = genPlan({ n: 40, people: 3, seed: 7 });
  git(root, 'init', '-q'); git(root, 'checkout', '-q', '-b', 'main');
  put(root, 'docs/plan.md', '# Plan\n\n### Task 1: first\nbuild a\n\n### Task 2: second\nbuild b using a\n');
  put(root, '.plangraphrc', '{"dir":".plangraph"}\n');
  const ini = run(root, ['setup', 'init']); assert.equal(ini.status, 0, ini.stderr);
  const B = '.plangraph/';
  put(root, B + 'tickets.jsonl', jl(p.tickets.map((t, i) => (i === 2 ? { ...t, verdict: 'BLOCKED', verdict_source: 'refute' } : t))));
  put(root, B + 'edges.jsonl', jl(p.edges)); put(root, B + 'schedule.jsonl', jl(p.schedule));
  put(root, B + 'config.json', JSON.stringify({ ...p.config, caps: { default: 1000 }, first_sprint: 1, closed_statuses: ['Done'], owner_of_decisions: 'Ana', default_ref: 'HEAD' }, null, 2) + '\n');
  put(root, B + 'findings.jsonl', jl([
    { key: 'T-3', kind: 'plan_text', text: 'step needs a missing thing' }, { key: 'T-5', kind: 'external', text: 'needs an outside login' },
    { key: 'T-5', kind: 'plan_text', text: 'second issue' }, { key: 'T-9', kind: 'export_clash', text: 'two exports share a name' }, { key: 'T-12', kind: 'note', text: 'keep an eye' }]));
  put(root, B + 'evidence.jsonl', jl([
    { key: 'T-3', source: 'audit', verdict: 'BLOCKED', resolution: 'wait for T-1', needs: 'T-1' }, { key: 'T-5', source: 'audit', verdict: 'READY', resolution: '', needs: '' }]));
  put(root, B + 'refs.jsonl', jl([{ key: 'T-1', plans: [{ plan: 'docs/plan.md', task: '1', fp: '' }], files: {}, fp_files: '', jira_updated: '', audited_at: 'base' }]));
  put(root, B + 'history.jsonl', jl([30, 34, 28, 36].map((d, i) => ({ sprint: i + 1, planned: 40, done: d, added: 2, carried: 40 + 2 - d > 0 ? 42 - d : 0 }))));
  put(root, B + 'learnings.jsonl', fs.readFileSync(path.join(HERE, '../seed/learnings.seed.jsonl'), 'utf8'));
  adoptPlanDir(path.join(root, B), { track: false }); // format 6: the plan stores no status; this project has no tracker, so the pinned outputs carry none
  put(root, '.wolf/cerebrum.md', fx('openwolf/cerebrum.template.md').replace('## Key Learnings\n', '## Key Learnings\n\n- Prices are computed on the server in minor units.\n').replace('## Do-Not-Repeat\n', '## Do-Not-Repeat\n\n[2026-01-02] Never confirm a checkout from the redirect; wait for the webhook.\n[2026-01-03] Do not hardcode a client brand in public copy.\n'));
  put(root, '.wolf/STATUS.md', '---\ndescription: handoff\n---\n# STATUS\n\n## Done\n\n- T-1 shipped.\n\n## Next quest\n\n### Open decisions\n- Should T-12 move to sprint 4? (T-12)\n\n### Blockers\n- T-3 waits on T-1 (T-3 and ZZ-9)\n\n## Context\n\n- Branch main.\n<!-- plangraph:card:begin -->\nold line\n<!-- plangraph:card:end -->\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'base');
  const b = run(root, ['maintain', 'build']); assert.equal(b.status, 0, b.stderr);
  // one registered open item so open-items has a table and a closed list
  let r = run(root, ['record', 'open-item', '--register', 'T-12', 'followup', '--owner', 'Ana', '--due', '3', '--text', 'confirm scope', '--write']); assert.equal(r.status, 0, r.stderr);
  r = run(root, ['record', 'open-item', '--register', 'T-20', 'decision', '--owner', 'Ben', '--due', '5', '--text', 'pick a vendor', '--write']); assert.equal(r.status, 0, r.stderr);
  r = run(root, ['record', 'open-item', '--close', 'T-20', 'decision', '--note', 'done', '--write']); assert.equal(r.status, 0, r.stderr);
}

before(() => {
  BASE = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-golden-')));
  HOME = path.join(BASE, 'home'); DATA = path.join(BASE, 'data'); fs.mkdirSync(HOME); fs.mkdirSync(DATA); seedKey(DATA);
  // a private PATH holding only node and git, so doctor's probes (uv, python, ...) do not depend on the host
  PATHDIR = path.join(BASE, 'bin'); fs.mkdirSync(PATHDIR);
  PATHDIR = privatePath(PATHDIR);
  TEMPLATE = path.join(BASE, 'template'); fs.mkdirSync(TEMPLATE); makeFixture(TEMPLATE);
  SPREPO = path.join(BASE, 'sp'); fs.mkdirSync(SPREPO); git(SPREPO, 'init', '-q'); assert.equal(run(SPREPO, ['setup', 'init']).status, 0);
  put(SPREPO, 'docs/superpowers/plans/2026-11-20-widget-export.md', fx('superpowers/plans/2026-11-20-widget-export.md'));
  EMPTY = path.join(BASE, 'empty'); fs.mkdirSync(EMPTY); git(EMPTY, 'init', '-q');
});
after(() => { try { fs.rmSync(BASE, { recursive: true, force: true }); } catch { /* best effort */ } });

// Normalize everything host- or run-specific so the goldens are byte-stable.
// A host path is replaced only as a whole path (not inside a longer name): a checkout at a short path such as /w (a container) must not turn
// src/store/widgets.mjs into src/store<PLUGIN>idgets.mjs.
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function normalize(text: string, root: string): string {
  let t = text;
  for (const [from, to] of [[root, '<REPO>'], [DATA, '<DATA>'], [HOME, '<HOME>'], [BASE, '<BASE>'], [path.join(HERE, '..'), '<PLUGIN>']]) t = t.replace(new RegExp(`(?<![\\w.-])${escRe(from)}(?![\\w.-])`, 'g'), () => to);
  // an uncaught error prints a source excerpt and a stack with line numbers: keep only the error line and its code
  t = t.split('\n').filter((l) => !/^\s+at /.test(l) && !/^Node\.js v/.test(l)).join('\n');
  t = t.replace(/--- stderr\nfile:\/\/[^\n]*\n[^\n]*\n[^\n]*\n\n/, '--- stderr\n');
  return t.replace(/\b[0-9a-f]{40}\b/g, '<SHA40>').replace(/"imported_at":"[^"]*"/g, '"imported_at":"<TS>"').replace(/built (<?\d+\w*|just now|moments?) ?\w* ago/g, 'built <AGE> ago').replace(/node v\d+\.\d+\.\d+/g, 'node v<NODE>').replace(/plangraph-golden-\w+/g, '<TMP>');
}

// Ana's capacity lowered in config.json (read at run time, not part of the source fingerprint): her sprint loads go over cap for relieve.
const capAna = (root: string, cap: number) => { const f = path.join(root, '.plangraph/config.json'), c = JSON.parse(fs.readFileSync(f, 'utf8')); fs.writeFileSync(f, JSON.stringify({ ...c, caps: { ...c.caps, Ana: cap } }, null, 2) + '\n'); };
// A case: { name, args, repo: 'fixture' (default, fresh copy of the built fixture) | 'sp' | 'empty', stdin, setup(root), files: [rel paths printed after the run] }
const J = (...a: string[]) => [...a, '--json'];
// A plan file a case prints: a plan kind under its old name (`.plangraph/tickets.jsonl`) is the canonical text of that kind from the store, which is what
// the old file held; anything else is the file as it is.
function fileText(root: string, f: string): string {
  const kind = path.dirname(f) === '.plangraph' ? kindOfFile(path.basename(f)) : undefined;
  const store = kind && kind !== 'meta' ? readStoreAt(path.join(root, '.plangraph')) : null;
  if (store && kind === 'openitem') return store.exists(kind) ? serializeItems(store.readKind(kind) as OpenItem[]) : '(missing)\n'; // the register's own serializer wrote this file
  if (store && kind) return store.readText(kind) ?? '(missing)\n';
  const fp = path.join(root, f);
  return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '(missing)\n';
}
interface Case { name: string; args: string[]; repo?: 'sp' | 'empty'; stdin?: string; setup?: (root: string) => void; files?: string[] }
const CASES: Case[] = [
  // read commands, default and --json
  { name: 'ticket', args: ['ticket', 'T-5'] }, { name: 'ticket-json', args: J('ticket', 'T-5') },
  { name: 'ticket-verbose', args: ['ticket', 'T-5', '-v'] }, { name: 'ready-json-blocked', args: J('ticket', 'T-3') },
  { name: 'record-split-usage', args: ['record', 'split'] }, { name: 'record-retitle-usage', args: ['record', 'retitle'] }, { name: 'explain', args: ['explain'] }, { name: 'explain-whatif', args: ['explain', 'try'] }, { name: 'explain-json', args: J('explain', 'ticket') },
  { name: 'find-nohistory', args: ['find', 'T-5'] }, { name: 'find-noarg', args: ['find'] }, { name: 'trace-nohistory', args: ['trace', 'T-5'] }, { name: 'trace-noarg', args: ['trace'] }, { name: 'impact-nohistory', args: ['impact', 'T-5'] }, { name: 'impact-noarg', args: ['impact'] }, { name: 'impact-file-nohistory', args: ['impact', '--file', 'src/a.ts'] },
  { name: 'spec-ingest-noprofile', args: ['spec', 'ingest'] }, { name: 'spec-init-missing', args: ['spec', 'init', 'nope.md'] }, { name: 'spec-propose-empty', args: ['spec', 'propose'] }, { name: 'spec-gaps-empty', args: J('spec', 'gaps') }, { name: 'spec-accept-noarg', args: ['spec', 'accept'] },
  { name: 'spec-reject-unknown', args: ['spec', 'reject', 'R-nope', 'T-1'] }, { name: 'spec-waive-noreason', args: ['spec', 'waive', 'R-nope'] }, { name: 'spec-delivered-empty', args: J('spec', 'delivered') }, { name: 'spec-audit-noarg', args: ['spec', 'audit'] }, { name: 'spec-rejudge-nochanged', args: ['spec', 'rejudge'] }, { name: 'spec-label-noas', args: ['spec', 'label', 'R-nope'] },
  { name: 'err-typo', args: ['tikcet', 'T-5'] }, { name: 'explain-unknown', args: ['explain', 'nope'] },
  { name: 'ticket-missing', args: ['ticket', 'T-999'] }, { name: 'ticket-noarg', args: ['ticket'] },
  { name: 'neighbors', args: ['ticket', 'T-12', '--depth', '2'] }, { name: 'neighbors-json', args: J('ticket', 'T-12', '--depth', '2') },
  { name: 'chain', args: ['ticket', 'T-30'] }, { name: 'chain-json', args: J('ticket', 'T-30') },
  { name: 'size-usage', args: ['record', 'size'] }, { name: 'reopen-usage', args: ['record', 'reopen'] }, { name: 'capacity-usage', args: ['record', 'capacity'] }, { name: 'rename-usage', args: ['record', 'rename'] }, { name: 'rename-dry', args: ['record', 'rename', 'T-1', 'T-100', '--dry-run'] }, { name: 'node-usage', args: ['record', 'node'] }, { name: 'sprint-usage', args: ['record', 'sprint'] }, { name: 'drop-usage', args: ['record', 'drop'] }, { name: 'drop-dry', args: ['record', 'drop', 'T-3', '--reason', 'scope change', '--dry-run'] }, { name: 'audit-usage', args: ['record', 'audit'] }, { name: 'size-nofile', args: ['record', 'size', 'nofile.json'] },
  { name: 'verdict-usage', args: ['record', 'verdict'] }, { name: 'verdict-bad-status', args: ['record', 'verdict', 'T-1', 'nope', '--by', 'Ana'] },
  { name: 'census', args: ['census'] }, { name: 'census-json', args: J('census') }, { name: 'graph', args: ['graph', 'T-12', '--depth', '2'] }, { name: 'graph-json', args: J('graph', 'T-12', '--depth', '2') }, { name: 'graph-uri-bad', args: ['graph', 'pg:ticket/%2e%2e'] },
  { name: 'docs-list', args: ['docs', 'list'] }, { name: 'docs-check', args: ['docs', 'check'] }, { name: 'docs-export', args: ['docs', 'export', 'roadmap'] }, { name: 'docs-export-unknown', args: ['docs', 'export', 'nope'] },
  { name: 'docs-check-ci', args: ['docs', 'check', '--ci'] }, { name: 'docs-build-auto', args: ['docs', 'build', '--auto'] },
  { name: 'docs-build', args: ['docs', 'build'] }, { name: 'docs-build-check', args: ['docs', 'build'], files: ['docs/plangraph/roadmap.md'] },
  { name: 'ingest-links', args: ['ingest', 'links'] }, { name: 'ingest-links-scanned', args: ['ingest', 'links'], setup: (r) => { assert.equal(run(r, ['ingest', 'repos']).status, 0); } },
  { name: 'ingest-docs', args: ['ingest', 'docs', 'docs/plan.md'] }, { name: 'ingest-requirements', args: ['ingest', 'requirements', 'docs/plan.md'] },
  { name: 'ingest-git', args: ['ingest', 'git'], files: ['.plangraph/cache/git.jsonl'] }, { name: 'ingest-noarg', args: ['ingest'] }, { name: 'sync-fetch', args: ['ingest', 'fetch'] }, { name: 'trust-bad', args: ['setup', 'trust', 'nope'] }, { name: 'connect-bad', args: ['setup', 'connect', 'nope'] },
  { name: 'identity-propose', args: ['status', '--identities', '--propose'] }, { name: 'identity-list', args: ['status', '--identities'] }, { name: 'identity-map-unknown', args: ['record', 'link', 'person', 'jira:u1', 'Nobody'] },
  { name: 'flow-next', args: ['flow', 'next'] }, { name: 'flow-next-json', args: J('flow', 'next') }, { name: 'flow-brief', args: ['flow', 'brief', 'T-3'] }, { name: 'flow-brief-json', args: J('flow', 'brief', 'T-3') },
  { name: 'flow-status', args: ['flow', 'status'] }, { name: 'flow-status-json', args: J('flow', 'status') }, { name: 'flow-actions', args: ['flow', 'actions'] }, { name: 'flow-noarg', args: ['flow'] },
  { name: 'flow-claim', args: ['flow', 'claim', 'T-1', '--by', 'ana'] }, { name: 'flow-claim-unknown', args: ['flow', 'claim', 'T-999', '--by', 'ana'] },
  { name: 'flow-progress', args: ['flow', 'progress', 'T-1', '--to', 'claimed', '--by', 'ana'] }, { name: 'flow-progress-unknown', args: ['flow', 'progress', 'T-999', '--to', 'claimed', '--by', 'ana'] },
  { name: 'flow-done-noevidence', args: ['flow', 'done', 'T-1', '--by', 'ana'] }, { name: 'flow-done-unknown', args: ['flow', 'done', 'T-999', '--evidence', 'test:suite', '--by', 'ana'] },
  { name: 'flow-link', args: ['flow', 'link', 'T-1', 'jira:u1', 'ABC-1'] }, { name: 'flow-link-unknown', args: ['flow', 'link', 'T-999', 'jira:u1', 'ABC-1'] },
  { name: 'map', args: ['status'] }, { name: 'map-json', args: J('status') },
  { name: 'status-modules', args: ['status', '--modules'] }, { name: 'status-modules-json', args: J('status', '--modules') },
  { name: 'status-module', args: ['status', '--module', 'web'] }, { name: 'status-module-json', args: J('status', '--module', 'web') }, { name: 'status-module-noarg', args: ['status', '--module'] },
  { name: 'status-portfolio', args: ['status', '--portfolio'] }, { name: 'status-portfolio-alias', args: ['status', '--portfolio', 'nope'] },
  { name: 'context-key', args: ['ticket', 'T-3'] },
  { name: 'refresh-quiet', args: ['maintain', 'refresh', '--quiet'] }, { name: 'refresh-fast', args: ['maintain', 'refresh', '--fast'] }, { name: 'maintain-refresh-max-age', args: ['maintain', 'refresh', '--fast', '--quiet', '--max-age', '600'] }, { name: 'maintain-bootstrap-dry-run', args: ['maintain', 'bootstrap', '--dry-run'] },
  { name: 'hook-prompt', args: ['maintain', 'hook'], stdin: JSON.stringify({ session_id: 's1', prompt: 'who owns T-3?' }) }, { name: 'hook-prompt-nokey', args: ['maintain', 'hook'], stdin: JSON.stringify({ session_id: 's2', prompt: 'hello' }) },
  { name: 'consent-hook-trust', args: ['maintain', 'consent-hook'], stdin: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'plangraph setup trust jira:fake.example' }, cwd: '/work/repo', permission_mode: 'default' }) },
  { name: 'githooks-install-dry', args: ['setup', 'githooks', '--dry-run'] }, { name: 'check-commit-msg-missing-file', args: ['check', 'commit-msg', 'no-such-message-file'] },
  { name: 'takeover-nofetch', args: ['setup', 'takeover', '--no-fetch'] },
  { name: 'harden-consent-without-apply', args: ['setup', 'harden', '--consent', 'x'] }, // the preview prints the real account home, which a child process cannot redirect, so only the usage refusal is frozen here; the preview and --apply are covered by test/harden.test.ts
  { name: 'scenario-nocaps', args: ['scenario'] }, { name: 'scenario-badcaps', args: ['scenario', '--caps', '0'] }, // usage refusals before any solver run; the table is covered by test/scenario.test.ts with a stub solver
  { name: 'uninstall', args: ['setup', 'uninstall'] }, { name: 'uninstall-yes', args: ['setup', 'uninstall', '--yes'] },
  { name: 'archive-usage', args: ['record', 'archive'] }, { name: 'delete-usage', args: ['record', 'delete'] }, { name: 'reset', args: ['setup', 'reset'] },
  { name: 'ingest-source-usage', args: ['ingest', 'source'] }, { name: 'ingest-source-unknown', args: ['ingest', 'source', 'nope'] }, { name: 'ingest-source-unconfigured', args: ['ingest', 'source', 'ado'] },
  { name: 'absorb-usage', args: ['ingest', 'absorb'] }, { name: 'absorb-nograph', args: ['ingest', 'absorb', 'nope'] }, // the refusal without a consent token; the repository, the exclude line and the commits are covered by test/setup-init-workspace.test.ts and test/workspace-autocommit.test.ts
  { name: 'fmt', args: ['maintain', 'fmt'] }, { name: 'resolve', args: ['maintain', 'resolve'] }, { name: 'compact-refused', args: ['maintain', 'compact'] }, { name: 'migrate-current', args: ['maintain', 'migrate'] },
  { name: 'resolve-scalar-left', args: ['maintain', 'resolve'], setup: (r) => { const d = path.join(r, '.plangraph/nodes/ticket/ab'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'x~00000000.pg'), 'id "x"\n<<<<<<< HEAD\nowner "a"\n=======\nowner "b"\n>>>>>>> t\n'); } },
  { name: 'link-needs', args: ['record', 'link', 'needs', '--from-tracker'] }, { name: 'link-needs-noflag', args: ['record', 'link', 'needs'] },
  { name: 'repo', args: ['record', 'link', 'repo'] }, { name: 'repo-badpath', args: ['ingest', 'repos', 'nope'] }, { name: 'ingest-modules-dry', args: ['ingest', 'modules', '--dry-run'] },
  { name: 'drop-badlabel', args: ['ingest', 'drop', '--sys', 'nope'] }, { name: 'drop-nothing', args: ['ingest', 'drop', '--sys', 'jira:work'] },
  { name: 'import-noarg', args: ['ingest', 'saved'] }, { name: 'import-unknown-sys', args: ['ingest', 'saved', '--sys', 'nope', 'x.json'] },
  { name: 'sprint', args: ['status', '--sprint', '3'] }, { name: 'sprint-json', args: ['status', '--sprint', '3', '--json'] }, { name: 'sprint-verbose', args: ['status', '--sprint', '3', '-v'] },
  { name: 'person', args: ['status', '--person', 'Ana'] }, { name: 'person-json', args: J('status', '--person', 'Ana') },
  { name: 'blockers', args: ['status', '--blockers'] }, { name: 'blockers-json', args: J('status', '--blockers') },
  { name: 'findings', args: ['status', '--findings'] }, { name: 'findings-kind', args: ['status', '--findings', 'external'] }, { name: 'findings-json', args: J('status', '--findings') },
  { name: 'rules', args: ['status', '--rules'] }, { name: 'rules-topic', args: ['status', '--rules', 'loops'] }, { name: 'rules-json', args: J('status', '--rules') },
  { name: 'rules-repo', args: ['status', '--rules', '--wolf'] }, { name: 'rules-repo-json', args: J('status', '--rules', '--wolf') }, { name: 'rules-repo-max', args: ['status', '--rules', '--wolf', '--max', '1'] },
  { name: 'rules-repo-nowolf', args: ['status', '--rules', '--wolf'], setup: (r) => fs.rmSync(path.join(r, '.wolf'), { recursive: true }) },
  { name: 'check-links', args: ['check', '--links'] }, { name: 'record-verify-usage', args: ['record', 'verify'] }, { name: 'check-done', args: ['check', '--done'] }, { name: 'check-paths', args: ['check', '--paths'] }, { name: 'tracker-sync', args: ['record', 'tracker', 'sync', '--preview'] }, { name: 'check', args: ['check'] }, { name: 'check-json', args: J('check') },
  { name: 'ready', args: ['ticket', 'T-8'] }, { name: 'ready-ok', args: ['ticket', 'T-1'] }, { name: 'whatif-ok', args: ['try', 'T-40', '--sprint', '6'] }, { name: 'ready-json', args: J('ticket', 'T-8') }, { name: 'ready-blocked', args: ['ticket', 'T-3'] }, { name: 'ready-noarg', args: ['status', '--ready'] },
  { name: 'ready-bulk', args: ['status', '--ready', '--person', 'Ana', '--sprint', '1'] }, { name: 'ready-bulk-json', args: J('status', '--ready', '--sprint', '3') }, { name: 'ready-bulk-both', args: ['status', '--ready', 'T-8', '--sprint', '3'] },
  { name: 'verify', args: ['check', '--independent'] }, { name: 'verify-json', args: J('check', '--independent') },
  { name: 'whatif', args: ['try', 'T-9', '--sprint', '4'] }, { name: 'whatif-json', args: J('try', 'T-9', '--sprint', '4') },
  { name: 'whatif-to', args: ['try', 'T-9', '--to', 'Ben'] }, { name: 'whatif-noarg', args: ['try'] },
  { name: 'whatif-relieve', args: ['try', '--relieve', 'Ana', '--sprint', '3'], setup: (r) => capAna(r, 12) }, { name: 'whatif-relieve-json', args: J('try', '--relieve', 'Ana', '--sprint', '3'), setup: (r) => capAna(r, 12) },
  { name: 'whatif-relieve-none', args: ['try', '--relieve', 'Ana', '--sprint', '1'], setup: (r) => capAna(r, 4) }, { name: 'whatif-relieve-write', args: ['try', '--relieve', 'Ana', '--sprint', '3', '--write'] },
  { name: 'repair-noarg', args: ['record', 'repair'] }, { name: 'repair-unknown', args: ['record', 'repair', 'T-999', '--sprint', '2'] },
  { name: 'forecast', args: ['forecast'] }, { name: 'forecast-json', args: J('forecast') },
  { name: 'forecast-by-module', args: ['forecast', '--by', 'module'] }, { name: 'forecast-by-module-bad', args: ['forecast', '--by', 'team'] },
  { name: 'forecast-nohistory', args: ['forecast'], setup: (r) => fs.rmSync(path.join(r, '.plangraph/history.jsonl')) },
  { name: 'simulate', args: ['forecast', '--risk', '--runs', '50', '--seed', '3'] }, { name: 'simulate-json', args: J('forecast', '--risk', '--runs', '50', '--seed', '3') },
  { name: 'open-items', args: ['status', '--open'] }, { name: 'open-items-json', args: J('status', '--open') },
  { name: 'open-items-mine', args: ['status', '--open', '--mine', '--me', 'Ana'] },
  { name: 'open-items-suggest', args: ['status', '--open', '--suggest-from-status'] }, { name: 'open-items-suggest-json', args: J('status', '--open', '--suggest-from-status') },
  { name: 'open-items-suggest-write', args: ['record', 'open-item', '--suggest-from-status', '--write'] },
  { name: 'open-items-findings', args: ['record', 'open-item', '--findings', '-', '--write'], stdin: jl([{ key: 'T-30', kind: 'plan_text', text: 'late finding' }]), files: ['.plangraph/open-items.jsonl'] },
  { name: 'open-items-reopen', args: ['record', 'open-item', '--reopen', 'T-20', 'decision', '--write'], files: ['.plangraph/open-items.jsonl'] },
  { name: 'card', args: ['maintain', 'card'] }, { name: 'card-json', args: J('maintain', 'card') }, { name: 'card-line', args: ['status', '--line'] }, { name: 'card-line-json', args: J('status', '--line') },
  { name: 'card-write', args: ['maintain', 'card', '--write'], files: ['.wolf/STATUS.md'] }, { name: 'card-if-present', args: ['maintain', 'card', '--if-present'] },
  { name: 'card-if-present-noindex', args: ['maintain', 'card', '--if-present'], repo: 'empty' },
  { name: 'drift-code', args: ['check', '--drift', '--code'] }, { name: 'drift-code-alone', args: ['check', '--code'] },
  { name: 'hygiene', args: ['check', '--hygiene'] }, { name: 'hygiene-json', args: J('check', '--hygiene') },
  { name: 'pace', args: ['check', '--pace'] }, { name: 'pace-json', args: J('check', '--pace') },
  { name: 'stale', args: ['check', '--stale', '--ref', 'HEAD'] }, { name: 'stale-list', args: ['check', '--stale', '--ref', 'HEAD', '--list'] },
  { name: 'refs-update', args: ['record', 'fingerprints', '--ref', 'HEAD'], files: ['.plangraph/refs.jsonl'] },
  { name: 'bundle', args: ['maintain', 'units', '--bundle', 'T-3', 'T-5'] }, { name: 'bundle-missing', args: ['maintain', 'units', '--bundle', 'T-999'] },
  { name: 'units', args: ['maintain', 'units', '--keys', 'T-3,T-5,T-9', '--size', '2', '--out', 'units-out'], files: ['units-out/u001.md', 'units-out/u001.in.json', 'units-out/units.json'] },
  { name: 'schedule-load', args: ['maintain', 'schedule', 'new-schedule.json', 'archive-a'], setup: (r) => put(r, 'new-schedule.json', JSON.stringify(genPlan({ n: 40, people: 3, seed: 7 }).schedule.map((s) => ({ item: s.key, owner: s.owner, sprint: s.key === 'T-9' ? s.sprint + 1 : s.sprint })))), files: ['.plangraph/schedule.jsonl'] },
  { name: 'report', args: ['docs', 'report'], files: ['.plangraph/report.md', '.plangraph/report.html'] }, { name: 'report-badflag', args: ['docs', 'report', '--jira', 'x.json'] },
  { name: 'build', args: ['maintain', 'build'] }, { name: 'build-json', args: J('maintain', 'build') },
  { name: 'export', args: ['maintain', 'export'] },
  { name: 'schedule-tracker', args: ['record', 'schedule', 'tracker'] },
  { name: 'history', args: ['record', 'history'] },
  { name: 'doctor', args: ['setup', 'doctor'] }, { name: 'doctor-json', args: J('setup', 'doctor') },
  { name: 'doctor-fix', args: ['setup', 'doctor', '--fix'] },
  { name: 'doctor-conflict', args: ['setup', 'doctor'], setup: (r) => { const d = path.join(r, '.plangraph/nodes/ticket/ab'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'x~00000000.pg'), 'id "x"\n<<<<<<< HEAD\nowner "a"\n=======\nowner "b"\n>>>>>>> t\n'); } }, // a conflicted node file: doctor counts the problem files
  { name: 'integrations', args: ['setup', 'doctor', '--integrations'] }, { name: 'integrations-verbose', args: ['setup', 'doctor', '--integrations', '-v'] }, { name: 'integrations-json', args: J('setup', 'doctor', '--integrations') },
  { name: 'init', args: ['setup', 'init'], repo: 'empty', files: ['.plangraph/config.json', '.plangraph/.gitignore', '.plangraph/format.json'] }, { name: 'init-json', args: J('setup', 'init'), repo: 'empty' },
  { name: 'learn-from-wolf-text', args: ['record', 'learning', '--from-wolf', 'Never confirm a checkout from the redirect; wait for the webhook.'], files: ['.plangraph/learnings.jsonl'] },
  { name: 'learn-from-wolf-nomatch', args: ['record', 'learning', '--from-wolf', 'no such rule'] }, { name: 'learn-noarg', args: ['record', 'learning'] }, { name: 'learn-number', args: ['record', 'learning', '--from-wolf', '3'] },
  { name: 'learn-bad-handle', args: ['record', 'learning', '--from-wolf', 'w000000'] },
  { name: 'sp-ingest', args: ['ingest', 'plan', 'docs/superpowers/plans/2026-11-20-widget-export.md', '--ledger', 'none'], repo: 'sp', files: ['.plangraph/tickets.jsonl', '.plangraph/edges.jsonl', '.plangraph/refs.jsonl'] },
  { name: 'sp-ingest-json', args: J('ingest', 'plan', 'docs/superpowers/plans/2026-11-20-widget-export.md', '--ledger', 'none', '--owner', 'Ana', '--sprint', '2'), repo: 'sp' },
  { name: 'sp-ingest-missing', args: ['ingest', 'plan', 'docs/nope.md'], repo: 'sp' }, { name: 'sp-ingest-noarg', args: ['ingest', 'plan'], repo: 'sp' }, { name: 'adopt-noscope', args: ['ingest', 'adopt'], repo: 'sp' }, { name: 'infra-dry', args: ['ingest', 'infra', '--dry-run'], repo: 'sp' }, { name: 'check-audit', args: ['check', 'audit'], repo: 'sp' },
  { name: 'sp-link', args: ['record', 'link', 'plan', 'T-3', 'docs/plan.md', '--tasks', '1,2'], files: ['.plangraph/refs.jsonl'] },
  { name: 'sp-link-missing', args: ['record', 'link', 'plan', 'T-3', 'docs/none.md'] }, { name: 'sp-link-noarg', args: ['record', 'link', 'plan'] },
  { name: 'jira-import', args: ['ingest', 'jira', 'import', 'issue.json', '--out', 'snap.jsonl'], setup: (r) => put(r, 'issue.json', fx('jira-connector-issue.json')), files: ['snap.jsonl'] },
  { name: 'jira-import-noarg', args: ['ingest', 'jira', 'import'] }, { name: 'jira-import-badfile', args: ['ingest', 'jira', 'import', 'nope.json', '--out', 'snap.jsonl'] },
  { name: 'jira-text', args: ['ingest', 'jira', 'text', 'DEMO-1', '--out', 'jt', '--from-json', 'issue.json'], setup: (r) => put(r, 'issue.json', fx('jira-connector-issue.json')), files: ['jt/DEMO-1.txt'] },
  { name: 'jira-text-noarg', args: ['ingest', 'jira', 'text'] },
  { name: 'jira-pull-nocreds', args: ['ingest', 'jira', 'pull', '--out', 'snap.jsonl'] },
  // error paths: bad arguments, unknown command, missing data
  { name: 'err-nocommand', args: [] }, { name: 'err-unknown', args: ['frobnicate'] }, { name: 'err-badflag', args: ['ticket', 'T-5', '--bogus'] },
  { name: 'err-badflag-sprint', args: ['status', '--sprint', '--bogus'] }, { name: 'err-sprint-nan', args: ['status', '--sprint', 'abc'] }, { name: 'err-person-noarg', args: ['status', '--person'] },
  { name: 'err-noplangraph-ticket', args: ['ticket', 'T-1'], repo: 'empty' }, { name: 'err-noplangraph-build', args: ['maintain', 'build'], repo: 'empty' },
  { name: 'err-noplangraph-check', args: ['check'], repo: 'empty' }, { name: 'err-noplangraph-doctor', args: ['setup', 'doctor'], repo: 'empty' },
  { name: 'err-noplangraph-learn', args: ['record', 'learning', '--from-wolf', 'x'], repo: 'empty' },
  { name: 'scrub-clean', args: ['maintain', 'scrub'] },
  { name: 'card-store-problem', args: ['maintain', 'card'], setup: (r) => { const d = path.join(r, '.plangraph/nodes/ticket/ab'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'x~00000000.pg'), 'id "x"\n<<<<<<< HEAD\nowner "a"\n=======\nowner "b"\n>>>>>>> t\n'); } },
  { name: 'check-store-problem', args: ['check'], setup: (r) => { const d = path.join(r, '.plangraph/nodes/ticket/ab'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'x~00000000.pg'), 'id "x"\n<<<<<<< HEAD\nowner "a"\n=======\nowner "b"\n>>>>>>> t\n'); } },
  { name: 'err-newer-format', args: ['ticket', 'T-5'], setup: (r) => put(r, '.plangraph/format.json', '{"format_version":99,"min_reader":99}\n') },
];

for (const c of CASES) {
  test(`golden: ${c.name}`, () => {
    const root = path.join(BASE, 'run-' + c.name); const src = { sp: SPREPO, empty: EMPTY }[c.repo as 'sp' | 'empty'] || TEMPLATE; // no repo reads undefined: the fixture
    fs.cpSync(src, root, { recursive: true });
    if (c.setup) c.setup(root);
    const r = run(root, c.args, c.stdin);
    assert.equal(r.error, undefined, String(r.error));
    let body = `$ plangraph ${c.args.join(' ')}\nexit: ${r.status}\n--- stdout\n${r.stdout}--- stderr\n${r.stderr}`;
    for (const f of c.files || []) body += `--- file ${f}\n${fileText(root, f)}`;
    const got = normalizeGolden(normalize(body, root));
    const file = path.join(GOLD, c.name + '.txt');
    if (UPDATE) { fs.mkdirSync(GOLD, { recursive: true }); fs.writeFileSync(file, got); return; }
    assert.ok(fs.existsSync(file), `missing golden ${c.name}.txt (run with UPDATE_GOLDEN=1 and review it)`);
    assert.equal(got, normalizeGolden(fs.readFileSync(file, 'utf8'))); // both sides normalized: a fingerprint or plan file name is backend-specific
  });
}

test('golden: every registered command is exercised', async () => {
  const { registry, resolveCommand } = await import('../src/registry.ts');
  const used = new Set(CASES.map((c) => resolveCommand(registry, c.args)?.name).filter(Boolean)); // a command line names the longest registered key (`flow done`, `ingest jira pull`)
  const missing = [...registry.keys()].filter((h) => !used.has(h));
  assert.deepEqual(missing, []);
  assert.ok(registry.size >= 33);
});
