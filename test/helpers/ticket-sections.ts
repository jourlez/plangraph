// `plangraph ticket KEY` prints one answer in sections (`== ticket`, `== ready`, `== links`, `== chain`, `== context`). These helpers cut one section
// out of the text, so a test can keep asserting the facts of the old single-purpose commands (ready, neighbors, chain, context).
export type Section = 'ticket' | 'ready' | 'links' | 'chain' | 'context';

/** The lines of one section of a `ticket KEY` text answer (the heading line itself is not included); [] when the section is absent. */
export function sectionLines(text: string, name: Section): string[] {
  const lines = text.split('\n'), out: string[] = [];
  let inside = false;
  for (const l of lines) {
    const h = /^== (\S+)$/.exec(l);
    if (h) { inside = h[1] === name; continue; }
    if (inside) out.push(l);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

/** The text of one section, lines joined with a newline (no trailing newline). */
export const section = (text: string, name: Section): string => sectionLines(text, name).join('\n');

/** The `data` of one section of a `ticket KEY --json` envelope (the merged data is keyed by section name). */
export function sectionData<T = unknown>(envelope: { data?: Record<string, unknown> }, name: Section): T {
  return (envelope.data ?? {})[name] as T;
}
