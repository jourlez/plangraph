// The acceptance criteria a tracker description holds: the text under its "Acceptance criteria" heading (markdown heading, bold line or "Acceptance criteria:" line), up to the
// next heading. Pure. A description without one gives '' (criteria are never inferred from prose).
const HEAD = /^\s*(?:#{1,6}\s*)?(?:\*\*)?\s*(?:acceptance criteria|criterios de aceptaci[oó]n)\s*(?:\*\*)?\s*:?\s*(?:\*\*)?\s*$/i;
const NEXT = /^\s*(?:#{1,6}\s+\S|\*\*[^*]+\*\*\s*:?\s*$)/;

export function acceptanceSection(description: string): string {
  const lines = description.split('\n'), start = lines.findIndex((l) => HEAD.test(l));
  if (start < 0) return '';
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) { if (NEXT.test(l)) break; out.push(l); }
  return out.join('\n').trim();
}

/** The document `ingest requirements` reads for one issue. */
export const criteriaDoc = (key: string, title: string, section: string): string => `# ${key} ${title.replace(/\s+/g, ' ').trim()}\n\n## Acceptance criteria\n\n${section}\n`;
