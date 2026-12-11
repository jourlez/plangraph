// The canonical text of an open-items register (one JSON line per item, sorted by key and kind, fields in a fixed order, then the others sorted),
// for the tests that compare registers byte for byte. Production writes registers through the store, so the library has no such function.
import type { OpenItem } from '../../lib/openitems.ts';

const lt = (a: unknown, b: unknown): number => ((a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0);
const ORDER = ['key', 'kind', 'owner', 'due_sprint', 'status', 'text', 'closed_at', 'closed_by', 'close_note', 'source'];
const canon = (i: OpenItem): Record<string, unknown> => {
  const o: Record<string, unknown> = {}; for (const k of ORDER) if (i[k] !== undefined && !(k !== 'due_sprint' && i[k] === null)) o[k] = i[k];
  if (o.due_sprint === undefined) o.due_sprint = i.due_sprint ?? null;
  const o2: Record<string, unknown> = {}; for (const k of ORDER) if (k in o) o2[k] = o[k];
  for (const k of Object.keys(i).filter((k) => !ORDER.includes(k)).sort(lt)) if (i[k] !== undefined) o2[k] = i[k];
  return o2;
};
export const serializeItems = (items: readonly OpenItem[]): string => [...items].sort((a, b) => lt(a.key, b.key) || lt(a.kind, b.kind)).map((i) => JSON.stringify(canon(i))).join('\n') + (items.length ? '\n' : '');
