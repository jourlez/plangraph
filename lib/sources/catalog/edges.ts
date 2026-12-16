// Edge files: a documented, versioned JSON Lines format for relations that come from somewhere else, such as a runtime service graph exported from OpenTelemetry or Application Map
// tooling. plangraph never collects telemetry; it reads a file someone exported. One JSON object per line:
//   {"v":1,"from":"<id>","to":"<id>","type":"uses","evidence":"text","confidence":"inferred","source":"otel"}
// `v` must be 1; `from`, `to`, `type`, `confidence` and `source` are required; `evidence` is optional text (at most 300 characters). Any other field is refused (a typo must not pass).
// Pure: text in, rows and problems out.
export const EDGE_FILE_VERSION = 1;
export const EDGE_FILE_TYPES = ['uses', 'relates', 'in', 'owns'] as const;
export const EDGE_FILE_CONFIDENCE = ['inferred', 'declared'] as const;
export const EDGE_FILE_SOURCES = ['otel', 'appmap', 'other'] as const;
export const MAX_EDGE_ROWS = 20_000, MAX_LINE = 4096, MAX_FILE_PROBLEMS = 20;

export interface EdgeFileRow { type: (typeof EDGE_FILE_TYPES)[number]; from: string; to: string; confidence: (typeof EDGE_FILE_CONFIDENCE)[number]; source: (typeof EDGE_FILE_SOURCES)[number]; evidence: string }
export interface EdgeFileResult { rows: EdgeFileRow[]; problems: string[]; /** lines that were refused (more than `problems` lists) */ refused: number; truncated: boolean }

/** A reference id for an edge end: 1 to 300 characters, no control character, no `|` (it separates the parts of an edge id), no space at either end. A row of the history may or may not exist yet. */
export const isRefId = (s: unknown): s is string => typeof s === 'string' && s.length >= 1 && s.length <= 300 && !/[\x00-\x1f\x7f|]/.test(s) && s === s.trim() && /^[A-Za-z0-9@_]/.test(s);
const KEYS = new Set(['v', 'from', 'to', 'type', 'evidence', 'confidence', 'source']);
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);

export function parseEdgeLines(raw: string): EdgeFileResult {
  const out: EdgeFileResult = { rows: [], problems: [], refused: 0, truncated: false };
  const refuse = (n: number, why: string): void => { out.refused++; if (out.problems.length < MAX_FILE_PROBLEMS) out.problems.push(`line ${n}: ${why}`); };
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string, n = i + 1;
    if (line.trim() === '') continue;
    if (line.length > MAX_LINE) { refuse(n, `longer than ${MAX_LINE} characters`); continue; }
    let j: unknown;
    try { j = JSON.parse(line); } catch { refuse(n, 'not JSON'); continue; }
    if (typeof j !== 'object' || j === null || Array.isArray(j)) { refuse(n, 'not a JSON object'); continue; }
    const o = j as Record<string, unknown>, extra = Object.keys(o).find((k) => !KEYS.has(k));
    if (extra !== undefined) { refuse(n, `unknown field "${extra.slice(0, 30)}"`); continue; }
    if (o.v !== EDGE_FILE_VERSION) { refuse(n, `"v" must be ${EDGE_FILE_VERSION}`); continue; }
    if (!isRefId(o.from) || !isRefId(o.to)) { refuse(n, '"from" and "to" must be ids (1 to 300 characters, no control character and no "|")'); continue; }
    if (o.from === o.to) { refuse(n, '"from" and "to" are the same id'); continue; }
    if (!oneOf(EDGE_FILE_TYPES, o.type)) { refuse(n, `"type" must be one of ${EDGE_FILE_TYPES.join(', ')}`); continue; }
    if (!oneOf(EDGE_FILE_CONFIDENCE, o.confidence)) { refuse(n, `"confidence" must be one of ${EDGE_FILE_CONFIDENCE.join(', ')}`); continue; }
    if (!oneOf(EDGE_FILE_SOURCES, o.source)) { refuse(n, `"source" must be one of ${EDGE_FILE_SOURCES.join(', ')}`); continue; }
    if (o.evidence !== undefined && (typeof o.evidence !== 'string' || o.evidence.length > 300 || /[\x00-\x08\x0b-\x1f\x7f]/.test(o.evidence))) { refuse(n, '"evidence" must be text of at most 300 characters'); continue; }
    if (out.rows.length >= MAX_EDGE_ROWS) { out.truncated = true; break; }
    out.rows.push({ type: o.type, from: o.from, to: o.to, confidence: o.confidence, source: o.source, evidence: typeof o.evidence === 'string' ? o.evidence.trim() : '' });
  }
  return out;
}
