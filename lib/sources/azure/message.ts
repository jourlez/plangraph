// The free text of a deployment record on its way to the committed history. The message is whatever the deploying tool wrote: a clone address with a
// password, a package address with a signature, a person's e-mail. What can be a credential or an address is taken out BEFORE the text is cut, so a
// cut never leaves half of one. It is a filter on shape, not a proof: a secret that looks like an ordinary word stays.
import { redact } from '../../jira/redact.ts';

const MAX = 300;
/** Characters looked at: more than enough to fill MAX, and a bound on the work a hostile message can cause. */
const READ = 4000;
const URL_TEXT = /\b([a-z][a-z0-9+.-]{0,20}:\/\/)([^\s<>"]+)/gi;
/** The user info of an address: everything up to the last `@` of the host part, or, when what follows the first colon is no port, up to the last `@` (a password with `/` or `?` in it). */
const USER_INFO = /^(?:[^/?#]*@|[^/?#@:]*:(?!\d+(?:[/?#]|$)).*@)/;
const NAMES = '(?:password|passwd|pwd|secret|token|api[_-]?key|(?:access|account|private|primary|shared)[_-]?(?:access)?[_-]?key|credential)[\\w-]{0,40}';
/** A quote, also as it is written inside JSON that is itself a JSON string (`\"`). */
const QUOTE = '\\\\?["\']?';
/** Between a name and its value: `=`, `:`, `=>`, `:=`, `==`. */
const SEP = `${QUOTE}\\s{0,5}[=:]{1,3}>?\\s{0,5}`;
/** A value: quoted (a quote that never closes takes the rest), or up to a space, `;` or `,`. No part of it can match in two ways, so it reads a hostile text once. */
const VALUE = '(\\\\"[^"]*"?|\\\\\'[^\']*\'?|"(?:[^"\\\\]|\\\\.)*"?|\'[^\']*\'?|[^\\s;,]+)';
const NAMED = new RegExp(`(${NAMES}${SEP})${VALUE}`, 'gi');
const FLAG = new RegExp(`(--?[\\w-]{0,40}${NAMES}\\s{1,5})(?!-)${VALUE}`, 'gi');
/** The text of an element whose name is a secret's (`<dbPassword>..</dbPassword>`), and the `<value>` of a setting whose attribute is (`<setting name="Password"><value>..</value>`). */
const ELEMENT = new RegExp(`(<[\\w:.-]{0,40}${NAMES}(?:\\s[^<>]{0,200})?>)[^<]+(?=</)`, 'gi');
const SETTING = new RegExp(`(["'][\\w:. -]{0,80}${NAMES}["'][^<>]{0,200}>\\s?<value>)[^<]+`, 'gi');
/** One field of a name and value pair (`"name":"DB_PASSWORD","value":"x"`, `<add key="ApiKey" value="x"/>`, `name: A value: x`). */
const FIELD = new RegExp(`(?<![\\w.-])${QUOTE}(name|key|value)${SEP}${VALUE}`, 'gi');
const SECRET_NAME = new RegExp(NAMES, 'i');
/** Where one pair ends and the next one starts: a brace, a tag, the dash of a list. */
const NEXT_PAIR = /[{}<>]|(?:^|\s)-\s/;

/** Takes out the value of a name and value pair whose name is a secret's, whichever of the two comes first. */
function maskPairs(s: string): string {
  const fields: Array<{ from: number; to: number; value: boolean; secret: boolean; pair: number }> = [];
  let end = 0, pair = 0;
  for (const m of s.matchAll(FIELD)) {
    const text = m[2] as string, value = (m[1] as string).toLowerCase() === 'value', to = m.index + m[0].length;
    if (NEXT_PAIR.test(s.slice(end, m.index))) pair++;
    fields.push({ from: to - text.length, to, value, secret: !value && SECRET_NAME.test(text), pair });
    end = to;
  }
  // the name of a value is the nearest one before it or after it in the same pair
  const mask = new Set<number>();
  for (const step of [1, -1]) {
    let name: (typeof fields)[number] | undefined;
    for (let i = step === 1 ? 0 : fields.length - 1; i >= 0 && i < fields.length; i += step) {
      const f = fields[i] as (typeof fields)[number];
      if (!f.value) name = f; else if (name?.secret === true && name.pair === f.pair) mask.add(i);
    }
  }
  let out = '', at = 0;
  for (const [i, f] of fields.entries()) if (mask.has(i)) { out += `${s.slice(at, f.from)}[redacted]`; at = f.to; }
  return out + s.slice(at);
}

/** A structure and not a sentence: `{`, or a JSON list, also one that was cut (nothing closes it). A `[` alone is not enough: `[ACME-1] fix the cart` is a sentence. */
function isStructure(s: string): boolean {
  if (s.startsWith('{') || /^\[(?:\s{0,20}[{"]|[^\]]*$)/.test(s)) return true;
  if (!s.startsWith('[') || s.length > READ) return false;
  try { JSON.parse(s); return true; } catch { return false; }
}
const LOGIN = /[^\s@:/]+:[^\s@/]+@\S+/g;
const EMAIL = /[^\s@/<>"'(),;:=[\]]+(?:@|%40)(?:[^\s@/<>"'(),;:=.[\]]+\.)+[a-z]{2,}/gi;
/** Text of 20 or more characters whose letters and digits alternate at least three times is a key, a token or a hash, not a word, a branch name or a date. */
const RUN = /[A-Za-z0-9_=~-]{20,}/g;
/** A base64 key as one piece (its `/` and `+` would split it); without a `+` or a closing `=` the same characters are a path. */
const BASE64 = /[A-Za-z0-9+/]{40,}={0,2}/g;
const mixes = (s: string): number => (s.match(/[A-Za-z](?=[0-9])|[0-9](?=[A-Za-z])/g) ?? []).length;

/** The message as stored: one line, without the user info and the query of an address, an e-mail address, a named secret or token-like text, cut to 300 characters; undefined when nothing is left, or when it is a structure (`{` or a JSON list) and not a sentence. */
export function messageText(raw: string): string | undefined {
  let s = raw.trim();
  if (s === '' || isStructure(s)) return undefined;
  if (s.length > READ) s = s.slice(0, READ).replace(/\S+$/, ''); // no half word at the end of what is read
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(URL_TEXT, (_, scheme: string, rest: string) => scheme + rest.replace(USER_INFO, '').replace(/[?#].*$/, ''));
  s = maskPairs(redact(s)).replace(ELEMENT, '$1[redacted]').replace(SETTING, '$1[redacted]').replace(NAMED, '$1[redacted]').replace(FLAG, '$1[redacted]').replace(LOGIN, '[redacted]').replace(EMAIL, '[email omitted]');
  s = s.replace(BASE64, (t) => (/[+=]/.test(t) && mixes(t) >= 6 ? '[redacted]' : t)).replace(RUN, (t) => (mixes(t) >= 3 ? '[redacted]' : t));
  return s === '' ? undefined : s.slice(0, MAX);
}
