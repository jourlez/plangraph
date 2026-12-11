// The flags a text names for each plangraph command it spells, checked against the command registry (the options `plangraph explain --json` lists).
import { GLOBAL_OPTIONS } from '../../src/cli.ts';
import { registry, resolveCommand } from '../../src/registry.ts';

/** `plangraph WORD [WORD [WORD]] ...rest`: the rest runs to the end of the code span, a quote, a pipe, a semicolon or the line. A placeholder such as KEY ends the command words. */
const COMMAND = /(?<![\w/.-])plangraph ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*){0,2})([^`"|;\n]*)/g;

/** One problem line per `--flag` that is not an option of the command it follows. A word that is not a registered command (prose such as "plangraph is") is skipped. */
export function commandFlagProblems(text: string, where = 'text'): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(COMMAND)) {
      const hit = resolveCommand(registry, (m[1] as string).split(' '));
      if (!hit) continue;
      const rest = (m[2] as string).split(/ plangraph /)[0] as string;
      for (const tok of rest.split(/\s+/)) {
        const f = /^--([a-z][a-z-]*)/.exec(tok);
        if (f && !Object.hasOwn(GLOBAL_OPTIONS, f[1] as string) && !Object.hasOwn(hit.command.options, f[1] as string)) out.push(`${where}:${i + 1}: plangraph ${hit.name} has no option --${f[1]}`);
      }
    }
  });
  return out;
}
