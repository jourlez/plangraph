// lib/intent.ts: a deterministic word-list matcher that says whether a prompt asks about the plan graph. No model, no network; it never returns prompt text.
export type Intent = 'progress' | 'eta' | 'scope' | 'module' | 'ticket';
const CAP = 4000;
const words = (s: string): Set<string> => new Set(s.match(/[a-z]+/g) ?? []);
const has = (s: string, re: RegExp): boolean => re.test(s);

/** The intent of a prompt, or null (no match, empty, over 4,000 characters). `hasKey`: the prompt names a ticket key or a pg: URI. */
export function intentOf(prompt: string, hasKey: boolean): Intent | null {
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > CAP) return null;
  const p = prompt.toLowerCase(), w = words(p);
  const progressWord = ['progress', 'percent', 'done', 'complete', 'completed'].some((x) => w.has(x)) && !has(p, /\b(?:const|let|var)\s+(?:done|complete)\b|\bdone\s*=/);
  const howMuch = has(p, /\bhow (?:much|far)\b/);
  if (has(p, /\b(?:eta|how long|when will|when do we|deadline)\b/) || (w.has('finish') && (w.has('when') || w.has('until') || w.has('sprint'))) || has(p, /\buntil (?:we|it|the)\b.*\b(?:done|finish|ship|release)\b/)) return 'eta';
  if (['scope', 'creep', 'growth', 'grew'].some((x) => w.has(x)) || has(p, /\b(?:scope|work) (?:changed|added)\b|\bwhat (?:was )?added\b|\bchanged in scope\b/)) return 'scope';
  const perModule = has(p, /\b(?:per|each|every|all|by) (?:module|modules|area|areas|component|components|team|teams)\b/);
  if (!perModule && ['module', 'modules', 'area', 'areas', 'component', 'components', 'team', 'teams'].some((x) => w.has(x)) && (progressWord || howMuch || w.has('behind'))) return 'module';
  if (progressWord && (howMuch || w.has('percent') || w.has('progress') || has(p, /\bwhat(?:'s| is)? (?:done|complete)\b|\bhow .* (?:done|complete)\b/))) return 'progress';
  if (howMuch && (w.has('done') || w.has('complete') || w.has('progress'))) return 'progress';
  if (hasKey) return 'ticket';
  return null;
}
