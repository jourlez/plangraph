// Watch-outs of a document, split from its stored text when they are asked for (no second copy): the list items, paragraphs and table rows under a heading
// that warns, with its subsections, and single lines marked as a warning elsewhere. Pure and linear in the text. The text stays data of the document.
import { oneLine } from '../sanitize.ts';

export interface Bullet { /** the headings that hold it, outermost first, joined with " / " (from the warning one down) */ heading: string; text: string; /** set when only a heading that forbids (never, do not) holds it */ weak?: true }

const WARNS = /\b(gotchas?|landmines?|watch[- ]?outs?|pitfalls?|warnings?|caveats?|hazards?|traps?|footguns?|known[- ](?:issues?|problems?|bugs?|limitations?)|do not|don'?ts?|never|danger|must[- ]knows?|hard rules?|beware)\b/i;
const NAMED = /\b(gotchas?|landmines?|watch[- ]?outs?|pitfalls?|warnings?|caveats?|hazards?|traps?|footguns?|known[- ](?:issues?|problems?|bugs?|limitations?)|danger|beware)\b/i;
const MARKED = /^(?:[-*+] +)?(?:⚠️? *|\*\*(?:gotcha|warning|caveat|landmine|pitfall)\b)/iu;
const ITEM = /^(?:[-*+]|\d{1,3}[.)]) +/;
const MAX_TEXT = 220, MAX_BUFFER = 600;

export function warningBullets(text: string): Bullet[] {
  const out: Bullet[] = [], heads: Array<{ level: number; title: string; warns: boolean }> = [];
  let fence = '', open: { heading: string; text: string; item: number } | null = null, table = 0;
  const warning = (): string | null => { const i = heads.findIndex((h) => h.warns); return i < 0 ? null : heads.slice(i).map((h) => h.title).join(' / '); };
  const add = (heading: string, raw: string): void => {
    const t = oneLine(raw.replace(/\*\*/g, ''), MAX_TEXT).slice(0, MAX_TEXT);
    if (t.length >= 8 && !t.endsWith(':')) out.push({ heading: oneLine(heading, 120), text: t, ...(NAMED.test(heading) || MARKED.test(raw) || !WARNS.test(heading) ? {} : { weak: true as const }) });
  };
  const close = (): void => { if (open) add(open.heading, open.text); open = null; };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, ''), body = line.trimStart(), indent = line.length - body.length;
    const mark = body.startsWith('```') ? '```' : body.startsWith('~~~') ? '~~~' : '';
    if (fence) { if (mark === fence) fence = ''; continue; }
    if (mark) { close(); fence = mark; continue; }
    const h = /^(#{1,6})[ \t]+(.*)$/.exec(line);
    if (h) {
      close(); table = 0;
      const level = (h[1] as string).length, title = (h[2] as string).slice(0, 200).replace(/[*`]/g, '').trim();
      while (heads.length && (heads[heads.length - 1] as { level: number }).level >= level) heads.pop();
      heads.push({ level, title, warns: WARNS.test(title) });
      continue;
    }
    if (body === '') { close(); table = 0; continue; }
    const under = warning(), section = under ?? heads.map((x) => x.title).slice(-1)[0] ?? '';
    if (body.startsWith('|')) {
      close(); table++;
      if (under !== null && table > 2) add(under, body.split('|').map((c) => c.trim()).filter(Boolean).join(' | '));
      continue;
    }
    table = 0;
    const item = ITEM.exec(body), marked = MARKED.test(body);
    // a list item starts a bullet; a deeper item and a continuation line stay with it
    if (open && !(item && indent <= open.item) && !(marked && indent <= open.item)) { if (open.text.length < MAX_BUFFER) open.text += ` ${item ? body.slice(item[0].length) : body.slice(0, MAX_BUFFER)}`; continue; }
    close();
    if (under !== null || marked) open = { heading: section, text: body.slice(item?.[0].length ?? 0, MAX_BUFFER), item: item ? indent : -1 };
  }
  close();
  return out;
}

const INSTRUCTIONS = /(^|\/)(claude|agents|gemini|copilot-instructions)\.md$/i;
/** The documents whose warnings are shown: instruction files, READMEs, runbooks and the extra files of `sources.docs.files`. A plan or a spec records one change, and what a
 * `skills` folder holds (an AGENTS.md of a vendored skill too) is often someone else's. */
export function isWatchDoc(doc: { readonly doc_kind?: unknown; readonly path?: unknown; readonly repo?: unknown }): boolean {
  if (doc.repo !== 'local/files' && /(^|\/)skills\//i.test(String(doc.path))) return false;
  if (doc.repo === 'local/files' || doc.doc_kind === 'readme' || doc.doc_kind === 'runbook') return true;
  return doc.doc_kind === 'agent_instructions' && INSTRUCTIONS.test(String(doc.path));
}
