// Which repositories and resources a text names. Pure. A name with a separator, a digit or a capital inside is distinctive and matches in prose; a plain
// word ("web", "orders") is a name only inside code marks. A name two things share links nothing, and a resource is named only by a distinctive name.
export interface Named { id: string; name: string; /** the resource type */ type?: string }

const RESOURCE = /^Microsoft\.(Web\/sites(\/slots)?|Sql\/servers(\/databases)?|Logic\/workflows|App\/(jobs|containerApps)|KeyVault\/vaults|Storage\/storageAccounts|DocumentDB\/databaseAccounts|ServiceBus\/namespaces)$/i;
const distinctive = (n: string): boolean => n.length >= 5 && (/[-_.0-9/]/.test(n) || /[a-z][A-Z]/.test(n));

/** One name per key; a key two ids claim is dropped. */
function unique(pairs: Iterable<readonly [string, string]>): Map<string, string> {
  const out = new Map<string, string | null>();
  for (const [k, id] of pairs) out.set(k, out.has(k) && out.get(k) !== id ? null : id);
  return new Map([...out].filter((e): e is [string, string] => e[1] !== null));
}

export function mentionMatcher(repos: readonly Named[], resources: readonly Named[]): (text: string) => Set<string> {
  // `Org.Area.Api` is also written `Area.Api`
  const names = repos.flatMap((r) => { const p = r.name.split('.'); return p.length >= 3 ? [r, { id: r.id, name: p.slice(1).join('.') }] : [r]; });
  const prose = unique(names.filter((r) => distinctive(r.name)).map((r) => [r.name.toLowerCase(), r.id] as const));
  const plain = unique(names.filter((r) => !distinctive(r.name)).map((r) => [r.name, r.id] as const));
  const live = unique(resources.filter((r) => distinctive(r.name) && RESOURCE.test(r.type ?? '')).map((r) => [r.name.toLowerCase(), r.id] as const));
  return (text) => {
    const out = new Set<string>();
    const look = (word: string): void => { const w = word.toLowerCase(), a = prose.get(w), b = live.get(w); if (a) out.add(a); if (b) out.add(b); };
    for (const m of text.matchAll(/[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?(?:\/[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)*/g)) {
      const parts = m[0].split('/');
      for (const p of parts) look(p);
      for (let i = 1; i < parts.length; i++) look(`${parts[i - 1]}/${parts[i]}`); // a deployment slot is `app/slot`
    }
    for (const m of text.matchAll(/`([^`\n]{1,200})`/g)) {
      const span = (m[1] as string).trim();
      if (span.startsWith('/') || span.includes('://')) continue;
      for (const p of span.split('/')) { const id = plain.get(p); if (id) out.add(id); }
    }
    return out;
  };
}
