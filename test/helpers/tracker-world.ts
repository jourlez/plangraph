// A fake tracker for the writer tests: a real HTTP server on 127.0.0.1 with an in-memory issue store, and a repository fixture whose command runs in
// process with a fetch that sends https://acme.atlassian.net to that server. Test credentials only; nothing here can reach a real site.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { trust } from '../../lib/fetch/trust.ts';
import { makeContext } from '../../src/context.ts';
import { main } from '../../src/cli.ts';
import { writePlanFile } from './plan-dir.ts';
import type { ContextOptions } from '../../src/context.ts';

const BRAIN = path.join(import.meta.dirname, '../../bin/plangraph');
const made: string[] = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
export const jl = (rows: object[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

export interface FakeIssue { /** the fields a create sent, as received */ raw?: Record<string, unknown>; key: string; summary: string; status: string; assignee: string | null; points: number | null; sprint: number | null; /** the whole sprint history, as Jira lists it */ sprints?: object[]; labels: string[]; updated: string; parent: string | null }
export interface Fake {
  /** createmeta fields marked required (id to display name) */ required: Map<string, string>;
  url: string; issues: Map<string, FakeIssue>; log: string[]; bodies: Array<{ method: string; path: string; body: unknown }>;
  /** the Nth write request (1-based, counting POST/PUT/DELETE) answers with this status instead of acting */
  failWrite: Map<number, number>;
  /** the next create is performed, then the connection is cut so the caller never sees the answer */
  dropNextCreate: boolean;
  /** the next N requests answer 429 with Retry-After 0 */
  rateLimit: number;
  clock: number;
  close(): Promise<void>;
}
export async function fakeTracker(seed: FakeIssue[] = []): Promise<Fake> {
  const issues = new Map(seed.map((i) => [i.key, i])), log: string[] = [], bodies: Fake['bodies'] = [];
  const f = { issues, log, bodies, required: new Map<string, string>(), failWrite: new Map<number, number>(), dropNextCreate: false, rateLimit: 0, clock: 0 } as Omit<Fake, 'url' | 'close'>;
  let next = 100, writes = 0;
  const stamp = (): string => new Date(Date.UTC(2026, 11, 10, 12, 0, ++f.clock)).toISOString();
  const issueJson = (i: FakeIssue) => ({ key: i.key, fields: { summary: i.summary, status: { name: i.status }, assignee: i.assignee ? { accountId: i.assignee } : null, updated: i.updated, customfield_10016: i.points, customfield_10020: i.sprints ?? (i.sprint === null ? [] : [{ id: i.sprint }]), parent: i.parent ? { key: i.parent } : undefined, labels: i.labels } });
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const method = String(req.method), u = new URL(String(req.url), 'http://x'), p = u.pathname;
      const body = data ? JSON.parse(data) as Record<string, any> : undefined;
      log.push(`${method} ${p}`); bodies.push({ method, path: p, body });
      const send = (status: number, j?: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(j === undefined ? '' : JSON.stringify(j)); };
      if (f.rateLimit > 0) { f.rateLimit--; res.writeHead(429, { 'retry-after': '0' }); res.end(); return; }
      const isWrite = method !== 'GET' && !p.endsWith('/search/jql');
      if (isWrite) { writes++; const bad = f.failWrite.get(writes); if (bad !== undefined) { send(bad, { errorMessages: ['boom'] }); return; } }
      if (method === 'GET' && p === '/rest/api/3/myself') return send(200, { accountId: 'acct-test', timeZone: 'UTC', active: true });
      if (method === 'POST' && p === '/rest/api/3/search/jql') {
        const m = /labels = "([^"]+)"/.exec(String(body?.jql ?? ''));
        const hits = [...issues.values()].filter((i) => m && i.labels.includes(m[1] as string)).map(issueJson);
        return send(200, { issues: hits, isLast: true });
      }
      let m: RegExpExecArray | null;
      if (method === 'GET' && (m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p))) { const i = issues.get(m[1] as string); return i ? send(200, issueJson(i)) : send(404, { errorMessages: ['no'] }); }
      if (method === 'POST' && p === '/rest/api/3/issue') {
        const fl = body?.fields ?? {}, key = `${fl.project?.key ?? 'ACME'}-${next++}`;
        issues.set(key, { key, summary: fl.summary, status: 'To Do', assignee: fl.assignee?.accountId ?? null, points: fl.customfield_10016 ?? null, sprint: fl.customfield_10020 ?? null, labels: fl.labels ?? [], raw: fl, updated: stamp(), parent: fl.parent?.key ?? null });
        if (f.dropNextCreate) { f.dropNextCreate = false; req.socket.destroy(); return; }
        return send(201, { id: String(next), key });
      }
      if (method === 'PUT' && (m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p))) {
        const i = issues.get(m[1] as string); if (!i) return send(404, {});
        const fl = body?.fields ?? {};
        if ('assignee' in fl) i.assignee = fl.assignee?.accountId ?? null;
        if ('customfield_10016' in fl) i.points = fl.customfield_10016;
        if ('customfield_10020' in fl) i.sprint = fl.customfield_10020;
        if ('parent' in fl) i.parent = fl.parent?.key ?? null;
        if ('summary' in fl) i.summary = fl.summary;
        i.updated = stamp(); return send(204);
      }
      if (method === 'DELETE' && (m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)$/.exec(p))) { issues.delete(m[1] as string); return send(204); }
      if (method === 'GET' && (m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/transitions$/.exec(p))) return send(200, { transitions: [{ id: '11', name: 'Finish', to: { name: 'Done' } }, { id: '21', name: 'Reopen', to: { name: 'To Do' } }] });
      if (method === 'POST' && (m = /^\/rest\/api\/3\/issue\/([A-Z]+-\d+)\/transitions$/.exec(p))) { const i = issues.get(m[1] as string); if (i) { i.status = body?.transition?.id === '11' ? 'Done' : 'To Do'; i.updated = stamp(); } return send(204); }
      if (method === 'GET' && p === '/rest/api/3/issue/createmeta/ACME/issuetypes') return send(200, { issueTypes: [{ id: '1', name: 'Task' }, { id: '2', name: 'Epic' }] });
      if (method === 'GET' && /^\/rest\/api\/3\/issue\/createmeta\/ACME\/issuetypes\/\d+$/.test(p)) return send(200, { fields: ['summary', 'issuetype', 'labels', 'assignee', 'parent', 'customfield_10016', 'customfield_10020', 'customfield_10045'].map((k) => ({ fieldId: k, ...(f.required.has(k) ? { required: true, name: f.required.get(k) } : {}) })) });
      if (method === 'GET' && p === '/rest/api/3/user/search') { const q = u.searchParams.get('query') ?? ''; return send(200, q === 'Ana' ? [{ accountId: 'acct-ana', displayName: 'Ana', active: true }] : q === 'Dup' ? [{ accountId: 'a1', displayName: 'Dup', active: true }, { accountId: 'a2', displayName: 'Dup', active: true }] : []); }
      send(404, { errorMessages: [`fake tracker: no such path ${p}`] });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return Object.assign(f, { url, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) }) as Fake;
}

export const seedIssue = (key: string, over: Partial<FakeIssue> = {}): FakeIssue => ({ key, summary: key, status: 'To Do', assignee: null, points: null, sprint: null, labels: [], updated: '2026-12-01T10:00:00.000Z', parent: null, ...over });
export const obsRow = (xid: string, f: Record<string, unknown>) => ({ links: [], fp: '0123456789abcdef', seen: '2026-12-02', sys: 'jira:acme', type: 'ticket', xid, fields: f });

export interface Repo { dir: string; plan: string; env: Record<string, string>; run(args: string[], fake: Fake | null, over?: Record<string, string | undefined>): Promise<{ code: number; out: string }> }
export interface RepoOpts {
  tasks?: object[]; obs?: object[]; xrefs?: object[]; users?: Record<string, string>; tracker?: Record<string, unknown> | null; links?: Record<string, unknown>; writeToken?: boolean; links_?: object[];
}
const AUTH = { operations: ['create', 'update', 'transition', 'delete'], projects: ['ACME'], max_changes: 50 };
const FIELDS = { sprint: 'customfield_10020', points: 'customfield_10016' };

/** A repository with a built graph, a trusted site and (optionally) the write credential. */
export function repoWith(o: RepoOpts = {}): Repo {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trkw-'))); made.push(dir);
  const base = { ...process.env, PLANGRAPH_DIR: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', CLAUDE_PLUGIN_DATA: path.join(dir, '.data') };
  const cli = (args: string[]) => spawnSync(process.execPath, [BRAIN, ...args], { cwd: dir, encoding: 'utf8', env: base });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  if (cli(['setup', 'init']).status !== 0) throw new Error('init failed');
  const plan = path.join(dir, '.plangraph');
  writePlanFile(plan, 'tickets.jsonl', jl(o.tasks ?? [{ key: 'sp:a', summary: 'Epic A', sp: 0 }, { key: 'sp:a/1', summary: 'Reports', epic: 'sp:a', sp: 5, owner: 'Ana', sprint: 3 }, { key: 'sp:a/2', summary: 'Billing', epic: 'sp:a', sp: 2, owner: 'Ana', sprint: 3 }]));
  if (o.xrefs?.length) writePlanFile(plan, 'xrefs.jsonl', jl(o.xrefs));
  fs.mkdirSync(path.join(plan, 'cache'), { recursive: true });
  if (o.obs?.length) fs.writeFileSync(path.join(plan, 'cache/jira.jsonl'), jl(o.obs));
  if (o.users) fs.writeFileSync(path.join(plan, 'cache/tracker-users.json'), JSON.stringify(o.users));
  const cfgFile = path.join(plan, 'config.json'), cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
  cfg.jira = { auth: { mode: 'site-token' }, base_url: 'https://acme.atlassian.net' };
  if (o.tracker !== null) cfg.tracker = { project: 'ACME', fields: FIELDS, authorize: AUTH, ...(o.tracker ?? {}) };
  if (o.links) cfg.links = o.links;
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  if (cli(['maintain', 'build']).status !== 0) throw new Error('build failed');
  const cfgDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-trkw-cfg-'))); made.push(cfgDir);
  const env: Record<string, string> = { PLANGRAPH_CONFIG_DIR: cfgDir, PLANGRAPH_JIRA_SITES: 'acme.atlassian.net', JIRA_EMAIL: 'ana@acme.example', JIRA_API_TOKEN: 'test-read-token', ...(o.writeToken === false ? {} : { PLANGRAPH_TRACKER_WRITE_TOKEN: 'test-write-token', PLANGRAPH_TRACKER_WRITE_EMAIL: 'ana@acme.example' }) };
  trust('jira:acme.atlassian.net', env);
  return {
    dir, plan, env,
    async run(args, fake, over = {}) {
      const out: string[] = [], real = globalThis.fetch;
      const fetch = async (url: string, init: RequestInit): Promise<Response> => {
        if (fake === null) throw new Error(`no request expected: ${url}`);
        return real(url.replace('https://acme.atlassian.net', fake.url), init);
      };
      const e = { ...env, ...over } as Record<string, string>;
      for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k];
      const code = await main(args, { io: { out: (l: string) => out.push(l), err: (l: string) => out.push(`ERR ${l}`), raw: (t: string) => out.push(t), outBlock: (l: string[]) => out.push(...l) } as never, env: e, cwd: dir, makeContext: (opts: ContextOptions) => makeContext({ ...opts, fetch, exec: async () => { throw new Error('no helper'); } }) });
      return { code: Number(code), out: out.join('\n') };
    },
  };
}
