// `setup doctor` automation section: info lines only (exit code unchanged, no network, no secret printed). Every line is fixed words and numbers; a value read from a settings
// file is shown only when it is one of the fixed option words. Settings files are read capped (1 MiB), never throw.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INJECT_VALIDATED, INTENT_MIN_TICKETS } from '../../lib/bootstrap/policy.ts';
import type { Ctx } from '../context.ts';

const MAX = 1_048_576;
const readJson = (f: string): Record<string, unknown> | null => {
  try { const st = fs.statSync(f); if (!st.isFile() || st.size > MAX) return null; const j = JSON.parse(fs.readFileSync(f, 'utf8')) as unknown; return j !== null && typeof j === 'object' ? j as Record<string, unknown> : null; } catch { return null; }
};
const word = (v: unknown, ok: readonly string[], dflt: string): string => (typeof v === 'string' && ok.includes(v) ? v : dflt);

/** The plugin option words stored in the user settings file, each reduced to its fixed words (defaults when unset). */
function storedOptions(home: string): { card: string; prompt_hook: string; auto_refresh: string } {
  const cfg = readJson(path.join(home, '.claude', 'settings.json'))?.pluginConfigs as Record<string, { options?: Record<string, unknown> }> | undefined;
  const key = cfg && typeof cfg === 'object' ? Object.keys(cfg).find((k) => k.startsWith('plangraph@')) : undefined;
  const o = (key ? cfg?.[key]?.options : undefined) ?? {};
  return { card: word(o.card, ['auto', 'on', 'off'], 'auto'), prompt_hook: word(o.prompt_hook, ['auto', 'on', 'off'], 'auto'), auto_refresh: word(o.auto_refresh, ['on', 'off'], 'on') };
}

export async function automationLines(ctx: Ctx): Promise<string[]> {
  const out: string[] = [], home = ctx.env.HOME || os.homedir();
  const o = storedOptions(home);
  out.push(`automation: plugin options card ${o.card}, prompt_hook ${o.prompt_hook}, auto_refresh ${o.auto_refresh}`);
  const off = ([['user', path.join(home, '.claude', 'settings.json')], ['project', path.join(ctx.root, '.claude', 'settings.json')], ['local', path.join(ctx.root, '.claude', 'settings.local.json')]] as const).find(([, f]) => readJson(f)?.disableAllHooks === true);
  out.push(off ? `automation: hooks are switched off by disableAllHooks in ${off[0]} settings` : 'automation: hooks enabled (the VS Code extension and the CLI share them; list them with / then Hooks)');
  out.push(`automation: refresh is fingerprint-driven (session start, prompts, git commands by Claude); git hooks are optional and not required${fs.existsSync(path.join(ctx.root, '.githooks')) ? '; .githooks exists (setup githooks wrote it)' : ''}`);
  const A = await import('./refresh-auto.ts'), age = A.lastRefreshAgeSeconds(ctx), pol = A.policyFor(ctx.env);
  out.push(`automation: last refresh ${age === null ? 'never' : age < 90 ? 'just now' : `${Math.round(age / 60)} minutes ago`}`);
  out.push(`automation: activation ${pol.activation ? 'on' : 'off'}${pol.killedBy ? ` (killed by ${pol.killedBy})` : ''}`);
  try {
    const { GENERATORS, checkDocs } = await import('../../lib/docs/registry.ts'), { docsExtras } = await import('./docs-live.ts'), { realFs } = await import('../../lib/docs/realfs.ts'), { modelFromDb } = await import('./shared.ts');
    const model = modelFromDb(ctx), cfg = ctx.config(), rows = checkDocs(model, cfg, realFs(ctx.root), docsExtras(ctx, model), { generators: GENERATORS }).rows;
    const built = new Set(rows.filter((r) => r.status !== 'missing').map((r) => r.path)), stale = new Set(rows.filter((r) => r.status === 'stale').map((r) => r.path));
    out.push(built.size ? `automation: live documents: ${built.size} built, ${stale.size} stale (docs build --auto rebuilds them)` : 'automation: live documents: none built yet');
    const tickets = (ctx.db().get('SELECT COUNT(*) c FROM ticket') as { c: number }).c, cp = (await import('../../lib/card-progress.ts')).readCardProgress(ctx);
    const big = tickets >= INTENT_MIN_TICKETS && ((cp?.modules ?? 0) >= 5 || (cp?.finished ?? 0) >= 1);
    out.push(`automation: graph ${tickets} tickets, card ${INJECT_VALIDATED.card ? 'validated' : 'dark'}, intent facts ${!big ? 'too small' : INJECT_VALIDATED.intent ? 'validated' : 'dark'}`);
  } catch { /* no index yet: the build line below says so */ }
  try {
    const b = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'cache', 'bootstrap.json'), 'utf8')) as { at?: unknown };
    if (typeof b.at === 'string' && /^\d{4}-\d{2}-\d{2}/.test(b.at)) out.push(`automation: local graph created by bootstrap on ${b.at.slice(0, 10)} (ignored by git); undo: delete .plangraph and the plangraph-local block of .git/info/exclude`);
  } catch { /* not created by bootstrap */ }
  out.push('automation: status line not used (the VS Code extension does not render it)');
  return out;
}
