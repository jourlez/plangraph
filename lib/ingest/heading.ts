// ATX headings (`## Title ##`) read with plain loops: linear on any line. The regexes this replaces (`^#{2,6}\s+(.*?)\s*#*\s*$` and kin)
// backtracked quadratically on a long run of spaces before a character that is not one (2.3.4: seconds on a 4 KiB line, minutes on 64 KiB).

const ws = (c: string | undefined): boolean => c !== undefined && /\s/.test(c);
/** A line terminator that `.` in a regex never matched (CR, U+2028, U+2029): text holding one was never a heading. */
const breaks = (s: string): boolean => { for (let k = 0; k < s.length; k++) { const x = s.charCodeAt(k); if (x === 13 || x === 0x2028 || x === 0x2029) return true; } return false; };

/** `line` as an ATX heading of level `min` to `max`: its level and text, or null. The same result as the regex
 *  `^\s{0,indent}#{min,max}\s+(.*?)<close>$`, where `<close>` is `\s*#*\s*` (closing `#` run with spaces on both sides dropped) or, with
 *  `closeWs: false`, `\s*#*` (a space after the closing run is kept as text). `indent` is how many leading whitespace characters are allowed
 *  (default 0). A heading with no text gives `text: ''`. `keepBreaks`: a CR, U+2028 or U+2029 inside the text is kept (the ADR title strip,
 *  `replace(/\s*#*\s*$/, '')`, never refused them) instead of giving null. */
export function atxHeading(line: string, min: number, max: number, opts: { indent?: number; closeWs?: boolean; keepBreaks?: boolean } = {}): { level: number; text: string } | null {
  let i = 0; while (i < (opts.indent ?? 0) && ws(line[i])) i++;
  let h = 0; while (line[i + h] === '#') h++;
  if (h < min || h > max || !ws(line[i + h])) return null;
  let b = i + h; while (ws(line[b])) b++;
  const c = line.slice(b);
  let e = c.length;
  if (opts.closeWs !== false) while (e > 0 && ws(c[e - 1])) e--;
  while (e > 0 && c[e - 1] === '#') e--;
  while (e > 0 && ws(c[e - 1])) e--;
  const text = c.slice(0, e);
  return !opts.keepBreaks && breaks(text) ? null : { level: h, text };
}
