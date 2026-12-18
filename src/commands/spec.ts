// The `spec` commands: spec-coverage over a requirements document (see src/commands/spec-io.ts). Declared here, loaded on first use.
import type { Args, Ctx } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const via = (name: 'specInit' | 'specIngest' | 'specPropose' | 'specAccept' | 'specReject' | 'specWaive' | 'specGaps') => (ctx: Ctx, args: Args): Promise<number> => import('./spec-io.ts').then((m) => m[name](ctx, args as never));
const WHY = { type: 'string', missing: '--why needs a short text' } as const;
const BY = { type: 'string' } as const;

export const commands: CommandMap = {
  'spec init': { run: via('specInit'), positionals: [1, 1], writes: 'text', guard: 'soft', options: { lang: { type: 'string' }, id: { type: 'string' }, write: { type: 'boolean' } },
    summary: 'FILE [--lang L] [--id ID] [--write]: read a requirements document and print a draft spec.documents profile (language, page markers to strip, module lines or headings, stage lines, declared module list, what it would read); --write adds the entry to config.json, after the owner agreed to it' },
  'spec ingest': { run: via('specIngest'), positionals: [0, 20], writes: 'text', guard: 'strict', options: { prune: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, skipped: { type: 'boolean' }, attributes: { type: 'boolean' } },
    summary: '[DOC...] [--prune] [--dry-run] [--skipped] [--attributes]: read the configured spec documents (all, or those named by id or path) into requirement nodes (module, stage, line, strength, fingerprint) and spec/modules.jsonl, with problem codes (DECLARED_EMPTY, MULTI_MODAL, NO_MODAL_FOUND ...); a statement the document lost is marked gone (--prune drops it); a verbless item list under a normative lead line (`debe incluir:`) is folded into that statement as its fields (--attributes lists them); a rerun changes nothing' },
  'spec propose': { run: via('specPropose'), positionals: [0, 0], writes: 'file', guard: 'soft', options: { module: { type: 'string', missing: '--module needs a spec module id or title' }, req: { type: 'string' }, top: { type: 'integer' }, min: { type: 'string' }, limit: { type: 'integer' } },
    summary: '[--module M] [--req ID] [--top K] [--min low|medium|high] [--limit N]: rank candidate tickets and candidate project requirements (each with the tickets it already reaches) for each requirement that has no confirmed link (lexical TF-IDF plus module and epic signals; prints only, writes cache/spec-proposals.jsonl); nothing is confirmed here' },
  'spec accept': { run: via('specAccept'), positionals: [0, 2], writes: 'text', guard: 'strict', options: { partial: { type: 'boolean' }, complete: { type: 'boolean' }, 'suspect-ok': { type: 'boolean' }, 'from-proposals': { type: 'boolean' }, min: { type: 'string' }, module: { type: 'string' }, apply: { type: 'boolean' }, why: WHY, by: BY },
    summary: 'REQ TICKET|PROJECT-REQUIREMENT [--partial] [--why TEXT] | REQ --complete | REQ --suspect-ok | --from-proposals --min conf [--module M] [--apply]: confirm that a ticket covers a requirement (a satisfies link with the text fingerprint and a decision row), or that one of the requirements of the project itself does (the bridge: a decision only; the statement then reaches the tickets that satisfy it, or is `specified` when none does); --partial: part of it; --complete: the linked tickets together cover it; --suspect-ok: re-confirm links after the text changed; the batch is a dry run until --apply' },
  'spec reject': { run: via('specReject'), positionals: [2, 2], writes: 'text', guard: 'strict', options: { why: WHY, by: BY },
    summary: 'REQ TARGET [--why TEXT]: record that a ticket or a project requirement does not cover a requirement (the pair is not proposed again; a confirmed link of the pair is removed)' },
  'spec waive': { run: via('specWaive'), positionals: [1, 1], writes: 'text', guard: 'strict', options: { why: WHY, undo: { type: 'boolean' }, by: BY },
    summary: 'REQ --why TEXT [--undo]: record that a requirement does not apply (left out of every percentage and listed with its reason)' },
  'spec gaps': { run: via('specGaps'), positionals: [0, 0], writes: 'none', guard: 'soft', options: { module: { type: 'string', missing: '--module needs a spec module id or title' }, limit: { type: 'integer' } },
    summary: '[--module M] [--limit N]: the requirements with no confirmed ticket (no task, pending a decision, or partial), with their line numbers' },
};
