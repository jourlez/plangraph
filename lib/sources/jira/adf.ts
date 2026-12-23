// lib/sources/jira/adf.ts: a deterministic converter from Atlassian Document Format (the rich text of Jira Cloud) to markdown.
// The same document always gives the same text, so a reload never shows a change that is not in the source. The converter name and version
// (ADF_CONV) go in `src.conv` of every row that holds converted text. Media nodes become the token `![media:<id>]` (docs/HISTORY.md, change 6);
// the caller maps a media node to an attachment id through `resolveMedia`. Text is kept as written (no escaping of markdown characters):
// the goal is readable, searchable text, not a round trip.
import { escapePipes } from '../../sanitize.ts';

/** The converter's name and version, recorded in `src.conv`. A change to any output of this module bumps the number. */
export const ADF_CONV = 'adf-md/1';

type Node = Record<string, unknown>;
export interface AdfResult {
  /** The markdown: blocks separated by one blank line and a single trailing newline, or '' for an empty document. */
  markdown: string;
  /** The ids used in `![media:<id>]` tokens, in order of first use, without repeats. */
  media: string[];
  /** The node types the converter does not know; their children are still rendered. */
  unknown: string[];
}
export interface AdfOptions {
  /** Turns the attributes of a media node (`id`, `alt`, `collection`, ...) into the id used in the token; the default is the node's own `id`. */
  resolveMedia?: (attrs: Record<string, unknown>) => string;
}

const isNode = (v: unknown): v is Node => v !== null && typeof v === 'object' && !Array.isArray(v);
const kids = (n: Node): Node[] => (Array.isArray(n.content) ? n.content.filter(isNode) : []);
const attrsOf = (n: Node): Record<string, unknown> => (isNode(n.attrs) ? n.attrs : {});
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

interface Ctx { media: string[]; unknown: Set<string>; resolve: (a: Record<string, unknown>) => string }

function mediaToken(n: Node, c: Ctx): string {
  const a = attrsOf(n);
  const id = c.resolve(a) || text(a.id) || 'unknown';
  if (!c.media.includes(id)) c.media.push(id);
  return `![media:${id}]`;
}

function wrap(t: string, mark: string): string {
  if (!t.trim()) return t;
  const lead = t.slice(0, t.length - t.trimStart().length), trail = t.slice(t.trimEnd().length);
  return `${lead}${mark}${t.trim()}${mark}${trail}`;
}
function textNode(n: Node): string {
  let t = text(n.text);
  const marks = (Array.isArray(n.marks) ? n.marks.filter(isNode) : []).map((m) => ({ type: text(m.type), attrs: attrsOf(m) }));
  const has = (type: string) => marks.find((m) => m.type === type);
  if (has('code')) t = wrap(t, '`');
  if (has('strong')) t = wrap(t, '**');
  if (has('em')) t = wrap(t, '*');
  if (has('strike')) t = wrap(t, '~~');
  const link = has('link');
  if (link && text(link.attrs.href) && t.trim()) t = `[${t}](${text(link.attrs.href)})`;
  return t;
}

function inline(nodes: Node[], c: Ctx): string {
  let out = '';
  for (const n of nodes) {
    const a = attrsOf(n);
    switch (n.type) {
      case 'text': out += textNode(n); break;
      case 'hardBreak': out += '  \n'; break;
      case 'mention': out += text(a.text) || '@user'; break;
      case 'emoji': out += text(a.text) || text(a.shortName); break;
      case 'inlineCard': out += text(a.url) ? `<${text(a.url)}>` : ''; break;
      case 'status': out += text(a.text) ? `[${text(a.text)}]` : ''; break;
      case 'placeholder': out += text(a.text); break;
      case 'date': { const ms = Number(a.timestamp); out += Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : ''; break; }
      case 'media': case 'mediaInline': out += mediaToken(n, c); break;
      default: c.unknown.add(text(n.type) || 'node'); out += inline(kids(n), c);
    }
  }
  return out;
}

const INLINE_TYPES = new Set(['text', 'hardBreak', 'mention', 'emoji', 'inlineCard', 'status', 'placeholder', 'date', 'mediaInline']);
const indentBy = (s: string, pad: string): string => s.split('\n').map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n');

/** The rendered blocks of a list of block nodes (empty blocks are dropped). */
function blocks(nodes: Node[], c: Ctx): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const b = block(n, c);
    if (b !== '') out.push(b);
  }
  return out;
}
function listItems(n: Node, c: Ctx, marker: (i: number, item: Node) => string): string {
  return kids(n).map((item, i) => {
    const m = marker(i, item);
    const body = blocks(kids(item), c).join('\n');
    return `${m}${indentBy(body, ' '.repeat(m.length))}`;
  }).join('\n');
}
function table(n: Node, c: Ctx): string {
  const rows = kids(n).map((r) => kids(r).map((cell) => escapePipes(blocks(kids(cell), c).join(' ').replace(/\n/g, '<br>'))));
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) => `| ${[...r, ...Array(width - r.length).fill('')].join(' | ')} |`;
  const [head, ...rest] = rows as [string[], ...string[][]];
  return [pad(head), `| ${Array(width).fill('---').join(' | ')} |`, ...rest.map(pad)].join('\n');
}

function block(n: Node, c: Ctx): string {
  const a = attrsOf(n);
  switch (n.type) {
    case 'paragraph': return inline(kids(n), c);
    case 'heading': return `${'#'.repeat(Math.min(6, Math.max(1, Number(a.level) || 1)))} ${inline(kids(n), c)}`;
    case 'bulletList': return listItems(n, c, () => '- ');
    case 'orderedList': { const start = Number.isInteger(a.order) ? Number(a.order) : 1; return listItems(n, c, (i) => `${start + i}. `); }
    case 'taskList': return listItems(n, c, (_i, item) => (attrsOf(item).state === 'DONE' ? '- [x] ' : '- [ ] '));
    case 'decisionList': return listItems(n, c, () => '- ');
    case 'codeBlock': {
      const body = kids(n).map((k) => text(k.text)).join('');
      const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) ?? []).map((m) => m.length + 1)));
      return `${fence}${text(a.language)}\n${body}\n${fence}`;
    }
    case 'blockquote': case 'panel': return blocks(kids(n), c).join('\n\n').split('\n').map((l) => (l ? `> ${l}` : '>')).join('\n');
    case 'rule': return '---';
    case 'table': return table(n, c);
    case 'mediaSingle': case 'mediaGroup': return kids(n).filter((k) => k.type === 'media').map((k) => mediaToken(k, c)).join('\n');
    case 'media': return mediaToken(n, c);
    case 'expand': case 'nestedExpand': return [text(a.title) ? `**${text(a.title)}**` : '', ...blocks(kids(n), c)].filter(Boolean).join('\n\n');
    case 'blockCard': case 'embedCard': return text(a.url) ? `<${text(a.url)}>` : '';
    case 'listItem': case 'taskItem': case 'decisionItem': return blocks(kids(n), c).join('\n') || inline(kids(n), c);
    default:
      if (INLINE_TYPES.has(text(n.type))) return inline([n], c);
      c.unknown.add(text(n.type) || 'node');
      return kids(n).some((k) => INLINE_TYPES.has(text(k.type))) ? inline(kids(n), c) : blocks(kids(n), c).join('\n\n');
  }
}

/** Converts an ADF document to markdown. A string is returned as it is (Data Center and v2 answers are already text); anything else gives ''. */
export function adfToMarkdown(doc: unknown, opts: AdfOptions = {}): AdfResult {
  if (typeof doc === 'string') return { markdown: doc.endsWith('\n') || doc === '' ? doc : `${doc}\n`, media: [], unknown: [] };
  if (!isNode(doc) || typeof doc.type !== 'string') return { markdown: '', media: [], unknown: [] };
  const c: Ctx = { media: [], unknown: new Set(), resolve: opts.resolveMedia ?? (() => '') };
  const md = blocks(doc.type === 'doc' ? kids(doc) : [doc], c).join('\n\n');
  return { markdown: md ? `${md}\n` : '', media: c.media, unknown: [...c.unknown].sort() };
}
