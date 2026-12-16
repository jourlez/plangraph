// Redirect URI classification for the Entra source. Pure and deterministic: the same URI always gets the same answer, from the URI text alone.
// `hostKind` is the schema's `app_registration.redirect_uris[].host_kind` (docs/HISTORY.md); `hostEnv` is the environment the host name says it serves
// (prod, qa, dev, localhost, other). The schema enum has no environment values, so the environment travels in the row's extension `entra.redirects`.

export type HostKind = 'front-door' | 'custom-domain' | 'preview' | 'other';
export type HostEnv = 'prod' | 'qa' | 'dev' | 'localhost' | 'other';

/** Host-name suffixes of default platform names (an address the platform hands out, not one the organization owns). */
const PLATFORM_SUFFIXES = ['azurestaticapps.net', 'azurewebsites.net', 'azurecontainerapps.io', 'azureedge.net', 'vercel.app', 'netlify.app', 'pages.dev', 'github.io'] as const;
const DEV_TOKENS = new Set(['dev', 'develop', 'development', 'devtest', 'local']);
const QA_TOKENS = new Set(['qa', 'test', 'testing', 'staging', 'stage', 'stg', 'uat', 'sandbox', 'nonprod', 'preprod']);
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export interface ParsedUri { scheme: string; host: string; port: string; web: boolean }

/** The scheme, lower-case host (no brackets) and port of a redirect URI; null when it does not parse. `web` is true for http and https. */
export function parseRedirect(uri: string): ParsedUri | null {
  let u: URL;
  try { u = new URL(uri); } catch { return null; }
  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  return { scheme, host: u.hostname.toLowerCase().replace(/^\[|\]$/g, ''), port: u.port, web: scheme === 'http' || scheme === 'https' };
}

const isLocal = (h: string): boolean => h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || /^127(?:\.\d{1,3}){3}$/.test(h);
const onPlatform = (h: string): boolean => PLATFORM_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));

/**
 * The schema's host_kind. `other`: not an http(s) address, localhost, a loopback or numeric address, or a URI that does not parse.
 * `front-door`: an Azure Front Door name (azurefd.net). `preview`: a default platform name (static web apps, app service, container apps, and the like).
 * `custom-domain`: any other host name.
 */
export function hostKind(uri: string): HostKind {
  const p = parseRedirect(uri);
  if (p === null || !p.web || p.host === '' || isLocal(p.host) || IPV4.test(p.host) || p.host.includes(':')) return 'other';
  if (p.host === 'azurefd.net' || p.host.endsWith('.azurefd.net')) return 'front-door';
  if (onPlatform(p.host)) return 'preview';
  return 'custom-domain';
}

/**
 * The environment a redirect URI serves, by these rules in this order: localhost for local and loopback hosts; other for a URI that is not http(s), a numeric
 * address or one that does not parse; dev when a label of the host (split on dot, dash and underscore) is a dev word; qa when it is a test word;
 * other for a default platform name with no such word; prod for every remaining host name.
 */
export function hostEnv(uri: string): HostEnv {
  const p = parseRedirect(uri);
  if (p === null || !p.web || p.host === '') return 'other';
  if (isLocal(p.host)) return 'localhost';
  if (IPV4.test(p.host) || p.host.includes(':')) return 'other';
  const tokens = p.host.split(/[.\-_]/);
  if (tokens.some((t) => DEV_TOKENS.has(t))) return 'dev';
  if (tokens.some((t) => QA_TOKENS.has(t))) return 'qa';
  return onPlatform(p.host) ? 'other' : 'prod';
}

/** The host to show for a URI: `host` or `host:port`; the URI text itself (cut at 80 characters) when it does not parse. */
export function displayHost(uri: string): string {
  const p = parseRedirect(uri);
  if (p === null || p.host === '') return uri.slice(0, 80);
  return p.port === '' ? p.host : `${p.host}:${p.port}`;
}
