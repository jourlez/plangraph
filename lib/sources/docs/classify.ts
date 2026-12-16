// Which files of a repository are documents, and what kind. Pure: paths and text in, plain facts out. Text is untrusted data.
import { baseName, hasControl, isSecretFile, isVendored } from '../git/paths.ts';

export type DocKind = 'plan' | 'spec' | 'adr' | 'readme' | 'agent_instructions' | 'runbook' | 'register' | 'other';

const MD = /\.(md|mdx|markdown)$/i;
const AGENT = /^(claude|agents|gemini|copilot-instructions)\.md$/i;
/** A path is a document when it is markdown outside build and dependency folders and is not a credential container. */
export const isDocPath = (p: string): boolean => MD.test(p) && !isVendored(p) && !isSecretFile(p) && !hasControl(p) && p.length <= 500;

/** The kind of a document by its path (folders and file names carry the meaning; a file never says it twice). */
export function docKindOf(p: string): DocKind {
  const b = baseName(p), low = p.toLowerCase(), segs = low.split('/');
  if (/^readme(\..+)?$/i.test(b)) return 'readme';
  if (AGENT.test(b) || low.startsWith('.claude/') || low.includes('/.claude/') || low === '.github/copilot-instructions.md') return 'agent_instructions';
  if (segs.some((s) => s === 'adr' || s === 'adrs' || s === 'decisions') || /^adr[-_]?\d/.test(baseName(low))) return 'adr';
  if (segs.some((s) => s === 'plans' || s === 'plan') ) return 'plan';
  if (segs.some((s) => s === 'specs' || s === 'spec' || s === 'rfcs' || s === 'design')) return 'spec';
  if (segs.some((s) => s === 'runbooks' || s === 'runbook' || s === 'playbooks') || /runbook/.test(baseName(low))) return 'runbook';
  if (segs.some((s) => s === 'registers' || s === 'register' || s === 'registry') || /^(register|registry)\b/.test(baseName(low))) return 'register';
  return 'other';
}

export interface DocFacts { title?: string; headings: string[] }
/** The title (front matter `title:`, else the first level-1 heading) and the headings outside code fences, at most `max`. */
export function docFacts(text: string, max = 100): DocFacts {
  const headings: string[] = [];
  let fence = false, title: string | undefined, lines = text.split('\n');
  if (lines[0]?.trim() === '---') {
    const end = lines.slice(1, 200).findIndex((l) => l.trim() === '---');
    if (end >= 0) { const t = lines.slice(1, end + 1).map((l) => /^title\s*:\s*["']?(.+?)["']?\s*$/i.exec(l)?.[1]).find(Boolean); if (t) title = t.slice(0, 200); lines = lines.slice(end + 2); }
  }
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (/^\s{0,3}(```|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (!m) continue;
    const h = (m[2] as string).slice(0, 200);
    if (title === undefined && m[1] === '#') title = h;
    if (headings.length < max) headings.push(h);
  }
  return { ...(title === undefined ? {} : { title }), headings };
}

/** The ids of the documents of a tree: `<repo id>:<path>`, sorted. */
export const docIds = (repoId: string, paths: readonly string[]): string[] => paths.filter(isDocPath).map((p) => `${repoId}:${p}`).sort();

// Advisory secret patterns (decision 6: scanning only reports, nothing is blocked or redacted). The matched text is never kept, only the pattern name.
const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['private key block', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
  ['storage or service bus key', /\b(?:AccountKey|SharedAccessKey|PrimaryKey)\s*=\s*[A-Za-z0-9+/=]{20,}/],
  ['password in a connection string', /\b(?:Password|Pwd)\s*=\s*[^;\s'"<]{6,}/i],
  ['cloud access key id', /\bAKIA[0-9A-Z]{16}\b/],
  ['access token', /\b(?:ghp|gho|ghs|github_pat)_[A-Za-z0-9_]{20,}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['json web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
];
/** The names of the secret-looking patterns found in `text` (never the matched text). */
export const secretHints = (text: string): string[] => SECRET_PATTERNS.filter(([, re]) => re.test(text)).map(([n]) => n);
