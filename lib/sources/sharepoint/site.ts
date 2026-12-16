// The address of a SharePoint site: a plain https address on a SharePoint host, read as {host, path}. Pure.
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 60);

export interface SiteAddress { host: string; segments: string[]; slug: string; apiPath: string }
/** A site address read as `{host, path}`, or null when it is not a plain https SharePoint site address. */
export function parseSite(url: string): SiteAddress | null {
  let u: URL;
  if (url.includes('..') || /%2e|%2f|%5c|\\/i.test(url)) return null; // checked on the text: URL() would resolve a `..` away
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.port !== '' || u.search !== '' || u.hash !== '') return null;
  const host = u.hostname.toLowerCase();
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.sharepoint\.(?:com|us|cn|de)$/.test(host)) return null;
  const segments = u.pathname.split('/').filter(Boolean).map((s) => { try { return decodeURIComponent(s); } catch { return ''; } });
  if (segments.length > 6 || segments.some((s) => !/^[\p{L}\p{N} ._~()-]{1,100}$/u.test(s) || s === '.' || s === '..')) return null;
  const tail = segments[0] !== undefined && /^(sites|teams|personal)$/i.test(segments[0]) ? segments.slice(1) : segments;
  return { host, segments, slug: slug(tail.join('-')) || 'root', apiPath: segments.length === 0 ? `/sites/${host}` : `/sites/${host}:/${segments.map(encodeURIComponent).join('/')}` };
}

