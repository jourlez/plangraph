// The history tier's public API (docs/HISTORY.md): what source adapters write through and what readers read. Everything below is a
// re-export; the code lives in kinds.ts (the registry), validate.ts, envelope.ts and shards.ts.
export { KIND_NAMES, KINDS, MAX_ROW_BYTES, MAX_SHARD_BYTES, HISTORY_VERSION } from './kinds.ts';
export type { Row } from './kinds.ts';
export { validateRow } from './validate.ts';
export { canonicalRow, contentHash } from './envelope.ts';
export { HistoryError, listHistoryFiles, readHistory, shardOfRow, writeHistoryRows } from './shards.ts';
export type { HistoryCtx, HistoryFile, WriteOpts, WriteResult } from './shards.ts';
