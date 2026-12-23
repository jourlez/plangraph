// Regenerates the "Production native sign-in clients" tables from history rows only: per directory, the sign-in apps with their client id, the redirect
// URI hosts with their host_kind and the user flows they are attached to. Pure: rows in, markdown out; no I/O, no clock, no source access.
import { escapePipes } from '../../sanitize.ts';
import { displayHost } from './classify.ts';

/** A row as stored (or as an adapter drafts it): only the fields the tables read are looked at. */
interface SigninRow { id: string; kind?: string; [field: string]: unknown }
export interface SigninRows {
  directory: readonly SigninRow[];
  app_registration: readonly SigninRow[];
  user_flow: readonly SigninRow[];
  /** the `in` edges (app in directory) tie an app to its directory */
  edge: readonly SigninRow[];
}
interface SigninOptions {
  /** the directory env to show; `null` shows every directory. Default `prod`. */
  env?: string | null;
  /** the heading text. Default `Production native sign-in clients`. */
  title?: string;
}

const by = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const cell = (s: string): string => escapePipes(s).replace(/[\r\n]+/g, ' ');
const live = (r: SigninRow): boolean => r.gone === undefined || r.gone === null;

/** Whether the app signs people in: it has a redirect URI or native sign-in is enabled. Apps that only expose an API are not clients. */
function isClient(a: SigninRow): boolean {
  const na = a.native_auth;
  return (Array.isArray(a.redirect_uris) && a.redirect_uris.length > 0) || (isObj(na) && na.enabled === true);
}

export function renderSignin(rows: SigninRows, opts: SigninOptions = {}): string {
  const env = opts.env === undefined ? 'prod' : opts.env, title = opts.title ?? 'Production native sign-in clients';
  const dirs = rows.directory.filter((d) => live(d) && text(d.status) !== 'retired' && (env === null || d.env === env)).sort((a, b) => by(text(a.name), text(b.name)) || by(a.id, b.id));
  const appsByDir = new Map<string, SigninRow[]>(), flowsByApp = new Map<string, string[]>();
  const appById = new Map(rows.app_registration.filter(live).map((a) => [a.id, a]));
  for (const e of rows.edge) if (e.type === 'in' && live(e)) { const a = appById.get(text(e.from)); if (a !== undefined) appsByDir.set(text(e.to), [...(appsByDir.get(text(e.to)) ?? []), a]); }
  for (const f of rows.user_flow.filter(live)) for (const a of Array.isArray(f.app_registrations) ? f.app_registrations : []) if (typeof a === 'string') flowsByApp.set(a, [...(flowsByApp.get(a) ?? []), text(f.name)]);

  const out: string[] = [`## ${title}`, ''];
  if (dirs.length === 0) out.push(env === null ? '_No directories._' : `_No directories with env ${env}._`, '');
  for (const d of dirs) {
    out.push(`### ${text(d.name)}`, '', `Tenant \`${text(d.tenant_id)}\`, ${text(d.directory_kind)}${d.brand ? `, brand ${text(d.brand)}` : ''}${d.readable === false ? ', not read' : ''}.`, '');
    const apps = (appsByDir.get(d.id) ?? []).filter(isClient).sort((a, b) => by(text(a.display_name), text(b.display_name)) || by(a.id, b.id));
    if (apps.length === 0) { out.push('_No sign-in clients._', ''); continue; }
    out.push('| App | Client id | Redirect URI hosts | Flows |', '|---|---|---|---|');
    for (const a of apps) {
      const seen = new Set<string>(), hosts: string[] = [];
      for (const u of (Array.isArray(a.redirect_uris) ? a.redirect_uris : []).filter(isObj)) { const h = `\`${displayHost(text(u.uri))}\` (${text(u.host_kind)})`; if (!seen.has(h)) { seen.add(h); hosts.push(h); } }
      hosts.sort(by);
      const flows = [...new Set(flowsByApp.get(a.id) ?? [])].sort(by);
      out.push(`| ${cell(text(a.display_name))} | \`${text(a.client_id)}\` | ${hosts.length > 0 ? hosts.join('<br>') : '-'} | ${flows.length > 0 ? cell(flows.join(', ')) : '-'} |`);
    }
    out.push('');
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}
