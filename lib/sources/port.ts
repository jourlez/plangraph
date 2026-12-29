// The port every source adapter implements (ports and adapters): an adapter reads one source read-only, maps what it reads into plain row drafts
// of the history kinds (docs/HISTORY.md) and hands them to a sink. The sink is what lib/history writes through: it adds the envelope fields
// (v, seen, first_seen, h), merges by id and marks rows gone. Adapters never touch storage, never start a process themselves and never hold a secret.

/** A row as an adapter produces it: v (HISTORY_VERSION), the kind, the id and the source reference, plus the kind's own fields. The sink adds seen, first_seen and h. */
export interface HistoryRowDraft {
  v?: number;
  kind: string;
  id: string;
  src: { system: string; tenant?: string; native_id?: string; url?: string; conv?: string };
  [field: string]: unknown;
}

/** Only the rows a source wrote itself: the `src.system` of the stored row, and when given its `src.native_id`. Two sources that write the same kind use it so that one never marks the other's rows gone. */
export interface Lane { system: string; native_id?: string }

export interface PutResult { added: number; changed: number; same: number; /** rows stored without a detail field to keep a shard under its limit */ trimmed?: number }

/** Where rows go. `complete` is true when the batch is every row of the unit, so rows of the unit that are not in it may be marked gone. */
export interface HistorySink {
  put(kind: string, rows: readonly HistoryRowDraft[], opts: { seen: string; source: string; unit: string; complete: boolean }): Promise<PutResult>;
  markGone(kind: string, ids: readonly string[], at: string): Promise<number>;
  /** The ids of this kind already stored whose id starts with `prefix` (for example `jira:ST-`), so an adapter can find what the source no longer returns. */
  existingIds(kind: string, prefix: string, lane?: Lane): Promise<string[]>;
  /** The stored rows of these ids, by id, as drafts (without the fields the sink adds), the ones marked gone included; an id that is not stored is left out. A partial read (a saved result)
   *  settles its rows against them before it puts them, and an adapter restates a row its source no longer lists. */
  stored(kind: string, ids: readonly string[]): Promise<ReadonlyMap<string, Readonly<HistoryRowDraft>>>;
}

/** An open item an adapter found (an unreadable account, a truncated list, an unverified link). The caller merges it with lib/insight/openitems. */
export interface OpenItemDraft { class: 'access' | 'unverified' | 'conflict' | 'gap' | 'limit'; subject: string; text: string; needs?: string }

/** One loadable piece of a source: a project, a repository, a subscription, a tenant. */
export interface SourceUnit {
  id: string;
  label: string;
  /** Set when a plan for units named could not look this one up: it is not loaded, and this is reported as its error. The other units of the plan are not affected. */
  error?: string;
}

/** What one load did, for reconciliation and the coverage report. `expected` is the source's own count when the source can say it. */
export interface SourceRun {
  source: string;
  unit: string;
  fetched: number;
  written: PutResult;
  expected?: number;
  excluded: string[];
  openItems: OpenItemDraft[];
  errors: string[];
  /** false when the unit could not be read whole though nothing failed (a shallow clone, an answer that was refused or too large): people its rows name may not have been seen */
  complete?: boolean;
  /** True for an open item of this unit (by class and subject) whose question this load could not look at, because a read failed: it stays open instead of being closed as resolved. */
  unseen?: (item: { class: string; subject: string }) => boolean;
}

/** What an adapter needs from its caller. `person` turns an observed identity into the id of a person row (for example `person:ana-torres`) and records the observation for the identity pass (lib/insight/identity.ts), so rows can name people before the final grouping is known; the caller rewrites ids when two identities merge. */
export interface IdentityObservation { system: 'git' | 'tracker' | 'directory'; name?: string; email?: string; login?: string; id?: string }
export interface SourceContext { now: () => Date; person: (o: IdentityObservation) => string }

export interface Source {
  readonly id: string;
  readonly kinds: readonly string[];
  /** Units that may load at the same time (default 1). A source that says more keeps its own loads independent; writes are still one at a time. */
  readonly concurrency?: number;
  /** The units of the source. `only` names the unit ids the caller will load (`--unit`): a source may then answer just those it has, without listing the rest; the caller still filters, so a source may ignore it. */
  plan(ctx: SourceContext, only?: readonly string[]): Promise<SourceUnit[]>;
  load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SourceRun>;
}
