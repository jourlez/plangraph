// Environment classification of an Azure resource (prod, qa, dev, uat ...) from what the resource itself says, in a fixed order, each verdict
// carrying how sure it is: `deterministic` (a declaration: an organization rule or a tag) or `inferred` (a word in a name). Pure, no I/O.
// The history `env` field has three values (prod, nonprod, unknown); the finer word (qa, dev, uat, staging, sandbox) is kept next to it by the
// caller under the extension `azure.env_detail`. The rule that decided is `<confidence>:<rule>`, for example `deterministic:tag:env` or
// `inferred:resource-group-name:prod`.

export type EnvWord = 'prod' | 'qa' | 'dev' | 'uat' | 'staging' | 'sandbox' | 'nonprod';
/** One organization rule (the world configuration): a pattern tested against the subscription name, the resource group, the resource name or one tag's value. */
export interface EnvRule { match: 'subscription' | 'group' | 'name' | 'tag'; /** a regular expression, case-insensitive */ pattern: string; /** the tag name, for `match: 'tag'` */ tag?: string; env: EnvWord }
export interface EnvInput { name: string; group?: string | undefined; subscriptionName?: string | undefined; tags?: Readonly<Record<string, string>> | undefined }
export interface EnvVerdict { env: 'prod' | 'nonprod' | 'unknown'; detail?: EnvWord; rule?: string }

const WORDS: ReadonlyArray<readonly [RegExp, EnvWord]> = [
  [/^(?:prod|prd|production)\d{0,2}$/, 'prod'],
  [/^(?:qa|test|testing)\d{0,2}$/, 'qa'],
  [/^(?:dev|development|devtest)\d{0,2}$/, 'dev'],
  [/^uat\d{0,2}$/, 'uat'],
  [/^(?:stg|stage|staging|preprod)\d{0,2}$/, 'staging'],
  [/^(?:sandbox|sbx)\d{0,2}$/, 'sandbox'],
];
const wordOf = (token: string): EnvWord | null => { for (const [re, w] of WORDS) if (re.test(token)) return w; return null; };
const tokens = (s: string): string[] => s.replace(/dev[ _-]?test/gi, 'dev').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t !== '');
const broad = (w: EnvWord): 'prod' | 'nonprod' => (w === 'prod' ? 'prod' : 'nonprod');
const TAG_KEYS = ['env', 'environment', 'stage', 'tier'];

/** The one environment word the tokens of `text` agree on, or null when there is none or when they name two different ones (a name that says both prod and qa decides nothing). */
export function envWordIn(text: string): EnvWord | null {
  const found = new Set<EnvWord>();
  for (const t of tokens(text)) { const w = wordOf(t); if (w !== null) found.add(w); }
  return found.size === 1 ? ([...found][0] as EnvWord) : null;
}

function matches(pattern: string, text: string): boolean { try { return new RegExp(pattern, 'i').test(text); } catch { return false; } }

/** The verdict for one resource: organization rules first (in the order given), then the `env`/`environment` tag, the resource group, the resource name, the subscription name. */
export function classifyEnv(input: EnvInput, rules: readonly EnvRule[] = []): EnvVerdict {
  const unknown: EnvVerdict = { env: 'unknown' };
  const tags = input.tags ?? {};
  const tagValue = (name: string): string | undefined => { const k = Object.keys(tags).find((x) => x.toLowerCase() === name.toLowerCase()); return k === undefined ? undefined : tags[k]; };
  const done = (w: EnvWord, rule: string): EnvVerdict => ({ env: broad(w), detail: w, rule });
  for (const r of rules) {
    const text = r.match === 'subscription' ? input.subscriptionName : r.match === 'group' ? input.group : r.match === 'name' ? input.name : r.tag === undefined ? undefined : tagValue(r.tag);
    if (text !== undefined && text !== '' && matches(r.pattern, text)) return done(r.env, `deterministic:config-${r.match}${r.match === 'tag' && r.tag !== undefined ? `:${r.tag.toLowerCase()}` : ''}`);
  }
  for (const k of TAG_KEYS) {
    const v = tagValue(k);
    if (v === undefined) continue;
    const t = v.trim().toLowerCase(), w = t === 'nonprod' || t === 'non-prod' || t === 'nonproduction' ? 'nonprod' : envWordIn(t);
    if (w !== null) return done(w, `deterministic:tag:${k}`);
  }
  for (const [rule, text] of [['resource-group-name', input.group], ['resource-name', input.name], ['subscription-name', input.subscriptionName]] as const) {
    if (text === undefined || text === '') continue;
    const w = envWordIn(text);
    if (w !== null) return done(w, `inferred:${rule}:${w}`);
  }
  return unknown;
}
