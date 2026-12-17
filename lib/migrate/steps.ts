// The registry of source-of-truth migrations (docs/UPGRADING.md, docs/STABILITY.md). One module, ordered steps `N -> N+1`.
// Each step is a pure function of one file's text: it decides by the relative path whether it rewrites the file (`select`) and returns
// the new text (`transform`). A step never deletes a file, never reads the clock or the environment, and is idempotent (its output run
// through it again is unchanged). Derived data (the index, cache/) is never migrated: it is rebuilt by `plangraph maintain build`.
// Today the registry is EMPTY: format 4 is the latest, so there is nothing to convert. The first real step is added here, with its tests,
// in the same release that bumps FORMAT_VERSION (lib/store.ts).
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
  select(rel: string): boolean;
  /** The new text of a selected file. Pure and idempotent. */
  transform(rel: string, text: string): string;
  /** A `min_reader` the directory needs after this step; the larger of this and the old value is written. */
  minReader?: number;
}

/** The registered steps, ordered by `from`. Empty until the next format bump. */
export const STEPS: readonly MigrationStep[] = Object.freeze([]);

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
