// The names of settings in a repository file: what it declares (a settings file, an env example, compose, a Dockerfile, Bicep) and what its code reads. Pure.
// A value is never returned: every reader here takes names from name positions only, never carries an error message of a parser (it quotes the file), and
// a key that looks like a value (an id, a token, a host) is refused and counted. Settings that live outside repository files are not seen (NOT_COVERED).
import { redactText } from '../secrets/redact.ts';
import { baseName } from '../sources/git/paths.ts';

/** Said by every answer about a setting. */
export const NOT_COVERED = 'settings are read from repository files only; not covered: live app and slot settings, Key Vault, App Configuration, settings kept in a database, pipeline variables, .env files';

export interface SettingNames { declares: string[]; reads: string[]; /** keys that look like a value and were not taken */ refused: number; /** the file could not be parsed, so nothing was taken from it */ unreadable?: true }
type Kind = 'appsettings' | 'local' | 'launch' | 'env' | 'compose' | 'docker' | 'bicep' | 'code';

const CODE = /\.(cs|razor|ts|tsx|js|jsx|mjs|cjs|py|go|java|rs|ps1|psm1)$/i;
/** How a path is read for setting names; null: not read. A real `.env` file is never read, only the example of one. */
export function settingFileKind(path: string): Kind | null {
  const b = baseName(path).toLowerCase();
  if (/^appsettings(\.[\w-]+)*\.json$/.test(b)) return 'appsettings';
  if (b === 'local.settings.json') return 'local';
  if (b === 'launchsettings.json') return 'launch';
  if (/^(\.env(\.[\w-]+)*\.(example|sample|template)|[\w.-]+\.env\.example)$/.test(b)) return 'env';
  if (/^(docker-)?compose([.-][\w-]+)*\.ya?ml$/.test(b)) return 'compose';
  if (/^(dockerfile(\.[\w-]+)?|[\w-]+\.dockerfile)$/.test(b)) return 'docker';
  if (b.endsWith('.bicep')) return 'bicep';
  return CODE.test(b) && !/\.min\.js$/.test(b) ? 'code' : null;
}

const SHAPE = /^[A-Za-z_][A-Za-z0-9_]*(?:[.:-][A-Za-z0-9_]+)*$/;
const HOST = /\.(com|net|org|io|local|cloud|example|dev|app|co)$/i;
const opaque = (p: string): boolean => (p.length >= 16 && /^[0-9a-f]+$/i.test(p)) || (p.length >= 20 && /[a-z]/.test(p) && /[A-Z]/.test(p) && (p.match(/\d/g)?.length ?? 0) >= 3) || (p.length >= 32 && /\d/.test(p));
/** `n` when it has the shape of a setting name and nothing of it looks like a value, else null. */
export function safeName(n: string): string | null {
  if (n.length < 1 || n.length > 120 || !SHAPE.test(n) || HOST.test(n) || /[0-9a-f]{8}-[0-9a-f]{4}-/i.test(n)) return null;
  return n.split(/[.:_-]/).some(opaque) || redactText(n).rules.length ? null : n;
}

interface Take { declare(name: string): void; read(name: string): void }

// ---------- JSON with comments ----------
/** The text without comments and trailing commas: one pass, strings kept as they are. */
function plainJson(text: string): string {
  const out: string[] = [];
  let comma = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out.push(text.slice(i, j + 1)); i = j; comma = -1;
    } else if (c === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; out.push('\n'); }
    else if (c === '/' && text[i + 1] === '*') { const n = text.indexOf('*/', i + 2); i = n < 0 ? text.length : n + 1; out.push(' '); }
    else {
      if (c === ',') comma = out.length;
      else if ((c === '}' || c === ']') && comma >= 0) { out[comma] = ''; comma = -1; }
      else if (c.trim() !== '') comma = -1;
      out.push(c);
    }
  }
  return out.join('').replace(/^﻿/, '');
}
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The dotted names of the leaves, as .NET flattens them; an array is a leaf, so nothing inside one is a name. */
function flatten(o: Obj, prefix: string, take: (n: string) => void, depth = 0): void {
  for (const [k, v] of Object.entries(o)) {
    if (k === '$schema') continue;
    const name = prefix === '' ? k : `${prefix}:${k}`;
    if (depth < 12 && isObj(v) && Object.keys(v).length && safeName(k) !== null) flatten(v, name, take, depth + 1); else take(name);
  }
}
function json(kind: Kind, text: string, t: Take): boolean {
  let j: unknown;
  try { j = JSON.parse(plainJson(text)); } catch { return false; } // the message quotes the file: never carried on
  if (!isObj(j)) return true;
  if (kind === 'appsettings') flatten(j, '', t.declare);
  else if (kind === 'local') {
    for (const k of isObj(j.Values) ? Object.keys(j.Values) : []) t.declare(k);
    for (const k of isObj(j.ConnectionStrings) ? Object.keys(j.ConnectionStrings) : []) t.declare(`ConnectionStrings:${k}`);
  } else for (const p of isObj(j.profiles) ? Object.values(j.profiles) : []) for (const k of isObj(p) && isObj(p.environmentVariables) ? Object.keys(p.environmentVariables) : []) t.declare(k);
  return true;
}

// ---------- env examples, compose, Dockerfile ----------
function env(text: string, t: Take): void {
  let until: string | null = null; // inside a quoted value or a key block that runs over several lines
  for (const line of text.split('\n')) {
    if (until !== null) { if (line.includes(until)) until = null; continue; }
    if (line.includes('-----BEGIN') && !line.includes('-----END')) until = '-----END';
    const m = /^\s*(?:export[ \t]+)?([A-Za-z_][\w.:-]{0,119})[ \t]*=(?!=)[ \t]*(.*?)\r?$/.exec(line);
    if (!m) continue;
    t.declare(m[1] as string);
    const v = m[2] as string, q = v[0];
    if (until === null && (q === '"' || q === "'") && v.indexOf(q, 1) < 0) until = q;
  }
}

/** The keys of each `environment:` block. Only lines at the first child's indent are read, so a block scalar or a continued value is never a name. */
function compose(text: string, t: Take): void {
  let block: { indent: number; child: number } | null = null, scalar = -1;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, ''), body = line.trimStart(), indent = line.length - body.length;
    if (body === '' || body.startsWith('#')) continue;
    if (scalar >= 0) { if (indent > scalar) continue; scalar = -1; }
    const list = body.startsWith('- ');
    if (block !== null) {
      if (indent < block.indent || (indent === block.indent && !list)) block = null;
      else {
        if (block.child < 0) block.child = indent;
        if (indent === block.child) {
          const m = list ? /^- +["']?([A-Za-z_][\w.:-]{0,119})(?:=|["']?[ \t]*(?:#.*)?$)/.exec(body) : /^["']?([A-Za-z_][\w.-]{0,119})["']?:(?:[ \t]|$)/.exec(body);
          if (m) t.declare(m[1] as string);
        }
      }
    }
    if (/:[ \t]+[|>][+-]?\d*[ \t]*$/.test(body) || /^- +[|>][+-]?\d*[ \t]*$/.test(body)) scalar = indent;
    if (block === null && /^environment:[ \t]*(?:#.*)?$/.test(body)) block = { indent, child: -1 };
  }
}

function docker(text: string, t: Take): void {
  let logical = '', heredoc = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (heredoc) { if (line.trim() === heredoc) heredoc = ''; continue; }
    if (line.trimStart().startsWith('#')) continue;
    if (line.endsWith('\\')) { logical += `${line.slice(0, -1)} `; continue; }
    const full = logical + line; logical = '';
    heredoc = /<<-?[ \t]*["']?([A-Za-z_]\w*)/.exec(full)?.[1] ?? '';
    const m = /^[ \t]*ENV[ \t]+(.*)$/i.exec(full);
    if (!m) continue;
    const words = (m[1] as string).match(/(?:[^\s"'\\]|\\.|"(?:\\.|[^"\\])*"|'[^']*')+/g) ?? [];
    if (!words[0]?.includes('=')) { if (words[0]) t.declare(words[0]); continue; }
    for (const w of words) { const n = /^([A-Za-z_]\w*)=/.exec(w)?.[1]; if (n) t.declare(n); }
  }
}

// ---------- Bicep ----------
interface Token { t: 's' | 'i' | 'p'; v: string; /** first on its line */ bol: boolean; line: number }
function tokens(text: string): Token[] {
  const out: Token[] = [];
  const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'''[\s\S]*?(?:'''|$)|'(?:\\.|[^'\\\n])*'?|[A-Za-z_]\w*|\n|[^\s]/g;
  let line = 0, last = -1;
  for (const m of text.matchAll(re)) {
    const v = m[0];
    if (v === '\n') { line++; continue; }
    if (v.startsWith('//') || v.startsWith('/*')) { line += v.split('\n').length - 1; continue; }
    const t = v.startsWith("'") ? 's' : /^[A-Za-z_]/.test(v) ? 'i' : 'p';
    out.push({ t, v: t === 's' ? v.replace(/^'(?:'')?|(?:'')?'$/g, '') : v, bol: line !== last, line });
    line += v.split('\n').length - 1; last = line;
  }
  return out;
}
/** Whether token `i` is a key of an object: it starts its line or follows `{` or `,`, and a `:` follows on the same line (a branch of `a ? 'x' : 'y'` is not). */
const isKey = (k: readonly Token[], i: number): boolean => {
  const a = k[i] as Token, prev = k[i - 1]?.v, next = k[i + 1];
  return a.t !== 'p' && prev !== '?' && (a.bol || prev === '{' || prev === ',') && next?.v === ':' && next.line === a.line;
};
/** Calls `at` for every token inside the bracket that opens at `open`, with the bracket depth (1: directly inside). */
function inside(k: readonly Token[], open: number, at: (i: number, depth: number) => void): void {
  let depth = 0;
  for (let i = open; i < k.length; i++) {
    const v = (k[i] as Token).t === 'p' ? (k[i] as Token).v : '';
    if (v === '{' || v === '[' || v === '(') depth++;
    else if (v === '}' || v === ']' || v === ')') { if (--depth === 0) return; }
    else at(i, depth);
  }
}
const literal = (a: Token | undefined): string | null => (a?.t === 's' && !a.v.includes('${') ? a.v : null);
function bicep(text: string, t: Take): void {
  const k = tokens(text);
  for (let i = 0; i < k.length; i++) {
    const a = k[i] as Token;
    // appSettings: [ { name: 'X', value: ... } ] and a container's env: [ ... ]
    if ((a.v === 'appSettings' || a.v === 'env') && k[i + 1]?.v === ':' && k[i + 2]?.v === '[') inside(k, i + 2, (j, depth) => { if (depth === 2 && (k[j] as Token).v === 'name' && isKey(k, j)) { const n = literal(k[j + 2]); if (n !== null) t.declare(n); } });
    // resource x 'Microsoft.Web/sites/config@...' = { name: 'appsettings', properties: { X: ... } }
    if (a.v !== 'resource' || k[i + 3]?.v !== '=') continue;
    let named = false, props = -1;
    inside(k, i + 4, (j, depth) => {
      if (depth !== 1 || !isKey(k, j)) return;
      if ((k[j] as Token).v === 'name' && /(^|\/)appsettings$/i.test(literal(k[j + 2]) ?? '')) named = true;
      if ((k[j] as Token).v === 'properties' && k[j + 2]?.v === '{') props = j + 2;
    });
    if (named && props >= 0) inside(k, props, (j, depth) => { if (depth === 1 && isKey(k, j)) t.declare((k[j] as Token).v); });
  }
}

// ---------- code ----------
const Q = String.raw`\(\s*@?"([^"\\\r\n]{1,120})"`; // the first argument of a call: a default that follows is never matched
const SET = String.raw`(?!\s*(?:\+|\?\?)?=(?!=))`; // not an assignment
const re = (s: string): RegExp => new RegExp(s, 'g');
const CS: ReadonlyArray<readonly [RegExp, string]> = [
  [re(String.raw`(?:[Cc]onfig(?:uration)?|[Cc]fg|AppSettings)\??\s*\[\s*"([^"\\\r\n]{1,120})"\s*\]${SET}`), ''],
  [re(String.raw`(?:[Cc]onfig(?:uration)?|[Cc]fg)\??\.GetValue(?:<[^>()\r\n]{1,80}>)?${Q}`), ''],
  [re(String.raw`\.Get(?:Required)?Section${Q}`), ''],
  [re(String.raw`\.GetConnectionString${Q}`), 'ConnectionStrings:'],
  [re(String.raw`Environment\.GetEnvironmentVariable${Q}`), ''],
];
const JS: ReadonlyArray<readonly [RegExp, string]> = [
  [re(String.raw`(?:process\.env|import\.meta\.env)\??\.([A-Za-z_]\w*)\b${SET}`), ''],
  [re(String.raw`(?:process\.env|import\.meta\.env)\s*\[\s*['"]([^'"\\\r\n]{1,120})['"]\s*\]${SET}`), ''],
];
const READS: Readonly<Record<string, ReadonlyArray<readonly [RegExp, string]>>> = {
  cs: CS, razor: CS, ts: JS, tsx: JS, js: JS, jsx: JS, mjs: JS, cjs: JS,
  py: [[re(String.raw`os\.environ\s*\[\s*['"]([^'"\\\r\n]{1,120})['"]\s*\]${SET}`), ''], [re(String.raw`os\.(?:environ\.get|getenv)\(\s*['"]([^'"\\\r\n]{1,120})['"]`), '']],
  go: [[re(String.raw`os\.(?:Getenv|LookupEnv)${Q}`), '']],
  java: [[re(String.raw`System\.getenv${Q}`), '']],
  rs: [[re(`env::var(?:_os)?${Q}`), '']],
  ps1: [[re(String.raw`\$env:([A-Za-z_]\w*)\b${SET}`), '']], psm1: [[re(String.raw`\$env:([A-Za-z_]\w*)\b${SET}`), '']],
};
/** Variables of the system or of a build tool: every program reads them and none is a setting of an application. */
const SYSTEM = /^(PATH|HOME|TEMP|TMP|TMPDIR|CI|PWD|SHELL|USER|USERNAME|USERPROFILE|APPDATA|LOCALAPPDATA|COMPUTERNAME|ProgramFiles|ProgramData|SystemRoot|windir|PSModulePath|MODE|DEV|PROD|SSR|BASE_URL)$/i;
function code(ext: string, text: string, t: Take): void {
  const read = (n: string): void => { if (!SYSTEM.test(n)) t.read(n); };
  for (const [expr, prefix] of READS[ext] ?? []) for (const m of text.matchAll(expr)) read(`${prefix}${m[1] as string}`);
  if (READS[ext] !== JS) return;
  for (const m of text.matchAll(/\{([^{}]{1,2000})\}\s*=\s*(?:process|import\.meta)\.env\b(?![.[])/g)) {
    // the literals go first: a comma inside a default value must not make a piece of it look like the next name
    for (const part of (m[1] as string).replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '').split(',')) { const n = /^\s*([A-Za-z_]\w*)\s*(?:[:=]|$)/.exec(part)?.[1]; if (n) read(n); }
  }
}

/** The setting names of one file: nothing for a file that is not read. `A__B`, as an environment variable writes it, is the setting `A:B`. */
export function settingNames(path: string, text: string): SettingNames {
  const kind = settingFileKind(path), found = { declares: new Set<string>(), reads: new Set<string>() };
  let refused = 0;
  const add = (to: Set<string>) => (raw: string): void => { const n = safeName(raw.replaceAll('__', ':')) ; if (n === null) refused++; else to.add(n); };
  const t: Take = { declare: add(found.declares), read: add(found.reads) };
  let ok = true;
  if (kind === 'appsettings' || kind === 'local' || kind === 'launch') ok = json(kind, text, t);
  else if (kind === 'env') env(text, t);
  else if (kind === 'compose') compose(text, t);
  else if (kind === 'docker') docker(text, t);
  else if (kind === 'bicep') bicep(text, t);
  else if (kind === 'code') code(path.slice(path.lastIndexOf('.') + 1).toLowerCase(), text, t);
  return { declares: [...found.declares].sort(), reads: [...found.reads].sort(), refused, ...(ok ? {} : { unreadable: true as const }) };
}
