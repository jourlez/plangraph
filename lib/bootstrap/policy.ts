// lib/bootstrap/policy.ts: what the automation may do, decided from the plugin options, the environment and one user file; pure except the injected reader.
// Two kinds of automation: invisible (local index, refresh, documents) is on unless killed; injected context (card, intent facts) is model-visible, so it is
// on under `auto` since 2.13.0 by the owner's decision (INJECT_VALIDATED true); the options `off` and the kill switches below turn it off. An unset, empty or unknown option value is the manifest default (.claude-plugin/plugin.json),
// so a `--plugin-dir` run, an old Claude Code and the eval harness behave like an installed plugin. A repository can never turn anything on.
export interface Policy { activation: boolean; card: 'auto' | 'on' | 'off'; promptHook: 'auto' | 'on' | 'off'; autoRefresh: boolean; killedBy: string | null }
interface Metrics { hasGraph: boolean; leafTickets: number; modules: number; finishedSprints: number }

/** The only size constant: below it the graph file reads in one call and the benchmark ruling measured every injection as useless or harmful. Calibrated in Task 12b. */
export const INTENT_MIN_TICKETS = 150;
/** Shipped on since 2.13.0 (owner decision, with one measurement on a large real plan in docs/BENCHMARK.md). `auto` injects the card for every graph and the intent facts above INTENT_MIN_TICKETS; `off` and every kill switch still win. */
export const INJECT_VALIDATED: Readonly<{ card: boolean; intent: boolean }> = { card: true, intent: true };

type Env = Record<string, string | undefined>;
const word = (vals: Array<string | undefined>, ok: readonly string[], dflt: string): string => {
  for (const v of vals) { const s = String(v ?? '').trim().toLowerCase(); if (ok.includes(s)) return s; }
  return dflt;
};
const USER_FILE_MAX = 64;

/** `readUserFile('auto')` returns the text of `~/.config/plangraph/auto` (XDG_CONFIG_HOME honoured by the caller) or null. */
export function policyOf(env: Env, readUserFile: (name: string) => string | null): Policy {
  const activationOpt = word([env.CLAUDE_PLUGIN_OPTION_ACTIVATION], ['on', 'off'], 'on');
  let killedBy: string | null = null;
  if (activationOpt === 'off') killedBy = 'option activation=off';
  else if (String(env.PLANGRAPH_AUTO ?? '').trim().toLowerCase() === 'off') killedBy = 'env PLANGRAPH_AUTO=off';
  else {
    let f: string | null = null; try { f = readUserFile('auto'); } catch { f = null; }
    if (f !== null && f.slice(0, USER_FILE_MAX).trim().toLowerCase() === 'off') killedBy = 'user file ~/.config/plangraph/auto';
    else if (String(env.CI ?? '') !== '') killedBy = 'env CI';
  }
  const killed = killedBy !== null;
  const card = word([env.CLAUDE_PLUGIN_OPTION_CARD, env.PLANGRAPH_CARD], ['auto', 'on', 'off'], 'auto') as Policy['card'];
  const promptHook = word([env.CLAUDE_PLUGIN_OPTION_PROMPT_HOOK, env.PLANGRAPH_PROMPT_HOOK], ['auto', 'on', 'off'], 'auto') as Policy['promptHook'];
  const refreshOpt = word([env.CLAUDE_PLUGIN_OPTION_AUTO_REFRESH, env.PLANGRAPH_AUTO_REFRESH], ['on', 'off'], 'on');
  return { activation: !killed, card: killed ? 'off' : card, promptHook: killed ? 'off' : promptHook, autoRefresh: !killed && refreshOpt === 'on', killedBy };
}

/** The intent facts need a graph big enough that its file is not read in one call, and numbers that exist (5 modules or one finished sprint). */
export function intentSizeOk(m: Pick<Metrics, 'leafTickets' | 'modules' | 'finishedSprints'>): boolean {
  return m.leafTickets >= INTENT_MIN_TICKETS && (m.modules >= 5 || m.finishedSprints >= 1);
}

/** May model-visible text be injected? Killed, off, or no graph: never. card: `on` always, `auto` once validated, no size test. intent: `on` needs a graph and no size, `auto` needs the size rule and validation. */
export function mayInject(p: Policy, m: Metrics, kind: 'card' | 'intent', validated: Readonly<{ card: boolean; intent: boolean }> = INJECT_VALIDATED): boolean {
  if (p.killedBy !== null || !m.hasGraph) return false;
  const opt = kind === 'card' ? p.card : p.promptHook;
  if (opt === 'off') return false;
  if (opt === 'on') return true;
  return kind === 'card' ? validated.card : validated.intent && intentSizeOk(m);
}
