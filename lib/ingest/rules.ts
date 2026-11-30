// Rule lists (a repository rules file such as AGENTS.md, a privacy or legal document) to `requirement` nodes with `scope: 'cross-cutting'`, ref
// `RULE-<n>` (n counts the rules of the document in order) and kind 'free'. A cross-cutting rule is a constraint on all the work, not a criterion
// one task satisfies: `ingest trace` leaves it out of `covered C of T` and prints it on its own line. A rule that names files (a backticked path
// or a path-looking word) is linked `affects` (attrs.why 'rule') to the tasks that list one of those files. Pure: no I/O, no store writes.
// Ids are seeded from the repo path and the whole normalized rule text, so a reordered list keeps its ids (the ref follows the order) and a moved file gets new ones;
// a reworded rule is a new node, as for other requirements. Rule text is untrusted data and is stored as written (capped), fenced when printed.
import { newId } from '../store2/layout.ts';
import type { Node } from '../store2/pg.ts';
import { MAX_DOC_BYTES, cleanSource } from './adr.ts';

export interface RulesProblem { code: 'TOO_LARGE' | 'NO_RULES' | 'DUP_RULE'; ref?: string; message: string }
export interface RulesResult { nodes: Node[]; problems: RulesProblem[]; files: Map<string, string[]> }

const TEXT_MAX = 2000, MIN_WORDS = 3;
const normText = (s: string): string => s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const BULLET = /^(\s*)(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
const tidy = (s: string): string => s.replace(/\*\*|__/g, '').replace(/\s+/g, ' ').trim();
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;

const EXT = '(?:tsx?|jsx?|mjs|cjs|md|json|ya?ml|sql|prisma|sh|css|html|toml|txt)';
/** Repo paths a rule names: backticked tokens that look like paths or files, and bare words with a slash and an extension. Sorted, unique, at most 20. */
export function filesNamed(text: string): string[] {
  const out = new Set<string>();
  const ok = (t: string): boolean => t.length <= 200 && !t.includes('..') && !t.startsWith('/') && !/^[a-z]+:\/\//i.test(t) && (new RegExp(`\\.${EXT}$`, 'i').test(t) || (t.includes('/') && /^[A-Za-z0-9@._/-]+$/.test(t)));
  // trailing `.,;:` dropped by a loop: linear, unlike /[.,;:]+$/ on a long token
  for (const m of text.matchAll(/`([^`\s]+)`/g)) { let t = (m[1] as string).replace(/^\.\//, ''), e = t.length; while (e > 0 && '.,;:'.includes(t[e - 1] as string)) e--; t = t.slice(0, e); if (ok(t) && /[A-Za-z]/.test(t)) out.add(t); }
  for (const m of text.matchAll(new RegExp(`(?<![A-Za-z0-9@._/-])([A-Za-z0-9@._-]+(?:/[A-Za-z0-9@._-]+)+\\.${EXT})(?![A-Za-z0-9_/-])`, 'gi'))) if (!(m[1] as string).split('/').some((x) => x === '..' || x === '.')) out.add(m[1] as string);
  return [...out].sort().slice(0, 20);
}

/** Read the list items of a rules document as rules. A heading, a table and prose are not rules; a short item (under 3 words) is not either. */
export function parseRulesDoc(text: string, path: string): RulesResult {
  if (Buffer.byteLength(text) > MAX_DOC_BYTES) return { nodes: [], files: new Map(), problems: [{ code: 'TOO_LARGE', message: `rules document over ${MAX_DOC_BYTES / 1024} KiB: not read` }] };
  const clean = cleanSource(path), here = clean ?? path, problems: RulesProblem[] = [], nodes: Node[] = [], files = new Map<string, string[]>(), seen = new Map<string, string>();
  const items: string[] = [];
  let fence = false, cur: { indent: number; body: string } | null = null, fm = false;
  const flush = (): void => { if (cur) items.push(cur.body); cur = null; };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() === '---') fm = true;
  for (const [i, raw] of lines.entries()) {
    const l = raw.trim();
    if (fm) { if (i > 0 && l === '---') fm = false; continue; }
    if (l.startsWith('```') || l.startsWith('~~~')) { flush(); fence = !fence; continue; }
    if (fence) continue;
    const b = BULLET.exec(raw);
    if (b) {
      const open = cur as { indent: number; body: string } | null;
      if (open && (b[1] as string).length > open.indent) continue; // a nested item is context of the rule above, not a rule of its own
      flush(); cur = { indent: (b[1] as string).length, body: b[2] as string }; continue;
    }
    const open = cur as { indent: number; body: string } | null;
    if (open && l !== '' && !/^#{1,6}\s/.test(l) && !l.startsWith('|') && /^\s/.test(raw)) { if (open.body.length <= TEXT_MAX) open.body += ` ${l}`; continue; }
    flush();
  }
  flush();
  let n = 0;
  for (const body of items) {
    const txt = tidy(body.replace(CTRL, ' ')).slice(0, TEXT_MAX);
    if (txt.split(' ').length < MIN_WORDS) continue;
    const id = newId('requirement', `rule/${here}/${normText(txt)}`);
    const first = seen.get(id);
    if (first !== undefined) { problems.push({ code: 'DUP_RULE', ref: first, message: `a rule with the same text as ${first} is skipped` }); continue; }
    seen.set(id, `RULE-${n + 1}`);
    n++;
    const node: Node = { id, text: txt, kind: 'free', ref: `RULE-${n}`, status: 'proposed', scope: 'cross-cutting' };
    if (clean !== undefined) node.source = `${clean}#rules`;
    nodes.push(node);
    const f = filesNamed(txt);
    if (f.length) files.set(id, f);
  }
  if (!nodes.length) problems.push({ code: 'NO_RULES', message: 'no list items read as rules' });
  return { nodes, problems, files };
}

/** Whether a task file (as listed on a ticket) is one the rule names: equal, the named path ending with the task file's path (that path holding a `/`), or inside a named directory (`dir/`). */
export function fileMatches(named: string, taskFile: string): boolean {
  const a = named.replace(/^\.\//, ''), b = taskFile.replace(/^\.\//, '');
  if (a.endsWith('/')) return b.startsWith(a);
  return a === b || (b.includes('/') && a.endsWith(`/${b}`)); // a longer path the rule names ends with the task's path; a bare file name is exact only
}

/** The tickets whose listed files a rule names: keys, sorted. `filesByKey`: ticket key to the files it lists. */
export function ticketsTouching(named: readonly string[], filesByKey: ReadonlyMap<string, readonly string[]>): string[] {
  const out: string[] = [];
  for (const [key, fs] of filesByKey) if (named.some((a) => fs.some((f) => fileMatches(a, f)))) out.push(key);
  return out.sort();
}
