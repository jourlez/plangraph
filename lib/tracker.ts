// lib/tracker.ts: the tracker provider seam. Commands talk to a TrackerProvider (src/context.ts Ctx.tracker()), never to lib/jira.ts directly.
// Every networked member takes the Trust that src/jira-tenant.ts resolveTenant minted, refuses anything else with bad_config before any
// credential helper or request, and builds its client only for that trust's tenant. Only type imports from src/ (erased at runtime), no fs.
import { createJiraProvider } from './jira/provider.ts';
import type { Ctx } from '../src/context.ts';
import type { Trust } from '../src/jira-tenant.ts';
import type { Authorize, JiraWriter } from './jira/write.ts';
import type { JiraClient } from './jira/types.ts';
export { parseAuthorize } from './jira/write.ts';
export type { Authorize, JiraWriter, JiraClient };
import type { AuthMode, ImportResult, JiraCredentials, PullOptions, PullResult, RawImport, RawIssue, Snapshot } from './jira.ts';

export { siteTag, parseSnapshotJsonl, snapshotToJsonl, toLegacyMap } from './jira.ts';
export type { Snapshot, RawIssue, RawImport, PullOptions, PullResult, LegacyIssue } from './jira.ts';

/** The tracker settings of one project (the committed config block with the approved alias it names laid over it). */
export interface TrackerSettings { kind?: string; tenant?: string; auth?: { mode: AuthMode }; base_url?: string; cloud_id?: string; jql?: string; sprint_field?: string }

/** One tracker. The networked members (credentials, pull, fetchIssueText) need a minted Trust and use only its tenant. */
export interface TrackerProvider {
  readonly kind: string;
  tenantId(s: TrackerSettings): string;
  credentials(trust: Trust): Promise<JiraCredentials>;
  pull(trust: Trust, opts: PullOptions): Promise<PullResult>;
  importIssues(previous: Snapshot | null, input: RawImport | RawIssue[] | null, opts?: { sprintField?: string | undefined; now?: () => Date }): ImportResult;
  importSnapshot(previous: Snapshot | null, incoming: { issues?: unknown }, opts?: { now?: () => Date }): ImportResult;
  renderIssue(key: string, raw: RawIssue | null | undefined, opts?: { maxChars?: number }): string;
  fetchIssueText(trust: Trust, key: string, opts?: { maxChars?: number }): Promise<string>;
  /** The read-only client of the trusted site (the tracker writer's reads: a re-read before an update, a search by label, a user search). */
  readClient?(trust: Trust): Promise<JiraClient>;
  /** The writer of the trusted site: needs the separate write credential and the owner's `authorize` grant; without either every write is refused. */
  writer?(trust: Trust, authorize: Authorize | null): Promise<JiraWriter>;
}

/** What the provider may ask of src/jira-tenant.ts (which reads the registry and the committed settings; lib/ has no fs). */
export interface ProviderDeps {
  verifyTrust(t: unknown): t is Trust;
  credentialsFor(t: Trust): Promise<JiraCredentials>;
  /** the write credential (src/jira-tenant.ts writeCredentials): refused for an untrusted site and when none is set */
  writeCredentialsFor?(t: Trust): JiraCredentials;
  clientBaseFor(t: Trust): { auth: { mode?: unknown } | undefined; cloudId: unknown; baseUrl: string | undefined; dcHosts?: string[]; siteHosts?: string[] };
}

/** The known provider kinds: a frozen null-prototype object, read with Object.hasOwn. */
export const PROVIDERS: Readonly<Record<string, (ctx: Ctx, deps: ProviderDeps) => TrackerProvider>> = Object.freeze(Object.assign(Object.create(null) as Record<string, (ctx: Ctx, deps: ProviderDeps) => TrackerProvider>, { jira: createJiraProvider })); // as Record: Object.create(null) is typed object
