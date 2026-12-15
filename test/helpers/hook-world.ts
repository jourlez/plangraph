// A real temp git repository with a small generated plan, and a runner that calls src/cli.ts main() with a copy of the default registry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { main } from '../../src/cli.ts';
import { makeContext } from '../../src/context.ts';
import { registry } from '../../src/registry.ts';
import { genPlan } from '../fixtures/gen.ts';
import { writePlanDir } from './plan-dir.ts';
import { adoptPlanDir } from './plan-dir.ts';
import type { RefreshDeps } from '../../src/commands/refresh.ts';

export const made: string[] = [];
export const cleanup = (): void => { for (const d of made) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows: git leaves read-only object files and an indexer can hold a handle; the OS temp directory is cleaned later */ } } };
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
export const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });
export const tmp = (): string => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hkw-'))); made.push(d); return d; };

export const reg = new Map(registry);

/** A repository with a committed plan (ABC-1 .. ABC-6, ABC-3 needs ABC-2), the plan's .gitignore, and docs/plangraph/ ignored; no index yet. */
export function world(config: Record<string, unknown> = {}): { root: string; dir: string } {
  const root = tmp(), dir = path.join(root, '.plangraph');
  git(root, 'init', '-q', '-b', 'main');
  const p = genPlan({ n: 6, people: 2, seed: 4, prefix: 'ABC', density: 0 });
  p.edges.push({ consumer: 'ABC-3', producer: 'ABC-2', kind: 'plan_need', note: '' });
  p.tickets[1]!.jira_status = 'In Progress';
  writePlanDir(dir, p);
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({ ...p.config, ...config }, null, 2)}\n`);
  adoptPlanDir(dir);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'cache/\nplangraph.sqlite*\n.txn/\n');
  fs.writeFileSync(path.join(root, '.gitignore'), 'docs/plangraph/\n');
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'plan');
  return { root, dir };
}

export interface Run { code: number | string; out: string[]; err: string[] }
export async function run(cwd: string, argv: string[], opts: { stdin?: string; tty?: boolean; deps?: RefreshDeps; env?: Record<string, string> } = {}): Promise<Run> {
  const out: string[] = [], err: string[] = [];
  const io = { out: (s: string) => out.push(...String(s).split('\n')), err: (s: string) => err.push(s), raw: (s: string) => out.push(...String(s).split('\n')) };
  const env = { PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: path.join(path.dirname(cwd), '.pg-config'), CLAUDE_PLUGIN_DATA: path.join(path.dirname(cwd), '.pg-data'), LC_ALL: 'C', TZ: 'UTC', SOURCE_DATE_EPOCH: '1795305600', PLANGRAPH_PROMPT_HOOK: 'on', PLANGRAPH_CARD: 'on', ...GIT_ENV, ...(opts.env ?? {}) };
  const wrap = (o: Parameters<typeof makeContext>[0]) => {
    const c = makeContext({ ...o, ...(opts.stdin !== undefined ? { stdin: { isTTY: false, read: () => opts.stdin as string } } : opts.tty ? { stdin: { isTTY: true, read: () => '' } } : { stdin: { isTTY: false, read: () => '' } }) }); // tty: a terminal on stdin (the consent gate of setup trust)
    // the index rebuild is a child process under a budget of 4 to 8 s: a Windows runner under load needs more room, and these tests are about what the refresh produces, not its deadline
    // (a test that passes its own build command or --budget is testing the deadline and keeps it)
    const room = process.platform === 'win32' && !opts.deps?.buildCommand && !argv.includes('--budget') ? { budgetMs: 30000 } : {};
    return (opts.deps || room.budgetMs ? Object.assign(Object.create(Object.getPrototypeOf(c)), c, { refreshDeps: { ...(opts.deps ?? {}), ...room } }) : c) as typeof c;
  };
  let code: number | string;
  try { code = await main(argv, { io, env, cwd, registry: reg, makeContext: wrap as never }); } catch (e) { code = `threw ${(e as Error).message}`; }
  return { code, out, err };
}
