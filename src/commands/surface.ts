// The public command surface: thirteen commands by job, built over the implementations of src/commands/impl.ts
// (design: docs/superpowers/specs/2026-11-28-plangraph-2-surface-design.md). One definition of each operation; the CLI, the MCP server and
// the skills are checked against this registry (test/alignment.test.ts). A merged command (ticket, status, check, forecast) delegates to
// the implementations it absorbs and copies no logic; a regrouped one (flow done, ingest plan, ...) is the same implementation under its new key.
import { IMPL } from './impl.ts';
import { usage } from './shared.ts';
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
function show(ctx: Ctx, sections: [string, Part][]): number {
  const data: Record<string, unknown> = {};
  for (const [title, p] of sections) {
    ctx.io.out(`== ${title}`);
    for (const l of p.lines) ctx.io.out(l);
    data[title] = p.data !== undefined ? p.data : { lines: p.lines }; // an answer with no structured form still shows its text under its section
  }
  ctx.io.data?.(data, { next: [...new Set(sections.flatMap(([, p]) => p.next ?? []))].slice(0, 3) });
  return Math.max(0, ...sections.map(([, p]) => p.code));
}

// ---------- ticket: everything about one ticket in one call ----------
const CLIP = 6; // lines of each section after the first in the terse answer; -v lifts it
const clip = (lines: string[], n: number): string[] => (lines.length <= n ? lines : [...lines.slice(0, n), `  ... ${lines.length - n} more (-v)`]);
async function ticket(ctx: Ctx, args: Args<{ depth?: number; jira?: string; verbose?: boolean }>): Promise<number> {
  const key = args.positionals[0] as string, { depth, jira, verbose: v } = args.values, long = v === true;
  const flags: Values = long ? { verbose: true } : {};
  const first = await capture(ctx, impl('ticket'), [key], flags);
  if (first.lines.length === 1 && first.lines[0] === 'not in the plan') { ctx.io.out('not in the plan'); return 0; } // an unknown key is one line and exit 0, as `ticket` always was
  const sections: [string, Part][] = [['ticket', first]];  sections.push(['ready', await capture(ctx, impl('ready'), [key], jira === undefined ? {} : { jira })]); // -v adds detail to the ticket section only: the other sections stay bounded
  sections.push(['links', await capture(ctx, impl('neighbors'), depth === undefined ? [key] : [key, String(depth)], {})]);
  sections.push(['chain', await capture(ctx, impl('chain'), [key], {})]);
  sections.push(['context', await capture(ctx, impl('context'), [key], {})]); // the digest is bounded on purpose; -v would repeat the findings the ticket section already prints
  for (const [t, p] of sections) if (t !== 'ticket' || !long) p.lines = clip(p.lines, long && t !== 'ticket' ? 40 : CLIP);
  show(ctx, sections);
  return 0; // `ready` exits 1 for a ticket that cannot start; here that is an answer inside the section, not a failure
}

// ---------- status: the project, a sprint, a person, or one list ----------
const VIEWS = ['line', 'blockers', 'findings', 'sprint', 'person', 'ready', 'open', 'rules', 'identities'] as const;
const WRITING_OPEN_ITEMS = ['close', 'reopen', 'register'] as const;
function status(ctx: Ctx, args: Args<Values>): Promise<number | void> | number | void {
  const v = args.values;
  let picked: string[] = VIEWS.filter((k) => v[k] !== undefined && v[k] !== false);
  if (picked.includes('ready') || picked.includes('open')) picked = picked.filter((k) => k !== 'person' && k !== 'sprint'); // --person and --sprint narrow --ready and --open
  if (picked.length > 1) throw usage(`status shows one view at a time, got --${picked.join(' and --')}`);
  const run = (name: string, positionals: string[], values: Values) => impl(name).run(ctx, { values: { ...values, ...pick(v, 'verbose') }, positionals } as Args);
  switch (picked[0]) {
    case 'line': return run('card', [], { line: true });
    case 'blockers': return run('blockers', [], {});
    case 'findings': return run('findings', args.positionals, {});
    case 'sprint': return run('sprint', [String(v.sprint)], {});
    case 'person': return run('person', [String(v.person)], {});
    case 'ready': // with no KEY, person or sprint: every task that can start now (flow next); a filter narrows it as `ready` always did
      return args.positionals.length === 0 && v.person === undefined && v.sprint === undefined ? run('flow', ['next'], {}) : run('ready', args.positionals, pick(v, 'person', 'sprint', 'jira'));
    case 'open': {
      for (const w of WRITING_OPEN_ITEMS) if (v[w]) throw usage(`status --open only reads; use record open-item --${w}`);
      return run('open-items', args.positionals, pick(v, 'suggest-from-status', 'mine', 'me', 'sprint'));
    }
    case 'rules': return run('rules', args.positionals, { repo: v.wolf, ...pick(v, 'max', 'topic', 'all') });
    case 'identities': return run('identity', [v.propose ? 'propose' : 'list'], pick(v, 'sys'));
    default: return run('map', [], pick(v, 'repo'));
  }
}

// ---------- check: is the plan sound ----------
async function check(ctx: Ctx, args: Args<Values>): Promise<number | void> {
  const v = args.values, all = v.all === true;
  if (args.positionals.length && !(all || v.independent)) throw usage('check takes a FILE only with --independent');
  const want = (f: string) => all || v[f] === true;
  const parts: [string, Spec, string[], Values][] = [];
  if (all || !(v.independent || v.drift || v.stale || v.docs)) parts.push(['rules', impl('check'), [], pick(v, 'quiet')]);
  if (want('independent')) parts.push(['independent', impl('verify'), args.positionals.slice(0, 1), pick(v, 'enforce-min', 'strict')]);
  if (want('drift')) parts.push(['drift', impl('sync'), [], { plan: true }]);
  if (want('stale')) parts.push(['stale', impl('stale'), [], pick(v, 'ref', 'jira', 'list', 'full')]);
  if (want('docs')) parts.push(['docs', impl('docs'), ['check'], {}]);
  if (parts.length === 1) { const [, spec, positionals, values] = parts[0] as [string, Spec, string[], Values]; return spec.run(ctx, { values: { ...values, ...pick(v, 'verbose') }, positionals } as Args); }
  const sections: [string, Part][] = [];
  for (const [title, spec, positionals, values] of parts) sections.push([title, await capture(ctx, spec, positionals, { ...values, ...pick(v, 'verbose') })]);
  return show(ctx, sections);
}

// ---------- forecast ----------
function forecast(ctx: Ctx, args: Args<Values>): Promise<number | void> | number | void {
  const v = args.values;
  return v.risk ? impl('simulate').run(ctx, { values: pick(v, 'runs', 'sigma', 'limit', 'seed', 'verbose'), positionals: [] } as Args) : impl('forecast').run(ctx, { values: pick(v, 'seed', 'verbose'), positionals: [] } as Args);
}

// ---------- try: what-if ----------
const tryDry = (ctx: Ctx, args: Args<Values>) => {
  if (args.values.write || args.values['apply-plan']) throw usage('try only simulates; use record repair to change the plan');
  return impl('whatif').run(ctx, args);
};
const REPAIR_OPTIONS: Options = { ...pickOptions(impl('whatif').options ?? {}, ['to', 'sprint', 'earlier', 'owner-change', 'slip', 'strict']), 'dry-run': { type: 'boolean' } };
const tryApply = (ctx: Ctx, args: Args<Values>) => impl('whatif').run(ctx, { ...args, values: { ...args.values, 'apply-plan': true, write: args.values['dry-run'] !== true } } as Args); // --dry-run previews the repair without writing

// ---------- setup doctor (+ the companion check) and maintain units (+ the audit bundle) ----------
const doctor = (ctx: Ctx, args: Args<Values>) => (args.values.integrations ? impl('integrations').run(ctx, { ...args, values: pick(args.values, 'verbose') } as Args) : impl('doctor').run(ctx, args));
const units = (ctx: Ctx, args: Args<Values>) => (args.values.bundle ? impl('bundle').run(ctx, { ...args, values: pick(args.values, 'ref', 'text', 'verbose') } as Args) : impl('units').run(ctx, args));

export const commands: CommandMap = {
  // look and answer (read-only)
  ticket: { run: ticket as never, positionals: [1, 1], writes: 'none', guard: 'soft', options: { depth: { type: 'integer' }, jira: { type: 'string' } },
    summary: 'KEY [--depth N] [--jira FILE]: everything about one ticket in one call: status and owner, can it start and why, what it needs and what needs it, the longest chain, repos, requirements and decisions' },
  status: { run: status as never, positionals: [0, 2], writes: 'none', guard: 'soft',
    options: union({ line: { type: 'boolean' }, blockers: { type: 'boolean' }, findings: { type: 'boolean' }, sprint: { type: 'integer' }, person: { type: 'string' }, ready: { type: 'boolean' }, open: { type: 'boolean' }, rules: { type: 'boolean' }, wolf: { type: 'boolean' }, identities: { type: 'boolean' }, propose: { type: 'boolean' } },
      impl('map').options, rulesOptions, openItemsReadOptions, impl('ready').options, impl('identity').options, { line: { type: 'boolean' } }),
    summary: 'the project; one view with --blockers, --findings [KIND], --sprint N, --person NAME, --ready, --open, --rules [--wolf], --identities [--propose] or --line' },
  graph: as('graph'),
  check: { run: check as never, positionals: [0, 1], writes: 'none', guard: 'soft', options: union(impl('check').options, impl('verify').options, impl('stale').options, { independent: { type: 'boolean' }, drift: { type: 'boolean' }, stale: { type: 'boolean' }, docs: { type: 'boolean' }, all: { type: 'boolean' } }),
    summary: 'is the plan sound: handoff rule, capacity, loops (default); --independent verifier, --drift against the tracker cache, --stale verdicts, --docs freshness, --all' },
  forecast: { run: forecast as never, positionals: [0, 0], writes: 'none', guard: 'soft', options: union(impl('forecast').options, impl('simulate').options, { risk: { type: 'boolean' } }),
    summary: 'honest delivery forecast from history (refuses on thin history); --risk runs the Monte Carlo risk simulation' },
  try: { run: tryDry as never, positionals: impl('whatif').positionals, writes: 'none', guard: 'soft', options: impl('whatif').options ?? {}, summary: `${impl('whatif').summary} (dry run only; record repair changes the plan)` },
  // run the work
  flow: as('flow'), 'flow claim': as('flow-claim'), 'flow progress': as('flow-progress'), 'flow done': as('flow-done'), 'flow link': as('flow-link'),
  // bring data in
  ingest: as('ingest'), 'ingest plan': as('sp-ingest'), 'ingest jira pull': as('jira-pull'), 'ingest jira import': as('jira-import'), 'ingest jira text': as('jira-text'),
  'ingest fetch': as('sync-fetch'), 'ingest saved': as('import'), 'ingest repos': as('repo', { prefix: ['scan'], positionals: [0, 1], summary: '[PATH] [--all] [--check]: derive repos.jsonl rows from manifests, CODEOWNERS and tool versions (git only, no scripts run); --check exits 1 on drift' }),
  // write knowledge
  'record link plan': as('sp-link'), 'record link repo': as('repo', { prefix: ['link'], positionals: [0, 2], summary: 'TICKET REPO [--conf N --why T] | --auto: record a touches link between a ticket and a repository' }),
  'record link person': as('identity-map'), 'record open-item': as('open-items'), 'record learning': as('learn'), 'record fingerprints': as('refs-update'),
  'record repair': as('whatif', { run: tryApply as never, options: REPAIR_OPTIONS, summary: '[KEY] [--to P] [--sprint N] [--earlier] [--owner-change] [--slip] [--strict] [--dry-run]: apply a move with its repair and write it to the index (the same arguments as try, which only simulates); --dry-run previews the repair without writing' }),
  // documents
  docs: as('docs'), 'docs build': as('docs-build'), 'docs report': as('report'),
  // start, take over, check the environment
  'setup init': as('init'), 'setup takeover': as('takeover'), 'setup trust': as('trust'), 'setup githooks': as('githooks-install'),
  'setup doctor': { ...impl('doctor'), run: doctor as never, options: union(impl('doctor').options, { integrations: { type: 'boolean' } }), summary: `${impl('doctor').summary}; --integrations lists the companion tools instead` },
  'setup uninstall': { ...as('uninstall'), destructive: true },
  // plumbing: what the hooks and CI call
  'maintain build': as('build'), 'maintain export': as('export'), 'maintain refresh': as('refresh'), 'maintain compact': as('compact'), 'maintain fmt': as('fmt'),
  'maintain resolve': as('resolve'), 'maintain schedule': as('schedule-load'), 'maintain card': as('card'), 'maintain hook': as('hook-prompt'),
  'maintain units': { ...impl('units'), run: units as never, positionals: [0, Infinity], options: union(impl('units').options, impl('bundle').options, { bundle: { type: 'boolean' } }), summary: `${impl('units').summary}; --bundle prints one ticket per section instead` },
  explain: as('explain'),
};
