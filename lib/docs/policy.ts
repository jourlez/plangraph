// D24 and data-class scan for generated documents. Pure string functions. A finding never repeats the offending value (it could be a token):
// it names the kind and the line only.
import type { Model } from '../model.ts';
import type { Extras } from './types.ts';
type DataClass = 'names' | 'tracker_text' | 'authors' | 'tracker_links';
export type DataPolicy = { include: ReadonlySet<DataClass> };
/** key: for a tracker_text finding, the ticket whose summary the line holds (a key is printed in documents anyway). */
export type Violation = { code: 'D24_VIOLATION' | 'DATA_CLASS_VIOLATION'; kind: string; line: number; key?: string };
/** Values a document must not print unless the policy lists their class. */
export type Known = { names?: readonly string[]; texts?: readonly string[]; authors?: readonly string[]; textKeys?: ReadonlyMap<string, string> };

// tracker_links is not a class of values to keep out: it lets a generator that scans its own data (Generator.scanText) print the link of a tracker key under sources.jira.site_url
const CLASSES: readonly string[] = ['names', 'tracker_text', 'authors', 'tracker_links'];
/** The policy from the `docs.include` config list (unknown entries ignored). Default: empty. */
export function policyFromList(list: unknown): DataPolicy {
  const out = new Set<DataClass>();
  if (Array.isArray(list)) for (const x of list) if (typeof x === 'string' && CLASSES.includes(x)) out.add(x as DataClass);
  return { include: out };
}
export const policyKey = (p: DataPolicy): string => [...p.include].sort().join(',');

const TLD = 'com|org|net|io|dev|app|ai|cloud|co|edu|gov|info|biz|me|us|uk|de|eu|xyz|tech|local|internal|test|example|lan';
const D24_RULES: readonly { kind: string; re: RegExp }[] = [
  { kind: 'url', re: /\b[a-z][a-z0-9+.-]*:\/\/\S+/i },
  { kind: 'url', re: /\bwww\.[a-z0-9-]+\./i },
  { kind: 'email', re: /[^\s@<>()]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/i },
  { kind: 'host', re: new RegExp(`\\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+(?:${TLD})\\b`, 'i') },
  { kind: 'host', re: /\b\d{1,3}(?:\.\d{1,3}){3}\b/ },
  { kind: 'token', re: /\b(?:ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[abprs]-|sk-|AKIA)[A-Za-z0-9_-]{8,}/ },
  { kind: 'token', re: /\bBearer\s+\S{8,}/i },
  { kind: 'token', re: /\b(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{32,}\b/ },
  { kind: 'account', re: /\b\d{4,8}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { kind: 'account', re: /\b[0-9a-f]{24}\b/ },
];
/** Kinds of D24 material in a text (url, email, host, token, account), sorted, without repeats. */
export function d24Kinds(text: string): string[] {
  const out = new Set<string>();
  for (const r of D24_RULES) if (r.re.test(text)) out.add(r.kind);
  return [...out].sort();
}
export const hasD24 = (text: string): boolean => D24_RULES.some((r) => r.re.test(text));

const isWordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c);
function hasWord(line: string, w: string): boolean {
  for (let i = line.indexOf(w); i >= 0; i = line.indexOf(w, i + 1)) {
    if (!isWordChar(line[i - 1]) && !isWordChar(line[i + w.length])) return true;
  }
  return false;
}

/** The data-class tests of a policy: for each class it leaves out, a test that is true when a line holds one of its known values (names and
 * authors as whole words of at least 2 characters, tracker texts of at least 8 characters anywhere). Built once; each test costs the line's length. */
export function classTests(policy: DataPolicy, known: Known = {}): Array<[DataClass, (line: string) => boolean]> {
  const names = policy.include.has('names') ? [] : (known.names ?? []).filter((n) => n.length >= 2);
  const texts = policy.include.has('tracker_text') ? [] : (known.texts ?? []).filter((n) => n.length >= 8);
  const authors = policy.include.has('authors') ? [] : (known.authors ?? []).filter((n) => n.length >= 2);
  // tracker texts are matched through a map of their first 8 characters (every text here has at least 8): a line holds a text only where one of
  // its 8-character windows is such a prefix, so a line costs its length, not the number of tickets (a includes per text per line is quadratic)
  const byPrefix = new Map<string, string[]>();
  for (const t of texts) { const k = t.slice(0, 8), g = byPrefix.get(k); if (g) g.push(t); else byPrefix.set(k, [t]); }
  const hasText = (line: string): boolean => {
    for (let j = 0; j + 8 <= line.length; j++) { const g = byPrefix.get(line.slice(j, j + 8)); if (g?.some((t) => line.startsWith(t, j))) return true; }
    return false;
  };
  return [
    ['names', (line) => names.some((n) => hasWord(line, n))],
    ['tracker_text', (line) => byPrefix.size > 0 && hasText(line)],
    ['authors', (line) => authors.some((n) => hasWord(line, n))],
  ];
}

/** A scan of `scan` (the data values a generator printed) reported against `body`: each violation's line is the first document line that holds
 *  the value scanned, so the number points into the document. */
export function scanData(body: string, scan: string, policy: DataPolicy, known: Known = {}): Violation[] {
  const values = scan.split('\n'), lines = body.split('\n');
  return scanDocs(scan, policy, known).map((v) => { const val = values[v.line - 1] ?? '', at = val === '' ? -1 : lines.findIndex((l) => l.includes(val)); return { ...v, line: at + 1 || 1 }; });
}
/** Scan the generated body (markers excluded). D24 always; data classes only when the policy does not list them. */
export function scanDocs(text: string, policy: DataPolicy, known: Known = {}): Violation[] {
  const out: Violation[] = [];
  const tests = classTests(policy, known);
  text.split('\n').forEach((line, i) => {
    for (const k of d24Kinds(line)) out.push({ code: 'D24_VIOLATION', kind: k, line: i + 1 });
    for (const [kind, hit] of tests) {
      if (!hit(line)) continue;
      const key = kind === 'tracker_text' ? known.texts?.find((t) => t.length >= 8 && line.includes(t)) : undefined; // only on a finding: the loop is not on the clean path
      const k = key === undefined ? undefined : known.textKeys?.get(key);
      out.push({ code: 'DATA_CLASS_VIOLATION', kind, line: i + 1, ...(k === undefined ? {} : { key: k }) });
    }
  });
  return out;
}

/** What the data-class scan must not see in a document under this policy: owners, ticket summaries and history authors. A summary that equals a
 * ticket key, or a plan slug (`sp:<summary>` is a key: the epic of a plan without a title), is not tracker text: keys are printed in documents. */
export function knownOf(model: Model, extras: Extras): Known {
  const names = new Set<string>();
  for (const p of model.sched.values()) if (p.owner) names.add(p.owner);
  for (const t of model.tickets.values()) if (t.owner) names.add(t.owner);
  const keys = new Set(model.tickets.keys()), textKeys = new Map<string, string>();
  for (const t of [...model.tickets.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) if (typeof t.summary === 'string' && !keys.has(t.summary) && !keys.has(`sp:${t.summary}`) && !textKeys.has(t.summary)) textKeys.set(t.summary, t.key);
  const texts = [...model.tickets.values()].map((t) => t.summary).filter((s): s is string => typeof s === 'string' && !keys.has(s) && !keys.has(`sp:${s}`));
  const authors = new Set<string>();
  for (const m of extras.modules ?? []) for (const a of m.authors ?? []) authors.add(a);
  return { names: [...names].sort(), texts: texts.sort(), authors: [...authors].sort(), textKeys };
}
