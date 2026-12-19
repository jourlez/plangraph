// Size gate: a forecast prints a number only when enough open tickets carry a size.
// NOT covered: choosing the median or reading sizes from a tracker (callers do that).
export const MAX_UNSIZED = 0.25;

/** An epic parent (`sp:<epic>` with no `/task`) carries no points of its own: its tasks do. It never counts as an unsized ticket. */
export const isEpicKey = (key: string): boolean => key.startsWith('sp:') && !key.includes('/');

export interface SizeGate { ok: boolean; missing: number; total: number; message: string }

export function sizeGate(sizes: ReadonlyMap<string, number | null | undefined>, keys: readonly string[]): SizeGate {
  const sized = keys.filter((k) => !isEpicKey(k)), total = sized.length;
  let missing = 0;
  for (const k of sized) {
    const s = sizes.get(k);
    if (s === null || s === undefined || !Number.isFinite(s)) missing++;
  }
  const ok = total === 0 || missing / total <= MAX_UNSIZED;
  let message = '';
  if (!ok) message = `no estimates: ${missing} of ${total} open tickets have no size`;
  else if (missing > 0) message = `${missing} of ${total} open tickets have no size: the median size is used for them`;
  return { ok, missing, total, message };
}
