// plangraph explain [COMMAND]: the CLI describes itself, generated from the registry (summary, options, positionals, writes class) and the
// error table, so it cannot drift from the code. No plan directory or index is needed. Output is deterministic and bounded: the full
// list stays under 400 estimated tokens (names grouped by job), one command is a few lines. --json gives the same facts.
import { EXIT_MEANING, PlangraphError, didYouMean, retiredCommand } from '../errors.ts';
import { resolveCommand } from '../registry.ts';
import type { Ctx, Args } from '../context.ts';
import type { Command, CommandMap, OptionSpec } from '../registry.ts';

// Grouped by job, by the first word of a command. A command with a word not listed here is a programming error caught by test/explain-surface.test.ts.
const JOBS: readonly (readonly [string, readonly string[]])[] = Object.freeze([
  ['look', ['ticket', 'status', 'graph', 'census']], ['judge', ['check', 'forecast', 'try']], ['run work', ['flow']], ['bring data in', ['ingest']],
  ['record', ['record']], ['documents', ['docs']], ['setup', ['setup']], ['maintain', ['maintain']], ['help', ['explain']],
]);
const GLOBAL = '--json -v --dir DIR --if-present';
const exitLine = () => `exit: ${EXIT_MEANING.map(([c, m]) => `${c} ${m}`).join(', ')}`;
const VALUE = Object.freeze({ string: 'S', integer: 'N', number: 'X' });
const MAX_OPTIONS = 30;

const optionText = (name: string, o: OptionSpec) => `--${name}${o.short ? `|-${o.short}` : ''}${o.type === 'boolean' ? '' : ` ${(VALUE as Record<string, string>)[o.type] ?? 'S'}`}`; // a lookup by any type name: ?? covers the rest
const argsText = ([min, max]: readonly [number, number]) => {
  if (max === 0) return '';
  const req = Array.from({ length: Math.min(min, 3) }, () => 'ARG').join(' ');
  const opt = max === Infinity ? ' [ARG...]' : Array.from({ length: Math.min(max - min, 3) }, () => ' [ARG]').join('');
  return ` ${(req + opt).trim()}`;
};
const listed = (c: Command): string[] => Object.keys(c.options).filter((k) => !(c.options[k] as OptionSpec).hidden);
const describe = (name: string, c: Command) => ({
  name, summary: c.summary, positionals: [c.positionals[0], c.positionals[1] === Infinity ? null : c.positionals[1]],
  options: listed(c).toSorted().map((k) => ({ name: k, type: (c.options[k] as OptionSpec).type, ...((c.options[k] as OptionSpec).short ? { short: (c.options[k] as OptionSpec).short } : {}) })), // k is one of c.options' own keys
  writes: c.writes, risk: c.risk,
});
// `writes: CLASS`: what the command writes (text and index: plan data; file: output files on request; none: read-only).
const writesText = (c: Command) => `writes: ${c.writes} (${c.risk})`;

async function explain(ctx: Ctx, args: Args): Promise<number> {
  const { registry } = await import('../registry.ts'); // lazy: the registry imports this module
  const out = ctx.io.out;
  const names = [...registry.keys()].toSorted();
  if (args.positionals.length) {
    const hit = resolveCommand(registry, args.positionals), name = hit?.name ?? (args.positionals[0] as string), c = hit?.command; // `explain flow next` explains flow: the words after a resolved command are arguments of it
    if (!c) {
      const gone = retiredCommand(name);
      if (gone) throw new PlangraphError('USAGE', gone);
      const near = didYouMean(name, names);
      // the try line (src/cli.ts passes `explain` as the failing command) is replaced by the near command's explain
      throw new PlangraphError('USAGE', `unknown command ${String(name).replace(/[^\w-]/g, '?').slice(0, 40)}${near ? `; did you mean ${near}?` : ''}`, { hint: near ? `\`plangraph explain ${near}\`` : '`plangraph explain`' });
    }
    const opts = listed(c).toSorted();
    out(`${name}: ${c.summary}`);
    out(`usage: plangraph ${name}${argsText(c.positionals)}${opts.length ? ' [options]' : ''}`);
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
  out(`global: ${GLOBAL}`);
  out('more: plangraph explain COMMAND (for example flow done) | plangraph explain --json');
  ctx.io.data?.({ commands: names.map((n) => describe(n, registry.get(n) as Command)), exit: Object.fromEntries(EXIT_MEANING) }, { next: [] }); // registry keys
  return 0;
}

export const commands: CommandMap = {
  explain: { run: explain, positionals: [0, 3], guard: 'none', summary: '[COMMAND]: what each command does (one to three words, for example `flow done`): options, arguments, what it writes, exit codes (from the registry)' },
};
