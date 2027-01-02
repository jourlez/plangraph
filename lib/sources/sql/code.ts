// What application code uses of the database: SQL written in a string literal, a string literal that names an object, and an Entity Framework mapping. Comments are not code.
// A small lexer per language family, then rules over its literals. Pure and heuristic: the code is untrusted data, nothing is evaluated, and what is reported is a link from a file, never a value.
// Only names of objects the database projects define are ever linked, so a literal's text goes nowhere else.
import { parseSql } from './refs.ts';
import type { Access } from './refs.ts';
import { isSystemName, keyOf, resolveName } from './project.ts';
import type { Names } from './project.ts';

type Family = 'cs' | 'vb' | 'js' | 'py' | 'go' | 'c';
const FAMILY: Readonly<Record<string, Family>> = { cs: 'cs', razor: 'cs', cshtml: 'cs', fs: 'cs', vb: 'vb', ts: 'js', tsx: 'js', js: 'js', jsx: 'js', mjs: 'js', cjs: 'js', py: 'py', rb: 'py', go: 'go', java: 'c', kt: 'c', scala: 'c', swift: 'c', php: 'c', rs: 'c', dart: 'c' };
export const CODE_EXTS: ReadonlySet<string> = new Set(Object.keys(FAMILY));

interface Literal { at: number; text: string }
interface Lexed { literals: Literal[]; /** the text with every comment blanked, same length */ code: string }

const CHAR = /'(?:[^'\\\n]|\\(?:u[0-9a-fA-F]{4}|x[0-9a-fA-F]{1,4}|.))'/y;
/** What may stand before a `/` that starts a JavaScript regular expression (`<` and `>` are left out: markup). */
const BEFORE_REGEX: ReadonlySet<string> = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '~', '^']);

/** The index of the quote that closes a run on one line that starts after `i`, honouring backslashes; -1 when the line ends first. */
function endOfLine(t: string, i: number, q: string): number {
  for (let j = i + 1; j < t.length; j++) {
    const c = t[j];
    if (c === '\\') j++; else if (c === q) return j; else if (c === '\n') return -1;
  }
  return -1;
}
/** The index of the closing `"` of a run where `""` is one quote. */
function endDoubled(t: string, i: number): number {
  for (let j = i; ;) {
    const at = t.indexOf('"', j);
    if (at < 0) return t.length;
    if (t[at + 1] !== '"') return at;
    j = at + 2;
  }
}

function lex(text: string, ext: string): Lexed {
  const family = FAMILY[ext] ?? 'c', literals: Literal[] = [], blanks: Array<[number, number]> = [];
  const n = text.length;
  let last = ''; // the last character that is code, for the regular expression rule
  const comment = (from: number, mark: string): number => { const e = text.indexOf(mark, from + 2); const end = e < 0 ? n : mark === '\n' ? e : e + mark.length; blanks.push([from, end]); return end; };
  const lit = (at: number, from: number, to: number, after: number, value?: string): number => { literals.push({ at, text: value ?? text.slice(from, to) }); last = '"'; return after; };
  for (let i = 0; i < n;) {
    const c = text[i] as string, d = text[i + 1];
    if (family !== 'py' && family !== 'vb' && c === '/' && d === '/') { i = comment(i, '\n'); continue; }
    if (family !== 'py' && family !== 'vb' && c === '/' && d === '*') { i = comment(i, '*/'); continue; }
    if ((family === 'py' && c === '#') || (family === 'vb' && c === "'")) { i = comment(i, '\n'); continue; }
    if (ext === 'razor' || ext === 'cshtml') { if (c === '@' && d === '*') { i = comment(i, '*@'); continue; } }
    if (family === 'cs') {
      let j = i, dollar = false, verbatim = false;
      while (text[j] === '$' || text[j] === '@') { if (text[j] === '$') dollar = true; else verbatim = true; j++; }
      if (text[j] === '"') {
        let quotes = 1; while (text[j + quotes] === '"') quotes++;
        const holes = (s: string): string => (dollar ? s.replace(/\{[^{}\n]{0,200}\}/g, ' _ ') : s);
        if (quotes >= 3) { const close = '"'.repeat(quotes), e = text.indexOf(close, j + quotes), end = e < 0 ? n : e; i = lit(i, 0, 0, end + quotes, holes(text.slice(j + quotes, end))); continue; }
        if (verbatim) { const e = endDoubled(text, j + 1); i = lit(i, 0, 0, e + 1, holes(text.slice(j + 1, e).replaceAll('""', '"'))); continue; }
        const e = endOfLine(text, j, '"');
        if (e >= 0) { i = lit(i, 0, 0, e + 1, holes(text.slice(j + 1, e))); continue; }
        i = j + 1; continue;
      }
      if (j > i) { i = j; continue; }
      if (c === "'") { CHAR.lastIndex = i; const m = CHAR.exec(text); i = m ? i + m[0].length : i + 1; continue; }
    } else if (family === 'py' && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const e = text.indexOf(text.slice(i, i + 3), i + 3), end = e < 0 ? n : e; i = lit(i, i + 3, end, end + 3); continue;
    } else if (c === '`' && (family === 'js' || family === 'go')) {
      let j = i + 1; while (j < n && text[j] !== '`') j += text[j] === '\\' && family === 'js' ? 2 : 1;
      i = lit(i, 0, 0, j + 1, family === 'js' ? text.slice(i + 1, j).replace(/\$\{[^{}]{0,200}\}/g, ' _ ') : text.slice(i + 1, j)); continue;
    } else if (c === '"' || c === "'") {
      const e = family === 'vb' ? endDoubled(text, i + 1) : endOfLine(text, i, c);
      if (e >= 0) { i = lit(i, i + 1, e, e + 1); continue; }
    } else if (family === 'js' && c === '/' && d !== '>' && (BEFORE_REGEX.has(last) || (last === '>' && text.slice(Math.max(0, i - 4), i).trimEnd().endsWith('=>')))) {
      const e = endOfLine(text, i, '/');
      if (e >= 0) { i = e + 1; last = ')'; continue; }
    }
    if (c > ' ') last = c;
    i++;
  }
  let code = text;
  if (blanks.length) {
    const parts: string[] = [];
    let at = 0;
    for (const [from, to] of blanks) { parts.push(text.slice(at, from), text.slice(from, to).replace(/[^\n]/g, ' ')); at = to; }
    parts.push(text.slice(at));
    code = parts.join('');
  }
  return { literals, code };
}

/** A bare name is distinctive enough to stand alone in a string when it has an underscore or is long; `Application` or `Order` is a word of the language. */
const isDistinctive = (name: string): boolean => name.includes('_') || name.length >= 14;
const WHOLE_NAME = /^(?:\[?([A-Za-z_]\w{0,127})\]?\.)?\[?([A-Za-z_]\w{0,127})\]?;?$/;
const QUALIFIED = /\b([A-Za-z_]\w{0,127})\]?\.\[?([A-Za-z_]\w{0,127})\b/g;
const PREFIXED = /^(usp|udf|ufn|vw|tvf|fn|sp)_\w/i;
const MAPPING = /(?:\.(?:ToTable|ToView|ToFunction|HasTrigger)\(|\[(?:Table|DbFunction)\()\s*"([^"\n]{1,200})"(?:\s*,\s*(?:Schema\s*=\s*)?"([^"\n]{1,128})")?/g;
const LEADING_CLAUSE = /^\s*(?:FROM|JOIN|(?:LEFT|RIGHT|INNER|FULL|CROSS)\s+(?:OUTER\s+)?(?:JOIN|APPLY)|INSERT|UPDATE|DELETE|MERGE|EXEC)\b/;
const [SELECT, FROM, UPDATE, SET] = [/\bselect\b/i, /\bfrom\b/i, /\bupdate\b/i, /\bset\b/i];
const STATEMENT = /\b(?:insert\s+into|delete\s+from|truncate\s+table|merge\s+into)\b|\bexec(?:ute)?\s+\[?\w+\]?\.\[?\w/i;
/** Whether a literal reads as SQL: a statement, or a fragment that starts with a clause in capitals. */
const looksLikeSql = (s: string): boolean => (SELECT.test(s) && FROM.test(s)) || (UPDATE.test(s) && SET.test(s)) || STATEMENT.test(s) || LEADING_CLAUSE.test(s);

interface CodeUse { key: string; access: Access | 'ef_mapping' | 'name_literal' }
export interface CodeUses { uses: CodeUse[]; /** generic names a literal equals, which are not linked */ generic: Map<string, number>; /** names used as database objects that no project defines */ unresolved: Map<string, number> }
const MAX_LITERAL = 200_000;
/** A name no project defines is worth an open item when it can only be an object: a schema the projects have, no hole of an interpolated string, and for a bare name an underscore; a hole of any language leaves a name that is not a plain identifier. */
const isMissing = (names: Names, r: { schema?: string; name: string }): boolean => /^[A-Za-z]\w*$/.test(r.name) && !isSystemName(r)
  && (r.schema ? r.schema.toLowerCase() === names.defaultSchema || [...names.kinds.keys()].some((k) => k.startsWith(`${(r.schema as string).toLowerCase()}.`)) : r.name.includes('_'));

export function codeUses(text: string, ext: string, names: Names): CodeUses {
  const { literals, code } = lex(text, ext);
  const uses = new Map<string, CodeUse>(), generic = new Map<string, number>(), unresolved = new Map<string, number>(), mapped = new Set<string>();
  const use = (key: string, access: CodeUse['access']): void => { uses.set(`${key}\0${access}`, { key, access }); };
  const count = (m: Map<string, number>, k: string): void => { m.set(k, (m.get(k) ?? 0) + 1); };
  /** As qualified; else in the default schema, else the one schema that holds the name. */
  const resolve = (schema: string | undefined, name: string): string | null => {
    const direct = resolveName(names, schema ? { schema, name } : { name });
    if (direct !== null || schema) return direct;
    const held = names.bare.get(name.toLowerCase());
    return held?.length === 1 ? (held[0] as string) : null;
  };
  const spans: Array<[number, number]> = [];
  if (FAMILY[ext] === 'cs' || FAMILY[ext] === 'vb') for (const m of code.matchAll(MAPPING)) {
    spans.push([m.index, m.index + m[0].length]);
    const key = resolve(m[2], m[1] as string);
    if (key !== null) { use(key, 'ef_mapping'); mapped.add(key.slice(key.indexOf('.') + 1)); }
    else count(unresolved, m[2] ? `${m[2]}.${m[1]}` : (m[1] as string));
  }
  let span = 0;
  for (const { at, text: raw } of literals) {
    while (span < spans.length && (spans[span] as [number, number])[1] <= at) span++;
    if (span < spans.length && at >= (spans[span] as [number, number])[0]) continue;
    if (raw.length === 0 || raw.length > MAX_LITERAL) continue;
    const trimmed = raw.trim(), whole = WHOLE_NAME.exec(trimmed);
    if (whole) {
      const [, schema, name] = whole as unknown as [string, string | undefined, string], key = resolve(schema, name);
      if (key === null) { if (PREFIXED.test(name) && !isSystemName({ name })) count(unresolved, trimmed); }
      else if (schema || isDistinctive(name)) use(key, 'name_literal');
      else if (!mapped.has(name.toLowerCase())) count(generic, name);
    } else if (looksLikeSql(raw)) {
      for (const r of parseSql(raw, names.defaultSchema).refs) {
        if (r.external) continue;
        const key = resolve(r.schema, r.name);
        if (key === null) { if (r.access !== 'call' && isMissing(names, r)) count(unresolved, r.schema ? `${r.schema}.${r.name}` : r.name); continue; }
        const kind = names.kinds.get(key);
        if (r.access === 'call') { if (kind === 'function') use(key, 'sql_exec'); continue; }
        use(key, r.access === 'sql_write' || r.access === 'sql_exec' ? r.access : kind === 'function' || kind === 'procedure' ? 'sql_exec' : 'sql_read');
      }
    } else if (raw.includes('.')) {
      for (const m of raw.matchAll(QUALIFIED)) { const key = keyOf(m[1] as string, m[2] as string); if (names.kinds.has(key)) use(key, 'name_literal'); }
    }
  }
  return { uses: [...uses.values()], generic, unresolved };
}
