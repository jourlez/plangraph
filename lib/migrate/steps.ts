// The registry of source-of-truth migrations (docs/UPGRADING.md, docs/STABILITY.md). One module, ordered steps `N -> N+1`.
// Each step is a pure function of one file's text: it decides by the relative path whether it rewrites the file (`select`) and returns
// the new text (`transform`). A step never deletes a file, never reads the clock or the environment, and is idempotent (its output run
// through it again is unchanged). Derived data (the index, cache/) is never migrated: it is rebuilt by `plangraph maintain build`.
// Format 6 is the latest. Step 5 -> 6 (lib/migrate/v6.ts) removes the stored status copy and the `owner` and `sprint` of ticket rows: the status is derived at index-build time. Format 5 was the latest before it. Step 4 -> 5 rewrites no file either: 3.1 changed where history rows are sharded without raising the format, so plangraph 3.0 read a 3.1 graph and
// reported WRONG_SHARD; the new format makes every older plangraph refuse the graph with one clear line. Step 3 -> 4 rewrites no file: format 4 adds the history tier (history/<kind>/<shard>.jsonl), and every format 3 file is
// valid as it is. The step exists so that a format 3 graph is migrated in place (nodes, schedules, people, runs and history kept) and never rebuilt.
// A step that needs a fact from more than one file declares `prepare` (read-only, run once before planning; its context reaches `select` and `transform`),
// and may declare `verify`, which sees the whole graph before and after the plan and refuses it, with messages, before anything is written. A step that
// removes stored data declares `dropsData`: automatic migration never runs it, `plangraph maintain migrate` does, after a durable restore point.
import { STATUS_CONTRACT } from './v6.ts';
/** Read-only access to the source files of a graph: the same file list in `before` and `after`; `after` shows the text the plan would write. */
export interface GraphView { files: readonly string[]; read(rel: string): string }
export interface MigrationStep {
  /** Format version the step reads. */
  from: number;
  /** Format version it writes: always `from + 1`. */
  to: number;
  /** Short stable name, printed in the report. */
  id: string;
  /** One line: what changes. */
  summary: string;
  /** Whether the step rewrites the file at this graph-relative path (forward slashes). */
  select(rel: string, ctx?: unknown): boolean;
  /** The new text of a selected file. Pure and idempotent. */
  transform(rel: string, text: string, ctx?: unknown): string;
  /** Read-only, called once on the graph as it is on disk before the plan is made; what it returns is passed as `ctx` to `select`, `transform` and `verify`. It must not write. */
  prepare?(dir: string): unknown;
  /** Called between planning and writing, on the graph before and after the whole chain: a non-empty list of messages aborts the migration with nothing written. */
  verify?(before: GraphView, after: GraphView, ctx: unknown): string[];
  /** True when the step removes stored data. Automatic migration refuses it; `maintain migrate` runs it only with a restore point (a git commit or `--backup DIR`). Default false. */
  dropsData?: boolean;
  /** A `min_reader` the directory needs after this step; the larger of this and the old value is written. */
  minReader?: number;
}

/** The registered steps, ordered by `from`. */
export const STEPS: readonly MigrationStep[] = Object.freeze([
  {
    from: 3, to: 4, id: 'history-tier',
    summary: 'format 4 adds the history tier; no file changes (the new format.json carries the history stamp)',
    select: () => false,
    transform: (_rel: string, text: string): string => text,
    minReader: 4,
  },
  {
    from: 4, to: 5, id: 'shard-layout',
    summary: 'format 5 marks the history shard layout of 3.1 (finer work_item, commit_ref and edge shards): plangraph 3.0 misreads it, so it now refuses the graph; no file changes',
    select: () => false,
    transform: (_rel: string, text: string): string => text,
    minReader: 5,
  },
  {
    from: 5, to: 6, id: 'status-contract',
    summary: 'format 6 stores no status copy: jira_status leaves runs/fingerprints/ and owner and sprint leave ticket nodes; the status is derived from the tracker when the index is built, and a done marker (impl_status done) keeps a task the tracker does not close',
    select: STATUS_CONTRACT.select,
    transform: STATUS_CONTRACT.transform,
    prepare: STATUS_CONTRACT.prepare,
    verify: STATUS_CONTRACT.verify,
    dropsData: true,
    minReader: 6,
  },
]);

/** A list of steps that is not one unbroken ascending chain (each `to` = `from + 1`, each `from` the previous `to`) is a programming error. */
export function checkSteps(steps: readonly MigrationStep[]): void {
  steps.forEach((s, i) => {
    if (!Number.isInteger(s.from) || s.to !== s.from + 1) throw new TypeError(`migration step ${s.id}: must go from N to N+1`);
    const prev = steps[i - 1];
    if (prev && s.from !== prev.to) throw new TypeError(`migration step ${s.id}: steps must be one ascending chain without gaps or repeats`);
  });
}

/** The lowest format this tool can migrate to `latest`: the `from` of the first step of the chain that ends at `latest`; `latest` itself when there is none. */
export function oldestSupported(steps: readonly MigrationStep[], latest: number): number {
  let oldest = latest;
  for (let i = steps.length - 1; i >= 0; i--) { const s = steps[i] as MigrationStep; if (s.to === oldest) oldest = s.from; else if (s.to < oldest) break; }
  return oldest;
}
