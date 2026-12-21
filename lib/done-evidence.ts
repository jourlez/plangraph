// lib/done-evidence.ts: does the code of a Done task exist? Pure: the caller reads the plan's file lists, the repository's files and the commits that
// name the task's tracker key. A claim whose code cannot be found after this search is treated as not done (the owner's rule), but only with no listed
// file present AND no commit naming the key; a task with no file list, and an epic, is never judged.
export type DoneVerdict = 'built' | 'partial' | 'not_found' | 'unchecked' | 'verified';
export interface DoneFacts {
  /** the paths the plan lists for the task */ files: readonly string[];
  /** which of them exist in the repository */ present: readonly string[];
  /** the files changed by commits whose message names the task's tracker key */ keyed: readonly string[];
}
/** `verified` is never produced here: a person or an audit read the code (`record verify`), which outranks the file search, so the caller sets it for such a task unless the files already say `built`. */
export function doneVerdict(f: DoneFacts): DoneVerdict {
  if (f.files.length === 0) return 'unchecked';
  const listed = new Set(f.files), touched = f.keyed.some((p) => listed.has(p));
  if (f.present.length > 0 && touched) return 'built';
  if (f.present.length > 0 || f.keyed.length > 0) return 'partial';
  return 'not_found';
}
/** The Done tasks that need a task about to be reopened and are not reopened themselves: reopening the producer alone would leave them Done over an open producer. */
export function cascadeOf(reopen: readonly string[], edges: ReadonlyArray<{ consumer: string; producer: string }>, closed: ReadonlySet<string>): string[] {
  const going = new Set(reopen), out = new Set<string>();
  for (const e of edges) if (going.has(e.producer) && !going.has(e.consumer) && closed.has(e.consumer)) out.add(e.consumer);
  return [...out].sort();
}
