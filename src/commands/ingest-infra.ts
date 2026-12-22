// plangraph ingest infra: the infrastructure the workspace's repositories describe in their files (Terraform, Kubernetes, Compose, CI environments), stored as `resource`
// rows of the history tier with a `deployed_as` edge from the repository, so `find`, `trace` and the completeness table see them. No credential, no network. --dry-run lists only.
import path from 'node:path';
import { commitFilesForKeys } from './evidence-io.ts';
import { openStore } from '../../lib/planstore.ts';
import { scanHistory, writeHistoryRows } from '../../lib/history/shards.ts';
import { makeGit } from '../../lib/gitsafe.ts';
import { slugOf } from '../../lib/graph/repo.ts';
import { readCapped } from '../../lib/jsonl.ts';
import { assertInside } from '../../lib/fsafe.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { infraCandidate, infraOf } from '../../lib/infra.ts';
import type { InfraResource } from '../../lib/infra.ts';
import { needBrain, fenceBlock } from './shared.ts';
import { workspaceRepos } from './workspace-repos.ts';
import { isRepoDir } from './repo.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

const MAX_FILES = 5000, FILE_BYTES = 1 << 20, SHOWN = 20;

async function infra(ctx: Ctx, args: Args<{ 'dry-run'?: boolean; exclude?: string[] }>): Promise<number> {
  needBrain(ctx);
  const dry = Boolean(args.values['dry-run']), out = ctx.io.out;
  const repos = [...(isRepoDir(ctx.root) ? [ctx.root] : []), ...workspaceRepos(ctx.root, ctx.dir, args.values.exclude ?? []).repos];
  if (!repos.length) { out('infra: no git repository here or below'); return 0; }
  const found: Array<InfraResource & { repo: string }> = [];
  let skipped = 0;
  for (const dir of repos) {
    const repo = slugOf(path.basename(dir)) ?? 'repo';
    let files: string[] = [];
    try { files = makeGit(dir)('ls-files', '-z').split('\0').filter((f) => f !== '' && infraCandidate(f)); } catch { out(`infra: ${oneLine(repo, 60)}: its files cannot be listed`); continue; }
    if (files.length > MAX_FILES) { skipped += files.length - MAX_FILES; files = files.slice(0, MAX_FILES); }
    for (const f of files) {
      let text = '';
      try { text = readCapped(assertInside(dir, path.join(dir, f)), FILE_BYTES, { follow: false }); } catch { skipped++; continue; }
      for (const r of infraOf(f, text)) found.push({ ...r, repo });
    }
  }
  const counts = new Map<string, number>();
  for (const r of found) counts.set(r.type.split(':')[0] as string, (counts.get(r.type.split(':')[0] as string) ?? 0) + 1);
  out(`infra: ${found.length} resource(s) in ${repos.length} repositor${repos.length === 1 ? 'y' : 'ies'}${[...counts].map(([k, n]) => `, ${k} ${n}`).join('')}${skipped ? `; ${skipped} file(s) not read` : ''}`);
  if (found.length) ctx.io.outBlock(fenceBlock('infra', found.slice(0, SHOWN).map((r) => oneLine(`${r.repo} ${r.type} ${r.name} ${r.hostnames.join(' ')}`, 200))));
  if (found.length > SHOWN) out(`${found.length - SHOWN} more not shown`);
  if (dry || !found.length) return 0;
  const seen = ctx.now().toISOString(), rows = new Map<string, object>(), edges = new Map<string, object>();
  // a ticket is linked to a resource by evidence only: a commit that names its key and changes the file that declares the resource
  const keys = new Set<string>();
  scanHistory(ctx.dir, 'work_item', (r) => { const k = String(r.id).replace(/^jira:/, ''); if (/^[A-Z][A-Z0-9_]*-\d+$/.test(k)) keys.add(k); });
  for (const x of openStore(ctx).readKind('xref', { defaults: false })) if (x.type === 'ticket' && typeof x.xid === 'string' && /^[A-Z][A-Z0-9_]*-\d+$/.test(x.xid)) keys.add(x.xid);
  const changed = new Map<string, Map<string, string[]>>(); // repo -> file -> keys
  let cut = '';
  for (const dir of repos) {
    const repo = slugOf(path.basename(dir)) ?? 'repo', got = commitFilesForKeys(dir, keys), byFile = new Map<string, string[]>();
    if (got.cut) cut = got.cut;
    for (const [k, files] of got.byKey) for (const f of files) byFile.set(f, [...(byFile.get(f) ?? []), k]);
    changed.set(repo, byFile);
  }
  let tickets = 0;
  for (const r of found) {
    const id = `repo:${r.repo}/${r.type}/${r.name}`;
    rows.set(id, { v: 1, kind: 'resource', id, src: { system: 'repo' }, provider: 'repo', account: r.repo, group: r.path, type: r.type, name: r.name, env: r.env, ...(r.hostnames.length ? { hostnames: r.hostnames } : {}), ...(r.image !== undefined ? { runtime: { stack: r.image } } : {}) });
    const eid = `deployed_as|repo:${r.repo}|${id}`;
    edges.set(eid, { v: 1, kind: 'edge', id: eid, src: { system: 'repo' }, type: 'deployed_as', from: `repo:${r.repo}`, to: id, evidence: [{ kind: 'file', ref: `${r.repo}:${r.path}` }], confidence: 'deterministic', confidence_history: [] });
    for (const k of changed.get(r.repo)?.get(r.path) ?? []) {
      const tid = `touches|jira:${k}|${id}`;
      if (!edges.has(tid)) tickets++;
      edges.set(tid, { v: 1, kind: 'edge', id: tid, src: { system: 'repo' }, type: 'touches', from: `jira:${k}`, to: id, evidence: [{ kind: 'commit', ref: `${r.repo}:${r.path}` }], confidence: 'deterministic', confidence_history: [] });
    }
  }
  writeHistoryRows(ctx.dir, 'resource', [...rows.values()] as never, { seen });
  writeHistoryRows(ctx.dir, 'edge', [...edges.values()] as never, { seen });
  out(`infra: ${rows.size} resource row(s) and ${edges.size} link(s) written, ${tickets} of them from tickets (a commit naming the key changed the file)${cut ? `; ${cut}` : ''}`);
  return 0;
}

export const commands: CommandMap = {
  'ingest infra': {
    run: infra as never, positionals: [0, 0], writes: 'text', guard: 'strict',
    options: { 'dry-run': { type: 'boolean' }, exclude: { type: 'string', multiple: true, missing: '--exclude needs a folder whose repositories are left out' } },
    summary: 'infrastructure the repositories describe (Terraform, Kubernetes, Compose, CI environments) as resource rows; --dry-run lists only',
  },
};
