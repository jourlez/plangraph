// The one ticket-key matcher for the commands that take keys from the command line or a prompt: a Jira key (ABC-123) or a superpowers key
// sp:<slug>[/<id>] (slug [A-Za-z0-9][A-Za-z0-9._-]* up to 48, id alphanumeric runs joined by single . or -; the same shape as SP_KEY in src/mcp.ts). No imports: the prompt hook loads it on every prompt.
const JIRA = /^[A-Z][A-Z0-9]*-\d+$/;
const SP = /^sp:[A-Za-z0-9][A-Za-z0-9._-]{0,47}(?:\/[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?$/;
const MAX_SP_KEY = 76;

/** Is this string exactly a Jira key or an sp: key? */
export const isTicketKey = (k: unknown): k is string => typeof k === 'string' && (JIRA.test(k) || (k.length <= MAX_SP_KEY && SP.test(k) && !k.includes('..')));

const IN_TEXT = /\b[A-Z][A-Z0-9]{0,15}-\d{1,9}\b|(?<![\w:/.-])sp:[A-Za-z0-9][A-Za-z0-9._-]{0,47}(?:\/[A-Za-z0-9]+(?:[.-][A-Za-z0-9]+)*)?/g;
/** Every ticket key named in a free text (a prompt), in order of appearance, a trailing dot or dash of a sentence dropped. */
export const ticketKeysIn = (text: string): string[] => (text.match(IN_TEXT) ?? []).map((k) => k.replace(/[._-]+$/, '')).filter(isTicketKey);
