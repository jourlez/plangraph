// The public command surface: eighteen commands by job, built over the implementations of src/commands/impl.ts
// (design: docs/superpowers/specs/2026-11-28-plangraph-2-surface-design.md). One definition of each operation; the CLI, the MCP server and
// the skills are checked against this registry (test/alignment.test.ts). A merged command (ticket, status, check, forecast) delegates to
// the implementations it absorbs and copies no logic; a regrouped one (flow done, ingest plan, ...) is the same implementation under its new key.
import { IMPL } from './impl.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { PlangraphError, errorLines } from '../errors.ts';
import { usage, nextList, modelFromDb } from './shared.ts';
import { resolveKey } from './resolve-key.ts';
import { trackedLine, unknownLine, notPlacedLine } from './context.ts';
import { SCAN_OPTIONS, LINK_OPTIONS } from './repo.ts';
import { commands as scenarioCommands } from './scenario.ts';
import { commands as hardenCommands } from './harden.ts';
import { commands as recordDataCommands } from './record-data.ts';
import { commands as renameCommands } from './rename.ts';
import { commands as extNodeCommands } from './ext-node.ts';
import { commands as extArchiveCommands } from './ext-archive.ts';
import { commands as extDeleteCommands } from './ext-delete.ts';
import { commands as resetCommands } from './reset.ts';
import { commands as absorbCommands } from './ingest-absorb.ts';
import { commands as ingestSourceCommands } from './ingest-source.ts';
import { commands as historyQueryCommands } from './history-query.ts';
import { commands as sprintCommands } from './sprint-cmd.ts';
import { commands as dropCommands } from './drop.ts';
import { commands as capacityCommands } from './capacity.ts';
import { commands as ingestModulesCommands } from './ingest-modules.ts';
import { commands as bootstrapCommands } from './bootstrap.ts';
import { commands as migrateCommands } from './migrate.ts';
import { withSprintNumber, endDateOf } from './sprint-word.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Spec = CommandMap[string];
type Options = NonNullable<Spec['options']>;
type Values = Record<string, unknown>;

const impl = (name: string): Spec => {
  const s = IMPL[name];
  if (!s) throw new TypeError(`no implementation ${name}`);
  return s;
};
/** The implementation `name` under a new key. `prefix` is a leading positional the implementation expects (`repo` takes `scan` or `link`). */
const as = (name: string, over: Partial<Spec> & { prefix?: string[] } = {}): Spec => {
  const { prefix, ...rest } = over, base = impl(name);
  const run: Spec['run'] = rest.run ?? (prefix ? (ctx, args) => base.run(ctx, { ...args, positionals: [...prefix, ...args.positionals] }) : base.run);
  return { ...base, ...rest, run };
};
/** The options of several implementations as one set; two implementations that type one option differently is a programming error. */
const union = (...sets: (Options | undefined)[]): Options => {
  const out: Options = {};
  for (const set of sets) for (const [k, v] of Object.entries(set ?? {})) {
    if (out[k] && out[k].type !== v.type) throw new TypeError(`option --${k} is declared with two types`);
    out[k] = v;
  }
  return out;
};
// `rules --repo` (OpenWolf's repo rules) is `status --rules --wolf`: `status --repo ID` already names a repository for the project view.
const { repo: _wolf, ...rulesOptions } = impl('rules').options ?? {};
const pickOptions = (o: Options, names: string[]): Options => Object.fromEntries(Object.entries(o).filter(([k]) => names.includes(k)));
// `status --open` reads open items (filters only); writing flags and `--findings FILE` belong to `record open-item`.
const openItemsReadOptions = pickOptions(impl('open-items').options ?? {}, ['suggest-from-status', 'mine', 'me', 'sprint', 'close', 'reopen', 'register']); // the last three exist only to be refused with a pointer to record open-item
const pick = (values: Values, ...names: string[]): Values => Object.fromEntries(names.filter((n) => values[n] !== undefined).map((n) => [n, values[n]]));

// Options every command takes (src/cli.ts GLOBAL_OPTIONS); the rest of a merged command's option set is checked per view or mode.
const GLOBAL_KEYS: ReadonlySet<string> = new Set(['json', 'verbose', 'dir', 'if-present']);
/** The options with `with` set from a home map (option -> the view or mode it belongs to): the same map `allow` refuses by, so explain marks what the command refuses elsewhere. */
function homed(options: Options, home: Record<string, string>): Options {
  return Object.fromEntries(Object.entries(options).map(([k, o]) => [k, home[k] ? { ...o, with: home[k] } : o]));
}
/** Refuses an option the chosen view or mode does not use, instead of answering as if it did. `home` says where an option belongs. */
function allow(v: Values, allowed: readonly string[], who: string, home: Record<string, string> = {}): void {
  for (const k of Object.keys(v)) if (!GLOBAL_KEYS.has(k) && !allowed.includes(k)) throw usage(`${who} does not take --${k}${home[k] ? ` here; it goes with ${home[k]}` : ''}`);
}
/** A command's structured answer gets a marker key (`view`, `mode`) so its shape says what it is; an answer that is not an object is left as it is. */
async function marked<T>(ctx: Ctx, key: string, value: string, fn: () => T | Promise<T>): Promise<T> {
  const io = ctx.io, saved = io.data;
  if (saved) io.data = (d: unknown, o?: { next?: string[] }) => saved(d && typeof d === 'object' && !Array.isArray(d) ? { [key]: value, ...d } : d, o);
  try { return await fn(); } finally { if (saved) io.data = saved; }
}

interface Part { lines: string[]; data?: unknown; next?: string[]; code: number }
/** Runs an implementation and collects what it prints, so several can be shown as sections of one answer. */
async function capture(ctx: Ctx, spec: Spec, positionals: string[], values: Values): Promise<Part> {
  const io = ctx.io, saved = { out: io.out, outBlock: io.outBlock, raw: io.raw, data: io.data };
  const lines: string[] = []; let data: unknown, next: string[] | undefined;
  io.out = (l: string) => { lines.push(String(l)); };
  io.outBlock = (b: string[]) => { for (const l of b) lines.push(String(l)); };
  io.raw = (t: string) => { lines.push(...String(t).split('\n')); };
  io.data = (d: unknown, o?: { next?: string[] }) => { data = d; next = o?.next; };
  try {
    const r = await spec.run(ctx, { values, positionals } as Args);
    return { lines, data, ...(next === undefined ? {} : { next }), code: typeof r === 'number' ? r : 0 };
  } finally { Object.assign(io, saved); }
}
/** Prints captured sections under one heading line each, returns the worst exit code. Structured data is keyed by section for --json. */
function show(ctx: Ctx, sections: [string, Part][], extra: Record<string, unknown> = {}): number {
  const data: Record<string, unknown> = { ...extra };
  for (const [title, p] of sections) {
    ctx.io.out(`== ${title}`);
    for (const l of p.lines) ctx.io.out(l);
    data[title] = p.data !== undefined ? p.data : { lines: p.lines }; // an answer with no structured form still shows its text under its section
  }
  ctx.io.data?.(data, { next: [...new Set(sections.flatMap(([, p]) => p.next ?? []))].slice(0, 3) });
  return Math.max(0, ...sections.map(([, p]) => p.code));
}

// ---------- ticket: everything about one ticket in one call ----------
const trackedTicket = async (ctx: Ctx, key: string): Promise<string | null> => (await import('./queries.ts')).trackedBy(ctx, key);
const CLIP = 6; // lines of each section after the first in the terse answer; -v lifts it
const clip = (lines: string[], n: number): string[] => (lines.length <= n ? lines : [...lines.slice(0, n), `  ... ${lines.length - n} more (-v)`]);
/** The message of a dependency-cycle data error (src/commands/queries.ts chain, lib/graph/mem.ts), or null for any other error. */
const cycleOf = (e: unknown): string | null => (e instanceof PlangraphError && e.code === 'DATA' && /^dependency cycle/.test(e.message) ? e.message.replace(/^dependency cycle:? ?/, '') : null);
/** capture() for a section of `ticket`: a dependency cycle is an answer inside the section (`cycle: ...`, once per ticket), not a failure that hides the other sections. */
async function section(ctx: Ctx, spec: Spec, positionals: string[], values: Values, cycle: { msg: string | null }): Promise<Part> {
  try { return await capture(ctx, spec, positionals, values); } catch (e) {
    const m = cycleOf(e);
    if (m === null) throw e;
    const first = cycle.msg === null;
    cycle.msg ??= m;
    return { lines: first ? [`cycle: ${m}`] : [], code: 1 };
  }
}
async function ticket(ctx: Ctx, args: Args<{ depth?: number; jira?: string; verbose?: boolean }>): Promise<number> {
  const asked = args.positionals[0] as string, { depth, jira, verbose: v } = args.values, long = v === true;
  if (depth !== undefined && (depth < 1 || depth > 20)) throw usage('--depth must be a whole number from 1 to 20');
  const flags: Values = long ? { verbose: true } : {};
  // a tracker key that a plan ticket tracks: every section (and --json, and the MCP tool) reads that plan ticket
  const by = await trackedTicket(ctx, asked), key = by ?? asked;
  const cycle: { msg: string | null } = { msg: null }, first = await section(ctx, impl('ticket'), [key], flags, cycle);
  if (by !== null) first.lines.unshift(`${oneLine(asked, 60)} is tracked by ${oneLine(by, 120)}`);
  const hist = await (await import('./history-query.ts')).historyTicket(ctx, by !== null ? asked : key, long); // (a tracker key the plan tracks reads the history of that tracker key) history rows exist for this key: their detail is one more section; none: the answer is unchanged
  if (first.lines.length === 1 && (first.lines[0] as string).startsWith('not in the plan') && hist !== null) { show(ctx, [['history', { lines: hist.lines, data: hist.data, code: 0 }]], { found: true }); return 0; }
  if (first.lines.length === 1 && (first.lines[0] as string).startsWith('not in the plan')) { const base = first.lines[0] as string, fetched = base === 'not in the plan' ? [] : (await import('./queries.ts')).fetchedIn(ctx, key), dn = base === 'not in the plan' ? (await import('./drop.ts')).droppedNote(ctx, key) : null, line = dn ? `${base}; ${dn}` : base; ctx.io.out(line); ctx.io.data?.({ found: false, key: oneLine(key, 120), lines: [line], ...(dn ? { dropped: true } : {}), ...(fetched.length ? { fetched: fetched.map((s) => oneLine(s, 60)) } : {}) }, { next: [] }); return 1; } // exit codes: a found ticket exits 0 (a ticket that cannot start is an answer); an unknown key exits 1 as graph and try do, `found:false` says so; `status --ready KEY` exits 1 for a ticket that cannot start
  const sections: [string, Part][] = [['ticket', first]];  sections.push(['ready', await section(ctx, impl('ready'), [key], jira === undefined ? {} : { jira }, cycle)]); // -v adds detail to the ticket section only: the other sections stay bounded
  sections.push(['links', await section(ctx, impl('neighbors'), depth === undefined ? [key] : [key, String(depth)], {}, cycle)]);
  sections.push(['chain', await section(ctx, impl('chain'), [key], {}, cycle)]);
  sections.push(['context', await section(ctx, impl('context'), [key], {}, cycle)]); // the digest is bounded on purpose; -v would repeat the findings the ticket section already prints
  for (const [t, p] of sections) if (t !== 'ticket' || !long) p.lines = clip(p.lines, long && t !== 'ticket' ? 40 : CLIP);
  const proofs = (await import('../../lib/proof.ts')).proofLines((await import('../../lib/proof.ts')).readProofs((await import('../../lib/planstore.ts')).openStore(ctx)), key); // a ticket with no proof: the answer is unchanged
  if (proofs.length) sections.push(['proof', { lines: clip(proofs, long ? 40 : 6), data: proofs, code: 0 }]);
  if (hist !== null) sections.push(['history', { lines: clip(hist.lines, long ? 60 : 12), data: hist.data, code: 0 }]);
  show(ctx, sections, { found: true, ...(by === null ? {} : { tracked: { key: oneLine(asked, 120), by: oneLine(by, 120) } }), ...(cycle.msg === null ? {} : { cycle: cycle.msg }) });
  return cycle.msg === null ? 0 : 1; // `ready` exits 1 for a ticket that cannot start; here that is an answer inside the section, not a failure
}

// ---------- status: the project, a sprint, a person, or one list ----------
const VIEWS = ['line', 'blockers', 'findings', 'sprint', 'person', 'ready', 'open', 'rules', 'identities', 'verdicts', 'velocity', 'changes', 'versions', 'today', 'review', 'modules', 'module', 'portfolio', 'spec'] as const;
const WRITING_OPEN_ITEMS = ['close', 'reopen', 'register'] as const;
// What each view takes: the options it reads and how many arguments (the project view takes --repo ID only). An option of another view is refused.
const VIEW_TAKES: Record<string, { options: readonly string[]; args: number }> = {
  project: { options: ['repo'], args: 0 }, line: { options: ['line'], args: 0 }, blockers: { options: ['blockers', 'person', 'sprint', 'limit'], args: 0 }, findings: { options: ['findings'], args: 1 },
  sprint: { options: ['sprint'], args: 0 }, person: { options: ['person', 'sprint'], args: 0 }, today: { options: ['today', 'person'], args: 0 }, review: { options: ['review', 'sprint'], args: 0 }, ready: { options: ['ready', 'person', 'sprint', 'jira', 'limit'], args: 1 },
  open: { options: ['open', 'person', 'sprint', 'suggest-from-status', 'mine', 'me', ...WRITING_OPEN_ITEMS], args: 2 },
  rules: { options: ['rules', 'wolf', 'max', 'topic', 'all'], args: 1 }, identities: { options: ['identities', 'propose', 'sys'], args: 0 }, verdicts: { options: ['verdicts'], args: 0 }, velocity: { options: ['velocity'], args: 0 },
  changes: { options: ['changes', 'since', 'tracker', 'plain'], args: 0 }, versions: { options: ['versions'], args: 0 }, modules: { options: ['modules', 'limit'], args: 0 }, module: { options: ['module'], args: 0 }, portfolio: { options: ['portfolio'], args: 20 }, spec: { options: ['spec', 'module', 'stage'], args: 0 },
};
const STATUS_HOME: Record<string, string> = { stage: '--spec', repo: 'the project view (no view flag)', wolf: '--rules', max: '--rules', topic: '--rules', all: '--rules', propose: '--identities', sys: '--identities', jira: '--ready', limit: '--ready', 'suggest-from-status': '--open', mine: '--open', me: '--open', since: '--changes', tracker: '--changes', plain: '--changes' };
// biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing exits 0 (src/cli.ts), the registry's run type
async function status(ctx: Ctx, args: Args<Values>): Promise<number | void> {
  const v = withSprintNumber(ctx, args.values, { all: args.values.blockers === true });
  let picked: string[] = VIEWS.filter((k) => v[k] !== undefined && v[k] !== false);
  if (picked.includes('spec')) picked = picked.filter((k) => k !== 'module'); // --spec --module M narrows the spec view
  if (picked.includes('review')) picked = picked.filter((k) => k !== 'sprint');
  if (picked.includes('ready') || picked.includes('open') || picked.includes('blockers') || picked.includes('today')) picked = picked.filter((k) => k !== 'person' && k !== 'sprint'); // --person and --sprint narrow these views
  else if (picked.length === 2 && picked.includes('person') && picked.includes('sprint')) picked = ['person']; // --person P --sprint N together: that person's tickets in that sprint
  if (picked.length > 1) throw usage(`status shows one view at a time, got --${picked.join(' and --')}`);
  const view = picked[0] ?? 'project', takes = VIEW_TAKES[view] as { options: readonly string[]; args: number }, who = picked[0] ? `status --${view}` : 'status';
  allow(v, takes.options, who, STATUS_HOME);
  if (view === 'rules' && v.max !== undefined && !v.wolf) throw usage('status --rules does not take --max without --wolf'); // only the OpenWolf rules are counted
  if (args.positionals.length > takes.args) throw usage(takes.args === 0 ? `${who} does not take an argument` : `${who} takes at most ${takes.args} argument${takes.args === 1 ? '' : 's'}`);
  const run = (name: string, positionals: string[], values: Values) => marked(ctx, 'view', view, () => impl(name).run(ctx, { values: { ...values, ...pick(v, 'verbose') }, positionals } as Args));
  switch (picked[0]) {
    case 'line': return run('maintain card', [], { line: true });
    case 'blockers': return run('blockers', [], pick(v, 'person', 'sprint', 'limit'));
    case 'findings': return run('findings', args.positionals, {});
    case 'velocity': return run('velocity', [], {});
    case 'sprint': return run('sprint', [String(v.sprint)], {});
    case 'person': return v.sprint !== undefined ? marked(ctx, 'view', view, async () => (await import('./daily.ts')).personSprint(ctx, { person: String(v.person), sprint: Number(v.sprint), verbose: v.verbose === true })) : run('person', [String(v.person)], {});
    case 'review': { if (v.sprint === undefined) throw usage('--review needs --sprint N (or --sprint current)'); return marked(ctx, 'view', view, async () => (await import('./review.ts')).reviewView(ctx, { sprint: Number(v.sprint), verbose: v.verbose === true })); }
    case 'today': return marked(ctx, 'view', view, async () => (await import('./daily.ts')).todayView(ctx, { ...(v.person !== undefined ? { person: String(v.person) } : {}), verbose: v.verbose === true }));
    case 'ready': // with no KEY, person or sprint: every task that can start now (flow next); a filter narrows it as `ready` always did
      return args.positionals.length === 0 && v.person === undefined && v.sprint === undefined ? run('flow', ['next'], pick(v, 'limit')) : run('ready', args.positionals, pick(v, 'person', 'sprint', 'jira'));
    case 'open': {
      for (const w of WRITING_OPEN_ITEMS) if (v[w]) throw usage(`status --open only reads; use record open-item --${w}`);
      return run('open-items', args.positionals, pick(v, 'suggest-from-status', 'mine', 'me', 'sprint'));
    }
    case 'changes': return marked(ctx, 'view', view, async () => (await import('./changes.ts')).changesView(ctx, { ...pick(v, 'since', 'tracker', 'plain'), verbose: v.verbose === true }));
    case 'versions': return marked(ctx, 'view', view, async () => (await import('./changes.ts')).versionsView(ctx));
    case 'modules': return marked(ctx, 'view', view, async () => (await import('./progress-view.ts')).modulesView(ctx, pick(v, 'limit')));
    case 'spec': return marked(ctx, 'view', view, async () => (await import('./spec-io.ts')).specStatus(ctx, { ...(typeof v.module === 'string' ? { module: v.module } : {}), ...(typeof v.stage === 'string' ? { stage: v.stage } : {}) }));
    case 'portfolio': return marked(ctx, 'view', view, async () => (await import('./portfolio-io.ts')).portfolioView(ctx, { aliases: args.positionals }));
    case 'module': return marked(ctx, 'view', view, async () => (await import('./brief.ts')).moduleBrief(ctx, { module: String(v.module) }));
    case 'rules': return run('rules', args.positionals, { repo: v.wolf, ...pick(v, 'max', 'topic', 'all') });
    case 'verdicts': return run('verdict table', [], {});
    case 'identities': return run('identity', [v.propose ? 'propose' : 'list'], pick(v, 'sys'));
    default: { // the project view also says when files the readers skip are in the graph directory (the answer leaves them out)
      const code = await run('map', [], pick(v, 'repo')), damaged = (await import('../../lib/store2/check.ts')).problemFiles(ctx.dir);
      if (damaged) ctx.io.out(`warning: ${damaged} node file${damaged === 1 ? ' is' : 's are'} damaged; run plangraph check`);
      return code;
    }
  }
}

// ---------- check: is the plan sound ----------
const CHECK_MODES = ['independent', 'drift', 'stale', 'docs', 'spec', 'commits', 'links', 'hygiene', 'done', 'paths', 'pace', 'conformance', 'refs'] as const;
const CHECK_HOME: Record<string, string> = { 'enforce-min': '--independent', strict: '--independent', ref: '--stale', jira: '--stale', list: '--stale', full: '--stale', impact: '--stale' };
// biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing exits 0 (src/cli.ts), the registry's run type
async function check(ctx: Ctx, args: Args<Values>): Promise<number | void> {
  const v = args.values, all = v.all === true;
  if (v.commits === true) { // `check --commits [RANGE]`: how many commits name a ticket key (its own read-only report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'commits' && v[m] === true)) throw usage('--commits is a report of its own; run it without the other check modes');
    allow(v, ['commits'], 'check --commits');
    return marked(ctx, 'mode', 'commits', async () => (await import('./commit-key.ts')).commitCoverage(ctx, args.positionals[0]));
  }
  if (v.done === true) { // `check --done [--write [--cascade]]`: the code of each Done task (its own report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'done' && v[m] === true)) throw usage('--done is a report of its own; run it without the other check modes');
    allow(v, ['done'], 'check --done');
    return marked(ctx, 'mode', 'done', async () => (await import('./check-done.ts')).checkDone(ctx, { verbose: v.verbose === true }));
  }
  if (v.paths === true) { // `check --paths`: the files open tasks list, against the repository (its own read-only report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'paths' && v[m] === true)) throw usage('--paths is a report of its own; run it without the other check modes');
    allow(v, ['paths'], 'check --paths');
    return marked(ctx, 'mode', 'paths', async () => (await import('./check-paths.ts')).checkPaths(ctx, v.verbose === true));
  }
  if (v.refs === true) { // `check --refs`: task references in the plan documents that no link covers (its own read-only report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'refs' && v[m] === true)) throw usage('--refs is a report of its own; run it without the other check modes');
    allow(v, ['refs'], 'check --refs');
    return marked(ctx, 'mode', 'refs', async () => (await import('./check-refs.ts')).checkRefs(ctx, v.verbose === true));
  }
  if (v.links === true) { // `check --links`: tracker issues against plan tasks (its own read-only report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'links' && v[m] === true)) throw usage('--links is a report of its own; run it without the other check modes');
    allow(v, ['links'], 'check --links');
    return marked(ctx, 'mode', 'links', async () => (await import('./check-links.ts')).checkLinks(ctx));
  }
  if (v.conformance === true) { // `check --conformance`: every rule of config `conformance` (its own read-only gate, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'conformance' && v[m] === true)) throw usage('--conformance is a gate of its own; run it without the other check modes');
    allow(v, ['conformance'], 'check --conformance');
    return marked(ctx, 'mode', 'conformance', async () => (await import('./check-conformance.ts')).checkConformance(ctx, { verbose: v.verbose === true }));
  }
  if (v.pace === true) { // `check --pace`: the delivered median against the heaviest planned sprint (its own read-only report, not a part of --all)
    if (all || CHECK_MODES.some((m) => m !== 'pace' && v[m] === true)) throw usage('--pace is a report of its own; run it without the other check modes');
    allow(v, ['pace'], 'check --pace');
    return marked(ctx, 'mode', 'pace', async () => (await import('./progress-view.ts')).paceView(ctx));
  }
  if (args.positionals.length && !(all || v.independent)) throw usage('check takes a FILE only with --independent (or a RANGE with --commits)');
  if (v.code === true) { // `check --drift --code`: the tracker against merged code (its own report, not a part of --all)
    if (v.drift !== true || all) throw usage('--code needs --drift');
    allow(v, ['drift', 'code'], 'check --drift --code');
    return marked(ctx, 'mode', 'drift-code', async () => (await import('./drift-code.ts')).codeDriftView(ctx, { verbose: v.verbose === true }));
  }
  const want = (f: string) => (f === 'spec' || f === 'hygiene' ? v[f] === true : all || v[f] === true), rules = all || !(v.independent || v.drift || v.stale || v.docs || v.spec || v.hygiene); // --all leaves the spec check out (it needs a spec profile) and the hygiene check (advisory, opt-in)
  // each mode takes only the options it reads (--all runs every mode, so it takes them all)
  allow(v, [...CHECK_MODES, 'all', ...(rules ? ['quiet'] : []), ...(want('independent') ? ['enforce-min', 'strict'] : []), ...(want('stale') ? ['ref', 'jira', 'list', 'full', 'impact'] : [])], v.all ? 'check --all' : `check${CHECK_MODES.filter((m) => v[m]).map((m) => ` --${m}`).join('')}`, CHECK_HOME);
  const parts: [string, Spec, string[], Values][] = [];
  if (rules) parts.push(['rules', impl('check'), [], pick(v, 'quiet')]);
  if (want('independent')) parts.push(['independent', impl('verify'), args.positionals.slice(0, 1), pick(v, 'enforce-min', 'strict')]);
  if (want('drift')) parts.push(['drift', impl('sync'), [], { plan: true }]);
  if (want('stale')) parts.push(['stale', impl('stale'), [], pick(v, 'ref', 'jira', 'list', 'full', 'impact')]);
  if (want('docs')) parts.push(['docs', impl('docs'), ['check'], {}]);
  if (want('spec')) parts.push(['spec', { run: async (c: Ctx) => (await import('./spec-io.ts')).specCheck(c) } as unknown as Spec, [], {}]);
  const conf = (ctx.config() as unknown as { conformance?: unknown }).conformance;
  if (all && conf !== null && typeof conf === 'object' && Object.keys(conf as object).some((k) => k !== 'block_apply')) parts.push(['conformance', { run: async (c: Ctx) => (await import('./check-conformance.ts')).checkConformance(c, { verbose: false }) } as unknown as Spec, [], {}]); // --all runs the plan's own conformance rules too, when the config names some
  if (want('hygiene')) parts.push(['hygiene', { run: async (c: Ctx, a: Args) => (await import('./queries.ts')).hygieneView(c, { verbose: a.values.verbose === true }) } as unknown as Spec, [], {}]);
  const via = (_title: string): Ctx => ctx; // every mode refuses a stale index (ctx.db(), exit 4), as status does
  if (parts.length === 1) { const [mode, spec, positionals, values] = parts[0] as [string, Spec, string[], Values]; return marked(ctx, 'mode', mode, () => spec.run(via(mode), { values: { ...values, ...pick(v, 'verbose') }, positionals } as Args)); }
  const sections: [string, Part][] = []; let failed = 0;
  for (const [title, spec, positionals, values] of parts) {
    try { sections.push([title, await capture(via(title), spec, positionals, { ...values, ...pick(v, 'verbose') })]); }
    catch (e) { // one section that throws leaves the others answering; it keeps its own exit code (a stale index is a refusal, 4, as the mode alone says) and its try line
      const msg = e instanceof Error ? e.message : String(e), code = e instanceof PlangraphError ? e.exitCode : 2, lines = e instanceof PlangraphError ? errorLines(e, { root: ctx.root }) : [`error: ${oneLine(msg, 300)}`];
      failed = Math.max(failed, code); sections.push([title, { lines, data: { lines, error: oneLine(msg, 300) }, code }]);
    }
  }
  return Math.max(show(ctx, sections, { mode: all ? 'all' : parts.map(([t]) => t).join('+') }), failed);
}

// ---------- forecast ----------
const FORECAST_HOME: Record<string, string> = { runs: '--risk', sigma: '--risk', limit: '--risk' };
// biome-ignore lint/suspicious/noConfusingVoidType: a handler that returns nothing exits 0 (src/cli.ts), the registry's run type
async function forecast(ctx: Ctx, args: Args<Values>): Promise<number | void> {
  const v = args.values;
  if (v.by !== undefined) {
    if (v.by !== 'module') throw usage('--by takes module');
    allow(v, ['by', 'seed'], 'forecast --by module', FORECAST_HOME);
    return (await import('./analysis.ts')).forecastByModuleView(ctx, pick(v, 'seed'));
  }
  allow(v, v.risk ? ['risk', 'runs', 'sigma', 'limit', 'seed'] : ['risk', 'seed', 'velocity'], v.risk ? 'forecast --risk' : 'forecast', FORECAST_HOME);
  const code = await (v.risk ? impl('simulate').run(ctx, { values: pick(v, 'runs', 'sigma', 'limit', 'seed', 'verbose'), positionals: [] } as Args) : impl('forecast').run(ctx, { values: pick(v, 'seed', 'velocity', 'verbose'), positionals: [] } as Args));
  if (code === undefined || code === 0) { // the plan's last sprint, dated: only when the sprint rows give a date
    const last = [...modelFromDb(ctx).sched.values()].reduce((m, p) => Math.max(m, Number.isInteger(p.sprint) ? p.sprint as number : 0), 0), e = last > 0 ? endDateOf(ctx, last) : null;
    if (e) ctx.io.out(`plan end: sprint ${last} ends ${e.end}${e.extrapolated ? ` (extrapolated from sprint ${e.anchor}: sprint_length_days ${e.len})` : ''}`);
  }
  return code;
}

// ---------- try: what-if ----------
/** A move names its ticket by the key the owner typed. A tracker key resolves to the plan ticket that tracks it (one line says so, --json adds
 * resolved_from); a key the plan does not know, and a known ticket with no owner or sprint, are answered here with exit 1 and no move. */
async function resolved(ctx: Ctx, args: Args<Values>, run: (c: Ctx, a: Args<Values>) => unknown): Promise<number> {
  const raw = args.positionals[0];
  if (raw === undefined || args.values.relieve !== undefined) return (await run(ctx, args)) as number | undefined ?? 0; // --relieve names no key; a missing KEY is the handler's own usage error
  const r = resolveKey(ctx, raw);
  const refuse = (code: 'UNKNOWN_TICKET' | 'NOT_PLACED', line: string): number => {
    const key = r.key ?? raw;
    ctx.io.out(line);
    const via = r.via === 'tracker' ? { resolved_from: oneLine(raw, 120) } : {};
    if (args.values.find) { ctx.io.data?.({ key: oneLine(key, 120), status: 'unknown', from: null, tried: 0, valid: 0, slots: [], reasons: {}, ...via }, { next: nextList([]) }); return 1; } // try --find keeps its own data shape
    ctx.io.data?.({ key: oneLine(key, 120), ok: false, to: null, reasons: [{ code, key: oneLine(key, 120), detail: line }], more: 0, ripple: 0, suggestion: null, ...via }, { next: nextList([]) });
    return 1;
  };
  if (r.key === null) return refuse('UNKNOWN_TICKET', unknownLine(r));
  if (r.via === 'tracker') ctx.io.out(trackedLine(r));
  if (!r.placed) return refuse('NOT_PLACED', notPlacedLine(r.key));
  const io = r.via === 'tracker' ? { ...ctx.io, data: (d: unknown, o?: { next?: string[] }) => ctx.io.data?.({ ...(d as object), resolved_from: oneLine(raw, 120) }, o) } : ctx.io;
  return (await run({ ...ctx, io }, { ...args, positionals: [r.key, ...args.positionals.slice(1)] })) as number | undefined ?? 0;
}
const tryDry = (ctx: Ctx, args: Args<Values>) => {
  if (args.values.write || args.values['apply-plan']) throw usage('try only simulates; use record repair to change the plan');
  return resolved(ctx, args, impl('whatif').run as never);
};
const REPAIR_OPTIONS: Options = { ...pickOptions(impl('whatif').options ?? {}, ['to', 'sprint', 'earlier', 'owner-change', 'slip', 'strict', 'find', 'relieve', 'reason', 'by']), 'dry-run': { type: 'boolean' } };
const tryApply = (ctx: Ctx, args: Args<Values>) => {
  if (args.values.find) throw usage('--find is a dry run: use try');
  if (args.values.relieve === undefined && args.positionals[0] === undefined) throw usage('record repair needs a KEY'); // the message the golden pins
  // `repair` is an internal flag (not an option): the dry-run line then says to drop --dry-run, not to add --write, which record repair does not take
  return resolved(ctx, args, (c, a) => impl('whatif').run(c, { ...a, values: { ...a.values, 'apply-plan': true, write: a.values['dry-run'] !== true, repair: true } } as Args)); // --dry-run previews the repair without writing
};

// ---------- setup doctor (+ the companion check) and maintain units (+ the audit bundle) ----------
const doctor = (ctx: Ctx, args: Args<Values>) => (args.values.integrations ? impl('integrations').run(ctx, { ...args, values: pick(args.values, 'verbose') } as Args) : impl('doctor').run(ctx, args));
/** `maintain units --bundle`: one ticket per section on stdout. Keys come as arguments or as `--keys A,B`; a stale set is units' job (`--stale`), not a bundle's. */
const bundle = (ctx: Ctx, args: Args<Values>) => {
  const v = args.values;
  if (v['open-producers']) throw usage('--open-producers narrows the --stale set; --bundle prints the keys you name');
  if (v.stale || v['keys-file']) throw usage('--bundle prints the keys you name (arguments or --keys A,B); use maintain units --stale for a stale set');
  const fromFlag = typeof v.keys === 'string' ? v.keys.split(',').map((k) => k.trim()).filter(Boolean) : [];
  return impl('bundle').run(ctx, { values: pick(v, 'ref', 'text', 'verbose'), positionals: [...args.positionals, ...fromFlag] } as Args);
};
const units = (ctx: Ctx, args: Args<Values>) => (args.values.bundle ? bundle(ctx, args) : impl('units').run(ctx, args));

export const commands: CommandMap = {
  // look and answer (read-only)
  ticket: { run: ticket as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, jira: { type: 'string' } },
    summary: 'KEY [--depth N] [--jira FILE]: everything about one ticket in one call: status and owner, can it start and why, what it needs and what needs it, the longest chain, repos, requirements and decisions' },
  status: { run: status as never, positionals: [0, 20], writes: 'none', guard: 'soft',
    options: homed(union({ spec: { type: 'boolean' }, stage: { type: 'string' }, modules: { type: 'boolean' }, portfolio: { type: 'boolean' }, module: { type: 'string', missing: '--module needs a module id (mod:web, or a unique ending such as web)' }, verdicts: { type: 'boolean' }, review: { type: 'boolean' }, today: { type: 'boolean' }, changes: { type: 'boolean' }, versions: { type: 'boolean' }, since: { type: 'string', missing: '--since needs a version name or a date (YYYY-MM-DD)' }, tracker: { type: 'boolean' }, plain: { type: 'boolean' }, line: { type: 'boolean' }, blockers: { type: 'boolean' }, findings: { type: 'boolean' }, sprint: { type: 'integer' }, person: { type: 'string' }, ready: { type: 'boolean' }, velocity: { type: 'boolean' }, limit: { type: 'integer' }, open: { type: 'boolean' }, rules: { type: 'boolean' }, wolf: { type: 'boolean' }, identities: { type: 'boolean' }, propose: { type: 'boolean' } },
      impl('map').options, rulesOptions, openItemsReadOptions, impl('ready').options, impl('identity').options, { line: { type: 'boolean' } }, { sprint: { type: 'integer', words: ['current', 'all'] } }), STATUS_HOME),
    summary: 'the project; one view with --blockers [--person P] [--sprint N|all] [--limit N], --findings [KIND], --sprint N, --person NAME [--sprint N], --ready, --open, --velocity, --rules [--wolf], --identities [--propose], --line, --today [--person P], --sprint N --review (commitment, done, added, carried over, say/do), --changes [--since NAME|DATE] [--tracker|--plain] (what the last re-plan changed), --versions (the schedule versions: name, date, author, reason), --modules [--limit N] (percent done per product module), --spec [--module M] [--stage S] (requirement coverage per spec module: covered, partial, pending, no task, waived, percent, stage deadline), --module ID (the brief of one module) or --portfolio [ALIAS...] (aggregate numbers per listed project)' },
  graph: as('graph'),
  census: as('census'),
  check: { run: check as never, positionals: [0, 1], writes: 'none', guard: 'soft', options: homed(union(impl('check').options, impl('verify').options, impl('stale').options, { independent: { type: 'boolean' }, drift: { type: 'boolean' }, code: { type: 'boolean' }, stale: { type: 'boolean' }, docs: { type: 'boolean' }, spec: { type: 'boolean' }, commits: { type: 'boolean' }, links: { type: 'boolean' }, hygiene: { type: 'boolean' }, done: { type: 'boolean' }, paths: { type: 'boolean' }, pace: { type: 'boolean' }, conformance: { type: 'boolean' }, refs: { type: 'boolean' }, all: { type: 'boolean' } }), CHECK_HOME),
    summary: 'is the plan sound: handoff rule, capacity, loops (default); --commits [RANGE] share of commits that name a ticket key (exit 1 only below commit_key.min_share); --pace (delivered median against the heaviest planned sprint, exit 1 above 20% more), --done the code of each Done task (built, partial, not_found); --conformance every rule of config conformance (load window, handoff, epics, parent, one task one issue, max points, titles, files, requirements), exit 1 on any violation; --paths the files open tasks list, against the repository (paths with two or more directory levels that exist nowhere are likely guesses); --refs open tasks whose plan section names a task that no link ties to it, direct or transitive (UNLINKED_REF with the line, exit 1; a `**Not needed:** Task N — reason` line silences the pair); --links which tracker issues belong to which plan task (tasks several issues claim, issues no task owns, points that differ); --independent verifier, --drift against the tracker cache (--code: against merged code), --stale verdicts (--impact: changed requirements and the tickets to review), --docs freshness, --spec (spec profile problems, suspect links, orphan decisions), --hygiene (UNSIZED tasks, CLOSED_SPRINT_OPEN, CAPACITY_MISSING; opt-in, not part of --all), --all' },
  forecast: { run: forecast as never, positionals: [0, 0], writes: 'none', guard: 'soft', options: homed(union(impl('forecast').options, impl('simulate').options, { risk: { type: 'boolean' }, by: { type: 'string' } }), FORECAST_HOME),
    summary: 'honest delivery forecast from history (low confidence from one finished sprint); --velocity LO,HI forecasts from a pace you give; --risk runs the Monte Carlo risk simulation; --by module gives the ETA of every product module and the project ETA as the slowest' },
  ...scenarioCommands, // scenario: capacity what-if through the solver (judge)
  try: { run: tryDry as never, positionals: impl('whatif').positionals, writes: 'none', guard: 'soft', options: { ...pickOptions(impl('whatif').options ?? {}, ['to', 'sprint', 'earlier', 'owner-change', 'slip', 'strict', 'relieve', 'find']), 'apply-plan': { type: 'boolean', hidden: true }, write: { type: 'boolean', hidden: true } }, // --apply-plan and --write are parsed only to be refused (tryDry), not listed
    summary: 'dry run of one reassignment or move (exit 1 when unsafe); --relieve NAME --sprint N: fewest moves to get under cap; KEY --find: every valid slot, ranked (both read-only) (dry run only; record repair changes the plan)' },
  // run the work
  flow: as('flow', { summary: `${impl('flow').summary}; the subcommands claim, progress, done and link write (see explain flow claim)` }), 'flow claim': as('flow claim'), 'flow progress': as('flow progress'), 'flow done': as('flow done'), 'flow link': as('flow link'),
  // bring data in
  ingest: as('ingest'), 'ingest plan': as('ingest plan'), 'ingest jira pull': as('ingest jira pull'), 'ingest jira import': as('ingest jira import'), 'ingest jira text': as('ingest jira text'),
  'ingest fetch': as('ingest fetch'), 'ingest adopt': as('ingest adopt'), 'ingest infra': as('ingest infra'), 'ingest saved': as('ingest saved'), 'ingest drop': as('ingest drop'), 'ingest repos': as('repo', { prefix: ['scan'], options: SCAN_OPTIONS, positionals: [0, 1], summary: '[PATH] [--all] [--check] [--id NAME]: derive repos.jsonl rows from manifests, CODEOWNERS and tool versions (git only, no scripts run); --check exits 1 on drift' }),
  // write knowledge
  'record link needs': as('needs'), 'record link plan': as('record link plan'), 'record split': as('record split'), 'record retitle': as('record retitle'), 'record link repo': as('repo', { prefix: ['link'], options: LINK_OPTIONS, positionals: [0, 2], summary: 'TICKET REPO [--conf N --why T] | --auto: record a touches link between a ticket and a repository' }),
  'record schedule tracker': as('record schedule tracker'), 'record tracker sync': as('record tracker sync'), 'record history': as('record history'), 'record link person': as('record link person'), 'record open-item': as('open-items'), 'record learning': as('record learning'), 'record verdict': as('record verdict'), 'record fingerprints': as('record fingerprints'), 'record reopen': as('record reopen'), 'record verify': as('record verify'),
  'record repair': as('whatif', { run: tryApply as never, options: REPAIR_OPTIONS, writes: 'text', guard: 'strict', summary: '[KEY] [--to P] [--sprint N] [--earlier] [--owner-change] [--slip] [--strict] [--reason TEXT] [--by WHO] [--dry-run] | --relieve NAME --sprint N [--earlier] [--owner-change] [--dry-run]: apply a move with its repair, or every move that brings one person-sprint under its cap, and save the plan as text (the same arguments as try, which only simulates); --dry-run previews without writing' }),
  // documents
  docs: as('docs'), 'docs build': as('docs build'), 'docs report': as('docs report'),
  // start, take over, check the environment
  'setup init': as('setup init'), 'setup takeover': as('setup takeover'), 'setup trust': as('setup trust'), 'setup connect': as('setup connect'), 'setup githooks': as('setup githooks'), 'check commit-msg': as('check commit-msg'), 'check audit': as('check audit'),
  ...recordDataCommands, // record size, record audit: write estimates and audit verdicts
  ...renameCommands, // record rename: one key, everywhere
  ...extNodeCommands, // record node: extension nodes with fields
  ...extArchiveCommands, // record archive: archive or restore an extension node
  ...extDeleteCommands, // record delete: remove an extension node
  ...resetCommands, // setup reset: wipe the graph
  ...sprintCommands, // record sprint
  ...dropCommands, // record drop
  ...capacityCommands, // record capacity: time off and partial sprints
  ...absorbCommands, // ingest absorb: merge a child graph into this one by id
  ...ingestSourceCommands, // ingest source: read the configured sources into the history tier
  ...historyQueryCommands, // find, trace, impact: the history queries (read-only)
  ...ingestModulesCommands, // ingest modules: product modules from manifests, CODEOWNERS and directories
  ...bootstrapCommands, // maintain bootstrap: the automatic local graph (hook)
  ...migrateCommands, // maintain migrate: convert the source-of-truth files to a newer data format (dry run, backup)
  ...hardenCommands, // setup harden: the optional Claude Code hardening block (print, or --apply behind the consent gate)
  'setup doctor': { ...impl('doctor'), run: doctor as never, options: union(impl('doctor').options, { integrations: { type: 'boolean' } }), summary: `${impl('doctor').summary}; --integrations lists the companion tools instead` },
  'setup uninstall': { ...as('setup uninstall'), destructive: true },
  // plumbing: what the hooks and CI call
  'maintain build': as('maintain build'), 'maintain export': as('maintain export'), 'maintain refresh': as('maintain refresh'), 'maintain compact': as('maintain compact'), 'maintain fmt': as('maintain fmt'),
  'maintain resolve': as('maintain resolve'), 'maintain schedule': as('maintain schedule'), 'maintain card': as('maintain card'), 'maintain hook': as('maintain hook'), 'maintain consent-hook': as('maintain consent-hook'),
  'maintain units': { ...impl('units'), run: units as never, positionals: [0, Infinity], options: union(impl('units').options, impl('bundle').options, { bundle: { type: 'boolean' } }), summary: `${impl('units').summary}; --bundle prints one ticket per section instead` },
  explain: as('explain'),
};
