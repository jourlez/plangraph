// A strict, bounded YAML subset reader for catalog descriptors (docs/sources/CATALOG.md). Pure: text in, plain values out, nothing is evaluated and nothing is fetched.
//
// Read: block mappings and sequences (a sequence may sit at the same indent as its key), plain, single-quoted and double-quoted scalars on one line, comments, block scalars
// (`|` and `>` with `-` or `+`), the empty flow collections `[]` and `{}`, a flow sequence of scalars `[a, b]`, and several documents separated by `---` (`...` ends one).
// Plain scalars are strings, except `true`/`false` (booleans) and `null`, `~` or nothing (null); numbers stay strings, which is what a descriptor wants.
// Refused with a message that names the line: anchors (`&a`), aliases (`*a`), tags (`!x`), directives, merge keys (`<<`), complex keys (`?`), flow mappings with content, nested or multi-line
// flow collections, multi-line plain or quoted scalars (quote them or use `|`), a tab in indentation, duplicate keys, an odd indentation, a key named `__proto__`, and anything over a cap.
// A document that does not read is an error of that document only; the other documents of the file are still returned.

export type Yaml = string | boolean | null | Yaml[] | { [key: string]: Yaml };
export type YamlDoc = { ok: true; value: Yaml } | { ok: false; error: string };

export const YAML_LIMITS = Object.freeze({ bytes: 1024 * 1024, documents: 200, lines: 20_000, depth: 32, scalar: 16_384, keys: 1000, items: 5000, nodes: 100_000 });

class YamlError extends Error {
  readonly line: number;
  constructor(message: string, line: number) { super(message); this.line = line; }
}
const bad = (line: number, what: string): never => { throw new YamlError(what, line); };

interface Line { n: number; indent: number; text: string; raw: string; blank: boolean; tabIndent: boolean }

/** `text` up to a comment: a `#` that starts the text or follows a space, outside a quoted scalar (a quote opens only at the start of a token). */
function stripComment(s: string): string {
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string, prev = i === 0 ? ' ' : (s[i - 1] as string);
    if (q) { if (q === '"' && c === '\\') i++; else if (c === q) { if (q === "'" && s[i + 1] === "'") i++; else q = ''; } continue; }
    if ((c === '"' || c === "'") && (/[\s[,]/.test(prev) || i === 0)) { q = c; continue; }
    if (c === '#' && /\s/.test(prev)) return s.slice(0, i);
  }
  return s;
}

function toLines(raw: string[], first: number): Line[] {
  return raw.map((r, i) => {
    const m = /^[ \t]*/.exec(r) as RegExpExecArray, lead = m[0], body = r.slice(lead.length), text = stripComment(body).trimEnd();
    return { n: first + i, indent: lead.length, text, raw: r, blank: text === '', tabIndent: lead.includes('\t') };
  });
}

class Reader {
  private i = 0;
  private nodes = 0;
  private readonly lines: Line[];
  constructor(lines: Line[]) { this.lines = lines; }

  /** The next line with content (blank and comment-only lines skipped), or null. */
  private cur(): Line | null {
    while (this.i < this.lines.length && (this.lines[this.i] as Line).blank) this.i++;
    const l = this.lines[this.i] ?? null;
    if (l?.tabIndent) bad(l.n, 'a tab in the indentation (use spaces)');
    return l;
  }
  private count(l: number): void { if (++this.nodes > YAML_LIMITS.nodes) bad(l, `more than ${YAML_LIMITS.nodes} values in one document`); }

  document(): Yaml {
    const first = this.cur();
    if (!first) return null;
    const v = this.node(first.indent, 0);
    const extra = this.cur();
    if (extra) bad(extra.n, 'unexpected content (inconsistent indentation)');
    return v;
  }

  private node(indent: number, depth: number): Yaml {
    if (depth > YAML_LIMITS.depth) bad((this.cur() as Line).n, `nesting deeper than ${YAML_LIMITS.depth}`);
    const l = this.cur() as Line;
    if (l.indent !== indent) bad(l.n, 'inconsistent indentation');
    if (/^-(\s|$)/.test(l.text)) return this.sequence(indent, depth);
    if (this.isKey(l.text)) return this.mapping(indent, depth);
    this.i++;
    return this.inline(l.text, l, indent - 1);
  }

  private isKey(t: string): boolean { return this.splitKey(t, 0) !== null; }

  /** `key: rest` -> [key, rest], or null when the text is not a mapping entry. */
  private splitKey(t: string, line: number): [string, string] | null {
    if (t[0] === '"' || t[0] === "'") {
      const e = quotedEnd(t, line);
      if (e < 0) return null;
      const after = t.slice(e + 1);
      if (!/^\s*:(\s|$)/.test(after)) return null;
      return [decodeQuoted(t.slice(0, e + 1), line), after.replace(/^\s*:\s*/, '')];
    }
    const m = /:(\s|$)/.exec(t);
    if (!m || m.index === 0) return null;
    const key = t.slice(0, m.index).trimEnd();
    if (/^[[{]/.test(key)) return null;
    return [key, t.slice(m.index + 1).trimStart()];
  }

  private sequence(indent: number, depth: number): Yaml {
    const out: Yaml[] = [];
    for (;;) {
      const l = this.cur();
      if (!l || l.indent !== indent || !/^-(\s|$)/.test(l.text)) { if (l && l.indent > indent) bad(l.n, 'inconsistent indentation'); return out; }
      if (out.length >= YAML_LIMITS.items) bad(l.n, `more than ${YAML_LIMITS.items} items in one list`);
      this.count(l.n);
      const rest = l.text.slice(1).trimStart();
      if (rest === '') {
        this.i++;
        const nx = this.cur();
        out.push(nx && nx.indent > indent ? this.node(nx.indent, depth + 1) : null);
      } else if (/^-(\s|$)/.test(rest)) bad(l.n, 'a list inside a list on one line is not read');
      else if (this.isKey(rest)) {
        // `- key: value`: the entry is a mapping whose keys line up with the first key
        const col = indent + (l.text.length - rest.length);
        this.lines[this.i] = { ...l, indent: col, text: rest };
        out.push(this.mapping(col, depth + 1));
      } else { this.i++; out.push(this.inline(rest, l, indent)); }
    }
  }

  private mapping(indent: number, depth: number): Yaml {
    const out: { [k: string]: Yaml } = {}, seen = new Set<string>();
    for (;;) {
      const l = this.cur();
      if (!l) return out;
      if (l.indent < indent) return out;
      if (l.indent > indent) bad(l.n, 'inconsistent indentation');
      if (/^-(\s|$)/.test(l.text)) return out;
      const kv = this.splitKey(l.text, l.n);
      if (!kv) return bad(l.n, 'expected "key: value" here');
      const [key, rest] = kv;
      if (key === '__proto__') bad(l.n, 'the key __proto__ is refused');
      if (/^[&*!]/.test(key)) bad(l.n, 'anchors, aliases and tags are not read');
      if (key === '<<') bad(l.n, 'the merge key "<<" is not read');
      if (/^\?(\s|$)/.test(key)) bad(l.n, 'complex keys ("? ") are not read');
      if (seen.has(key)) bad(l.n, `the key "${key.slice(0, 60)}" is written twice`);
      if (seen.size >= YAML_LIMITS.keys) bad(l.n, `more than ${YAML_LIMITS.keys} keys in one mapping`);
      seen.add(key); this.count(l.n);
      this.i++;
      if (rest === '') {
        const nx = this.cur();
        if (nx && nx.indent > indent) out[key] = this.node(nx.indent, depth + 1);
        else if (nx && nx.indent === indent && /^-(\s|$)/.test(nx.text)) out[key] = this.sequence(indent, depth + 1);
        else out[key] = null;
      } else out[key] = this.inline(rest, l, indent);
    }
  }

  /** A value written after `key:` or `- `: a block scalar, a quoted or plain scalar, or a flow collection. `parent` is the indent of the line that owns it. */
  private inline(rest: string, l: Line, parent: number): Yaml {
    const head = /^([|>])([+-]?)([0-9]?)$/.exec(rest);
    if (head) {
      if (head[3]) bad(l.n, 'an indentation indicator on a block scalar is not read');
      return this.block(head[1] as '|' | '>', head[2] as '' | '+' | '-', l, parent);
    }
    const c = rest[0] as string;
    if (c === '&' || c === '*') bad(l.n, 'anchors and aliases are not read');
    if (c === '!') bad(l.n, 'tags are not read');
    if (c === '%' || c === '@' || c === '`') bad(l.n, `a value cannot start with "${c}" (quote it)`);
    if (c === '?' && (rest.length === 1 || rest[1] === ' ')) bad(l.n, 'complex keys ("? ") are not read');
    if (c === '"' || c === "'") {
      const e = quotedEnd(rest, l.n);
      if (e < 0) bad(l.n, 'a quoted scalar must close on the same line');
      if (rest.slice(e + 1).trim() !== '') bad(l.n, 'unexpected text after a quoted scalar');
      return capScalar(decodeQuoted(rest.slice(0, e + 1), l.n), l.n);
    }
    if (c === '{') { if (rest === '{}') return {}; return bad(l.n, 'a flow mapping with content ({a: b}) is not read; write it as a block mapping'); }
    if (c === '[') return this.flow(rest, l.n);
    if (/:(\s|$)/.test(rest)) bad(l.n, 'a ": " inside a plain value (quote the value)');
    const nx = this.cur();
    if (nx && parent >= 0 && nx.indent > parent) bad(nx.n, 'a plain scalar continued on the next line is not read (quote it or use "|")');
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(rest)) bad(l.n, 'a control character in a value');
    capScalar(rest, l.n);
    if (rest === '~' || /^(null|Null|NULL)$/.test(rest)) return null;
    if (/^(true|True|TRUE)$/.test(rest)) return true;
    if (/^(false|False|FALSE)$/.test(rest)) return false;
    return rest;
  }

  private flow(rest: string, line: number): Yaml {
    if (!rest.endsWith(']')) bad(line, 'a flow list must close on the same line');
    const body = rest.slice(1, -1), items: string[] = [];
    let q = '', start = 0;
    for (let i = 0; i < body.length; i++) {
      const c = body[i] as string;
      if (q) { if (q === '"' && c === '\\') i++; else if (c === q) { if (q === "'" && body[i + 1] === "'") i++; else q = ''; } continue; }
      if ((c === '"' || c === "'") && /^\s*$/.test(body.slice(start, i))) { q = c; continue; }
      if (c === '[' || c === ']' || c === '{' || c === '}') bad(line, 'a nested flow collection is not read');
      if (c === ',') { items.push(body.slice(start, i)); start = i + 1; }
    }
    if (q) bad(line, 'a quoted scalar must close on the same line');
    items.push(body.slice(start));
    if (items.length && items[items.length - 1]?.trim() === '') items.pop(); // one trailing comma
    if (items.length > YAML_LIMITS.items) bad(line, `more than ${YAML_LIMITS.items} items in one list`);
    return items.map((s) => {
      const t = s.trim();
      if (t === '') return bad(line, 'an empty item in a flow list');
      if (t[0] === '"' || t[0] === "'") { const e = quotedEnd(t, line); if (e !== t.length - 1) bad(line, 'unexpected text after a quoted scalar'); return capScalar(decodeQuoted(t, line), line); }
      if (/^[&*!|>%@`]/.test(t)) bad(line, 'anchors, aliases, tags and indicators are not read');
      if (/:(\s|$)/.test(t)) bad(line, 'a mapping inside a flow list is not read');
      capScalar(t, line);
      return t === '~' || /^(null|Null|NULL)$/.test(t) ? null : /^(true|True|TRUE)$/.test(t) ? true : /^(false|False|FALSE)$/.test(t) ? false : t;
    });
  }

  private block(style: '|' | '>', chomp: '' | '+' | '-', l: Line, parent: number): string {
    const body: string[] = [];
    let ind = -1;
    while (this.i < this.lines.length) {
      const x = this.lines[this.i] as Line;
      const lead = /^ */.exec(x.raw)?.[0].length ?? 0, blankLine = x.raw.trim() === '';
      if (blankLine) { body.push(''); this.i++; continue; }
      if (ind < 0) { if (lead <= parent) break; ind = lead; }
      if (lead < ind) { if (lead <= parent) break; bad(x.n, 'inconsistent indentation in a block scalar'); }
      body.push(x.raw.slice(ind)); this.i++;
      if (body.length > YAML_LIMITS.lines) bad(x.n, 'a block scalar is too long');
    }
    let trail = 0;
    while (body.length && body[body.length - 1] === '') { body.pop(); trail++; }
    let text: string;
    if (style === '|') text = body.join('\n');
    else {
      text = '';
      body.forEach((ln, k) => { if (k === 0) { text = ln; return; } const prev = body[k - 1] as string; text += ln === '' ? '\n' : prev === '' ? ln : ln.startsWith(' ') || prev.startsWith(' ') ? `\n${ln}` : ` ${ln}`; });
    }
    if (body.length) text += chomp === '-' ? '' : chomp === '+' ? '\n'.repeat(trail + 1) : '\n';
    else if (chomp === '+') text = '\n'.repeat(trail);
    if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) bad(l.n, 'a control character in a block scalar');
    return capScalar(text, l.n);
  }
}

function capScalar(s: string, line: number): string {
  if (s.length > YAML_LIMITS.scalar) bad(line, `a value longer than ${YAML_LIMITS.scalar} characters`);
  return s;
}

/** The index of the quote that closes the scalar opened at index 0, or -1. */
function quotedEnd(t: string, line: number): number {
  const q = t[0] as string;
  for (let i = 1; i < t.length; i++) {
    const c = t[i] as string;
    if (q === '"' && c === '\\') { i++; continue; }
    if (c === q) { if (q === "'" && t[i + 1] === "'") { i++; continue; } return i; }
    if (i > YAML_LIMITS.scalar * 2) bad(line, 'a quoted value is too long');
  }
  return -1;
}
function decodeQuoted(t: string, line: number): string {
  const q = t[0], inner = t.slice(1, -1);
  if (q === "'") return inner.replace(/''/g, "'");
  let out = '';
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i] as string;
    if (c !== '\\') { out += c; continue; }
    const e = inner[++i];
    switch (e) {
      case 'n': out += '\n'; break; case 't': out += '\t'; break; case 'r': out += '\r'; break; case '0': out += '\0'; break;
      case 'b': out += '\b'; break; case 'f': out += '\f'; break; case '"': out += '"'; break; case '\\': out += '\\'; break; case '/': out += '/'; break; case ' ': out += ' '; break;
      case 'x': case 'u': {
        const n = e === 'x' ? 2 : 4, h = inner.slice(i + 1, i + 1 + n);
        if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(h)) return bad(line, `a bad \\${e} escape`);
        out += String.fromCharCode(Number.parseInt(h, 16)); i += n; break;
      }
      default: return bad(line, `an escape "\\${String(e).slice(0, 4)}" is not read`);
    }
  }
  return out;
}

/** The documents of a YAML text, each read or refused on its own. An empty document (only comments) is left out. A text over 1 MiB or with more than 200 documents is refused whole (the one entry is an error). */
export function parseYaml(text: string): YamlDoc[] {
  if (text.length > YAML_LIMITS.bytes || Buffer.byteLength(text) > YAML_LIMITS.bytes) return [{ ok: false, error: `the file is over ${YAML_LIMITS.bytes / 1024 / 1024} MiB` }];
  const raw = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/), docs: Array<{ lines: string[]; first: number }> = [];
  let cur = { lines: [] as string[], first: 1 }, directive = false;
  const out: YamlDoc[] = [];
  const flush = (): void => { docs.push(cur); };
  for (let i = 0; i < raw.length; i++) {
    const l = raw[i] as string;
    if (/^---(\s|$)/.test(l)) {
      const tail = stripComment(l.slice(3)).trim();
      if (cur.lines.some((x) => stripComment(x).trim() !== '') || docs.length > 0 || i > 0) flush();
      cur = { lines: [], first: i + 2 };
      if (tail !== '') { out.push({ ok: false, error: `line ${i + 1}: content after "---" is not read (start it on the next line)` }); cur = { lines: [], first: -1 }; }
      continue;
    }
    if (/^\.\.\.(\s|$)/.test(l)) { flush(); cur = { lines: [], first: i + 2 }; continue; }
    if (/^%/.test(l) && cur.lines.every((x) => stripComment(x).trim() === '')) { directive = true; continue; }
    cur.lines.push(l);
  }
  flush();
  const result: YamlDoc[] = [];
  if (directive) result.push({ ok: false, error: 'a YAML directive (%YAML, %TAG) is not read' });
  result.push(...out);
  let count = 0;
  for (const d of docs) {
    if (d.first < 0) continue;
    if (d.lines.every((x) => stripComment(x).trim() === '')) continue;
    if (++count > YAML_LIMITS.documents) { result.push({ ok: false, error: `more than ${YAML_LIMITS.documents} documents in one file` }); break; }
    if (d.lines.length > YAML_LIMITS.lines) { result.push({ ok: false, error: `a document of more than ${YAML_LIMITS.lines} lines` }); continue; }
    try { result.push({ ok: true, value: new Reader(toLines(d.lines, d.first)).document() }); } catch (e) {
      if (e instanceof YamlError) result.push({ ok: false, error: `line ${e.line}: ${e.message}` }); else throw e;
    }
  }
  return result;
}
