// Commit ticket keys: the one reliable link between a commit and a tracker ticket is a key written in the message. This module decides whether a
// message names one (config.json `commit_key`: pattern, mode, exempt, min_share). Pure: no I/O, no network, no model. A user regex is compiled only
// after lib/regexsafe.ts accepts it, because the message is matched with the backtracking engine in a hook that must stay fast.
import { regexSafe } from './regexsafe.ts';

export const DEFAULT_KEY_PATTERN = '[A-Z][A-Z0-9]+-[0-9]+';
/** Exempt by default: merge, revert, fixup/squash/amend, and dependency-bump scopes such as `chore(deps): ...`. */
export const DEFAULT_EXEMPT: readonly string[] = ['^Merge ', '^Revert ', '^(?:fixup|squash|amend)! ', '^[a-z]+\\(deps(?:-dev)?\\)!?:'];
const MSG_MAX = 8000, PATTERN_MAX = 200, EXEMPT_MAX = 50;
const KEY_PREFIX = /^[A-Z][A-Z0-9]*$/;

export interface CommitKeyRules { pattern: string; mode: 'warn' | 'block'; key: RegExp; exempt: RegExp[]; minShare: number | null }

const obj = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const safe = (src: unknown): src is string => typeof src === 'string' && src.length > 0 && src.length <= PATTERN_MAX && regexSafe(src);

/** The rules of a config object (anything malformed falls back to the default, never throws). */
export function commitKeyRules(config: unknown): CommitKeyRules {
  const cfg = obj(config), ck = obj(cfg.commit_key);
  const prefixes = (Array.isArray(cfg.project_keys) ? cfg.project_keys : []).filter((k): k is string => typeof k === 'string' && KEY_PREFIX.test(k) && k.length <= 20).slice(0, 50);
  const derived = prefixes.length ? `\\b(?:${[...new Set(prefixes)].join('|')})-[0-9]+\\b` : DEFAULT_KEY_PATTERN;
  const pattern = safe(ck.pattern) ? ck.pattern : regexSafe(derived) ? derived : DEFAULT_KEY_PATTERN;
  const extra = (Array.isArray(ck.exempt) ? ck.exempt : []).slice(0, EXEMPT_MAX).filter(safe);
  const ms = ck.min_share;
  return {
    pattern, mode: ck.mode === 'block' ? 'block' : 'warn', key: new RegExp(pattern),
    exempt: [...DEFAULT_EXEMPT, ...extra].map((s) => new RegExp(s)),
    minShare: typeof ms === 'number' && Number.isFinite(ms) && ms > 0 && ms <= 1 ? ms : null,
  };
}

/** The message a person wrote: git's comment lines and everything under a scissors line are not part of it. */
export function messageText(raw: string): string {
  const out: string[] = [];
  for (const line of raw.replace(/\r\n?/g, '\n').slice(0, MSG_MAX).split('\n')) {
    if (line.startsWith('# ------------------------ >8')) break;
    if (!line.startsWith('#')) out.push(line);
  }
  return out.join('\n').trim();
}

export type Verdict = 'keyed' | 'exempt' | 'unkeyed';
export function judge(rules: CommitKeyRules, message: string): Verdict {
  const text = messageText(message);
  if (text === '') return 'exempt'; // an empty message is git's to refuse
  const subject = text.split('\n')[0] as string;
  if (rules.exempt.some((r) => r.test(subject))) return 'exempt';
  return rules.key.test(text) ? 'keyed' : 'unkeyed';
}

/** The one line the hook prints for an unkeyed message. */
export function missingLine(rules: CommitKeyRules): string {
  const forms = rules.pattern === DEFAULT_KEY_PATTERN ? 'a ticket key such as ABC-123' : `a ticket key matching ${rules.pattern}`;
  return `plangraph: no ticket key in the commit message; accepted: ${forms}; add one to the subject or body, for example "ABC-123 fix login"${rules.mode === 'block' ? ' (commit refused)' : ' (warning only)'}`;
}
