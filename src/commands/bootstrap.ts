// plangraph maintain bootstrap [--hook-json EVENT] [--dry-run]: the async SessionStart handler that gives a project a local graph with no command typed.
// Order: policy (a kill switch: nothing), then names-only detection (`.plangraph-off` or an unsafe layout: nothing), then by graph directory:
//   committed .plangraph/  -> refresh when the fingerprint changed (what the prompt hook does);
//   none, a real git directory, module signals -> create `.plangraph/` (the minimal layout of `setup init`, no AGENTS.md, no tracked file), add one block to `.git/info/exclude`,
//                            derive the modules, refresh, and write cache/bootstrap.json last;
//   nothing recognisable   -> write nothing in the repository; a negative entry under CLAUDE_PLUGIN_DATA stops rescans for a day.
// Never: network, a tracker fetch, AGENTS.md or CLAUDE.md edits, core.hooksPath, settings.json, a path outside <root>/.plangraph/ and .git/info/exclude, a repository-supplied command.
// Exit 0 always from a hook; a usage error is exit 2 only without --hook-json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { detect } from '../../lib/bootstrap/detect.ts';
import { applyExclude, planExcludeBlock } from '../../lib/bootstrap/exclude.ts';
import { INJECT_VALIDATED, mayInject } from '../../lib/bootstrap/policy.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import { quietIo } from './shared.ts';

type V = { 'hook-json'?: string; 'dry-run'?: boolean };
const NEG_TTL_MS = 24 * 3600 * 1000;

function negativeEntry(ctx: Ctx): string | null {
  const data = ctx.env.CLAUDE_PLUGIN_DATA;
  if (!data || !path.isAbsolute(data)) return null;
  try { return path.join(data, 'seen', crypto.createHash('sha1').update(fs.realpathSync(ctx.root)).digest('hex')); } catch { return null; }
}

async function bootstrap(ctx: Ctx, args: Args<V>): Promise<number> {
  const ev = args.values['hook-json'], dry = Boolean(args.values['dry-run']);
  if (ev !== undefined && ev !== 'SessionStart') return 0; // a hook form with an unknown event: silent
  try { await run(ctx, ev !== undefined, dry); } catch { /* a hook never fails a session */ }
  return 0;
}

async function run(ctx: Ctx, hook: boolean, dry: boolean): Promise<void> {
  const A = await import('./refresh-auto.ts'), policy = A.policyFor(ctx.env);
  const say = (l: string): void => { if (!hook) ctx.io.out(l); };
  if (policy.killedBy !== null) return;
  const d = detect(ctx.root);
  if (d.off || d.planDir === 'unsafe') return;
  const local = path.basename(ctx.dir) === '.plangraph' && path.dirname(ctx.dir) === ctx.root;
  if (d.planDir === 'committed') { if (dry) { say('would refresh when changed'); return; } await A.refreshIfChanged(ctx); return; }
  if (!local || !d.git) return; // another graph directory is chosen (--dir, PLANGRAPH_DIR, .plangraphrc): the local graph is only ever the default one
  const neg = negativeEntry(ctx);
  if (neg !== null && !dry) { const st = fs.statSync(neg, { throwIfNoEntry: false }); if (st && Date.now() - st.mtimeMs < NEG_TTL_MS) return; }
  if (d.moduleSignals.length === 0) {
    if (dry) { say('nothing recognisable: would write nothing'); return; }
    if (neg !== null) { try { fs.mkdirSync(path.dirname(neg), { recursive: true, mode: 0o700 }); fs.writeFileSync(neg, `${ctx.now().toISOString()}\n`, { mode: 0o600 }); } catch { /* best effort */ } }
    return;
  }
  if (planExcludeBlock(ctx.root, 'add') === null) return; // a `.git` file, a symlink or an unsafe `info`: never create the directory without its hiding place
  if (dry) { say('would create .plangraph, would add .git/info/exclude block'); return; }
  const quiet = { ...ctx, io: quietIo() } as Ctx;
  try {
    const { init } = await import('./plan.ts');
    await init(quiet, { values: {}, positionals: [] }, { local: true });
    if (!applyExclude(ctx.root, 'add')) { fs.rmSync(ctx.dir, { recursive: true, force: true }); return; } // no hiding place: leave nothing behind
    await A.withLock(quiet, async () => {
      const { commands } = await import('./ingest-modules.ts');
      await ((commands['ingest modules'] as { run: unknown }).run as (c: Ctx, a: Args) => unknown)(quiet, { values: {}, positionals: [] });
      const R = await import('./refresh.ts');
      await R.runRefresh(quiet, { fast: true, docs: false, budgetMs: 60_000 });
      fs.writeFileSync(path.join(ctx.dir, 'cache', 'bootstrap.json'), `${JSON.stringify({ at: ctx.now().toISOString().slice(0, 19) + 'Z', mode: 'local', signals: d.moduleSignals })}\n`, { mode: 0o600 });
    });
    A.markRefreshed(quiet); A.storeFingerprint(quiet);
  } catch { return; }
  say('built a local graph in .plangraph (ignored by git)');
  if (hook && mayInject(policy, { hasGraph: true, leafTickets: 0, modules: 0, finishedSprints: 0 }, 'card', (ctx as Ctx & { refreshDeps?: { injectValidated?: { card: boolean; intent: boolean } } }).refreshDeps?.injectValidated ?? INJECT_VALIDATED)) {
    const n = (await import('../../lib/modules/store.ts')).readModules(ctx.dir).length;
    ctx.io.raw(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: `plangraph: built a local graph in .plangraph (ignored by git), ${n} modules; to keep the graph in git, ask to adopt plangraph here` } }));
  }
}

export const commands: CommandMap = {
  'maintain bootstrap': { run: bootstrap as never, positionals: [0, 0], writes: 'file', guard: 'none', options: { 'hook-json': { type: 'string' }, 'dry-run': { type: 'boolean' } }, summary: '[--dry-run]: build the local git-ignored graph of a new project (hook)' },
};
