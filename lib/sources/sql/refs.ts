// What a T-SQL text defines and uses, read from its tokens: CREATE statements (the module that owns what follows, up to GO), reads (FROM, JOIN, APPLY, USING, NEXT VALUE FOR),
// writes (INSERT, UPDATE, DELETE, MERGE, TRUNCATE, SELECT INTO), EXEC, foreign keys, triggers, synonyms, and names that may be a function or a type (`call`: kept only when they resolve to one).
// A heuristic, not a SQL parser: it does not follow dynamic SQL (it says which module runs some), and a name it cannot place is left for the model to count. No regular expression runs over the whole text.
import { tokenize } from './tokenize.ts';
import type { Tok } from './tokenize.ts';

export type Access = 'sql_read' | 'sql_write' | 'sql_exec' | 'sql_trigger' | 'sql_foreign_key';
export type ObjectKind = 'table' | 'view' | 'procedure' | 'function' | 'trigger' | 'type' | 'sequence' | 'synonym';
export interface Name { schema?: string; name: string }
interface Def { kind: ObjectKind; schema: string; name: string }
/** `owner`: the module, or the table an ALTER TABLE changes (absent schema never: the default is filled in); null: a loose statement. `external`: written with a database or server part. */
interface Ref extends Name { owner: Name | null; access: Access | 'call'; external?: boolean }
export interface Parsed { defs: Def[]; refs: Ref[]; /** modules that build and run SQL text */ dynamic: Name[] }

const KINDS: Readonly<Record<string, ObjectKind>> = { table: 'table', view: 'view', procedure: 'procedure', proc: 'procedure', function: 'function', trigger: 'trigger', type: 'type', sequence: 'sequence', synonym: 'synonym' };
const MODULES: ReadonlySet<ObjectKind> = new Set(['procedure', 'view', 'function', 'trigger']);
/** Bare words that are never the name of an object (a quoted name is always one). */
const KEYWORDS: ReadonlySet<string> = new Set(('select from where join inner left right full outer cross apply on and or not as set insert into update delete merge using when then values with group order by having union all except intersect begin end if else while return ' +
  'declare exec execute output top distinct case null is in exists like between option nolock rowlock updlock holdlock readpast tablock go create alter procedure proc function view trigger table for after instead of pivot unpivot over partition try catch throw print open close fetch ' +
  'deallocate cursor cascade no action statistics openjson openxml openrowset openquery string_split generate_series opendatasource containstable freetexttable changetable').split(' '));
const PSEUDO: ReadonlySet<string> = new Set(['inserted', 'deleted']);
/** Words after which `a.b(` is not a call of a.b: a column list, not an argument list, follows. */
const NOT_CALL: ReadonlySet<string> = new Set(['into', 'from', 'join', 'apply', 'table', 'exec', 'execute', 'update', 'merge', 'view', 'function', 'procedure', 'proc', 'references', 'on', 'insert', 'type', 'index']);
const isName = (t: Tok | undefined): boolean => t !== undefined && (t.k === 'id' || (t.k === 'w' && !KEYWORDS.has(t.v.toLowerCase())));
const nameOf = (parts: string[]): Name => { const name = parts.at(-1) as string, schema = parts.at(-2); return schema ? { schema, name } : { name }; };

/** The walk over one file's tokens: `at` helpers, the module being read and the aliases of its statements. */
class Walk {
  readonly t: Tok[];
  readonly defs: Def[] = [];
  readonly refs: Ref[] = [];
  readonly dynamic: Name[] = [];
  owner: Name | null = null;
  inModule = false;
  ctes = new Set<string>();
  private aliases: Array<{ at: number; alias: string; target: string[] | null }> = [];
  /** single-name write targets, which may be an alias declared later in the statement */
  private pending: Array<{ at: number; ref: Ref; lower: string }> = [];
  private ends: number[] = []; // where statements end or writes start, so that an alias is looked up inside its own statement

  private readonly defaultSchema: string;
  constructor(text: string, defaultSchema: string) { this.defaultSchema = defaultSchema; this.t = tokenize(text); }

  low(i: number): string | undefined { const x = this.t[i]; return x?.k === 'w' ? x.v.toLowerCase() : undefined; }
  is(i: number, p: string): boolean { const x = this.t[i]; return x?.k === 'p' && x.v === p; }
  /** The index after the bracket that closes the one at `i`. */
  skipParens(i: number): number { let depth = 0; for (; i < this.t.length; i++) { if (this.is(i, '(')) depth++; else if (this.is(i, ')') && --depth === 0) return i + 1; } return i; }
  /** A name of up to four parts at `i`: `a`, `s.a`, `db.s.a`, `db..a`. */
  name(i: number): { parts: string[]; next: number } | null {
    if (!isName(this.t[i])) return null;
    const parts = [(this.t[i] as Tok).v];
    for (i++; this.is(i, '.');) {
      const k = this.t[i + 1]?.k;
      if (k === 'w' || k === 'id') { parts.push((this.t[i + 1] as Tok).v); i += 2; } else if (this.is(i + 1, '.')) { parts.push(''); i++; } else break;
    }
    return { parts, next: i };
  }
  add(access: Ref['access'], parts: string[]): Ref {
    const ref: Ref = { owner: this.owner, access, ...nameOf(parts), ...(parts.length > 2 ? { external: true } : {}) };
    this.refs.push(ref);
    return ref;
  }
  flagDynamic(): void { if (this.owner && !this.dynamic.includes(this.owner)) this.dynamic.push(this.owner); }
  statementEnd(i: number): void { this.ends.push(i); }

  /** Rewrites the write targets of the module that turned out to be aliases; called at its end. */
  settle(): void {
    for (const p of this.pending) {
      const end = this.ends.find((e) => e > p.at) ?? this.t.length;
      const hit = this.aliases.find((a) => a.at > p.at && a.at < end && a.alias === p.lower) ?? this.aliases.findLast((a) => a.at < p.at && a.alias === p.lower);
      if (!hit) continue;
      const only = hit.target?.length === 1 ? (hit.target[0] as string).toLowerCase() : null;
      if (hit.target === null || (only !== null && (this.ctes.has(only) || PSEUDO.has(only)))) this.refs.splice(this.refs.indexOf(p.ref), 1);
      else { delete p.ref.schema; Object.assign(p.ref, nameOf(hit.target)); }
    }
    this.pending = []; this.aliases = []; this.ends = [];
  }

  /** The alias written after a table source that ends at `i`; returns the index after it and its table hint. */
  alias(i: number, target: string[] | null): number {
    let a = this.low(i) === 'as' ? i + 1 : i;
    if (isName(this.t[a])) { this.aliases.push({ at: a, alias: (this.t[a] as Tok).v.toLowerCase(), target }); a++; }
    if (this.low(a) === 'with' && this.is(a + 1, '(')) a = this.skipParens(a + 1);
    return a;
  }
  /** One table source at `i` (after FROM, JOIN, APPLY, USING or a comma); returns the index after it and its alias. */
  source(i: number): number {
    if (this.is(i, '(')) return i + 1; // a derived table: its own FROM is read when the walk gets there
    const k = this.t[i]?.k;
    if (k === 'tmp' || k === 'var') return this.alias(i + 1, null);
    const n = this.name(i);
    if (!n) return i;
    const last = (n.parts.at(-1) as string).toLowerCase();
    if (this.is(n.next, '(')) { // a table-valued function, or an XML method on a column; one bare word may be a built-in, so it counts only when it resolves
      if (!['nodes', 'value', 'query'].includes(last)) this.add(n.parts.length === 1 ? 'call' : 'sql_read', n.parts);
      return this.alias(this.skipParens(n.next), null);
    }
    if (n.parts.length === 1 && (this.ctes.has(last) || PSEUDO.has(last))) return this.alias(n.next, n.parts);
    this.add('sql_read', n.parts);
    return this.alias(n.next, n.parts);
  }

  /** CREATE or ALTER at `i`: starts a module (or names the table an ALTER changes). Returns the index to go on from, or -1 when it is not one. */
  create(i: number, word: string): number {
    let j = i + 1;
    if (this.low(j) === 'or' && this.low(j + 1) === 'alter') j += 2;
    const kind = KINDS[this.low(j) ?? ''], n = kind ? this.name(j + 1) : null;
    if (!kind || !n) return -1;
    this.settle(); this.ctes = new Set();
    const name = nameOf(n.parts), schema = name.schema ?? this.defaultSchema;
    this.owner = { schema, name: name.name };
    this.inModule = MODULES.has(kind);
    if (word === 'create') this.defs.push({ kind, schema, name: name.name });
    const clause = (keyword: string, access: Ref['access']): number => {
      if (this.low(n.next) !== keyword) return n.next - 1;
      const to = this.name(n.next + 1);
      if (!to) return n.next - 1;
      this.add(access, to.parts);
      return to.next - 1;
    };
    return kind === 'trigger' ? clause('on', 'sql_trigger') : kind === 'synonym' ? clause('for', 'sql_read') : n.next - 1;
  }

  /** EXEC at `i`; returns the index to go on from. */
  exec(i: number): number {
    let j = i + 1;
    if (this.is(j, '(')) { this.flagDynamic(); return i; }
    if (this.low(j) === 'as') return i;
    if (this.t[j]?.k === 'var') {
      if (!this.is(j + 1, '=')) { this.flagDynamic(); return i; }
      j += 2;
      if (this.t[j]?.k === 'var') { this.flagDynamic(); return i; }
    }
    const n = this.name(j);
    if (!n) return i;
    if ((n.parts.at(-1) as string).toLowerCase() === 'sp_executesql') this.flagDynamic(); else this.add('sql_exec', n.parts);
    return n.next - 1;
  }

  /** The index of the target of a writing statement that starts with `w` at `i`, or -1 when the word writes nothing here. */
  writeTarget(i: number, w: string): number {
    let j = i + 1;
    const skipTop = (): void => { if (this.low(j) === 'top' && this.is(j + 1, '(')) j = this.skipParens(j + 1); };
    if (w === 'insert') { if (this.low(j) === 'into') j++; return j; }
    if (w === 'update' || w === 'delete') {
      if (this.is(j, '(') || this.low(j) === 'statistics') return -1;
      skipTop();
      if (w === 'delete' && this.low(j) === 'from') j++;
      return j;
    }
    if (w === 'merge') { skipTop(); if (this.low(j) === 'into') j++; return j; }
    if (w === 'truncate') return this.low(j) === 'table' ? j + 1 : -1;
    return w === 'into' && this.low(i - 1) !== 'insert' && this.low(i - 1) !== 'merge' ? j : -1; // SELECT ... INTO
  }
  write(i: number, w: string): number {
    const j = this.writeTarget(i, w);
    if (j < 0) return i;
    if (w !== 'into') this.statementEnd(i); // `OUTPUT ... INTO` is inside its statement, before the FROM that names the aliases
    const n = this.name(j);
    if (!n) return i;
    const lower = (n.parts.at(-1) as string).toLowerCase();
    if (n.parts.length === 1 && (this.ctes.has(lower) || PSEUDO.has(lower))) return i;
    const ref = this.add('sql_write', n.parts);
    if (n.parts.length === 1) this.pending.push({ at: i, ref, lower });
    return w === 'merge' ? this.alias(n.next, n.parts) - 1 : n.next - 1; // the WHEN clauses of a MERGE use the alias of its target
  }

  /** What the token at `i` starts; returns the index the walk goes on from (the token after it is next). */
  step(i: number): number {
    const tok = this.t[i] as Tok;
    if (tok.k === 'var') { // `@p shop.LineList READONLY`, `DECLARE @x dbo.Money`: a user type, when it resolves to one
      const n = this.name(this.low(i + 1) === 'as' ? i + 2 : i + 1);
      if (n && (n.parts.length > 1 || this.low(n.next) === 'readonly') && !this.is(n.next, '(')) this.add('call', n.parts);
      return i;
    }
    if (this.is(i, ';')) { this.statementEnd(i); return i; }
    // a CTE: `WITH name [(columns)] AS (` and `, name [(columns)] AS (`
    if ((this.low(i) === 'with' || this.is(i, ',')) && isName(this.t[i + 1])) {
      const after = this.is(i + 2, '(') ? this.skipParens(i + 2) : i + 2;
      if (this.low(after) === 'as' && this.is(after + 1, '(')) this.ctes.add((this.t[i + 1] as Tok).v.toLowerCase());
    }
    // `schema.name(` anywhere: a function, when it resolves to one
    if (isName(tok) && this.is(i + 1, '.') && isName(this.t[i + 2]) && this.is(i + 3, '(') && !this.is(i - 1, '.') && !NOT_CALL.has(this.low(i - 1) ?? '')) this.add('call', [tok.v, (this.t[i + 2] as Tok).v]);
    const w = this.low(i);
    if (w === undefined) return i;
    if (w === 'go') { this.settle(); this.owner = null; this.inModule = false; this.ctes = new Set(); return i; }
    if ((w === 'create' || w === 'alter') && !this.inModule) { const next = this.create(i, w); if (next >= 0) return next; }
    if (w === 'from' || w === 'join' || (w === 'apply' && ['cross', 'outer'].includes(this.low(i - 1) ?? '')) || w === 'using') {
      if (w === 'from' && ['delete', 'next', 'prior', 'first', 'last', 'distinct'].includes(this.low(i - 1) ?? '')) return i;
      let at = this.source(i + 1);
      while (w === 'from' && this.is(at, ',')) at = this.source(at + 1);
      return i; // the walk goes on inside what was read: a hint, a function argument or a derived table may name more
    }
    if (w === 'references') { const n = this.name(i + 1); if (n) this.add('sql_foreign_key', n.parts); return i; }
    if (w === 'next' && this.low(i + 1) === 'value' && this.low(i + 2) === 'for') { const n = this.name(i + 3); if (n) this.add('sql_read', n.parts); return i; }
    if (w === 'exec' || w === 'execute') return this.exec(i);
    return this.write(i, w);
  }
}

export function parseSql(text: string, defaultSchema: string): Parsed {
  const walk = new Walk(text, defaultSchema);
  for (let i = 0; i < walk.t.length; i++) i = walk.step(i);
  walk.settle();
  return { defs: walk.defs, refs: walk.refs, dynamic: walk.dynamic };
}
