// `impact` on a database object: one short answer to "what breaks if I change this table or procedure" (lib/history/query-data.ts). Totals first, then repositories, then the database
// objects that write, call, trigger on, reference and read it, several names to a line so a hundred users fit the 40 lines a command prints without -v; -v prints every one. Read-only.
// Names come from files outside, so each goes through ident (a name that is not a plain one is fenced); paths through oneLine.
import { ident, oneLine } from '../../lib/sanitize.ts';
import { dataTargets, dataUsage } from '../../lib/history/query-data.ts';
import type { AccessKind, DataUsage, DataUser } from '../../lib/history/query-data.ts';
import { refreshed } from './history-answers.ts';
import type { Ctx } from '../context.ts';

const LINE = 150, PER_GROUP = 40, REPOS = 12, FILES = 3;
const s = (v: unknown, n = 120): string => oneLine(String(v ?? ''), n);
const GROUPS: ReadonlyArray<readonly [AccessKind, string]> = [['sql_write', 'writes'], ['sql_exec', 'calls'], ['sql_trigger', 'triggers on it'], ['sql_foreign_key', 'foreign keys to it'], ['sql_read', 'reads']];

/** `head: a, b, c` wrapped at the line width; at most `cap` names, then how many are left. */
function wrapped(head: string, names: readonly string[], cap: number): string[] {
  const shown = names.slice(0, cap), lines: string[] = [];
  let line = `${head}:`;
  for (const [i, n] of shown.entries()) {
    const piece = ` ${n}${i < shown.length - 1 ? ',' : ''}`;
    if (line.length + piece.length > LINE && !line.endsWith(':')) { lines.push(line); line = ' '; }
    line += piece;
  }
  if (names.length > shown.length) line += `, ... ${names.length - shown.length} more (use -v)`;
  lines.push(line);
  return lines;
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

function textOf(u: DataUsage, long: boolean): string[] {
  const out = [`${ident(u.name, 200)} (${u.kind})${u.gone ? ` [gone ${s(u.gone, 20)}]` : ''}: used directly by ${count(u.objects.length, 'database object', 'database objects')} and ${count(u.repositories.length, 'repository', 'repositories')}${u.through.length ? `; ${count(u.through.length, 'more repository reaches', 'more repositories reach')} it through those objects` : ''}${u.truncated ? ' [clipped]' : ''}`];
  out.push(`database ${s(u.database, 200)}; users per way: ${Object.entries(u.counts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
  const repos = long ? u.repositories : u.repositories.slice(0, REPOS);
  for (const r of repos) out.push(`repository ${ident(r.name, 80)}: ${r.accesses.join(', ')} (${r.files.slice(0, long ? r.files.length : FILES).map((f) => s(f, 100)).join(', ')}${!long && r.files.length > FILES ? ', ...' : ''})`);
  if (u.repositories.length > repos.length) out.push(`... ${count(u.repositories.length - repos.length, 'more repository', 'more repositories')} (use -v)`);
  if (u.through.length) out.push(...wrapped('through objects', u.through.map((t) => `${ident(t.name, 80)} (${t.objects.slice(0, 3).map((n) => ident(n, 120)).join(', ')}${t.objects.length > 3 ? `, +${t.objects.length - 3}` : ''})`), long ? u.through.length : REPOS));
  const named = (x: DataUser): string => ident(x.name, 200);
  for (const [access, word] of GROUPS) {
    const group = u.objects.filter((x) => x.accesses[0] === access);
    if (group.length) out.push(...wrapped(`${word} (${group.length})`, group.map(named), long ? group.length : PER_GROUP));
  }
  return out;
}

/** The answer for `id` when it stands for database objects: the exit code; null when it does not, so the caller goes on. */
export async function dataAnswer(ctx: Ctx, id: string, long: boolean): Promise<number | null> {
  const db = ctx.db(), found = dataTargets(db, id);
  if (found.length === 0) return null;
  if (found.length > 1) {
    ctx.io.out(`${found.length} database objects are named ${s(id, 80)}: ${found.map((f) => s(f, 300)).join(', ')}: give one id or schema.name`);
    ctx.io.data?.({ found: false, candidates: found.map((f) => s(f, 300)) }, { next: [] });
    return 1;
  }
  const usage = dataUsage(db, found[0] as string) as DataUsage, fresh = await refreshed(ctx, ['sql']);
  const lines = textOf(usage, long);
  // without -v the command prints 40 lines: the data age must be one of them
  if (!long && lines.length > 38) lines.splice(37, lines.length - 37, `... ${lines.length - 37} more lines (use -v)`);
  for (const l of lines) ctx.io.out(l);
  ctx.io.out(fresh.line);
  ctx.io.data?.({ ...usage, refreshed: fresh.data }, { next: [] });
  return 0;
}
