// Infrastructure that is described only by files of a repository: Terraform resources, Kubernetes manifests, Docker Compose services, and the deploy environments of CI
// workflows. Pure: file text in, resources out. Only names, types, images and host names are read; no value of a variable, secret or setting is ever stored.
export interface InfraResource { type: string; name: string; path: string; env: 'prod' | 'nonprod' | 'unknown'; hostnames: string[]; image?: string }

const MAX_PER_FILE = 500, NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, HOST = /^(?=.{1,253}$)(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/i, IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,199}$/;
const unquote = (s: string): string => s.trim().replace(/^["']|["']$/g, '');

/** `prod` or `nonprod` when a path segment or file name says so; `unknown` otherwise (never guessed). */
export function envOfPath(p: string): InfraResource['env'] {
  const parts = p.toLowerCase().split(/[/._-]+/);
  if (parts.some((x) => x === 'prod' || x === 'production')) return 'prod';
  return parts.some((x) => ['dev', 'develop', 'development', 'staging', 'stage', 'qa', 'test', 'uat', 'sandbox', 'preview', 'nonprod'].includes(x)) ? 'nonprod' : 'unknown';
}

function terraform(text: string): Array<{ type: string; name: string }> {
  const out: Array<{ type: string; name: string }> = [];
  for (const m of text.matchAll(/^[ \t]*(resource|module)[ \t]+"([A-Za-z0-9_-]{1,100})"(?:[ \t]+"([A-Za-z0-9_-]{1,100})")?[ \t]*\{/gm)) {
    if (m[1] === 'resource' && m[3] !== undefined) out.push({ type: `terraform:${m[2]}`, name: m[3] });
    else if (m[1] === 'module') out.push({ type: 'terraform:module', name: m[2] as string });
  }
  return out;
}

const K8S_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Service', 'Ingress', 'CronJob', 'Job', 'Namespace', 'HTTPRoute', 'Gateway']);
function kubernetes(text: string): Array<{ type: string; name: string; hostnames: string[]; image?: string }> {
  const out: Array<{ type: string; name: string; hostnames: string[]; image?: string }> = [];
  for (const doc of text.split(/^---[ \t]*$/m)) {
    const kind = /^kind:[ \t]*([A-Za-z]+)[ \t]*$/m.exec(doc)?.[1];
    if (kind === undefined || !K8S_KINDS.has(kind) || !/^apiVersion:/m.test(doc)) continue;
    const meta = /^metadata:[ \t]*\n((?:[ \t]+.*\n?|[ \t]*\n)*)/m.exec(doc)?.[1] ?? '';
    const indent = /^([ \t]+)\S/m.exec(meta)?.[1] ?? '  ';
    const name = new RegExp(`^${indent}name:[ \\t]*(\\S+)[ \\t]*$`, 'm').exec(meta)?.[1];
    if (name === undefined || !NAME.test(unquote(name))) continue;
    const hostnames = [...new Set([...doc.matchAll(/^[ \t]*(?:- )?host(?:name)?:[ \t]*(\S+)[ \t]*$/gm)].map((m) => unquote(m[1] as string)).filter((h) => HOST.test(h)))].slice(0, 50);
    const image = /^[ \t]*(?:- )?image:[ \t]*(\S+)[ \t]*$/m.exec(doc)?.[1], img = image === undefined ? undefined : unquote(image);
    out.push({ type: `kubernetes:${kind}`, name: unquote(name), hostnames, ...(img !== undefined && IMAGE.test(img) ? { image: img } : {}) });
  }
  return out;
}

function compose(text: string): Array<{ type: string; name: string; image?: string }> {
  const lines = text.split('\n'), out: Array<{ type: string; name: string; image?: string }> = [];
  let inside = false, indent = '', cur: { type: string; name: string; image?: string } | null = null;
  for (const l of lines) {
    if (/^services:[ \t]*$/.test(l)) { inside = true; indent = ''; continue; }
    if (!inside) continue;
    if (/^\S/.test(l)) { inside = false; continue; }
    const m = /^([ \t]+)([A-Za-z0-9_.-]{1,100}):[ \t]*$/.exec(l);
    if (m && (indent === '' || m[1] === indent)) { indent = m[1] as string; cur = { type: 'compose:service', name: m[2] as string }; out.push(cur); continue; }
    const im = /^[ \t]+image:[ \t]*(\S+)[ \t]*$/.exec(l);
    if (im && cur && IMAGE.test(unquote(im[1] as string))) cur.image = unquote(im[1] as string);
  }
  return out;
}

function workflow(text: string): Array<{ type: string; name: string; env: InfraResource['env'] }> {
  const names = new Set<string>();
  for (const m of text.matchAll(/^[ \t]+environment:[ \t]*(?:\n[ \t]+name:[ \t]*)?([A-Za-z][A-Za-z0-9_.-]{0,60})[ \t]*$/gm)) names.add(m[1] as string);
  return [...names].map((name) => ({ type: 'ci:environment', name, env: envOfPath(name) }));
}

/** The resources one file describes (none for a file that is not infrastructure); `path` is relative to its repository. */
export function infraOf(path: string, text: string): InfraResource[] {
  const base = path.split('/').pop() ?? '';
  let found: Array<{ type: string; name: string; hostnames?: string[]; image?: string; env?: InfraResource['env'] }> = [];
  if (/\.tf$/.test(base)) found = terraform(text);
  else if (/^(docker-)?compose(\.[a-z0-9_-]+)?\.ya?ml$/i.test(base)) found = compose(text);
  else if (/(^|\/)\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) found = workflow(text);
  else if (/\.ya?ml$/.test(base)) found = kubernetes(text);
  return found.slice(0, MAX_PER_FILE).filter((r) => NAME.test(r.name)).map((r) => ({ type: r.type, name: r.name, path, env: r.env ?? envOfPath(path), hostnames: r.hostnames ?? [], ...(r.image !== undefined ? { image: r.image } : {}) }));
}

/** True when a file path is worth reading for infrastructure. */
export const infraCandidate = (p: string): boolean => /\.(tf|ya?ml)$/i.test(p) && !/(^|\/)(node_modules|vendor|\.terraform|dist|build|coverage)\//.test(p);
