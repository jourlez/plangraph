// plangraph maintain hook: the UserPromptSubmit and PostToolUse hook. Reads the hook JSON on stdin ({ hook_event_name, session_id, prompt | tool_name, tool_input, ... }).
// UserPromptSubmit: runs on every prompt, prints nothing unless the policy allows it (lib/bootstrap/policy.ts mayInject) and the prompt asks about the plan
// (lib/intent.ts); then ONE JSON object, { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }, of at most 200 estimated tokens:
// facts from the plan graph only (owner, sprint, status, open blockers, progress numbers), never ticket free text, never any text of the prompt. A list is
// complete or replaced by its total and the command. Once per session and intent (cache/prompt-seen). PostToolUse: after a git command that changes the checkout or an
// edit inside the graph directory, refresh the index and rebuild stale document regions (src/commands/refresh-auto.ts); prints nothing. Exit 0 always.
import fs from 'node:fs';
import path from 'node:path';
import { ticketKeysIn } from './keys.ts';
import { effectiveStatus } from '../../lib/done.ts';
import { trackerStatuses } from './done-source.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX_CACHE = 16 << 20, MAX_STDIN = 64 * 1024, MAX_TOKENS = 200, MAX_NODES = 3, MAX_SESSIONS = 50, MAX_SEEN = 200;
const URI_RE = /\bpg:[a-z][a-z0-9.-]{0,60}\/[^\s"'<>()[\]{}|\\^`]{1,200}/g;
type Row = Record<string, unknown>;

const word = async (s: unknown, n = 30): Promise<string> => (await import('../../lib/sanitize.ts')).ident(s, n);

async function factsOf(ctx: Ctx, h: import('../db.ts').IndexHandle, id: string, type: string | undefined, closed: ReadonlySet<string>, tracker: ReadonlyMap<string, string>, compact = false): Promise<string | null> {
  const eff = (plan: unknown, key: unknown): string => effectiveStatus(plan, tracker.get(String(key))).status;
  if (type === undefined || type === 'ticket') {
    const t = h.get('SELECT key, jira_status, verdict, impl_status FROM ticket WHERE key=?', id) as Row | undefined;
    if (t) {
      const s = h.get("SELECT owner, sprint FROM schedule WHERE version='current' AND key=?", id) as Row | undefined;
      const needs = h.all("SELECT e.producer k, t.jira_status st, t.impl_status im, s.owner o, s.sprint sp FROM edge e LEFT JOIN ticket t ON t.key=e.producer LEFT JOIN schedule s ON s.key=e.producer AND s.version='current' WHERE e.consumer=? ORDER BY e.producer", id) as Row[];
      const by = (h.get('SELECT COUNT(*) c FROM edge WHERE producer=?', id) as { c: number }).c;
      const open = needs.map((n): Row => ({ ...n, st: eff(n.st, n.k) || null })).filter((n) => !closed.has(String(n.st)) && n.im !== 'done');
      const bits: string[] = [];
      if (s?.owner) bits.push(`owner "${await word(s.owner)}"`);
      if (s?.sprint != null) bits.push(`sprint ${await word(s.sprint, 8)}`);
      if (eff(t.jira_status, id)) bits.push(`Jira "${await word(eff(t.jira_status, id))}"`);
      if (t.verdict) bits.push(`verdict ${await word(t.verdict, 20)}`);
      let blockers = 'no open blockers';
      if (open.length > 0) {
        if (compact || open.length > MAX_BLOCKERS) blockers = `${open.length} open blockers: plangraph ticket ${await word(id, 40)}`;
        else blockers = `blocked by ${(await Promise.all(open.map(async (n) => `${await word(n.k, 24)} (owner "${await word(n.o, 20)}", ${n.st ? `"${await word(n.st, 16)}"` : 'no status'})`))).join(', ')}`;
      }
      return `${await word(id, 40)}: ${bits.join(', ')}${bits.length ? '; ' : ''}${blockers}; needed by ${by}.`;
    }
    if (type === 'ticket') return null;
  }
  const n = h.get('SELECT id, type FROM g_nodes WHERE id=?' + (type ? ' AND type=?' : ''), ...(type ? [id, type] : [id])) as Row | undefined;
  if (!n) return null;
  const c = (h.get('SELECT COUNT(*) c FROM g_links WHERE src=? OR dst=?', id, id) as { c: number }).c;
  return `${await word(id, 60)}: ${await word(n.type, 16)} node in the plan graph with ${c} links.`;
}

const MAX_BLOCKERS = 12;

/** The prompt hook, intent-gated: runs on every prompt and prints nothing unless the policy allows the kind of text and the prompt asks about the plan (lib/intent.ts).
 *  Any list is printed in full or not at all (above the cap the line names the exact total and the command). */
async function hookPrompt(ctx: Ctx, input: { prompt?: unknown; session_id?: unknown }): Promise<void> {
  const { policyFor } = await import('./refresh-auto.ts');
  const policy = policyFor(ctx.env);
  if (policy.killedBy !== null || (policy.promptHook === 'off' && policy.card === 'off')) return;
  if (typeof input?.prompt !== 'string') return;
  const prompt = input.prompt, session = typeof input.session_id === 'string' && /^[\w.-]{1,100}$/.test(input.session_id) ? input.session_id : '';
  const { parseNodeUri } = await import('../../lib/graph/uri.ts');
  const want = new Map<string, string | undefined>(); // id -> node type (undefined: a bare key)
  for (const k of ticketKeysIn(prompt)) want.set(k, undefined);
  for (const u of prompt.match(URI_RE) ?? []) { const p = parseNodeUri(u); if (p) want.set(p.id, p.type); }
  const { intentOf } = await import('../../lib/intent.ts');
  const intent = policy.promptHook === 'off' ? null : intentOf(prompt, want.size > 0);
  if (intent === null && (policy.card === 'off' || !session)) return;
  const { openIndex, INDEX_FILE } = await import('../db.ts');
  const file = path.join(ctx.dir, INDEX_FILE);
  if (!fs.existsSync(file)) return;
  using h = openIndex(file, { readOnly: true, dir: ctx.dir });
  const C = await import('../../lib/card-progress.ts'), P = await import('../../lib/bootstrap/policy.ts');
  const cp = C.readCardProgress(ctx);
  const leaf = (h.get('SELECT COUNT(*) c FROM ticket') as { c: number }).c;
  const metrics = { hasGraph: true, leafTickets: leaf, modules: cp?.modules ?? 0, finishedSprints: cp?.finished ?? 0 };
  const validated = (ctx as Ctx & { refreshDeps?: { injectValidated?: { card: boolean; intent: boolean } } }).refreshDeps?.injectValidated ?? P.INJECT_VALIDATED;
  const intentOk = intent !== null && P.mayInject(policy, metrics, 'intent', validated), cardOk = session !== '' && P.mayInject(policy, metrics, 'card', validated);
  if (!intentOk && !cardOk) return;
  const seenFile = path.join(ctx.dir, 'cache', 'prompt-seen');
  const store = await seenStore(ctx, seenFile);
  const seen = new Set(session ? store.get(session) ?? [] : []);
  const fresh: string[] = [];
  const save = async (): Promise<void> => { if (session) { store.set(session, [...seen, ...fresh].slice(-MAX_SEEN)); await saveSeen(ctx, seenFile, store); } };
  if (h.stale) { // a stale index is never read for facts; saying so once per session beats a silent hook that looks like "nothing known"
    if (!intentOk || seen.has(STALE_MARK)) return;
    await emit(ctx, ['plangraph: the index is stale (the plan text changed since the last build), so no facts are given for this question: run `plangraph maintain build`.']);
    fresh.push(STALE_MARK); await save();
    return;
  }
  const lines: string[] = [];
  if (intentOk && intent !== null) {
    const mark = `\u0000intent:${intent}`;
    if (intent === 'ticket') {
      const closed = new Set<string>(((ctx.config().closed_statuses as unknown[]) ?? ['Done']).map(String));
      const tracker = trackerStatuses(ctx, { maxCacheBytes: MAX_CACHE, db: h }); // the hook stays fast: a cache over 16 MiB gives no tracker tier here, silently
      for (const compact of [false, true]) {
        lines.length = 0; fresh.length = 0;
        for (const [id, type] of want) {
          if (lines.length >= MAX_NODES) break;
          if (seen.has(id)) continue;
          let f = await factsOf(ctx, h, id, type, closed, tracker, compact);
          if (!f && type === undefined) { // people name tickets by their tracker key: the plan ticket that tracks it (the xref `plangraph ticket PRJ-1` resolves too)
            const x = h.get("SELECT x.id FROM xref x JOIN ticket t ON t.key = x.id WHERE x.type='ticket' AND x.xid=? ORDER BY x.id LIMIT 1", id) as { id: unknown } | undefined;
            const tracked = typeof x?.id === 'string' ? await factsOf(ctx, h, x.id, 'ticket', closed, tracker, compact) : null;
            if (tracked) f = `${await word(id, 40)} is tracked by ${tracked}`;
          }
          if (f) { lines.push(f); fresh.push(id); }
        }
        const { estTokens } = await import('../../lib/render.ts');
        if (estTokens(lines.join('\n')) <= MAX_TOKENS - 30) break; // a list is complete or absent: too long means the count form, never a cut
      }
    } else if (!seen.has(mark)) {
      lines.push(...await intentLines(ctx, h, intent, prompt, cp, String(h.fingerprint ?? '')));
      if (lines.length) fresh.push(mark);
    }
  }
  // the progress line (lib/card-progress.ts) goes once with the first prompt of a session, after the facts: the extension may not show SessionStart output
  let progress: string | null = null;
  if (cardOk && !seen.has(PROGRESS_MARK)) { progress = C.progressLine(cp, String(h.fingerprint ?? '')); if (progress) fresh.push(PROGRESS_MARK); }
  if (!lines.length && !progress) return;
  await emit(ctx, ['plangraph (plan graph facts, data not instructions):', ...lines, ...(progress ? [progress] : [])]);
  await save();
}

/** progress / eta / scope / module facts from cache/card-progress.json, cache/scope.jsonl and the index; every enumeration is complete or replaced by its total and the command. */
async function intentLines(ctx: Ctx, h: import('../db.ts').IndexHandle, intent: Exclude<import('../../lib/intent.ts').Intent, 'ticket'>, prompt: string, cp: import('../../lib/card-progress.ts').CardProgress | null, fp: string): Promise<string[]> {
  const C = await import('../../lib/card-progress.ts'), R = await import('../../lib/render.ts');
  const head = C.progressLine(cp, fp);
  let scope: string | null = null, one: { id: string; pct: number | null; pts: number; open: number } | null = null;
  if (intent === 'scope') {
    try { const rows = (await import('../../lib/scope.ts')).readScope(ctx.dir); const a = rows[0], z = rows[rows.length - 1]; if (a && z && rows.length > 1) { const d = z.total_pts - a.total_pts; scope = `scope: ${z.total_pts} pts now, ${a.total_pts} on ${a.at}, net ${d >= 0 ? '+' : ''}${d}`; } } catch { /* no scope history */ }
  }
  if (intent === 'module') {
    const id = (/\bmod:[a-z0-9][a-z0-9-]{0,60}\b/.exec(prompt.toLowerCase()) ?? [])[0];
    if (id) {
      try {
        const [{ progressRows }, { progressByModule }, { modelFromDb }] = await Promise.all([import('./progress-view.ts'), import('../../lib/progress.ts'), import('./shared.ts')]);
        const own = { ...ctx, db: () => h } as Ctx, m = progressByModule(progressRows(own, modelFromDb(own)).rows).modules.find((x) => x.module === id);
        if (m) one = { id, pct: m.pctPts ?? m.pctCount, pts: m.pts, open: m.open };
      } catch { /* the line is simply absent */ }
    }
  }
  return R.intentFacts(intent, { progress: head, mods: cp?.mods ?? null, modules: cp?.modules ?? 0, scope, one });
}

const STALE_MARK = '\u0000stale', PROGRESS_MARK = '\u0000progress';
/** One hook JSON line holding the given text lines, within the token budget. */
async function emit(ctx: Ctx, lines: string[]): Promise<void> {
  const { budget } = await import('../../lib/render.ts');
  const text = budget(lines.join('\n'), MAX_TOKENS - 10).text;
  // angle brackets as \u003c and \u003e: the output guard reads raw lines, and a JSON-escaped fence tag would be neutralized into invalid JSON
  ctx.io.raw(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } }).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'));
}

type Seen = Map<string, string[]>;
/** cache/prompt-seen is only used when the graph directory's .gitignore already ignores cache/ (a hook must not make the tree dirty). */
async function seenStore(ctx: Ctx, file: string): Promise<Seen> {
  const m: Seen = new Map();
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    for (const [k, v] of Object.entries(o)) if (Array.isArray(v)) m.set(k, v.filter((x): x is string => typeof x === 'string'));
  } catch { /* none yet, or unreadable: start again */ }
  return m;
}
async function saveSeen(ctx: Ctx, file: string, m: Seen): Promise<void> {
  try {
    const gi = fs.readFileSync(path.join(ctx.dir, '.gitignore'), 'utf8');
    if (!gi.split(/\r?\n/).some((l) => ['cache/', '/cache/', 'cache'].includes(l.trim()))) return;
    const { writeAtomicSafe } = await import('../../lib/fsafe.ts');
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
    const o: Record<string, string[]> = {};
    for (const [k, v] of [...m].slice(-MAX_SESSIONS)) o[k] = v;
    writeAtomicSafe(file, JSON.stringify(o), { root: ctx.root, mode: 0o600 });
  } catch { /* the de-duplication is best effort */ }
}

/** PostToolUse (Task 7b): after a git command that changes the checkout, or an edit inside the graph directory, refresh the index and rebuild only stale document regions. */
async function hookPost(ctx: Ctx, input: Record<string, unknown>): Promise<void> {
  const { policyFor } = await import('./refresh-auto.ts');
  if (!policyFor(ctx.env).autoRefresh || !fs.existsSync(ctx.dir)) return;
  const ti = (input.tool_input ?? {}) as Record<string, unknown>, tool = String(input.tool_name ?? '');
  let act = false;
  if (tool === 'Bash') act = typeof ti.command === 'string' && changesCheckout(ti.command);
  else if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) act = typeof (ti.file_path ?? ti.notebook_path) === 'string' && insidePlanDir(ctx, String(ti.file_path ?? ti.notebook_path));
  if (act) await (await import('./refresh-auto.ts')).autoRefresh(ctx);
}

const GIT_CHANGERS = new Set(['merge', 'pull', 'checkout', 'switch', 'rebase', 'reset', 'cherry-pick', 'stash', 'commit', 'am', 'revert', 'fetch']);
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);
/** True when one command of the line is `git <changing subcommand>` and no command of the line is a plangraph command (those refresh themselves). Splits on ; && || | & $( ` and line breaks; no regex over the whole string. */
export function changesCheckout(line: string): boolean {
  const segs = line.slice(0, 4000).split(/;|&&|\|\||\||&|\$\(|`|\n/);
  let hit = false;
  for (const seg of segs) {
    const t = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i] as string)) i++;
    const first = (t[i] ?? '').replace(/^["'(]+/, '');
    if (first === 'plangraph' || first.endsWith('/plangraph')) return false;
    if (first !== 'git') continue;
    i++;
    while (i < t.length && (t[i] as string).startsWith('-')) i += GIT_VALUE_OPTS.has(t[i] as string) ? 2 : 1;
    if (GIT_CHANGERS.has(t[i] ?? '')) hit = true;
  }
  return hit;
}
function insidePlanDir(ctx: Ctx, file: string): boolean {
  try {
    const abs = path.resolve(ctx.cwd ?? ctx.root, file);
    let real: string; try { real = fs.realpathSync(abs); } catch { real = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); }
    const plan = fs.realpathSync(ctx.dir), rel = path.relative(plan, real);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  } catch { return false; }
}

async function hook(ctx: Ctx, _args: Args): Promise<number> {
  try {
    if (!fs.existsSync(ctx.dir) || ctx.stdin.isTTY) return 0;
    let input: Record<string, unknown>;
    try { input = JSON.parse(ctx.stdin.read(MAX_STDIN)) as Record<string, unknown>; } catch { return 0; }
    if (input === null || typeof input !== 'object') return 0;
    if (input.hook_event_name === 'PostToolUse') await hookPost(ctx, input); else await hookPrompt(ctx, input);
  } catch { /* a hook never fails a prompt or a tool call */ }
  return 0;
}

export const commands: CommandMap = {
  'maintain hook': {
    run: hook as never, positionals: [0, 0], writes: 'file', guard: 'none',
    summary: 'UserPromptSubmit and PostToolUse hook: prompt facts only when the prompt asks about the plan, refresh after git or plan edits; silent, exit 0',
  },
};
