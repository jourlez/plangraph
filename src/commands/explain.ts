// plangraph explain [COMMAND]: the CLI describes itself, generated from the registry (summary, options, positionals, writes class) and the
// error table, so it cannot drift from the code. No plan directory or index is needed. Output is deterministic and bounded: the full
// list stays under 400 estimated tokens (names grouped by job), one command is a few lines. --json gives the same facts.
import { EXIT_MEANING, PlangraphError, didYouMean, retiredCommand, retiredError, retiredHome, retiredNames } from '../errors.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { resolveCommand } from '../registry.ts';
import type { Ctx, Args } from '../context.ts';
import type { Command, CommandMap, OptionSpec } from '../registry.ts';

// Grouped by job, by the first word of a command. A command with a word not listed here is a programming error caught by test/explain-surface.test.ts.
const JOBS: readonly (readonly [string, readonly string[]])[] = Object.freeze([
  ['look', ['ticket', 'status', 'graph', 'census']], ['judge', ['check', 'forecast', 'scenario', 'try']], ['run work', ['flow']], ['bring data in', ['ingest']],
  ['record', ['record']], ['documents', ['docs']], ['setup', ['setup']], ['maintain', ['maintain']], ['help', ['explain']],
]);
const GLOBAL = '--json -v --dir DIR --if-present';
const exitLine = () => `exit: ${EXIT_MEANING.map(([c, m]) => `${c} ${m}`).join(', ')}`;
const VALUE = Object.freeze({ string: 'S', integer: 'N', number: 'X' });
const MAX_OPTIONS = 30;

const optionText = (name: string, o: OptionSpec) => `--${name}${o.short ? `|-${o.short}` : ''}${o.type === 'boolean' ? '' : ` ${(VALUE as Record<string, string>)[o.type] ?? 'S'}`}${o.with ? ` (with ${o.with})` : ''}`; // a lookup by any type name: ?? covers the rest
const argsText = ([min, max]: readonly [number, number]) => {
  if (max === 0) return '';
  const req = Array.from({ length: Math.min(min, 3) }, () => 'ARG').join(' ');
  const opt = max === Infinity ? ' [ARG...]' : Array.from({ length: Math.min(max - min, 3) }, () => ' [ARG]').join('');
  return ` ${(req + opt).trim()}`;
};
const listed = (c: Command): string[] => Object.keys(c.options).filter((k) => !(c.options[k] as OptionSpec).hidden);
const describe = (name: string, c: Command) => ({
  name, summary: c.summary, positionals: [c.positionals[0], c.positionals[1] === Infinity ? null : c.positionals[1]],
  options: listed(c).toSorted().map((k) => ({ name: k, type: (c.options[k] as OptionSpec).type, ...((c.options[k] as OptionSpec).short ? { short: (c.options[k] as OptionSpec).short } : {}), ...((c.options[k] as OptionSpec).with ? { with: (c.options[k] as OptionSpec).with } : {}) })), // k is one of c.options' own keys
  writes: c.writes, risk: c.risk,
});
// `writes: CLASS`: what the command writes (text and index: plan data; file: output files on request; none: read-only).
const writesText = (c: Command) => `writes: ${c.writes} (${c.risk})`;

/** The part of a summary that describes subcommand `word`: summaries list subcommands as `next [..] | brief KEY | status`, or as `git [..]; links [..]`.
 * Split at the top level only (a `|` inside [ ] or ( ) is an alternative, not a separator); the longest part that starts with the word wins. Null: no such part. */
export function partOf(summary: string, word: string): string | null {
  const parts: string[] = [];
  let depth = 0, cur = '';
  for (const ch of summary) {
    if (ch === '[' || ch === '(') depth++;
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === '|' || ch === ';')) { parts.push(cur.trim()); cur = ''; } else cur += ch;
  }
  parts.push(cur.trim());
  const own = parts.map((p) => (p.includes(': ') && !p.startsWith(`${word} `) && !p.startsWith(`${word}:`) ? p.slice(p.indexOf(': ') + 2).trim() : p)); // `flow: next ..` and `docs: list`: the first part carries the command name
  const hits = own.filter((p) => p === word || p.startsWith(`${word} `) || p.startsWith(`${word}:`) || p.startsWith(`${word}[`)).toSorted((a, b) => b.length - a.length);
  return hits.length ? (hits[0] as string).slice(word.length).replace(/^:?\s*/, '') || 'see the summary of the command' : null;
}

async function explain(ctx: Ctx, args: Args): Promise<number> {
  const { registry } = await import('../registry.ts'); // lazy: the registry imports this module
  const out = ctx.io.out;
  const names = [...registry.keys()].toSorted();
  if (args.positionals.length) {
    let hit = resolveCommand(registry, args.positionals), name = hit?.name ?? (args.positionals[0] as string), c = hit?.command; // `explain flow next` explains flow: the words after a resolved command are arguments of it
    let renamed: string | null = null;
    if (!c) { // a retired 1.x name (`explain ready`): the help of the command that replaced it, and one line saying it was renamed
      const gone = retiredCommand(name), home = gone === null ? null : retiredHome(name);
      const next = home === null ? undefined : registry.get(home);
      if (gone !== null && home !== null && next) { renamed = `renamed: ${gone}`; hit = { name: home, command: next } as typeof hit; name = home; c = next; }
    }
    if (!c && /^[a-z][a-z-]{0,39}$/.test(name) && names.some((n) => n.startsWith(`${name} `))) { // a group word (`record`): its subcommands, one line each
      out(`${name} has subcommands; plangraph explain ${name} SUBCOMMAND tells how each is used:`);
      for (const n of names.filter((x) => x.startsWith(`${name} `))) out(`${n}: ${oneLine(String(registry.get(n)?.summary ?? ''), 70)}`);
      return 0;
    }
    if (!c) {
      const gone = retiredError(name);
      if (gone) throw gone;
      const near = didYouMean(name, names);
      // the try line (src/cli.ts passes `explain` as the failing command) is replaced by the near command's explain
      throw new PlangraphError('USAGE', `unknown command ${String(name).replace(/[^\w-]/g, '?').slice(0, 40)}${near ? `; did you mean ${near}?` : ''}`, { hint: near ? `\`plangraph explain ${near}\`` : '`plangraph explain`' });
    }
    if (renamed !== null) out(renamed);
    // `explain flow next`: the word after a resolved command names one of its subcommands when the summary has a part that starts with it
    const word = hit && args.positionals.length > hit.name.split(' ').length ? String(args.positionals[hit.name.split(' ').length]) : '', part = word ? partOf(c.summary, word) : null;
    // an option that belongs to another subcommand (`with: trace` under `ingest requirements`) is refused there, so it is not listed
    const opts = listed(c).filter((k) => part === null || !word || !c.options[k]?.with || c.options[k].with.startsWith('-') || c.options[k].with === word).toSorted();
    if (part !== null) {
      out(`${name} ${word}: ${part}`);
      out(`usage: plangraph ${name} ${word}${opts.length ? ' [options]' : ''}`);
      out(`part of: plangraph ${name} (\`plangraph explain ${name}\` lists all of it)`);
    } else {
      out(`${name}: ${c.summary}`);
      out(`usage: plangraph ${name}${argsText(c.positionals)}${opts.length ? ' [options]' : ''}`);
    }
    if (opts.length) out(`options: ${opts.slice(0, MAX_OPTIONS).map((k) => optionText(k, c.options[k] as OptionSpec)).join(' ')}${opts.length > MAX_OPTIONS ? ` +${opts.length - MAX_OPTIONS} more` : ''}`); // opts holds c.options' own keys
    out(`global: ${GLOBAL}`);
    out(writesText(c));
    out(exitLine());
    ctx.io.data?.({ commands: [describe(name, c)], exit: Object.fromEntries(EXIT_MEANING) }, { next: [] });
    return 0;
  }
  out('plangraph: one plan question per command. terse by default; -v detail; --json envelope v2 {v,cmd,ok,exit,data,fresh,next}');
  out(exitLine());
  for (const [job, firsts] of JOBS) {
    const group = names.filter((n) => firsts.includes(n.split(' ')[0] as string));
    if (group.length) out(`${job}: ${group.join(', ')}`);
  }
  out(`retired names: ${retiredNames().join('; ')}`);
  out(`global: ${GLOBAL}`);
  out('more: plangraph explain COMMAND (for example flow done) | plangraph explain --json');
  ctx.io.data?.({ commands: names.map((n) => describe(n, registry.get(n) as Command)), exit: Object.fromEntries(EXIT_MEANING) }, { next: [] }); // registry keys
  return 0;
}

export const commands: CommandMap = {
  explain: { run: explain, positionals: [0, 3], guard: 'none', summary: '[COMMAND]: what each command does (one to three words, for example `flow done`): options, arguments, what it writes, exit codes (from the registry)' },
};
