// The synthetic "acme" organization loaded into a real graph directory through the real source adapters (Jira, Azure DevOps, git, docs, Azure, Entra)
// with injected fakes, written by lib/sources/history-sink.ts and indexed by buildIndex. No network. Used by the history query tests.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FORMAT_VERSION, writeFormat } from '../../lib/store.ts';
import { buildIndex, INDEX_FILE } from '../../src/db.ts';
import { historySink } from '../../lib/sources/history-sink.ts';
import { createJiraSource } from '../../lib/sources/jira/index.ts';
import { adoSource } from '../../lib/sources/ado/index.ts';
import { createGitSource } from '../../lib/sources/git/index.ts';
import { createDocsSource } from '../../lib/sources/docs/index.ts';
import { azureSource } from '../../lib/sources/azure/index.ts';
import { entraSource } from '../../lib/sources/entra/index.ts';
import type { Source, SourceContext } from '../../lib/sources/port.ts';
import { buildAcmeRepos, ACME_ASOF } from './acme.ts';
import { newRepo } from '../sources-git-kit.ts';
import { adoWorld, ORG } from './ado-world.ts';
import { fakeArm } from './azure-arm-fake.ts';
import { doubleClient, jiraDouble, SITE } from '../sources-jira-double.ts';
import { acmeWorld } from '../sources-entra-world.ts';
import './account-home.ts';

const PROD = '875e4e61-beb3-4392-a4b7-f207d0a83614', NONPROD = '8c5f4ea9-4050-4861-a8d9-9a9f2d3178e8', CLASSIC = 'e6a859a0-c15a-4d32-a739-030dfc71b1e2';
const slugOf = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const ctx: SourceContext = { now: () => new Date(ACME_ASOF), person: (o) => `person:${slugOf(String(o.name ?? o.email ?? o.id ?? 'unknown'))}` };
const git = (cwd: string, ...a: string[]): string => execFileSync('git', a, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] });

export interface AcmeGraph { dir: string; counts: Record<string, number>; cleanup(): void }

/** Loads every acme source into a fresh graph directory, builds the index and returns the directory. `cleanup` removes it. */
export async function loadAcmeGraph(): Promise<AcmeGraph> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hquery-')), root = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-hquery-repos-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const sink = historySink(dir), counts: Record<string, number> = {};
  const clones = buildAcmeRepos(root);
  // the two repositories the ADO fixture lists with manifests only (the git fixtures hold acme-api and acme-web): cloned from those manifests so every repo pins its package
  const manifests = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/acme/ado/repo-manifests.json'), 'utf8')).byRepo as Record<string, Record<string, string>>;
  for (const name of ['acme-batch', 'acme-classic-portal']) git(newRepo(root, name, manifests[name]), 'remote', 'add', 'origin', `https://dev.azure.com/Acme/Platform/_git/${name}`);
  git(clones.api, 'remote', 'add', 'origin', 'https://dev.azure.com/Acme/Platform/_git/acme-api');
  git(clones.web, 'remote', 'add', 'origin', 'https://dev.azure.com/Acme/Platform/_git/acme-web');
  const entra = acmeWorld({ owners: true }), arm = fakeArm();
  const sources: Source[] = [
    createJiraSource({ client: doubleClient(jiraDouble()), siteUrl: SITE, tenant: 'acme' }),
    adoSource({ org: ORG, get: adoWorld().get }),
    createGitSource({ roots: [root] }),
    createDocsSource({ roots: [root] }),
    azureSource({ subscriptions: async () => [PROD, NONPROD, CLASSIC], client: () => arm, resolveRepo: (h) => ({ 'acme-api': 'azure-devops/acme/platform/acme-api', 'acme-batch': 'azure-devops/acme/platform/acme-batch' })[h] ?? null }),
    entraSource(entra.deps),
  ];
  for (const s of sources) for (const u of await s.plan(ctx)) { const r = await s.load(u, sink, ctx); counts[s.id] = (counts[s.id] ?? 0) + r.fetched; }
  buildIndex({ dir });
  return { dir, counts, cleanup: () => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); } };
}
export const acmeIndexFile = (dir: string): string => path.join(dir, INDEX_FILE);
