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
const VALUE = '("[^"]*"|\'[^\']*\'|[^\\s;,]+)';
const NAMED = new RegExp(`(${NAMES}["']?\\s{0,5}[=:]\\s{0,5})${VALUE}`, 'gi');
const FLAG = new RegExp(`(--?[\\w-]{0,40}${NAMES}\\s{1,5})(?!-)${VALUE}`, 'gi');
const LOGIN = /[^\s@:/]+:[^\s@/]+@\S+/g;
const EMAIL = /[^\s@/<>"'(),;:=[\]]+(?:@|%40)(?:[^\s@/<>"'(),;:=.[\]]+\.)+[a-z]{2,}/gi;
/** Text of 20 or more characters whose letters and digits alternate at least three times is a key, a token or a hash, not a word, a branch name or a date. */
const RUN = /[A-Za-z0-9_=~-]{20,}/g;
/** A base64 key as one piece (its `/` and `+` would split it); without a `+` or a closing `=` the same characters are a path. */
const BASE64 = /[A-Za-z0-9+/]{40,}={0,2}/g;
const mixes = (s: string): number => (s.match(/[A-Za-z](?=[0-9])|[0-9](?=[A-Za-z])/g) ?? []).length;

/** The message as stored: one line, without the user info and the query of an address, an e-mail address, a named secret or token-like text, cut to 300 characters; undefined when nothing is left, or when it is a structure (`{` or `[`) and not a sentence. */
export function messageText(raw: string): string | undefined {
  let s = raw.trim();
  if (s === '' || s.startsWith('{') || s.startsWith('[')) return undefined;
  if (s.length > READ) s = s.slice(0, READ).replace(/\S+$/, ''); // no half word at the end of what is read
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(URL_TEXT, (_, scheme: string, rest: string) => scheme + rest.replace(USER_INFO, '').replace(/[?#].*$/, ''));
  s = redact(s).replace(NAMED, '$1[redacted]').replace(FLAG, '$1[redacted]').replace(LOGIN, '[redacted]').replace(EMAIL, '[email omitted]');
  s = s.replace(BASE64, (t) => (/[+=]/.test(t) && mixes(t) >= 6 ? '[redacted]' : t)).replace(RUN, (t) => (mixes(t) >= 3 ? '[redacted]' : t));
  return s === '' ? undefined : s.slice(0, MAX);
}
