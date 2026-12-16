// A clone's remote url -> the repo id `<host>/<path>` (docs/HISTORY.md, kind repo). Pure. Credentials in a url (user, password, token) are dropped and
// never reach a row. Ids are lower case (Azure DevOps and GitHub names are not case sensitive); `name` keeps the spelling the remote uses.

export interface RepoIdentity { id: string; host: string; org?: string; project?: string; name: string; url?: string }

const dec = (s: string): string => { try { return decodeURIComponent(s); } catch { return s; } };
const clean = (s: string): string => dec(s).replace(/[\x00-\x1f\x7f]/g, '').trim();
const isLocalPath = (u: string): boolean => /^([A-Za-z]:[\\/]|\/|\.{1,2}[\\/]|\\\\)/.test(u) || u.startsWith('file:');

function parts(url: string): { host: string; path: string[] } | null {
  const u = url.trim();
  if (!u || isLocalPath(u)) return null;
  const m = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.*)$/.exec(u) ?? /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)(.+)$/.exec(u);
  if (!m) return null;
  return { host: (m[1] as string).toLowerCase(), path: ((m[2] as string).split(/[?#]/)[0] as string).split('/').filter(Boolean).map(clean).filter(Boolean) };
}
const noGit = (s: string): string => s.replace(/\.git$/i, '');

/** The identity of a clone from its `origin` url (undefined when it has no remote) and the name of its folder. */
export function repoIdentity(url: string | undefined, folder: string): RepoIdentity {
  const p = url ? parts(url) : null;
  const local = (): RepoIdentity => { const name = clean(folder) || 'repo'; return { id: `local/${name.toLowerCase()}`, host: 'local', name }; };
  if (!p || p.path.length === 0) return local();
  const { host, path } = p;
  const ado = (org: string, project: string, repo: string): RepoIdentity => ({
    id: `azure-devops/${org}/${project}/${repo}`.toLowerCase(), host: 'azure-devops', org, project, name: repo, url: `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}`,
  });
  if (host === 'dev.azure.com') {
    const g = path.indexOf('_git');
    if (g >= 1 && path[g + 1]) return ado(path[0] as string, g >= 2 ? (path[g - 1] as string) : (path[g + 1] as string), noGit(path[g + 1] as string));
    return local();
  }
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
    if (path[0] === 'v3' && path.length >= 4) return ado(path[1] as string, path[2] as string, noGit(path[3] as string));
    return local();
  }
  if (host.endsWith('.visualstudio.com')) {
    const g = path.indexOf('_git'), org = host.slice(0, -'.visualstudio.com'.length);
    if (g >= 0 && path[g + 1]) { const proj = path.slice(0, g).filter((s) => s.toLowerCase() !== 'defaultcollection'); return ado(org, proj.length ? (proj[proj.length - 1] as string) : (path[g + 1] as string), noGit(path[g + 1] as string)); }
    return local();
  }
  const segs = [...path.slice(0, -1), noGit(path[path.length - 1] as string)];
  const name = segs[segs.length - 1] as string, label = host === 'github.com' ? 'github' : host === 'gitlab.com' ? 'gitlab' : host;
  const org = segs.length > 1 ? segs.slice(0, -1).join('/') : undefined;
  return { id: `${label}/${segs.join('/')}`.toLowerCase(), host: label, ...(org ? { org } : {}), name, url: `https://${host}/${segs.map(encodeURIComponent).join('/')}` };
}
