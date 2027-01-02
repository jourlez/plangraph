// lib/secrets/rules.ts: the shapes of secrets that must not be stored. Written from the formats their issuers document. Pure data and regular expressions.
// A rule names the part to replace with the group `v` (the whole match when a rule has no `v`): what is around it stays readable.

export interface SecretRule {
  readonly name: string;
  /** Lower-case literals, one of which the lower-cased text must hold before the expression is tried: keeps a scan of a large graph cheap. */
  readonly hint: readonly string[];
  readonly re?: RegExp;
  /** For a shape no expression can name: where the values stand in the text, in order. */
  readonly spans?: (text: string) => ReadonlyArray<readonly [number, number]>;
  /** False: the match is left as it is (a placeholder, an example, code). `whole` is the text around it. */
  readonly accept?: (value: string, whole: string) => boolean;
}

export const MARKER_HEAD = '[secret removed: ';
export const markerOf = (rule: string): string => `${MARKER_HEAD}${rule}]`;

// What stands where a value would: a template, a variable, a mask, a type name. None of these is a secret.
const PLACEHOLDER = /^(?:\[.*|<.*|\{.*|\$.*|%.*%?|#\{.*|\*+.*|x{3,}.*|\.{3}.*|…+|(?:your|my|the|an?)[-_ ].*|change[-_]?me.*|example.*|sample.*|dummy.*|fake.*|placeholder.*|redacted.*|secret|password|passwd|pass|pw|pwd|token|string|null|none|nil|undefined|true|false|value|hidden|removed|masked|required|optional|env(?:ironment)?[.:_].*|process\.env.*|config(?:uration)?[.:[].*|options\..*|settings\..*|this\..*|self\..*|request\..*|req\..*|model\..*|user\..*|data\..*)$/i;
const isPlaceholder = (v: string): boolean => PLACEHOLDER.test(v);

const PARAMETER = /^@[A-Za-z_]\w*[;,.`]*$/; // @Password: a query parameter or a decorator
/** A value written after a word such as "password": only a strong shape counts, because prose and code use the same words. Upper and lower case with a digit
 * or a symbol, or letters with both digits and symbols; never a dotted or camel-case name, a path, a call or a URL. */
function strong(v: string): boolean {
  if (v.length < 8 || isPlaceholder(v) || PARAMETER.test(v)) return false;
  if (/[()[\]{}<>]/.test(v) || v.includes('://') || /^[\\/.~]/.test(v)) return false;
  if (/[?&][A-Za-z_]+=/.test(v) || /[\\/].*\.[A-Za-z]{1,5}\b/.test(v)) return false; // a query string, a file path
  if (/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+[;,]?$/.test(v)) return false; // a.b.c
  const lower = /[a-z]/.test(v), upper = /[A-Z]/.test(v), digit = /\d/.test(v), symbol = /[!@#$%^&*+=?~|]/.test(v);
  return digit ? (lower && upper) || (symbol && (lower || upper)) : symbol && lower && upper;
}
const real = (v: string): boolean => !isPlaceholder(v) && !PARAMETER.test(v);
/** A value of a connection string: not a placeholder, not one plain word of a sentence, not a call in code. */
const typed = (v: string): boolean => real(v) && !/^[A-Za-z][a-z]*[.,:;!?]*$/.test(v) && !/^[A-Za-z_$][\w$.]*\(/.test(v);
/** A random token: not one word repeated, and more than one kind of character. */
const random = (v: string): boolean => real(v) && new Set(v).size >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v);

// password=abc123xyz in a settings file: written with `=`, eight or more, letters and digits, nothing that code would hold
const LETTERS_AND_DIGITS = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9!@#%^&*+~_-]{8,}$/;
const CONNECTION = /(?:^|[;"'\s])(?:server|data source|addr|address|host|user id|uid|username|initial catalog|database)\s*=/i;

// A value where its place already says it is a password (a password column, a --password flag): one word with a digit or a symbol; never a placeholder, a
// variable, a name of an environment variable, a path, a file, a URL, a date or a number.
const built = (v: string): boolean => /\$[\w{(]|\/[0-9a-f]{8}-[0-9a-f]{4}-/i.test(v); // made from variables, or an address with an id in it
const given = (v: string): boolean => v.length >= 6 && real(v) && !built(v) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(v) && !/[\s()[\]{}<>]/.test(v) && !/^[A-Z0-9_]+$/.test(v) && !/:\/\/|^[\\/.~$]|\.[A-Za-z]{1,5}$|^\d{4}-\d\d-\d\d|^[\d.,:%+-]+$/.test(v)
  && ((/\d/.test(v) && /[A-Za-z]/.test(v)) || /[!@#$%^&*+?~]/.test(v));
const oneStrong = (v: string): boolean => !/\s|\.\*$/.test(v) && !built(v) && strong(v);
const VALUE = String.raw`[^\s"'\x60|;<>]{6,200}`; // \x60: a backtick
const flag = (names: string): RegExp => new RegExp(String.raw`(?:^|\s)--(?:${names})(?:[ \t]+|=)["']?(?<v>${VALUE})`, 'gim');

const PASSWORD_HEAD = /^(?:[\w-]+ ){0,2}(?:password|passwd|pwd|pass|pw)$/i, KEY_HEAD = /^(?:(?!name\b)[\w-]+ ){0,2}(?:secret|token|api[ _-]?key|access[ _-]?key|credential)s?(?: value)?$/i;
// the line under a table header; two tests that each read the line once: one expression for both takes quadratic time on a long line of dashes
const ruler = (line: string): boolean => /^[ \t:|-]*$/.test(line) && line.includes('--');
const MARKS = /[\s*_`]/;
/** The cells of a table line with where each one's text stands, without the emphasis or code marks around it. */
function cells(line: string, at: number): Array<{ text: string; at: number }> {
  const out: Array<{ text: string; at: number }> = [];
  for (const m of line.matchAll(/(?:\\\||[^|])+/g)) {
    const lead = /^[\s*_`]*/.exec(m[0])?.[0].length ?? 0;
    let end = m[0].length; // trimmed by hand: an expression anchored only at the end is retried from every blank of a long run
    while (end > lead && MARKS.test(m[0].charAt(end - 1))) end--;
    const text = m[0].slice(lead, end);
    if (m[0].trim() !== '') out.push({ text, at: at + (m.index as number) + lead });
  }
  return out;
}
const kindOf = (head: string): ((v: string) => boolean) | undefined => (PASSWORD_HEAD.test(head) ? given : KEY_HEAD.test(head) ? oneStrong : undefined);
/** Markdown tables: the values under a column that names a password or key, and the values after a first cell that does. */
function tableValues(text: string): Array<[number, number]> {
  const out: Array<[number, number]> = [], lines = text.split('\n');
  let at = 0, columns: Array<((v: string) => boolean) | undefined> | undefined;
  for (let i = 0; i < lines.length; at += (lines[i] as string).length + 1, i++) {
    const line = (lines[i] as string).replace(/\r$/, '');
    if (!line.includes('|')) { columns = undefined; continue; }
    if (ruler(line)) continue;
    const row = cells(line, at);
    if (ruler((lines[i + 1] ?? '').replace(/\r$/, ''))) { columns = row.map((c) => kindOf(c.text)); continue; }
    if (columns === undefined) continue;
    const label = kindOf(row[0]?.text ?? '');
    row.forEach((c, n) => { const ok = columns?.[n] ?? (n > 0 ? label : undefined); if (ok?.(c.text)) out.push([c.at, c.at + c.text.length]); });
  }
  return out;
}

export const RULES: readonly SecretRule[] = [
  // the block, or what is left of it when it was cut: a header alone (a text that only names the format) is kept
  { name: 'private key', hint: ['private key'], re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?<v>(?:\\[rn]|[\r\n\t ]|[A-Za-z0-9+/=,:-](?!----END)){40,}?[A-Za-z0-9+/=])(?=(?:\\[rn]|[\r\n\t ])*-----END|(?:\\[rn]|[\r\n\t ])*$)/g },
  { name: 'storage or bus key', hint: ['accountkey', 'sharedaccesskey', 'primarykey', 'secondarykey'], re: /\b(?:AccountKey|SharedAccessKey|PrimaryKey|SecondaryKey)\s*=\s*(?<v>[A-Za-z0-9+/]{32,}={0,2})/gi },
  { name: 'shared access signature', hint: ['sig='], re: /(?:[?&;]|&amp;)sig=(?<v>(?:[A-Za-z0-9+/]|%[0-9A-Fa-f]{2}){32,}(?:=|%3[Dd])*)/g },
  // ?code=..., &token=...: a function key, a hook token, a one-time code. The parameter name says it, a long random value confirms it.
  { name: 'key in web address', hint: ['code=', 'token=', 'key=', 'secret=', 'password=', 'pwd='], re: /(?:[?&]|&amp;)(?:code|token|access_token|refresh_token|id_token|key|api_?key|api-key|subscription-key|client_secret|secret|password|pwd)=(?<v>(?:[A-Za-z0-9_+/.~-]|%[0-9A-Fa-f]{2}){20,}={0,2})/gi, accept: random },
  { name: 'connection password', hint: ['password', 'pwd'], re: /(?<![A-Za-z])(?:password|pwd)\s*=\s*(?<v>"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^;\s'"<>]{6,})/gi, accept: (v, whole) => { const bare = v.replace(/^["']|["']$/g, ''); return typed(bare) && (CONNECTION.test(whole) || strong(bare) || LETTERS_AND_DIGITS.test(bare)); } },
  { name: 'address password', hint: ['://'], re: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/:@"'<>]{1,100}:(?<v>[^\s/@"'<>]{4,200})@[A-Za-z0-9]/gi, accept: real },
  { name: 'authorization header', hint: ['authorization'], re: /\bauthorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+(?<v>[A-Za-z0-9+/._~-]{20,}={0,2})/gi, accept: random },
  { name: 'json web token', hint: ['eyj'], re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'github token', hint: ['ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'], re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{40,})/g, accept: random },
  { name: 'gitlab token', hint: ['glpat-'], re: /\bglpat-[A-Za-z0-9_-]{20,}/g, accept: random },
  { name: 'slack token', hint: ['xox'], re: /\bxox[abprs]-[A-Za-z0-9-]{20,}/g, accept: (v) => /\d{6,}/.test(v) },
  { name: 'atlassian token', hint: ['atatt3', 'atctt3'], re: /\bAT[AC]TT3[A-Za-z0-9_=-]{40,}/g },
  { name: 'azure devops token', hint: ['azdo'], re: /\b[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}\b/g },
  { name: 'entra client secret', hint: ['8q~'], re: /(?<![A-Za-z0-9_~.-])[A-Za-z0-9_~.-]{3}8Q~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/g, accept: random },
  { name: 'cloud access key', hint: ['akia', 'asia'], re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, accept: (v) => !v.endsWith('EXAMPLE') },
  { name: 'google api key', hint: ['aiza'], re: /\bAIza[0-9A-Za-z_-]{35}/g, accept: random },
  { name: 'payment key', hint: ['sk_live_', 'rk_live_'], re: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}/g, accept: random },
  { name: 'mail api key', hint: ['sg.'], re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g },
  { name: 'ai api key', hint: ['sk-'], re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/g, accept: (v) => random(v) && /[A-Z]/.test(v) },
  { name: 'package token', hint: ['npm_'], re: /\bnpm_[A-Za-z0-9]{36}\b/g, accept: random },
  { name: 'password in a table', hint: ['|'], spans: tableValues },
  { name: 'password on a command line', hint: ['--password', '--pwd', '--passwd'], re: flag('password|passwd|pwd'), accept: given },
  { name: 'password on a command line', hint: ['--client-secret', '--secret', '--api-key', '--token'], re: flag('client-secret|secret|api-key|token'), accept: oneStrong },
  { name: 'password on a command line', hint: ['-u', '--user'], re: new RegExp(String.raw`(?:^|\s)(?:-[uU]|--user(?:name)?)(?:[ \t]+|=)[^\s]{1,100}[^\n]{0,200}?[ \t]-[pP][ \t=]*["']?(?<v>${VALUE})`, 'gm'), accept: given },
  { name: 'password on a command line', hint: ['-p '], re: /[ \t]-P[ \t]+'(?<v>[^'\r\n]{6,200})'/g, accept: given },
  { name: 'password on a command line', hint: ['-u', '--user'], re: new RegExp(String.raw`(?:^|\s)(?:-u|--user)(?:[ \t]+|=)["']?[^\s"':]{1,100}:(?<v>${VALUE})`, 'gm'), accept: given },
  { name: 'password on a command line', hint: ['securestring'], re: /ConvertTo-SecureString(?:[ \t]+-String)?[ \t]+["'](?<v>[^"'\r\n]{6,200})/gi, accept: real },
  // browser test code: getByLabel('Password').fill('...') and page.fill('#password', '...')
  { name: 'password typed by a script', hint: ['.fill(', '.type('], re: /(?:password|passwd)[^\r\n]{0,40}?\)[ \t]*\.(?:fill|type)\([ \t]*["'`](?<v>[^"'`\r\n]{6,200})/gi, accept: real },
  { name: 'password typed by a script', hint: ['.fill(', '.type('], re: /\.(?:fill|type)\([ \t]*["'`][^"'`\r\n]{0,40}(?:password|passwd)[^"'`\r\n]{0,20}["'`][ \t]*,[ \t]*["'`](?<v>[^"'`\r\n]{6,200})/gi, accept: real },
  // password: "..." written as a literal: the quotes and the name say what it is
  { name: 'password in a literal', hint: ['password', 'passwd', 'pwd'], re: /(?<![A-Za-z])(?:password|passwd|pwd)\\{0,3}["']?[ \t]*[:=][ \t]*\\{0,3}(["'`])(?<v>(?:(?!\1)[^\\\r\n]){6,200})\\{0,3}\1/gi, accept: given },
  { name: 'user and password pair', hint: ['` / `', '`/`'], re: /`[\w.-]{0,40}(?:admin|user|login)[\w.-]{0,40}`[ \t]*\/[ \t]*`(?<v>[^`\r\n]{6,200})`/gi, accept: oneStrong },
  // a word that names a secret, then a value of a strong shape: `password: ...`, `"apiKey": "..."`, `the password is ...`, or one in quotes or backticks
  { name: 'password or key', hint: ['password', 'passwd', 'pwd', 'secret', 'api', 'access', 'token'], re: /(?:password|passwd|pwd|secret|api[_ -]?key|access[_ -]?key|auth[_ -]?token|client[_ -]?secret|token)["'`*]{0,3}(?:\s*(?::|=>?)\s*|\s+is\s+|\s+(?=["'`]))["'`*]{0,3}(?<v>[^\s"'`,;|]{8,200})/gi, accept: (v) => strong(v.replace(/[.*)\]]+$/, '')) },
];
