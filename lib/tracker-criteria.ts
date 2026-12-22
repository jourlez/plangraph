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

const BULLET = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s*|[\u2610\u2611\u2612\u2705]\s*)?(\S.*)$|^\s*[\u2610\u2611\u2612\u2705]\s*(\S.*)$/;
const HAS_ID = /^(?:[A-Z][A-Z0-9]{1,5}-)?(?:CA|AC)-?\d{1,9}[a-z]?\b/;

/** The criteria of a section, one per bullet, checkbox or numbered line (indented lines continue the one above); text outside them is not a criterion. */
export function criteriaItems(section: string): string[] {
  const out: string[] = [];
  for (const l of section.split('\n')) {
    const m = BULLET.exec(l);
    if (m) out.push((m[1] ?? m[2] ?? '').trim());
    else if (out.length && /^\s+\S/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
  }
  return out;
}

/** The stable id of criterion `i` (from 1) of an issue: `PRJ-AC1201` is the first of PRJ-12. The reader requires an id; an item that already has one keeps it. */
export const criterionRef = (key: string, i: number): string => {
  const [project = 'T', n = '0'] = key.split('-');
  return `${project.replace(/[^A-Z0-9]/g, '').slice(0, 6).padEnd(2, 'X')}-AC${Number(n) * 100 + i}`;
};

/** The document `ingest requirements` reads for one issue; '' when the section holds no criterion line. */
export function criteriaDoc(key: string, title: string, section: string): string {
  const items = criteriaItems(section).map((t, i) => (HAS_ID.test(t) ? `- ${t}` : `- ${criterionRef(key, i + 1)}: ${t}`));
  return items.length ? `# ${key} ${title.replace(/\s+/g, ' ').trim()}\n\n## Acceptance criteria\n\n${items.join('\n')}\n` : '';
}
