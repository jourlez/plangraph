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
