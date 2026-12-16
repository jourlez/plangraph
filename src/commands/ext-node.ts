// plangraph record node TYPE ID [--set k=v ...] [--link REL=TARGET ...]: create or update an extension node (x-<sys>.<kind>), such as a client, a milestone or a risk.
import { DERIVED_RELATIONS, EXT_REL_RE, RELATIONS, idProblem, isNodeType } from '../../lib/graph/files.ts';
import { parseNodeUri } from '../../lib/graph/uri.ts';
import { openStore } from '../../lib/planstore.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { needBrain, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

export const EXT_TYPE = /^x-[a-z][a-z0-9-]{0,23}\.[a-z][a-z0-9-]{0,23}$/;
const FIELD = /^[a-z][a-z0-9_]{0,31}$/;
const RESERVED = new Set(['id', 'links', 'xrefs', 'capacity', 'acceptance', 'members', 'owns', 'affects']);
export const BAD_VALUE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)]);

function recordNode(ctx: Ctx, args: Args<{ set?: string[]; link?: string[] }>): number {
  const [type, id] = args.positionals as [string, string];
  needBrain(ctx);
  if (!EXT_TYPE.test(type)) throw usage('TYPE is x-<sys>.<kind>, lower-case, such as x-client.stakeholder');
  if (!id || idProblem(id)) throw usage('ID is 1 to 200 characters with no control or line-break character');
  const sets = list(args.values.set), links = list(args.values.link);
  if (!sets.length && !links.length) throw usage('give at least one --set k=v or --link REL=TARGET');
  const fields: Record<string, string> = {};
  for (const s of sets) {
    const i = s.indexOf('=');
    if (i < 1) throw usage('--set needs k=v');
    const k = s.slice(0, i), v = s.slice(i + 1);
    if (!FIELD.test(k) || RESERVED.has(k)) throw usage(`field name ${oneLine(k, 40)}: lower-case letters, digits and _, starting with a letter, at most 32 characters, and not a reserved name`);
    if (v.length > 2000 || BAD_VALUE.test(v)) throw usage(`the value of ${k} is longer than 2000 characters or holds a control character`);
    fields[k] = v;
  }
  if (Object.keys(fields).length > 40) throw usage('at most 40 fields');
  const store = openStore(ctx), tickets = new Set(store.readKind('ticket', { defaults: false }).map((t) => String(t.key)));
  const rows = links.map((s) => {
    const i = s.indexOf('=');
    if (i < 1) throw usage('--link needs REL=TARGET');
    const rel = s.slice(0, i), target = s.slice(i + 1);
    if (!((RELATIONS as readonly string[]).includes(rel) || EXT_REL_RE.test(rel)) || (DERIVED_RELATIONS as readonly string[]).includes(rel)) throw usage(`${oneLine(rel, 40)} is not a relation you can write (${RELATIONS.join(', ')} or x-<sys>/<rel>)`);
    if (target.startsWith('pg:')) { const u = parseNodeUri(target); if (!u || !isNodeType(u.type)) throw usage('the pg: target is not in the grammar pg:<type>/<id>'); return { from: id, from_type: type, rel, to: u.id, to_type: u.type }; }
    if (!tickets.has(target)) throw usage(`unknown ticket ${oneLine(target, 120)}: give another kind of node as pg:<type>/<id>`);
    return { from: id, from_type: type, rel, to: target, to_type: 'ticket' };
  });
  const a = Object.keys(fields).length ? store.setExtNode(type, id, fields, { precheck: true }) : 0;
  const b = rows.length ? store.addRows('link', rows, { precheck: true }) : 0;
  const n = (k: number, w: string): string => `${k} ${w}${k === 1 ? '' : 's'}`;
  ctx.io.out(`${a + b ? 'wrote' : 'unchanged'} ${oneLine(type, 60)}:${oneLine(id, 120)} (${n(Object.keys(fields).length, 'field')}, ${n(rows.length, 'link')})`);
  return 0;
}
export const commands: CommandMap = {
  'record node': {
    run: recordNode as never, positionals: [2, 2], writes: 'text', guard: 'strict', options: { set: { type: 'string', multiple: true }, link: { type: 'string', multiple: true } },
    summary: 'TYPE ID [--set k=v ...] [--link REL=TARGET ...]: create or update an extension node (x-<sys>.<kind>) with fields and links; TARGET is a ticket key or a pg: URI',
  },
};
