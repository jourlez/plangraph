// Open items of the history tier (schema kind `open_item`): a deterministic id from class and subject, and the merge of what a run found with what is on record.
// Pure: plain data in, plain data out, dates are arguments (no clock). Not related to lib/openitems.ts (the per-ticket register).
import { createHash } from 'node:crypto';

/** The five classes, in the order a report lists them. */
export const OPEN_ITEM_CLASSES = ['access', 'unverified', 'conflict', 'gap', 'limit'] as const;
export type OpenItemClass = (typeof OPEN_ITEM_CLASSES)[number];

/** What a producer (identity resolution, reconcile, an adapter) returns: no id, no dates, no status. */
export interface OpenItemDraft { class: OpenItemClass; text: string; needs: string; subject: string }
/** The stored row (schema 1.17, plus `closed_at`). */
export interface InsightOpenItem extends OpenItemDraft { id: string; opened: string; owner: string | null; status: 'open' | 'closed'; closed_reason: string | null; closed_at: string | null }

const rank = (c: OpenItemClass): number => OPEN_ITEM_CLASSES.indexOf(c);
function checkClass(c: string): asserts c is OpenItemClass {
  if (!(OPEN_ITEM_CLASSES as readonly string[]).includes(c)) throw new RangeError(`open item class must be one of ${OPEN_ITEM_CLASSES.join(', ')}: ${JSON.stringify(c)}`);
}

/** `oi-<class>-<12 hex>`: the first 12 hex digits of sha256 over class, a NUL and the subject. The same class and subject always give the same id. */
export function openItemId(cls: OpenItemClass, subject: string): string {
  checkClass(cls);
  if (typeof subject !== 'string' || subject === '') throw new RangeError('open item subject must be a non-empty string');
  return `oi-${cls}-${createHash('sha256').update(`${cls}\0${subject}`).digest('hex').slice(0, 12)}`;
}

/** A new open item from a draft, opened at `opened` (a date or timestamp text the caller chose). */
export function openItemFrom(d: OpenItemDraft, opened: string): InsightOpenItem {
  return { id: openItemId(d.class, d.subject), class: d.class, text: d.text, needs: d.needs, subject: d.subject, opened, owner: null, status: 'open', closed_reason: null, closed_at: null };
}

/** The item closed with a reason (a new object). */
export function closeOpenItem(item: InsightOpenItem, reason: string, at: string): InsightOpenItem {
  if (typeof reason !== 'string' || reason.trim() === '') throw new RangeError('closing an open item needs a reason');
  return { ...item, status: 'closed', closed_reason: reason, closed_at: at };
}

const bySort = (a: InsightOpenItem, b: InsightOpenItem): number => rank(a.class) - rank(b.class) || (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0);

/**
 * Merges what this run found into the register and returns the new register (inputs untouched), sorted by class then subject.
 * - found twice with the same class and subject: the last draft wins.
 * - found and open on record: `opened` and `owner` stay, `text` and `needs` are updated.
 * - found and closed on record: reopened, `opened` = `at`, closed fields cleared.
 * - not on record: opened at `at`.
 * - open on record, not found, and `covers(item)` (default: always): closed with reason `resolved` at `at`. Pass `covers` when the run looked at only some sources,
 *   so items about sources it did not look at stay open.
 * - closed on record and not found: unchanged.
 */
export function mergeOpenItems(existing: readonly InsightOpenItem[], found: readonly OpenItemDraft[], at: string, opts: { covers?: (item: InsightOpenItem) => boolean } = {}): InsightOpenItem[] {
  const covers = opts.covers ?? (() => true);
  const drafts = new Map<string, OpenItemDraft>();
  for (const d of found) drafts.set(openItemId(d.class, d.subject), d);
  const out = new Map<string, InsightOpenItem>();
  for (const it of existing) {
    const d = drafts.get(it.id);
    if (d) out.set(it.id, it.status === 'open' ? { ...it, text: d.text, needs: d.needs } : { ...openItemFrom(d, at), owner: it.owner });
    else out.set(it.id, it.status === 'open' && covers(it) ? closeOpenItem(it, 'resolved', at) : { ...it });
  }
  for (const [id, d] of drafts) if (!out.has(id)) out.set(id, openItemFrom(d, at));
  return [...out.values()].sort(bySort);
}
