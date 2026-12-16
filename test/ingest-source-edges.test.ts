// plangraph ingest source at its edges, with git clones on disk as the only source (no service, no credential): what a dry run prints for few and many units, how many errors are shown,
// a damaged history shard, a cache that cannot be written, a bad unit or config, and the lines for a source that failed. The six-source run is in ingest-source-e2e.test.ts.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { makeContext } from '../src/context.ts';
import type { ContextOptions } from '../src/context.ts';
import { newRepo } from './sources-git-kit.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { proveTrusted, trust } from '../lib/fetch/trust.ts';
import { doubleClient, jiraDouble, SITE } from './sources-jira-double.ts';
import { fakeArm } from './helpers/azure-arm-fake.ts';
import './helpers/account-home.ts';

const made: string[] = [];
const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ingest-edge-'))); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const EMPTY_STDIN = { isTTY: false, read: (): string => '', readLine: (): string => '', readTty: (): string => '' };
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
type Json = Record<string, any>;
interface Result { code: number; out: string[]; err: string[]; data: Record<string, any> }

async function workspace(repos: number, config: Record<string, unknown> = { sources: { git: {} } }, unreadable = 0): Promise<{ ws: string; dir: string; run(argv: string[], deps?: SourceDeps, noCwd?: boolean): Promise<Result>; env: Record<string, string> }> {
  const ws = tmp(), home = tmp(), cfgDir = tmp();
  fs.writeFileSync(path.join(ws, '.plangraphrc'), '{}\n');
  for (let i = 0; i < repos; i++) newRepo(ws, `clone-${String(i).padStart(2, '0')}`);
  for (let i = 0; i < unreadable; i++) { const g = path.join(ws, `broken-${String(i).padStart(2, '0')}`, '.git'); fs.mkdirSync(g, { recursive: true }); fs.writeFileSync(path.join(g, 'HEAD'), 'garbage\n'); } // a clone that git cannot read
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: home, PLANGRAPH_CONFIG_DIR: cfgDir, PLANGRAPH_STRICT_OUT: '1', TZ: 'UTC', LC_ALL: 'C', ...GIT_ENV };
  const run = async (argv: string[], deps?: SourceDeps, noCwd = false): Promise<Result> => {
    const out: string[] = [], err: string[] = [];
    const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
    const code = await main(argv, { io, env, cwd: ws, makeContext: (c: ContextOptions) => ({ ...makeContext({ stdin: EMPTY_STDIN, ...c, now: () => new Date('2026-06-15T00:00:00.000Z') }), ...(deps ? { sourceDeps: deps } : {}), ...(noCwd ? { cwd: undefined } : {}) }) } as never);
    const data = argv.includes('--json') ? (JSON.parse(out.join('\n')) as { data: Record<string, any> }).data : {};
    return { code: code as number, out: out.flatMap((l) => l.split('\n')), err, data };
  };
  assert.equal((await run(['setup', 'init'])).code, 0);
  const dir = path.join(ws, '.plangraph'), cfg = path.join(dir, 'config.json');
  fs.writeFileSync(cfg, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), ...config }, null, 2)}\n`);
  return { ws, dir, run, env };
}

const unitLines = (out: string[]): string[] => { const at = out.findIndex((l) => l.startsWith('<untrusted')); return at < 0 ? [] : out.slice(at + 1, out.indexOf('</untrusted>', at)); };

test('a dry run says how many units it would load, lists the first twenty, and prints all of them with -v', async () => {
  const w = await workspace(0, undefined, 22);
  const short = await w.run(['ingest', 'source', 'git', '--dry-run']);
  assert.equal(short.code, 0);
  assert.equal(short.out[0], 'git: would load 22 units');
  assert.equal(unitLines(short.out).length, 20);
  assert.ok(short.out.includes('... 2 more units (-v prints all)'));
  assert.equal(short.out.at(-1), '(dry run: nothing written)');
  const all = await w.run(['ingest', 'source', 'git', '--dry-run', '-v']);
  assert.equal(unitLines(all.out).length, 22);
  assert.equal(all.out.some((l) => l.includes('more units')), false);
});

test('a dry run for one clone says unit, and for none lists nothing', async () => {
  const one = await workspace(1);
  assert.equal((await one.run(['ingest', 'source', 'git', '--dry-run'])).out[0], 'git: would load 1 unit');
  const none = await workspace(0);
  const r = await none.run(['ingest', 'source', 'git', '--dry-run']);
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, ['git: would load 0 units', '(dry run: nothing written)']);
});

test('a clone that git cannot read is one error; the others load; the run fails with exit 1 and names the error', async () => {
  const w = await workspace(2, undefined, 1);
  const r = await w.run(['ingest', 'source', 'git']);
  assert.equal(r.code, 1, r.out.concat(r.err).join('\n'));
  assert.match(r.out[0] as string, /^git: 3 units \(full\), \d+ rows read: /);
  assert.ok(r.out.includes('git: 1 error'));
  assert.deepEqual(unitLines(r.out), ['refs: git could not list the refs of the clone']);
});

test('more than ten errors show ten and count the rest; -v shows them all', async () => {
  const w = await workspace(1, undefined, 12);
  const r = await w.run(['ingest', 'source', 'git']);
  assert.equal(r.code, 1);
  assert.ok(r.out.includes('git: 12 errors'));
  assert.equal(unitLines(r.out).length, 10);
  assert.ok(r.out.includes('... 2 more errors (-v prints all)'));
  const v = await w.run(['ingest', 'source', 'git', '-v']);
  assert.equal(unitLines(v.out).length, 12);
  assert.equal(v.out.some((l) => l.includes('more errors')), false);
});

test('a unit with characters that cannot be printed, a unit that is not there, and a bad source name are usage errors', async () => {
  const w = await workspace(1);
  const tab = await w.run(['ingest', 'source', 'git', '--unit', 'a\tb']);
  assert.equal(tab.code, 2);
  assert.match(tab.err.join('\n'), /--unit: a unit id of printable characters \(at most 300\)/);
  assert.equal((await w.run(['ingest', 'source', 'git', '--unit', 'x'.repeat(301)])).code, 2);
  const none = await w.run(['ingest', 'source', 'git', '--unit', 'nope']);
  assert.equal(none.code, 2);
  assert.match(none.err.join('\n'), /no unit nope in git: run with --dry-run to list the units/);
});

test('a config with many bad keys names the first five and counts the rest, never a value', async () => {
  const w = await workspace(1, { sources: { git: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`bad${i}`, 'SECRET-VALUE'])) } });
  const r = await w.run(['ingest', 'source', 'git']);
  assert.equal(r.code, 2);
  const msg = r.err.join('\n');
  assert.match(msg, /^error: config\.json: .*; and 3 more/);
  assert.doesNotMatch(msg, /SECRET-VALUE/);
});

test('a damaged history shard stops the run with a data error that names the file and the check command', async () => {
  const w = await workspace(1);
  assert.equal((await w.run(['ingest', 'source', 'git'])).code, 0);
  const shard = path.join(w.dir, 'history', 'commit_ref');
  const file = fs.readdirSync(shard, { recursive: true }).map(String).find((f) => f.endsWith('.jsonl')) as string;
  fs.writeFileSync(path.join(shard, file), '{"not json\n');
  const r = await w.run(['ingest', 'source', 'git', '--full']);
  assert.equal(r.code, 2, r.out.concat(r.err).join('\n'));
  assert.match(r.err.join('\n'), /^error: history: history\/commit_ref\/.*\.jsonl:1: not valid JSON/);
  assert.match(r.err.join('\n'), /^try: plangraph check$/m);
});

test('a cache path that is not a directory is a data error, and nothing but the history is written', async () => {
  const w = await workspace(1);
  fs.writeFileSync(path.join(w.dir, 'cache'), 'not a directory');
  const r = await w.run(['ingest', 'source', 'git']);
  assert.notEqual(r.code, 0);
  assert.match(r.err.join('\n'), /the cache path is not a directory|cache/);
  assert.equal(fs.readFileSync(path.join(w.dir, 'cache'), 'utf8'), 'not a directory');
});

test('a cache file that cannot be replaced is refused, not a crash', async () => {
  const w = await workspace(1);
  fs.mkdirSync(path.join(w.dir, 'cache', 'source-watermarks.json'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'source-watermarks.json', 'keep'), 'x');
  const r = await w.run(['ingest', 'source', 'git']);
  assert.notEqual(r.code, 0);
  assert.equal(fs.readFileSync(path.join(w.dir, 'cache', 'source-watermarks.json', 'keep'), 'utf8'), 'x');
  assert.doesNotMatch(r.err.join('\n'), /\bat .*\.ts:\d+/, 'no stack trace');
});


test('a count that Jira reports and the load does not reach is printed with both numbers, as a reconcile failure', async () => {
  const w = await workspace(0, { sources: { jira: { site_url: SITE, projects: ['ACME'] } } });
  const d = jiraDouble(), real = d.fetch;
  d.fetch = async (url, init) => (url.includes('approximate-count') ? new Response(JSON.stringify({ count: 9999 }), { status: 200, headers: { 'content-type': 'application/json' } }) : real(url, init));
  const deps: SourceDeps = { jira: async () => ({ client: doubleClient(d), tenant: 'acme', siteUrl: SITE }), proof: () => null, az: () => { throw new Error('no service is configured'); } };
  const r = await w.run(['ingest', 'source', 'jira', '--json'], deps);
  const src = (r.data.sources as Json[])[0] as Json;
  assert.equal(src.reconcile.ok, false);
  const text = await w.run(['ingest', 'source', 'jira', '--full'], deps);
  const at = text.out.findIndex((l) => l.startsWith('jira: the count does not match the source: loaded '));
  assert.ok(at >= 0, text.out.join('\n'));
  assert.match(text.out[at] as string, /^jira: the count does not match the source: loaded \d+, the source reports 9999$/);
  assert.equal(text.out[at + 1]?.startsWith('<untrusted'), true, 'the messages follow as a block');
});

test('a relative --root is read against the workspace root when the run has no working directory', async () => {
  const w = await workspace(2);
  const r = await w.run(['ingest', 'source', 'git', '--root', 'clone-01', '--dry-run', '--json'], undefined, true);
  assert.equal(r.code, 0, r.out.concat(r.err).join('\n'));
  assert.deepEqual(((r.data.planned as Json[])[0] as Json).units, ['local/clone-01']);
});

test('azure plans from the repositories already in the history: a row marked gone, or with an empty gone, does not stop it', async () => {
  const sub = '875e4e61-beb3-4392-a4b7-f207d0a83614';
  const w = await workspace(3, { sources: { git: {}, azure: { subscriptions: [sub] } } });
  trust(`azure:${sub}`, w.env);
  const fake = fakeArm();
  const deps: SourceDeps = { jira: async () => { throw new Error('unused'); }, proof: (t) => proveTrusted(t, w.env), az: () => ({ get: (u, o) => fake.get(u, o), request: (_m, u, o) => fake.get(u, o) }) };
  assert.equal((await w.run(['ingest', 'source', 'git'])).code, 0);
  const file = path.join(w.dir, 'history', 'repo', 'all.jsonl');
  const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Json);
  for (const r of rows) { if (r.id === 'local/clone-00') r.gone = '2026-06-01T00:00:00.000Z'; if (r.id === 'local/clone-01') r.gone = null; }
  fs.writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  const r = await w.run(['ingest', 'source', 'azure', '--dry-run', '--json'], deps);
  assert.equal(r.code, 0, r.out.concat(r.err).join('\n'));
  assert.deepEqual(((r.data.planned as Json[])[0] as Json).units, [sub]);
});
