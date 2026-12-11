// lib/plain.ts: text from a tracker, a plan or a person for a reader who must not see markup (a client message, a pasted report). The default output of
// plangraph keeps untrusted text inside a fence; the --plain forms and the client report strip it with this function and quote the result instead.
import { sanitizeText } from './sanitize.ts';

export function plainText(s: unknown, max = 100): string {
  let t = sanitizeText(s, { max: Infinity }).normalize('NFKC');                    // controls, bidi marks, escape sequences; fullwidth brackets become ASCII
  t = t.replace(/!?\[([^\]\n]{0,300})\]\([^)\n]{0,500}\)/g, '$1');                // [label](target) and ![alt](target) keep the label
  t = t.replace(/<\/?[A-Za-z!?][^<>\n]{0,400}>/g, ' ');                           // html tags and <untrusted ...> fences
  t = t.replace(/&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z]{2,8});/gi, ' ');              // entities that could rebuild a tag
  t = t.replace(/\b(?:https?:\/\/|www\.)\S+/gi, ' ');                              // bare links
  t = t.replace(/[<>`*_~|\\{}[\]]/g, ' ');                                        // markup characters that survive
  t = t.replace(/^\s*(?:[#>+-]\s*)+/, '');                                         // a heading, quote or list marker at the start
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, Math.max(0, max - 3)).trimEnd()}...` : t;
}
