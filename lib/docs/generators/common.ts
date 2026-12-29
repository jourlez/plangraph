// Shared builders for generators: a generator is a pure `data` function (policy-filtered facts) plus a `view`; the fingerprint inputs
// are exactly the data, so a generator is stale exactly when a fact it prints changed.
import type { Model, PlanConfig, Ticket } from '../../model.ts';
import { isClosed } from '../../frozen.ts';
import { cmp, fenceStable, hash8, short, WITHHELD } from '../fence.ts';
import { hasD24 } from '../policy.ts';
import type { DataPolicy } from '../policy.ts';
import type { Ctx, Extras, Generator } from '../types.ts';

export const docsOut = (cfg: PlanConfig): string => {
  const d = (cfg.docs ?? {}) as { out?: unknown };
  return typeof d.out === 'string' && d.out !== '' ? d.out.replace(/\/+$/, '') : 'docs/plangraph';
};
export const docsOpt = (cfg: PlanConfig, k: string): unknown => ((cfg.docs ?? {}) as Record<string, unknown>)[k];

/** done when the ticket is closed by the one rule of lib/frozen.ts (a tracker-closed ticket, an sp: task with impl_status done), else its impl_status, else todo. */
export const statusOf = (t: Ticket, model: Pick<Model, 'tickets' | 'config'>): string => (isClosed(model as Model, t.key) ? 'done' : t.impl_status ?? 'todo');
/** person id -> display name, for the people that have one. */
export const peopleNames = (extras: Extras): ReadonlyMap<string, string> => new Map((extras.people ?? []).filter((p) => typeof p.name === 'string' && p.name !== '').map((p) => [p.id, p.name as string]));
/** A person for print: the display name (else the owner string) when the policy lists names, else a stable pseudonym. */
export const who = (name: unknown, policy: DataPolicy, people: ReadonlyMap<string, string> = new Map()): string => {
  const s = String(name ?? '');
  if (s === '') return '';
  if (!policy.include.has('names')) return `p-${hash8(s)}`;
  const t = short(people.get(s) ?? s, 40);
  return t === WITHHELD || /^\S+(?: \S+)?$/.test(t) ? t : fenceStable(t, 40); // a name is one or two words; anything longer is text from outside and is fenced
};
export const title = (t: Ticket, policy: DataPolicy): string => {
  if (!policy.include.has('tracker_text') || !t.summary) return '';
  return hasD24(String(t.summary)) ? WITHHELD : fenceStable(t.summary, 80);
};

const cell = (s: unknown): string => String(s ?? '').replaceAll('|', '/');
export function mdTable(head: readonly string[], rows: readonly (readonly unknown[])[]): string[] {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`)];
}
export const sorted = <T>(xs: Iterable<T>, key: (x: T) => string): T[] => [...xs].sort((a, b) => cmp(key(a), key(b)));
export const num = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) ? n : 0);

type Spec<D> = {
  id: string; title: (key?: string) => string; v: number; out: (cfg: PlanConfig, key?: string) => string;
  keys?: (model: Model, extras: Extras, cfg?: PlanConfig) => string[];
  enabled?: (cfg: PlanConfig) => boolean;
  data: (model: Model, policy: DataPolicy, c: Ctx) => D;
  view: (d: D, c: Ctx) => string[];
  /** the values printed from the data (Generator.scanText) */
  scan?: (d: D) => string[];
  /** facts the region fingerprint covers besides the printed data (a tracker fetch hash, the module map): the region goes stale when one changes even if the body would not */
  extraInputs?: (c: Ctx) => string[];
};
export function defineGenerator<D>(s: Spec<D>): Generator {
  const g: Generator = {
    id: s.id, title: s.title, v: s.v, out: s.out,
    inputs: (model, c) => [JSON.stringify(s.data(model, c.policy, c)), ...(s.extraInputs?.(c) ?? [])],
    render: (model, policy, c) => s.view(s.data(model, policy, c), c).join('\n'),
  };
  if (s.keys) g.keys = s.keys;
  if (s.enabled) g.enabled = s.enabled;
  const scan = s.scan;
  if (scan) g.scanText = (model, policy, c) => scan(s.data(model, policy, c)).join('\n');
  return g;
}
