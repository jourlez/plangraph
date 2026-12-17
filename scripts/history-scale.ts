// Scale measurement of the history tier (docs/HISTORY.md section 5, Limits at scale): generates a synthetic history of N rows (60 % commit_ref over 171 repositories and 24 months,
// 30 % work_item over 7 projects, 10 % doc) in a temp graph directory through the real writer (writeHistoryRows), then times the operations an ingest and a query
// run do. Each step runs in its own process, so its peak RSS is its own. No company data, no network; the directory is removed at the end unless --keep.
// usage: node scripts/history-scale.ts [--rows N] [--units U] [--dir PATH] [--keep] [--steps a,b,...] [--gone-at I] [--json]
//   steps (default all, in this order): gen build-full build-noop rerun read scan coverage sink gone build-gone node-build
//   --units: how many repositories the sink step loads (default 171); per unit it puts the repository's commits and docs again (unchanged),
//            asks the ids under the repository's prefix and marks the missing ones gone, as the git source does.
//   --gone-at: which commit of each of 10 repositories the gone step marks (default 0; a second run on a kept --dir passes another number).
//   A kept --dir can be measured again without gen (--steps build-full,...): build-full ignores the existing index, node-build changes a ticket every run.
// The tiny run in test/history-scale-script.test.ts keeps it working.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { writeFormat, FORMAT_VERSION } from '../lib/store.ts';
import { openStore } from '../lib/planstore.ts';
import type { Row as PlanRow } from '../lib/planstore.ts';
import { listHistoryFiles, readHistory, writeHistoryRows } from '../lib/history/shards.ts';
import * as shards from '../lib/history/shards.ts';
import type { Row } from '../lib/history/kinds.ts';
import { historySink } from '../lib/sources/history-sink.ts';
import { buildIndex } from '../src/db.ts';
import { genPlan } from '../test/fixtures/gen.ts';

const SEEN = '2026-12-15T00:00:00.000Z', LATER = '2026-12-16T00:00:00.000Z';
const REPOS = 171, PROJECTS = 7, MONTHS = 24, BATCH = 20_000;
const STEPS = ['gen', 'build-full', 'build-noop', 'rerun', 'read', 'scan', 'coverage', 'sink', 'gone', 'build-gone', 'node-build'] as const;
const KINDS = ['commit_ref', 'work_item', 'doc'] as const;

const repoId = (r: number): string => `azure-devops/acme/proj${r % PROJECTS}/repo-${r}`;
const sha = (s: string): string => crypto.createHash('sha1').update(s).digest('hex');
const iso = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');
const WORDS = 'order payment ship address login token refund account invoice stock sync retry queue cache index report export import webhook'.split(' ');
const words = (i: number, n: number): string => { let s = ''; for (let k = i; s.length < n; k++) s += `${WORDS[(k * 7 + i) % WORDS.length]} `; return s.slice(0, n).trim(); };

/** The counts of each kind for N rows, and the rows of each unit, generated on demand (the same arguments give the same rows). */
function shape(n: number): { commits: number; items: number; docs: number } {
  const commits = Math.floor(n * 0.6), items = Math.floor(n * 0.3);
  return { commits, items, docs: n - commits - items };
}
const perRepo = (total: number, r: number): number => Math.floor(total / REPOS) + (r < total % REPOS ? 1 : 0);
function commitsOf(n: number, r: number): Row[] {
  const count = perRepo(shape(n).commits, r), repo = repoId(r), start = Date.UTC(2024, 11, 1), span = MONTHS * 30 * 86_400_000;
  return Array.from({ length: count }, (_, i) => {
    const s = sha(`${r}:${i}`);
    return { v: 1, kind: 'commit_ref', id: `${repo}@${s}`, src: { system: 'git' }, repo, sha: s, date: iso(start + Math.floor((i * span) / Math.max(1, count))), author: `person:dev-${(i + r) % 40}`, subject: words(i, 50), work_items: i % 4 === 0 ? [`jira:P${r % PROJECTS}-${i % 5000}`] : [], files_changed: 1 + (i % 9), insertions: i % 50, deletions: i % 20 };
  });
}
function docsOf(n: number, r: number): Row[] {
  const count = perRepo(shape(n).docs, r), repo = repoId(r);
  return Array.from({ length: count }, (_, i) => { const p = `docs/area-${i % 20}/note-${i}.md`; return { v: 1, kind: 'doc', id: `${repo}:${p}`, src: { system: 'git' }, repo, path: p, doc_kind: i % 5 ? 'other' : 'readme', title: words(i, 30), headings: [words(i + 1, 20)], size: 400, text: words(i, 400) }; });
}
function itemsOf(n: number, p: number): Row[] {
  const count = Math.floor(shape(n).items / PROJECTS) + (p < shape(n).items % PROJECTS ? 1 : 0), project = `P${p}`, t0 = Date.UTC(2024, 0, 1);
  return Array.from({ length: count }, (_, i) => {
    const k = i + 1, key = `${project}-${k}`;
    return { v: 1, kind: 'work_item', id: `jira:${key}`, src: { system: 'jira', tenant: 'acme', native_id: String(k) }, tracker: 'jira', project, key, type: k % 9 === 0 ? 'Bug' : 'Story', status: k % 3 ? 'Done' : 'In UAT', status_category: k % 3 ? 'done' : 'indeterminate',
      summary: words(k, 60), created: iso(t0 + k * 3_600_000), updated: iso(t0 + (k + 50) * 3_600_000), assignee: `person:dev-${k % 40}`, labels: [], components: [], fix_versions: [], affects_versions: [], sprints: [], subtasks: [], links: [], custom: {}, counts: { comments: 0, changes: 1, attachments: 0, worklogs: 0, remote_links: 0 } };
  });
}
/** Every row of the dataset as [kind, batch] pairs, a batch at most BATCH rows of one kind, grouped by shard so a shard is written about once. */
function* batches(n: number): Generator<[string, Row[]]> {
  const out = function* (kind: string, unit: (i: number) => Row[], units: number): Generator<[string, Row[]]> {
    let buf: Row[] = [];
    for (let i = 0; i < units; i++) { buf.push(...unit(i)); if (buf.length >= BATCH) { yield [kind, buf]; buf = []; } }
    if (buf.length) yield [kind, buf];
  };
  yield* out('commit_ref', (r) => commitsOf(n, r), REPOS);
  yield* out('work_item', (p) => itemsOf(n, p), PROJECTS);
  yield* out('doc', (r) => docsOf(n, r), REPOS);
}

/** Every file under history/ an hour old, as a commit made earlier would leave it (outside the racy window of the build that follows). */
function age(dir: string): void {
  const t = new Date(Date.now() - 3_600_000);
  const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else fs.utimesSync(p, t, t); } };
  walk(path.join(dir, 'history'));
}

type Extra = Record<string, unknown>;
const STEP: Record<(typeof STEPS)[number], (dir: string, n: number, units: number, goneAt: number) => Promise<Extra> | Extra> = {
  gen(dir, n) {
    writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
    let rows = 0;
    for (const [kind, b] of batches(n)) { writeHistoryRows(dir, kind, b, { seen: SEEN }); rows += b.length; }
    age(dir);
    const files = listHistoryFiles(dir);
    return { rows, shards: files.length, mb: Math.round(files.reduce((s, f) => s + f.bytes, 0) / 1e5) / 10, largestKb: Math.round(Math.max(...files.map((f) => f.bytes)) / 1024) };
  },
  'build-full': (dir) => { const r = buildIndex({ dir }, { incremental: false }); return { shards: r.history.shards, rows: r.history.rows }; },
  'build-noop': (dir) => { const r = buildIndex({ dir }); return { shards: r.history.shards, rows: r.history.rows }; },
  rerun(dir, n) {
    let written = 0;
    for (const [kind, b] of batches(n)) written += writeHistoryRows(dir, kind, b, { seen: LATER }).shards.length;
    return { shardsWritten: written };
  },
  read(dir) { const out: Extra = {}; for (const k of KINDS) out[k] = readHistory(dir, k).length; return out; },
  scan(dir) {
    const scan = (shards as Record<string, unknown>).scanHistory as ((d: string, k: string, f: (r: Row) => void) => void) | undefined;
    if (!scan) return { skipped: 'no scanHistory in this version' };
    const out: Extra = {}; for (const k of KINDS) { let c = 0; scan(dir, k, () => { c++; }); out[k] = c; } return out;
  },
  async coverage(dir) { // the live rows per kind and source system, as an ingest run's coverage report counts them (every kind of the registry)
    const { KIND_NAMES } = await import('../lib/history/kinds.ts');
    const lookup = await import('../lib/history/lookup.ts').then((m) => m.historyLookup(dir)).catch(() => null); // absent before the bounded reader existed
    let systems = 0;
    for (const kind of KIND_NAMES) {
      if (lookup) { systems += lookup.liveBySystem(kind).size; continue; }
      const by = new Set<string>(); for (const r of readHistory(dir, kind)) if (r.gone === undefined || r.gone === null) by.add((r.src as { system: string }).system); systems += by.size;
    }
    return { kinds: KIND_NAMES.length, systems, path: lookup ? 'lookup' : 'readHistory' };
  },
  async sink(dir, n, units) {
    const sink = historySink(dir), at = LATER, t0 = performance.now();
    let gone = 0, ids = 0;
    for (let r = 0; r < Math.min(units, REPOS); r++) {
      for (const [kind, rows, prefix] of [['commit_ref', commitsOf(n, r), `${repoId(r)}@`], ['doc', docsOf(n, r), `${repoId(r)}:`]] as const) {
        await sink.put(kind, rows as never, { seen: at, source: 'git', unit: repoId(r), complete: true });
        const keep = new Set(rows.map((x) => x.id as string)), have = await sink.existingIds(kind, prefix);
        ids += have.length;
        const missing = have.filter((i) => !keep.has(i));
        if (missing.length) gone += await sink.markGone(kind, missing, at);
      }
    }
    const units2 = Math.min(units, REPOS);
    return { units: units2, idsListed: ids, gone, msPerUnit: Math.round((performance.now() - t0) / units2) };
  },
  async gone(dir, n, _units, goneAt) {
    const ids = Array.from({ length: 10 }, (_, k) => { const c = commitsOf(n, (k * 13) % REPOS); return c[goneAt % Math.max(1, c.length)]?.id as string; }).filter(Boolean);
    const before = new Map(listHistoryFiles(dir, 'commit_ref').map((f) => [f.rel, fs.statSync(path.join(dir, f.rel)).mtimeMs]));
    const gone = await historySink(dir).markGone('commit_ref', ids, LATER); // as a source marks rows gone: through the sink
    const written = listHistoryFiles(dir, 'commit_ref').filter((f) => before.get(f.rel) !== fs.statSync(path.join(dir, f.rel)).mtimeMs).length;
    return { gone, shardsWritten: written };
  },
  'build-gone': (dir) => { const r = buildIndex({ dir }); return { shards: r.history.shards, rows: r.history.rows }; },
  'node-build'(dir) {
    const s = openStore({ dir, root: dir }), plan = genPlan({ n: 3, seed: 1 });
    s.writeKind('ticket', plan.tickets.map((t, i) => (i === 0 ? { ...t, summary: `changed at ${Date.now()}` } : t)) as unknown as PlanRow[]); // one ticket changes on every run
    const r = buildIndex({ dir }); return { rebuilt: r.rebuilt.length, patched: r.patched, shards: r.history.shards };
  },
};

async function child(step: (typeof STEPS)[number], dir: string, n: number, units: number, goneAt: number): Promise<void> {
  const t0 = performance.now(), extra = await STEP[step](dir, n, units, goneAt);
  process.stdout.write(`${JSON.stringify({ step, ms: Math.round(performance.now() - t0), peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024), ...extra })}\n`);
}

const { values } = parseArgs({ options: { rows: { type: 'string', default: '200000' }, units: { type: 'string', default: String(REPOS) }, dir: { type: 'string' }, keep: { type: 'boolean', default: false }, steps: { type: 'string' }, 'gone-at': { type: 'string', default: '0' }, json: { type: 'boolean', default: false }, child: { type: 'string' } }, allowPositionals: false });
const n = Number(values.rows), units = Number(values.units), goneAt = Number(values['gone-at']);
if (!Number.isSafeInteger(n) || n < 10 || !Number.isSafeInteger(units) || units < 1 || !Number.isSafeInteger(goneAt) || goneAt < 0) { process.stderr.write('usage: node scripts/history-scale.ts [--rows N >= 10] [--units U >= 1] [--dir PATH] [--keep] [--steps a,b] [--json]\n'); process.exit(2); }
if (values.child !== undefined) {
  await child(values.child as (typeof STEPS)[number], values.dir as string, n, units, goneAt);
} else {
  const steps = values.steps ? values.steps.split(',') : [...STEPS];
  const bad = steps.find((s) => !(STEPS as readonly string[]).includes(s));
  if (bad !== undefined) { process.stderr.write(`unknown step ${bad}: ${STEPS.join(', ')}\n`); process.exit(2); }
  const dir = values.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hscale-'));
  fs.mkdirSync(dir, { recursive: true });
  let failed = false;
  for (const step of steps) {
    const r = spawnSync(process.execPath, [import.meta.filename, '--child', step, '--dir', dir, '--rows', String(n), '--units', String(units), '--gone-at', String(goneAt)], { encoding: 'utf8', maxBuffer: 1 << 26 });
    const line = r.stdout.trim().split('\n').at(-1) ?? '';
    if (r.status !== 0 || !line.startsWith('{')) { process.stderr.write(`${step} failed (exit ${r.status}):\n${r.stderr.slice(-2000)}\n`); failed = true; break; }
    if (values.json) process.stdout.write(`${line}\n`);
    else { const o = JSON.parse(line) as Record<string, unknown>; const { step: s, ms, peakRssMb, ...rest } = o; process.stdout.write(`${String(s).padEnd(11)} ${String(ms).padStart(8)} ms ${String(peakRssMb).padStart(6)} MB  ${JSON.stringify(rest)}\n`); }
  }
  if (!values.keep && values.dir === undefined) fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}
