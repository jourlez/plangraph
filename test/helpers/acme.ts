// "acme": a small, deterministic, fully synthetic organization used to test adapters and the seven acceptance queries without any company data.
// Everything is derived from a fixed seed and the fixed clock ACME_ASOF; two runs give identical bytes.
//   buildAcme()            the whole world as plain objects (Jira, git plan, Azure DevOps, Azure, Entra-like directories)
//   renderAcmeFixture()    the world as a map of relative path -> JSON text (what is checked in under test/fixtures/acme)
//   writeAcmeFixture(dir)  writes that map
//   buildAcmeRepos(dir)    creates the two git repositories acme-api and acme-web under dir, with fixed author dates
//   computeExpected(world) the answers to the seven acceptance queries, computed from the world
// Files that no live API probe has confirmed carry a top-level "_shape": "assumed" so they can be replaced by recorded payloads.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

type O = Record<string, any>;

export const ACME_ASOF = '2026-06-15T00:00:00.000Z';
const T0 = Date.UTC(2026, 2, 2, 9, 0, 0); // day 0 = 2026-03-02 09:00 UTC
const DAY = 86400000;
const ASOF_DAY = Math.round((Date.parse(ACME_ASOF) - T0) / DAY); // 105
const dayMs = (d: number): number => T0 + Math.round(d * DAY);
const jdate = (ms: number): string => new Date(ms).toISOString().replace('Z', '+0000');
const isoZ = (ms: number): string => new Date(ms).toISOString();
const ymd = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** Small seeded generator (xmur-style hash into mulberry32). */
export function seeded(seed: string): () => number {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) { h = Math.imul(h ^ seed.charCodeAt(i), 3432918353); h = (h << 13) | (h >>> 19); }
  let a = h >>> 0;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const pick = <T>(r: () => number, xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
const sha1 = (s: string): string => createHash('sha1').update(s).digest('hex');
/** Deterministic GUID-shaped id for a seed string. */
export function guid(seed: string): string { const h = sha1(`acme:${seed}`); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; }
const fakeSha = (repo: string, n: number): string => sha1(`commit:${repo}:${n}`);
const keyParts = (k: string): [string, number] => { const i = k.lastIndexOf('-'); return [k.slice(0, i), Number(k.slice(i + 1))]; };
const keyCmp = (a: string, b: string): number => { const [pa, na] = keyParts(a), [pb, nb] = keyParts(b); return pa < pb ? -1 : pa > pb ? 1 : na - nb; };

// ---------------------------------------------------------------------------------------------------------------- people
export interface Person { id: string; kind: 'person' | 'bot' | 'external'; accountId: string; names: string[]; emails: string[] }
export const PEOPLE: Person[] = [
  { id: 'ana', kind: 'person', accountId: 'acme-acct-0001', names: ['Ana Torres', 'Ana M. Torres'], emails: ['ana.torres@acme.example', 'atorres@acme-mail.example'] },
  { id: 'ben', kind: 'person', accountId: 'acme-acct-0002', names: ['Ben Okafor'], emails: ['ben.okafor@acme.example'] },
  { id: 'chen', kind: 'person', accountId: 'acme-acct-0003', names: ['Chen Wei', 'Wei Chen'], emails: ['chen.wei@acme.example', 'cwei@acme-mail.example'] },
  { id: 'dara', kind: 'person', accountId: 'acme-acct-0004', names: ['Dara Novak'], emails: ['dara.novak@acme.example', 'dnovak@acme-mail.example'] },
  { id: 'eli', kind: 'person', accountId: 'acme-acct-0005', names: ['Eli Brandt'], emails: ['eli.brandt@acme.example'] },
  { id: 'bot', kind: 'bot', accountId: 'acme-acct-0090', names: ['acme-ci[bot]'], emails: ['ci-bot@acme.example'] },
  { id: 'pat', kind: 'external', accountId: 'acme-acct-0091', names: ['Pat Vendor'], emails: ['pat@vendor-corp.example'] },
];
const person = (id: string): Person => PEOPLE.find((p) => p.id === id)!;
const SITE = 'https://acme.atlassian.example';
const REST = `${SITE}/rest/api/3`;
const jiraUser = (id: string): O => {
  const p = person(id);
  return { self: `${REST}/user?accountId=${p.accountId}`, accountId: p.accountId, emailAddress: p.emails[0], avatarUrls: { '48x48': `https://avatar.acme.example/${p.id}/48.png`, '24x24': `https://avatar.acme.example/${p.id}/24.png` }, displayName: p.names[0], active: true, timeZone: 'America/New_York', accountType: p.kind === 'bot' ? 'app' : 'atlassian' };
};

// ---------------------------------------------------------------------------------------------------------------- ADF
const adfPara = (t: string): O => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });
export const adf = (paras: string[], heading?: string): O => ({ type: 'doc', version: 1, content: [...(heading ? [{ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: heading }] }] : []), ...paras.map(adfPara)] });
export const adfToMarkdown = (doc: O): string => (doc.content as O[]).map((n) => (n.type === 'heading' ? `## ${n.content[0].text}` : n.content.map((c: O) => c.text).join(''))).join('\n\n') + '\n';

// ---------------------------------------------------------------------------------------------------------------- Jira metadata
const STATUSES = [
  { id: '10000', name: 'To Do', cat: { id: 2, key: 'new', name: 'To Do', colorName: 'blue-gray' } },
  { id: '10001', name: 'In Progress', cat: { id: 4, key: 'indeterminate', name: 'In Progress', colorName: 'yellow' } },
  { id: '10002', name: 'In Review', cat: { id: 4, key: 'indeterminate', name: 'In Progress', colorName: 'yellow' } },
  { id: '10003', name: 'Done', cat: { id: 3, key: 'done', name: 'Done', colorName: 'green' } },
];
const statusObj = (name: string): O => {
  const s = STATUSES.find((x) => x.name === name)!;
  return { self: `${REST}/status/${s.id}`, description: '', iconUrl: `${SITE}/images/icons/status_${s.cat.key}.png`, name: s.name, id: s.id, statusCategory: { self: `${REST}/statuscategory/${s.cat.id}`, id: s.cat.id, key: s.cat.key, colorName: s.cat.colorName, name: s.cat.name } };
};
const ISSUE_TYPES: Record<string, O> = {
  Epic: { id: '10000', name: 'Epic', hierarchyLevel: 1, subtask: false },
  Story: { id: '10001', name: 'Story', hierarchyLevel: 0, subtask: false },
  Task: { id: '10002', name: 'Task', hierarchyLevel: 0, subtask: false },
  Bug: { id: '10003', name: 'Bug', hierarchyLevel: 0, subtask: false },
  'Sub-task': { id: '10004', name: 'Sub-task', hierarchyLevel: -1, subtask: true },
};
const issueTypeObj = (n: string): O => { const t = ISSUE_TYPES[n]!; return { self: `${REST}/issuetype/${t.id}`, id: t.id, description: '', iconUrl: `${SITE}/images/icons/${n.toLowerCase()}.png`, name: n, subtask: t.subtask, hierarchyLevel: t.hierarchyLevel }; };
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
const priorityObj = (n: string): O => ({ self: `${REST}/priority/${PRIORITIES.indexOf(n) + 1}`, iconUrl: `${SITE}/images/icons/priority_${n.toLowerCase()}.svg`, name: n, id: String(PRIORITIES.indexOf(n) + 1) });
const LINK_TYPES: Record<string, O> = {
  Blocks: { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
  Relates: { id: '10001', name: 'Relates', inward: 'relates to', outward: 'relates to' },
  Duplicate: { id: '10002', name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' },
};
const linkTypeObj = (n: string): O => ({ ...LINK_TYPES[n], self: `${REST}/issueLinkType/${LINK_TYPES[n]!.id}` });
const PROJECTS = [
  { id: '10001', key: 'ACME', name: 'Acme Platform', lead: 'ana', components: ['Api', 'Jobs', 'Docs'] },
  { id: '10002', key: 'WEB', name: 'Acme Web', lead: 'chen', components: ['Storefront', 'Checkout'] },
];
const componentObj = (proj: string, name: string): O => { const p = PROJECTS.find((x) => x.key === proj)!; const id = String(10100 + Number(p.id) * 10 + p.components.indexOf(name)); return { self: `${REST}/component/${id}`, id, name, description: `${name} component` }; };
const VERSIONS: Record<string, { name: string; startDay: number; releaseDay: number | null }[]> = {
  ACME: [{ name: '1.0.0', startDay: 0, releaseDay: 11 }, { name: '2.0.0', startDay: 12, releaseDay: 39 }, { name: '2.4.1', startDay: 40, releaseDay: 49 }, { name: '2.5.0', startDay: 50, releaseDay: null }],
  WEB: [{ name: '0.1.0', startDay: 28, releaseDay: 44 }, { name: '0.2.0', startDay: 45, releaseDay: 58 }, { name: '0.3.0', startDay: 59, releaseDay: null }],
};
const versionObj = (proj: string, name: string): O => {
  const i = VERSIONS[proj]!.findIndex((v) => v.name === name), v = VERSIONS[proj]![i]!, id = String(11000 + Number(PROJECTS.find((p) => p.key === proj)!.id) * 10 + i);
  return { self: `${REST}/version/${id}`, id, description: `${proj} release ${name}`, name, archived: false, released: v.releaseDay !== null && v.releaseDay <= ASOF_DAY, ...(v.releaseDay !== null ? { releaseDate: ymd(dayMs(v.releaseDay)) } : {}), startDate: ymd(dayMs(v.startDay)), projectId: Number(PROJECTS.find((p) => p.key === proj)!.id) };
};
interface SprintDef { id: number; name: string; boardId: number; startDay: number; endDay: number }
const sprintDefs = (): SprintDef[] => {
  const out: SprintDef[] = [];
  for (let k = 0; k < 9; k++) out.push({ id: 101 + k, name: `ACME Sprint ${k + 1}`, boardId: 1, startDay: k * 14, endDay: (k + 1) * 14 });
  for (let k = 0; k < 7; k++) out.push({ id: 201 + k, name: `WEB Sprint ${k + 1}`, boardId: 2, startDay: 28 + k * 14, endDay: 28 + (k + 1) * 14 });
  return out;
};
const sprintState = (s: SprintDef): string => (s.endDay <= ASOF_DAY ? 'closed' : s.startDay <= ASOF_DAY ? 'active' : 'future');
const sprintObj = (s: SprintDef): O => ({ id: s.id, name: s.name, state: sprintState(s), boardId: s.boardId, goal: '', startDate: jdate(dayMs(s.startDay)), endDate: jdate(dayMs(s.endDay)), ...(sprintState(s) === 'closed' ? { completeDate: jdate(dayMs(s.endDay) + 3600000) } : {}) });

// ---------------------------------------------------------------------------------------------------------------- Jira tickets
interface Spec {
  key: string; type: string; summary: string; status: string; assignee: string | null; reporter: string; priority: string; labels: string[]; components: string[];
  parent: string | null; points: number | null; createdDay: number; resolvedDay: number | null; paras: string[]; heading: string | null; movedFrom: string | null;
}
const VERBS = ['Add', 'Fix', 'Refactor', 'Document', 'Migrate', 'Remove', 'Harden', 'Tune'];
const NOUNS = ['invoice export', 'order sync', 'login redirect', 'price feed', 'audit log', 'health probe', 'cache layer', 'search filter', 'email template', 'batch scheduler', 'report page', 'webhook handler'];
const ASSIGNABLE = ['ana', 'ben', 'chen', 'dara', 'eli'];
const SPECIAL: Record<string, Partial<Spec>> = {
  'ACME-1': { type: 'Epic', summary: 'Platform modernisation', status: 'In Progress', assignee: 'ana' },
  'ACME-2': { type: 'Epic', summary: 'Customer notifications', status: 'In Progress', assignee: 'dara' },
  'WEB-1': { type: 'Epic', summary: 'Storefront refresh', status: 'In Progress', assignee: 'chen' },
  'ACME-5': { type: 'Story', summary: 'Upgrade acme.Services.Encryption to the 3.x line', status: 'In Progress', assignee: 'ana', labels: ['security', 'dependency'], components: ['Api'], priority: 'High', points: 8, parent: 'ACME-1', heading: 'Context', paras: ['The shared encryption package has a new key format in the 3.x line.', 'Goal: move the API to 3.x without a data migration; keep the pinned 2.x line until the beta is proven.'] },
  'ACME-6': { type: 'Sub-task', summary: 'Inventory callers of the encryption service', status: 'Done', assignee: 'dara', parent: 'ACME-5', components: ['Api'], paras: ['List every class that calls the encryption wrapper and note the key format it expects.'] },
  'ACME-7': { type: 'Sub-task', summary: 'Update unit tests for the new key format', status: 'In Progress', assignee: 'ben', parent: 'ACME-5', components: ['Api'], paras: ['Cover the dual-write path with tests.'] },
  'ACME-9': { type: 'Bug', summary: 'Decrypt errors return 500 on malformed payload', status: 'Done', assignee: 'ben', components: ['Api'], priority: 'High', paras: ['A truncated payload makes the API answer 500 instead of 422.'] },
  'ACME-12': { type: 'Story', summary: 'Export files at rest', status: 'Done', assignee: 'ben', parent: 'ACME-1', components: ['Jobs'], points: 5, paras: ['Exports must be written through the shared encryption service and carry a key id header.'] },
  'ACME-30': { type: 'Task', summary: 'Release train tracking', status: 'In Progress', assignee: 'eli', labels: ['release'], paras: ['Long-running tracking ticket; its history is deliberately long.'] },
  'ACME-33': { type: 'Story', summary: 'Document the key rotation runbook', status: 'To Do', assignee: 'dara', components: ['Docs'], paras: ['Write the Encryption key rotation runbook for operations.'] },
  'ACME-38': { type: 'Story', summary: 'Evaluate hardware key storage', status: 'To Do', assignee: null, components: ['Api'], paras: ['Compare managed hardware modules. Encryption keys must never leave the module.'] },
  'WEB-3': { type: 'Story', summary: 'Move browser token handling to a server-side session', status: 'Done', assignee: 'chen', labels: ['security'], components: ['Storefront'], points: 5, parent: 'WEB-1', priority: 'High', paras: ['Tokens must not live in browser storage. The API gets a session endpoint; the web client stops caching tokens.'] },
  'WEB-6': { type: 'Task', summary: 'Adopt the vendor icon set', status: 'Done', assignee: 'pat', components: ['Storefront'], paras: ['Vendor delivered the icon set; wire it into the storefront.'] },
  'WEB-8': { type: 'Story', summary: 'Refresh the checkout layout', status: 'In Progress', assignee: 'eli', components: ['Checkout'], parent: 'WEB-1', paras: ['New layout with responsive breakpoints.'] },
  'WEB-20': { type: 'Task', summary: 'Rotate the storefront session signing key', status: 'In Review', assignee: 'chen', components: ['Storefront'], paras: ['Rotate the signing key used for storefront sessions.'], movedFrom: 'ACME-17', createdDay: 22 },
};
const MOVED_FROM_GAP = 'ACME-17';

function buildSpecs(): Spec[] {
  const r = seeded('jira-specs');
  const keys: string[] = [];
  for (let n = 1; n <= 42; n++) if (`ACME-${n}` !== MOVED_FROM_GAP) keys.push(`ACME-${n}`);
  for (let n = 1; n <= 20; n++) keys.push(`WEB-${n}`);
  const specs: Spec[] = [];
  let lastStory: Record<string, string> = {};
  keys.forEach((key, i) => {
    const [proj, n] = keyParts(key);
    const sp = SPECIAL[key] ?? {};
    const type = sp.type ?? (n % 5 === 0 ? 'Sub-task' : n % 4 === 0 ? 'Bug' : n % 3 === 0 ? 'Task' : 'Story');
    const roll = r();
    const status = sp.status ?? (roll < 0.45 ? 'Done' : roll < 0.65 ? 'In Progress' : roll < 0.75 ? 'In Review' : 'To Do');
    const createdDay = sp.createdDay ?? (proj === 'ACME' ? Math.round(n * 1.3) : 26 + n * 3);
    const resolvedDay = status === 'Done' ? Math.min(createdDay + 2 + Math.floor(r() * 10), ASOF_DAY - 1) : null;
    const comps = PROJECTS.find((p) => p.key === proj)!.components;
    const summary = sp.summary ?? `${VERBS[i % 8]} ${NOUNS[(i * 7 + Math.floor(i / 8)) % 12]}`;
    const parent = sp.parent !== undefined ? sp.parent : type === 'Epic' ? null : type === 'Sub-task' ? (lastStory[proj] ?? null) : n % 6 === 0 ? null : (proj === 'ACME' ? (n % 2 ? 'ACME-1' : 'ACME-2') : 'WEB-1');
    if (type === 'Story') lastStory = { ...lastStory, [proj]: key };
    specs.push({
      key, type, summary, status,
      assignee: sp.assignee !== undefined ? sp.assignee : pick(r, ASSIGNABLE),
      reporter: pick(r, ASSIGNABLE), priority: sp.priority ?? pick(r, ['High', 'Medium', 'Medium', 'Low']),
      labels: sp.labels ?? (r() < 0.3 ? ['tech-debt'] : []), components: sp.components ?? [pick(r, comps)],
      parent, points: sp.points !== undefined ? sp.points : type === 'Story' || type === 'Bug' ? pick(r, [1, 2, 3, 5, 8]) : null,
      createdDay, resolvedDay, heading: sp.heading ?? null, movedFrom: sp.movedFrom ?? null,
      paras: sp.paras ?? [`${summary}.`, `Acceptance: behaviour verified on the test environment (${key}).`],
    });
  });
  return specs;
}

const LINKS: [string, string, string][] = [
  ['Blocks', 'ACME-5', 'WEB-3'], ['Relates', 'ACME-5', 'ACME-12'], ['Duplicate', 'ACME-34', 'ACME-9'], ['Relates', 'WEB-8', 'WEB-2'], ['Blocks', 'ACME-12', 'ACME-33'],
  ['Relates', 'WEB-20', 'ACME-5'], ['Blocks', 'WEB-2', 'WEB-5'], ['Duplicate', 'WEB-14', 'WEB-9'], ['Relates', 'ACME-20', 'ACME-26'], ['Blocks', 'ACME-3', 'ACME-8'], ['Relates', 'ACME-30', 'ACME-1'], ['Relates', 'ACME-16', 'WEB-20'],
];

// pull requests are declared here because Jira remote links and Azure DevOps both derive from them
interface PrSpec { id: number; repo: string; title: string; description: string; source: string; target: string; status: 'active' | 'completed' | 'abandoned'; author: string; createdDay: number; closedDay: number | null; reviewers: string[]; linked: string[]; threads: { by: string; day: number; text: string; status: 'active' | 'closed'; replies?: { by: string; text: string }[] }[]; lastCommit: number }
const PR_SPECS: PrSpec[] = [
  { id: 1, repo: 'acme-api', title: 'ACME-6: invoice export', description: 'Adds the invoice export. Closes ACME-6.', source: 'feature/ACME-6-invoice-export', target: 'main', status: 'completed', author: 'dara', createdDay: 6, closedDay: 7, reviewers: ['ana'], linked: ['ACME-6'], threads: [{ by: 'ana', day: 6, text: 'Please add a test for the empty export.', status: 'closed', replies: [{ by: 'dara', text: 'Added.' }] }], lastCommit: 7 },
  { id: 2, repo: 'acme-api', title: 'ACME-12: export files at rest', description: 'Writes exports through the shared encryption service. Refs ACME-12.', source: 'feature/ACME-12-export-at-rest', target: 'main', status: 'completed', author: 'ben', createdDay: 17, closedDay: 21, reviewers: ['ana', 'chen'], linked: ['ACME-12'], threads: [{ by: 'chen', day: 18, text: 'Is the key id header optional for old clients?', status: 'closed', replies: [{ by: 'ben', text: 'Yes, old clients ignore it.' }] }, { by: 'ana', day: 19, text: 'Looks good once the header is added.', status: 'closed' }], lastCommit: 17 },
  { id: 3, repo: 'acme-api', title: 'ACME-9: map decrypt errors to 422', description: 'Maps malformed payload errors from the encryption wrapper to 422. Fixes ACME-9.', source: 'bugfix/ACME-9-decrypt-422', target: 'main', status: 'completed', author: 'ana', createdDay: 17, closedDay: 18, reviewers: ['ben'], linked: ['ACME-9'], threads: [], lastCommit: 15 },
  { id: 4, repo: 'acme-api', title: 'ACME-27: guard null customer id', description: 'Hotfix. Fixes ACME-27.', source: 'hotfix/ACME-27-null-guard', target: 'main', status: 'completed', author: 'ben', createdDay: 38, closedDay: 41, reviewers: ['ana'], linked: ['ACME-27'], threads: [{ by: 'ana', day: 40, text: 'Please add a regression test.', status: 'closed' }], lastCommit: 29 },
  { id: 5, repo: 'acme-api', title: 'WEB-3: session endpoint for the web client', description: 'Server-side session endpoint. Part of WEB-3, see ADR 0003.', source: 'feature/WEB-3-session-endpoint', target: 'main', status: 'completed', author: 'ana', createdDay: 33, closedDay: 34, reviewers: ['chen'], linked: ['WEB-3'], threads: [{ by: 'chen', day: 34, text: 'Session lifetime should come from configuration.', status: 'closed', replies: [{ by: 'ana', text: 'Done in the last commit.' }] }], lastCommit: 25 },
  { id: 6, repo: 'acme-web', title: 'WEB-3: server-side session tokens', description: 'Removes browser token storage. Depends on ACME-5 for the encryption helper. Closes WEB-3.', source: 'feature/WEB-3-token-storage', target: 'main', status: 'completed', author: 'chen', createdDay: 36, closedDay: 43, reviewers: ['ana', 'eli'], linked: ['WEB-3', 'ACME-5'], threads: [{ by: 'ana', day: 41, text: 'The encryption helper is only in the beta for now; keep it behind the flag.', status: 'closed', replies: [{ by: 'chen', text: 'Flag added.' }] }, { by: 'eli', day: 42, text: 'No more local storage reads. Good.', status: 'closed' }], lastCommit: 11 },
  { id: 7, repo: 'acme-api', title: 'ACME-5: encryption 3.x key format (beta)', description: 'Draft of the 3.x upgrade behind a feature flag. Refs ACME-5. Not for merge until the vendor note arrives.', source: 'feature/ACME-5-encryption-v3', target: 'main', status: 'active', author: 'ana', createdDay: 42, closedDay: null, reviewers: ['ben', 'dara'], linked: ['ACME-5', 'ACME-7'], threads: [{ by: 'ben', day: 44, text: 'Dual-write must be removable; add a TODO with the ticket.', status: 'active', replies: [{ by: 'ana', text: 'Will do after the vendor note.' }] }, { by: 'dara', day: 46, text: 'Pinning 2.4.1 on main is the safe choice for now.', status: 'closed' }], lastCommit: 35 },
  { id: 8, repo: 'acme-web', title: 'WEB-8: checkout layout refresh', description: 'Responsive layout. Refs WEB-8.', source: 'feature/WEB-8-ui-refresh', target: 'main', status: 'active', author: 'eli', createdDay: 50, closedDay: null, reviewers: ['chen'], linked: ['WEB-8'], threads: [{ by: 'chen', day: 55, text: 'Please check the 320px breakpoint.', status: 'active' }], lastCommit: 20 },
  { id: 9, repo: 'acme-web', title: 'WEB-2: product grid focus fix', description: 'Keyboard focus fix. Fixes WEB-2.', source: 'bugfix/WEB-2-focus', target: 'main', status: 'completed', author: 'dara', createdDay: 33, closedDay: 34, reviewers: ['eli'], linked: ['WEB-2'], threads: [], lastCommit: 5 },
  { id: 10, repo: 'acme-api', title: 'ACME-31: backport log fix to 2.4', description: 'Backport. Refs ACME-31.', source: 'release/2.4', target: 'main', status: 'abandoned', author: 'ben', createdDay: 50, closedDay: 53, reviewers: ['ana'], linked: ['ACME-31'], threads: [{ by: 'ana', day: 51, text: 'Superseded by the next release.', status: 'closed' }], lastCommit: 37 },
  { id: 11, repo: 'acme-batch', title: 'ACME-8: retry policy for batch calls', description: 'Refs ACME-8.', source: 'feature/ACME-8-retry', target: 'main', status: 'completed', author: 'dara', createdDay: 14, closedDay: 15, reviewers: ['ben'], linked: ['ACME-8'], threads: [], lastCommit: 3 },
];

interface Comment { id: string; by: string; day: number; text: string }
const GENERIC_COMMENTS = ['Picked this up, starting tomorrow.', 'Blocked on review, pinging the owner.', 'Verified on the test environment.', 'Linked the pull request.', 'Needs a follow-up ticket for the docs.', 'Moved to the next sprint.', 'Reproduced locally.', 'Estimate updated after the call.'];
const COMMENT_SCRIPTS: Record<string, { by: string; text: string }[]> = {
  'ACME-5': [
    { by: 'ana', text: 'Scoping the upgrade: the encryption package has a new key format in 3.x.' },
    { by: 'dara', text: 'Inventory done, six call sites. Details in the sub-task.' },
    { by: 'ana', text: 'Decision: keep acme.Services.Encryption pinned at 2.4.1 on main until the 3.x line is stable.' },
    { by: 'ben', text: 'Opened the draft pull request against acme-api, see the link on this ticket.' },
    { by: 'bot', text: 'Build 1042 succeeded for branch feature/ACME-5-encryption-v3.' },
    { by: 'ana', text: 'Waiting on the vendor note about the key-rotation API.' },
  ],
  'ACME-9': [
    { by: 'ben', text: 'Reproduced with a truncated payload.' },
    { by: 'ana', text: 'Root cause is in the Encryption wrapper: decrypt errors are not mapped.' },
    { by: 'ben', text: 'Fix merged, closing after verification.' },
  ],
  'WEB-3': [
    { by: 'chen', text: 'The server-side session needs the encryption library, which depends on ACME-5.' },
    { by: 'ana', text: 'Decision: keep tokens out of browser storage, see ADR 0003.' },
    { by: 'eli', text: 'Pull request is up for review.' },
    { by: 'chen', text: 'QA signed off on the test environment.' },
  ],
};

export interface AcmeJira {
  site: string; projects: O; boards: O; sprints: O; versions: O; statuses: O; workflows: O; fields: O; linkTypes: O;
  issues: Record<string, O>; comments: Record<string, O>; commentMarkdown: Record<string, Record<string, string>>; changelogs: Record<string, O[]>;
  remotelinks: Record<string, O[]>; worklogs: Record<string, O>; movedKeys: { from: string; to: string; issueId: string }[]; order: string[];
}

export function buildJira(): AcmeJira {
  const specs = buildSpecs();
  const byKey = new Map(specs.map((s) => [s.key, s]));
  const sorted = [...specs].sort((a, b) => a.createdDay - b.createdDay || keyCmp(a.key, b.key));
  const idOf = new Map(sorted.map((s, i) => [s.key, String(20001 + i)]));
  const sprints = sprintDefs();
  const sprintsFor = (s: Spec): SprintDef[] => {
    if (s.type === 'Epic' || s.type === 'Sub-task') return [];
    const boardId = s.key.startsWith('ACME') ? 1 : 2, end = s.resolvedDay ?? ASOF_DAY;
    if (s.status === 'To Do' && s.createdDay < ASOF_DAY - 28) return [];
    return sprints.filter((p) => p.boardId === boardId && p.startDay <= end && p.endDay > s.createdDay).slice(-2);
  };
  const brief = (s: Spec): O => ({ id: idOf.get(s.key), key: s.key, self: `${REST}/issue/${idOf.get(s.key)}`, fields: { summary: s.summary, status: statusObj(s.status), priority: priorityObj(s.priority), issuetype: issueTypeObj(s.type) } });
  const linkIds = LINKS.map((_, i) => String(40001 + i));
  const issues: Record<string, O> = {}, comments: Record<string, O> = {}, commentMarkdown: Record<string, Record<string, string>> = {}, changelogs: Record<string, O[]> = {}, remotelinks: Record<string, O[]> = {}, worklogs: Record<string, O> = {};
  let commentSeq = 70001, historySeq = 30001;
  const r = seeded('jira-details');

  for (const s of sorted) {
    const proj = keyParts(s.key)[0], id = idOf.get(s.key)!, created = dayMs(s.createdDay), resolved = s.resolvedDay === null ? null : dayMs(s.resolvedDay);
    const sp = sprintsFor(s);
    // comments
    const script = COMMENT_SCRIPTS[s.key];
    const n = script ? script.length : s.type === 'Epic' ? 1 : Math.floor(r() * 4);
    const cs: Comment[] = [];
    for (let i = 0; i < n; i++) {
      const by = script ? script[i]!.by : pick(r, ASSIGNABLE);
      cs.push({ id: String(commentSeq++), by, day: s.createdDay + 0.2 + i * 0.7, text: script ? script[i]!.text : pick(r, GENERIC_COMMENTS) });
    }
    const commentList = cs.map((c) => ({ self: `${REST}/issue/${id}/comment/${c.id}`, id: c.id, author: jiraUser(c.by), body: adf([c.text]), updateAuthor: jiraUser(c.by), created: jdate(dayMs(c.day)), updated: jdate(dayMs(c.day)), jsdPublic: true }));
    if (cs.length) { comments[s.key] = { startAt: 0, maxResults: 100, total: cs.length, comments: commentList }; commentMarkdown[s.key] = Object.fromEntries(cs.map((c) => [c.id, `${c.text}\n`])); }
    // changelog
    const hist: O[] = [];
    const add = (day: number, by: string, items: O[]) => hist.push({ id: String(historySeq++), author: jiraUser(by), created: jdate(dayMs(day)), items });
    const statusItem = (from: string, to: string): O => ({ field: 'status', fieldtype: 'jira', fieldId: 'status', from: STATUSES.find((x) => x.name === from)!.id, fromString: from, to: STATUSES.find((x) => x.name === to)!.id, toString: to });
    if (s.key === 'ACME-30') {
      for (let i = 0; i < 130; i++) {
        const day = s.createdDay + i * 0.25;
        if (i % 2 === 0) add(day, 'eli', [i % 4 === 0 ? statusItem('To Do', 'In Progress') : statusItem('In Progress', 'To Do')]);
        else add(day, 'eli', [{ field: 'labels', fieldtype: 'jira', fieldId: 'labels', from: null, fromString: `release train-${i - 2}`.trim(), to: null, toString: `release train-${i}` }]);
      }
    } else {
      if (s.assignee) add(s.createdDay + 0.1, s.reporter, [{ field: 'assignee', fieldtype: 'jira', fieldId: 'assignee', from: null, fromString: null, to: person(s.assignee).accountId, toString: person(s.assignee).names[0] }]);
      if (s.points !== null) add(s.createdDay + 0.2, s.reporter, [{ field: 'Story Points', fieldtype: 'custom', fieldId: 'customfield_10026', from: null, fromString: null, to: null, toString: String(s.points) }]);
      if (sp.length) add(s.createdDay + 0.3, s.reporter, [{ field: 'Sprint', fieldtype: 'custom', fieldId: 'customfield_10020', from: '', fromString: '', to: sp.map((p) => p.id).join(', '), toString: sp.map((p) => p.name).join(', ') }]);
      if (s.status !== 'To Do') add(s.createdDay + 1, s.assignee ?? s.reporter, [statusItem('To Do', 'In Progress')]);
      if (s.status === 'In Review' || s.status === 'Done') add(s.createdDay + 2.5, s.assignee ?? s.reporter, [statusItem('In Progress', 'In Review')]);
      if (s.status === 'Done') add(s.resolvedDay!, s.assignee ?? s.reporter, [statusItem('In Review', 'Done'), { field: 'resolution', fieldtype: 'jira', fieldId: 'resolution', from: null, fromString: null, to: '10000', toString: 'Done' }]);
      if (s.movedFrom) { add(s.createdDay + 0.05, 'ana', [{ field: 'Key', fieldtype: 'jira', fieldId: 'key', from: null, fromString: s.movedFrom, to: null, toString: s.key }, { field: 'project', fieldtype: 'jira', fieldId: 'project', from: '10001', fromString: 'Acme Platform', to: '10002', toString: 'Acme Web' }]); hist.sort((a, b) => (a.created < b.created ? -1 : 1)); }
    }
    changelogs[s.key] = hist;
    // worklogs
    if (s.status !== 'To Do' && s.type !== 'Epic' && r() < 0.3) {
      const wl = [0, 1].slice(0, 1 + Math.floor(r() * 2)).map((i) => ({ self: `${REST}/issue/${id}/worklog/${90001 + Number(id) * 3 + i}`, author: jiraUser(s.assignee ?? s.reporter), updateAuthor: jiraUser(s.assignee ?? s.reporter), comment: adf(['Worked on it.']), created: jdate(dayMs(s.createdDay + 1 + i)), updated: jdate(dayMs(s.createdDay + 1 + i)), started: jdate(dayMs(s.createdDay + 1 + i) - 3600000), timeSpent: `${2 + i}h`, timeSpentSeconds: (2 + i) * 3600, id: String(90001 + Number(id) * 3 + i), issueId: id }));
      worklogs[s.key] = { startAt: 0, maxResults: 5000, total: wl.length, worklogs: wl };
    }
    // remote links (from pull requests and one wiki page)
    const rl: O[] = [];
    for (const pr of PR_SPECS.filter((p) => p.linked.includes(s.key))) rl.push({ id: 50000 + pr.id * 10 + rl.length, self: `${REST}/issue/${id}/remotelink/${50000 + pr.id * 10 + rl.length}`, globalId: `ado-pr-${pr.id}`, application: { type: 'com.acme.devops', name: 'Azure DevOps' }, relationship: 'pull request', object: { url: `https://dev.azure.com/acme/platform/_git/${pr.repo}/pullrequest/${pr.id}`, title: pr.title, icon: {} } });
    if (s.key === 'ACME-5') rl.push({ id: 59001, self: `${REST}/issue/${id}/remotelink/59001`, globalId: 'wiki-encryption-upgrade', application: { type: 'com.atlassian.confluence', name: 'Confluence' }, relationship: 'mentioned in', object: { url: `${SITE}/wiki/spaces/ENG/pages/1001/Encryption+upgrade+notes`, title: 'Encryption upgrade notes', icon: {} } });
    if (rl.length) remotelinks[s.key] = rl;
    // issue links
    const issuelinks: O[] = [];
    LINKS.forEach(([t, o, i], k) => {
      if (o === s.key) issuelinks.push({ id: linkIds[k], type: linkTypeObj(t), outwardIssue: brief(byKey.get(i)!) });
      if (i === s.key) issuelinks.push({ id: linkIds[k], type: linkTypeObj(t), inwardIssue: brief(byKey.get(o)!) });
    });
    const subtasks = specs.filter((x) => x.parent === s.key && x.type === 'Sub-task').map(brief);
    const fix = resolved !== null ? VERSIONS[proj]!.find((v) => v.releaseDay !== null && dayMs(v.releaseDay) >= resolved) : null;
    const attachments: O[] = [];
    if (['ACME-5', 'ACME-9', 'WEB-3', 'WEB-8', 'ACME-12'].includes(s.key)) {
      const defs = s.key === 'WEB-8' ? [['mockup.png', 'image/png', 48211], ['walkthrough.mp4', 'video/mp4', 3145728]] : s.key === 'ACME-9' ? [['trace.txt', 'text/plain', 2310], ['failure.png', 'image/png', 20311]] : [['notes.txt', 'text/plain', 1204], ['diagram.png', 'image/png', 30122]];
      defs.forEach(([fn, mt, size], i) => { attachments.push({ self: `${REST}/attachment/${60001 + Number(id) * 2 + i}`, id: String(60001 + Number(id) * 2 + i), filename: fn, author: jiraUser(s.reporter), created: jdate(created + 3600000 * (i + 1)), size, mimeType: mt, content: `${SITE}/rest/api/3/attachment/content/${60001 + Number(id) * 2 + i}`, ...(String(mt).startsWith('image') ? { thumbnail: `${SITE}/rest/api/3/attachment/thumbnail/${60001 + Number(id) * 2 + i}` } : {}) }); });
    }
    const lastTouch = Math.max(created, ...(hist.length ? [Date.parse(hist[hist.length - 1]!.created.replace('+0000', 'Z'))] : [0]), ...cs.map((c) => dayMs(c.day)));
    issues[s.key] = {
      expand: 'renderedFields,names,schema,operations,editmeta,changelog,versionedRepresentations', id, self: `${REST}/issue/${id}`, key: s.key,
      _markdown: { description: md(s) },
      fields: {
        summary: s.summary, description: adf(s.paras, s.heading ?? undefined), issuetype: issueTypeObj(s.type),
        project: { self: `${REST}/project/${PROJECTS.find((p) => p.key === proj)!.id}`, id: PROJECTS.find((p) => p.key === proj)!.id, key: proj, name: PROJECTS.find((p) => p.key === proj)!.name, projectTypeKey: 'software', simplified: false },
        status: statusObj(s.status), statuscategorychangedate: jdate(resolved ?? created), resolution: resolved === null ? null : { self: `${REST}/resolution/10000`, id: '10000', description: 'Work has been completed.', name: 'Done' },
        resolutiondate: resolved === null ? null : jdate(resolved), priority: priorityObj(s.priority),
        assignee: s.assignee ? jiraUser(s.assignee) : null, reporter: jiraUser(s.reporter), creator: jiraUser(s.reporter),
        labels: s.labels, components: s.components.map((c) => componentObj(proj, c)),
        fixVersions: fix ? [versionObj(proj, fix.name)] : [], versions: s.type === 'Bug' ? [versionObj(proj, VERSIONS[proj]![0]!.name)] : [],
        ...(s.parent ? { parent: { id: idOf.get(s.parent), key: s.parent, self: `${REST}/issue/${idOf.get(s.parent)}`, fields: { summary: byKey.get(s.parent)!.summary, status: statusObj(byKey.get(s.parent)!.status), priority: priorityObj(byKey.get(s.parent)!.priority), issuetype: issueTypeObj(byKey.get(s.parent)!.type) } } } : {}),
        subtasks, issuelinks, attachment: attachments,
        customfield_10020: sp.length ? sp.map(sprintObj) : null, customfield_10026: s.points,
        comment: cs.length ? comments[s.key] : { comments: [], self: `${REST}/issue/${id}/comment`, maxResults: 0, total: 0, startAt: 0 },
        worklog: worklogs[s.key] ?? { startAt: 0, maxResults: 20, total: 0, worklogs: [] },
        watches: { self: `${REST}/issue/${s.key}/watchers`, watchCount: 1 + (Number(id) % 4), isWatching: false },
        votes: { self: `${REST}/issue/${s.key}/votes`, votes: 0, hasVoted: false },
        progress: { progress: 0, total: 0 }, aggregateprogress: { progress: 0, total: 0 }, workratio: -1, timetracking: {}, duedate: null,
        created: jdate(created), updated: jdate(lastTouch),
      },
    };
  }
  const projects = { _shape: 'jira-rest-v3', values: PROJECTS.map((p) => ({ self: `${REST}/project/${p.id}`, id: p.id, key: p.key, name: p.name, projectTypeKey: 'software', simplified: false, style: 'classic', lead: jiraUser(p.lead), components: p.components.map((c) => componentObj(p.key, c)), issueTypes: Object.keys(ISSUE_TYPES).map(issueTypeObj) })), total: 2, isLast: true };
  const boards = { maxResults: 50, startAt: 0, total: 2, isLast: true, values: [{ id: 1, self: `${SITE}/rest/agile/1.0/board/1`, name: 'ACME board', type: 'scrum', location: { projectId: 10001, projectKey: 'ACME', displayName: 'Acme Platform' } }, { id: 2, self: `${SITE}/rest/agile/1.0/board/2`, name: 'WEB board', type: 'scrum', location: { projectId: 10002, projectKey: 'WEB', displayName: 'Acme Web' } }] };
  const sprintsOut = { '1': { maxResults: 50, startAt: 0, isLast: true, values: sprints.filter((s) => s.boardId === 1).map((s) => ({ ...sprintObj(s), self: `${SITE}/rest/agile/1.0/sprint/${s.id}`, originBoardId: 1 })) }, '2': { maxResults: 50, startAt: 0, isLast: true, values: sprints.filter((s) => s.boardId === 2).map((s) => ({ ...sprintObj(s), self: `${SITE}/rest/agile/1.0/sprint/${s.id}`, originBoardId: 2 })) } };
  const versions = Object.fromEntries(Object.keys(VERSIONS).map((p) => [p, VERSIONS[p]!.map((v) => versionObj(p, v.name))]));
  const statuses = Object.fromEntries(PROJECTS.map((p) => [p.key, Object.keys(ISSUE_TYPES).map((t) => ({ self: `${REST}/issuetype/${ISSUE_TYPES[t]!.id}`, id: ISSUE_TYPES[t]!.id, name: t, subtask: ISSUE_TYPES[t]!.subtask, statuses: STATUSES.map((s) => statusObj(s.name)) }))]));
  // GET /rest/api/3/workflows/search: statuses are listed once and the workflows refer to them
  const ref = (id: string): string => guid(`status:${id}`), category: Record<string, string> = { new: 'TODO', indeterminate: 'IN_PROGRESS', done: 'DONE' };
  const workflows = { isLast: true, statuses: STATUSES.map((s) => ({ id: s.id, name: s.name, statusReference: ref(s.id), statusCategory: category[s.cat.key]! })), values: PROJECTS.map((p) => ({ id: guid(`workflow:${p.key}`), name: `${p.key} workflow`, description: '', scope: { type: 'GLOBAL' }, statuses: STATUSES.map((s) => ({ statusReference: ref(s.id) })), transitions: ([['Start', '10000', '10001'], ['Send to review', '10001', '10002'], ['Finish', '10002', '10003'], ['Reopen', '10003', '10000'], ['Back to progress', '10002', '10001']] as const).map(([name, from, to], i) => ({ id: String(11 + i), name, links: [{ fromStatusReference: ref(from) }], toStatusReference: ref(to) })) })) };
  const FIELD_DEFS: [string, string, boolean, O][] = [
    ['summary', 'Summary', false, { type: 'string', system: 'summary' }], ['description', 'Description', false, { type: 'string', system: 'description' }], ['issuetype', 'Issue Type', false, { type: 'issuetype', system: 'issuetype' }], ['status', 'Status', false, { type: 'status', system: 'status' }],
    ['resolution', 'Resolution', false, { type: 'resolution', system: 'resolution' }], ['priority', 'Priority', false, { type: 'priority', system: 'priority' }], ['assignee', 'Assignee', false, { type: 'user', system: 'assignee' }], ['reporter', 'Reporter', false, { type: 'user', system: 'reporter' }],
    ['creator', 'Creator', false, { type: 'user', system: 'creator' }], ['labels', 'Labels', false, { type: 'array', items: 'string', system: 'labels' }], ['components', 'Components', false, { type: 'array', items: 'component', system: 'components' }], ['fixVersions', 'Fix versions', false, { type: 'array', items: 'version', system: 'fixVersions' }],
    ['versions', 'Affects versions', false, { type: 'array', items: 'version', system: 'versions' }], ['parent', 'Parent', false, {}], ['subtasks', 'Sub-tasks', false, { type: 'array', items: 'issuelinks', system: 'subtasks' }], ['issuelinks', 'Linked Issues', false, { type: 'array', items: 'issuelinks', system: 'issuelinks' }],
    ['attachment', 'Attachment', false, { type: 'array', items: 'attachment', system: 'attachment' }], ['comment', 'Comment', false, { type: 'comments-page', system: 'comment' }], ['worklog', 'Log Work', false, { type: 'array', items: 'worklog', system: 'worklog' }], ['watches', 'Watchers', false, { type: 'watches', system: 'watches' }],
    ['created', 'Created', false, { type: 'datetime', system: 'created' }], ['updated', 'Updated', false, { type: 'datetime', system: 'updated' }], ['resolutiondate', 'Resolved', false, { type: 'datetime', system: 'resolutiondate' }], ['duedate', 'Due date', false, { type: 'date', system: 'duedate' }],
    ['customfield_10020', 'Sprint', true, { type: 'array', items: 'json', custom: 'com.pyxis.greenhopper.jira:gh-sprint', customId: 10020 }], ['customfield_10026', 'Story Points', true, { type: 'number', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:float', customId: 10026 }],
    ['customfield_10019', 'Rank', true, { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-lexo-rank', customId: 10019 }], ['customfield_10027', 'Team', true, { type: 'team', custom: 'com.atlassian.jira.plugin:team', customId: 10027 }],
    ['customfield_10028', 'Target environment', true, { type: 'option', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:select', customId: 10028 }], ['customfield_10029', 'Customer impact', true, { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textfield', customId: 10029 }],
  ];
  const fields = FIELD_DEFS.map(([id, name, custom, schema]) => ({ id, key: id, name, custom, orderable: true, navigable: true, searchable: true, clauseNames: [custom ? `cf[${id.slice(12)}]` : id, name], ...(Object.keys(schema).length ? { schema } : {}) }));
  const movedKeys = specs.filter((s) => s.movedFrom).map((s) => ({ from: s.movedFrom!, to: s.key, issueId: idOf.get(s.key)! }));
  return { site: SITE, projects, boards, sprints: sprintsOut, versions, statuses, workflows, fields, linkTypes: { issueLinkTypes: Object.values(LINK_TYPES).map((t) => ({ ...t, self: `${REST}/issueLinkType/${t.id}` })) }, issues, comments, commentMarkdown, changelogs, remotelinks, worklogs, movedKeys, order: [...specs].map((s) => s.key).sort(keyCmp) };
}
const md = (s: Spec): string => (s.heading ? `## ${s.heading}\n\n` : '') + s.paras.join('\n\n') + '\n';

/** Issue payload for a key; a moved key (the gap) resolves to the issue under its new key, like Jira does. */
export function jiraIssue(j: AcmeJira, key: string): O | null {
  const moved = j.movedKeys.find((m) => m.from === key);
  return j.issues[moved ? moved.to : key] ?? null;
}
/** Generic page cut: items page by page with an opaque nextPageToken (the shape of /search/jql); a bad token throws. */
export function pageByToken<T>(items: T[], pageSize: number, token?: string): { values: T[]; nextPageToken?: string; isLast: boolean } {
  let off = 0;
  if (token !== undefined) { const m = /^pt-(\d{6})$/.exec(token); if (!m) throw new Error(`invalid nextPageToken: ${token}`); off = Number(m[1]); }
  const values = items.slice(off, off + pageSize), next = off + pageSize;
  return next < items.length ? { values, nextPageToken: `pt-${String(next).padStart(6, '0')}`, isLast: false } : { values, isLast: true };
}
/** Search results: pages of issues in key order. With expand=changelog an issue carries at most 100 histories (truncated) and total tells the real count. */
export function searchPage(j: AcmeJira, opts: { project?: string; pageSize?: number; nextPageToken?: string; expandChangelog?: boolean }): O {
  const keys = j.order.filter((k) => !opts.project || k.startsWith(`${opts.project}-`));
  const page = pageByToken(keys, opts.pageSize ?? 50, opts.nextPageToken);
  const issues = page.values.map((k) => {
    const iss = j.issues[k]!;
    if (!opts.expandChangelog) return iss;
    const h = j.changelogs[k]!;
    return { ...iss, changelog: { startAt: 0, maxResults: Math.min(100, h.length), total: h.length, histories: h.slice(0, 100) } };
  });
  return { issues, ...(page.nextPageToken ? { nextPageToken: page.nextPageToken } : {}), isLast: page.isLast };
}
/** The per-issue changelog endpoint, offset paged (startAt, maxResults, total, isLast, values). */
export function issueChangelogPage(j: AcmeJira, key: string, startAt = 0, maxResults = 100): O {
  const h = j.changelogs[key]!;
  return { self: `${REST}/issue/${key}/changelog`, maxResults, startAt, total: h.length, isLast: startAt + maxResults >= h.length, values: h.slice(startAt, startAt + maxResults) };
}

// ---------------------------------------------------------------------------------------------------------------- git plan
type Files = Record<string, string | null>;
interface Extra { body?: string; files?: Files; tag?: string; annotated?: boolean; merge?: string; fork?: string }
type CSpec = [branch: string, who: string, day: number, subject: string, extra?: Extra];
const TENANT = (k: string): string => guid(`tenant:${k}`);
const APPID = (dir: string, role: string): string => guid(`app:${dir}:${role}`);

export const csproj = (fw: string, enc: string): string => `<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup>\n    <TargetFramework>${fw}</TargetFramework>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="acme.Services.Encryption" Version="${enc}" />\n    <PackageReference Include="acme.Services.Logging" Version="1.2.0" />\n  </ItemGroup>\n</Project>\n`;
const apiSettings = (dirs: { brand: string; key: string }[], mode = 'classic'): string => JSON.stringify({ Logging: { LogLevel: { Default: 'Information' } }, Authentication: { Directories: dirs.map((d) => ({ Brand: d.brand, TenantId: TENANT(d.key), Instance: 'https://login.acme-idp.example/', ClientId: APPID(d.key, 'api'), Audience: `api://${APPID(d.key, 'api')}` })) }, Encryption: { Mode: mode, KeyVaultName: 'acme-prod-kv' } }, null, 2) + '\n';
const API_PIPELINE = `trigger:\n  branches:\n    include:\n      - main\nstages:\n  - stage: build\n    jobs:\n      - job: build\n        steps:\n          - script: dotnet build src/Acme.Api\n  - stage: deploy_prod\n    dependsOn: build\n    condition: eq(variables['Build.SourceBranch'], 'refs/heads/main')\n    jobs:\n      - deployment: deploy\n        environment: acme-prod\n        strategy:\n          runOnce:\n            deploy:\n              steps:\n                - task: AzureWebApp@1\n                  inputs:\n                    azureSubscription: acme-prod-connection\n                    appName: prod-acme-api\n`;
const BATCH_PIPELINE = API_PIPELINE.replace('src/Acme.Api', 'src/Acme.Batch').replace('AzureWebApp@1', 'AzureFunctionApp@1').replace('appName: prod-acme-api', 'appName: prod-acme-jobs');
const API_ROOT: Files = {
  'README.md': '# acme-api\n\nHTTP API of the Acme platform.\n\n- Build: `dotnet build src/Acme.Api`\n- Decisions: see `docs/adr`\n',
  CODEOWNERS: '* ana.torres@acme.example\n/src/Acme.Api/Crypto/ ben.okafor@acme.example\n/docs/ dara.novak@acme.example\n',
  '.gitignore': 'bin/\nobj/\n',
  'azure-pipelines.yml': API_PIPELINE,
  'src/Acme.Api/Acme.Api.csproj': csproj('net6.0', '2.0.0'),
  'src/Acme.Api/Program.cs': 'var app = WebApplication.CreateBuilder(args).Build();\napp.MapGet("/", () => "acme");\napp.Run();\n',
  'src/Acme.Api/appsettings.json': apiSettings([{ brand: 'acme-retail', key: 'retail' }]),
  'docs/adr/0001-record-decisions.md': '# 1. Record decisions\n\nStatus: accepted\n\nWe keep decisions as ADRs in this folder.\n',
};
const WEB_ROOT: Files = {
  'README.md': '# acme-web\n\nStorefront web client.\n',
  '.gitignore': 'node_modules/\ndist/\n',
  'package.json': JSON.stringify({ name: 'acme-web', version: '0.0.1', private: true, engines: { node: '>=20' }, dependencies: { react: '18.3.1', '@acme/ui-kit': '1.4.0' } }, null, 2) + '\n',
  'package-lock.json': JSON.stringify({ name: 'acme-web', version: '0.0.1', lockfileVersion: 3, requires: true, packages: { '': { name: 'acme-web', version: '0.0.1' } } }, null, 2) + '\n',
  'src/index.ts': 'export const boot = (): string => "acme-web";\n',
};
const ADR2 = '# 2. Notification templates live in the API\n\nStatus: accepted\nTickets: ACME-2\n\nTemplates are rendered by the API, not by the clients.\n';
const ADR3 = '# 3. Server-side session tokens\n\nStatus: accepted\nTickets: WEB-3\n\nBrowser clients never hold tokens. The API issues a session; the web client uses a cookie.\n';
const ADR4 = '# 4. Pin the encryption service at 2.4.1\n\nStatus: accepted\nTickets: ACME-5\n\nWe keep acme.Services.Encryption at 2.4.1 on main until the 3.x line is stable; the 3.x work stays on a branch behind a flag.\n';
const PLAN5 = '# Plan: upgrade the encryption service\n\nTicket: ACME-5\n\n## Tasks\n\n- [x] Task 1: inventory callers (ACME-6)\n- [ ] Task 2: adapt the wrapper to the new key id API\n- [ ] Task 3: dual-write behind a feature flag (ACME-7)\n- [ ] Task 4: remove the pin once 3.x is stable\n';
const f = (n: number, ext: string, dir: string): string => `${dir}/Feature${n}.${ext}`;
const API_PLAN: CSpec[] = [
  ['main', 'ana:0', 0, 'Initial API skeleton', { files: API_ROOT }],
  ['main', 'ben:0', 1, 'ACME-1: add health endpoint'],
  ['main', 'ana:1', 2, 'ACME-3: add order list endpoint'],
  ['main', 'chen:0', 3, 'ACME-3: cover order list with tests'],
  ['main', 'bot:0', 4, 'chore: bump build number to 1001', { files: { 'build.txt': '1001\n' } }],
  ['main', 'ben:0', 6, 'ACME-4: fix pagination off-by-one'],
  ['main', 'dara:0', 7, 'ACME-6: add invoice export'],
  ['main', 'ana:0', 9, 'ACME-2: notification template service', { files: { 'docs/adr/0002-templates-in-api.md': ADR2 } }],
  ['main', 'eli:0', 10, 'docs: describe local setup', { files: { 'docs/setup.md': '# Setup\n\nInstall the SDK and run the API.\n' } }],
  ['main', 'ana:1', 11, 'Release 1.0.0', { tag: 'v1.0.0', annotated: true, files: { 'version.txt': '1.0.0\n' } }],
  ['main', 'dara:1', 14, 'ACME-8: retry policy for outbound calls'],
  ['main', 'chen:0', 15, 'Bump acme.Services.Encryption to 2.1.0', { body: 'Refs: ACME-5', files: { 'src/Acme.Api/Acme.Api.csproj': csproj('net6.0', '2.1.0') } }],
  ['feature/ACME-12-export-at-rest', 'ben:0', 16, 'ACME-12: spike export writer', { fork: 'main' }],
  ['feature/ACME-12-export-at-rest', 'ben:0', 17, 'ACME-12: write encrypted export files'],
  ['main', 'ana:0', 18, 'ACME-9: map decrypt errors to 422', { body: 'The encryption wrapper threw on truncated payloads.' }],
  ['feature/ACME-12-export-at-rest', 'ben:0', 19, 'ACME-12: add export key id header'],
  ['main', 'ana:0', 21, "Merge branch 'feature/ACME-12-export-at-rest'", { merge: 'feature/ACME-12-export-at-rest' }],
  ['main', 'pat:0', 22, 'ACME-13: contractor fix for CSV escaping'],
  ['main', 'eli:0', 24, 'ACME-14: add request id middleware'],
  ['main', 'ben:0', 26, 'ACME-15: accept wholesale directory tokens', { files: { 'src/Acme.Api/appsettings.json': apiSettings([{ brand: 'acme-retail', key: 'retail' }, { brand: 'acme-wholesale', key: 'wholesale' }]) } }],
  ['main', 'chen:1', 28, 'Bump acme.Services.Encryption to 2.2.0', { body: 'Prep for ACME-5.', files: { 'src/Acme.Api/Acme.Api.csproj': csproj('net6.0', '2.2.0') } }],
  ['main', 'bot:0', 29, 'chore: bump build number to 1002', { files: { 'build.txt': '1002\n' } }],
  ['main', 'dara:0', 31, 'ACME-18: cache price lookups'],
  ['main', 'ana:0', 33, 'docs: ADR 0003 server-side session tokens', { files: { 'docs/adr/0003-server-side-session-tokens.md': ADR3 } }],
  ['main', 'ana:0', 34, 'WEB-3: add session endpoint for the web client'],
  ['main', 'ben:0', 36, 'ACME-20: structured logging for orders'],
  ['hotfix/ACME-27-null-guard', 'ben:1', 38, 'ACME-27: guard null customer id', { fork: 'main' }],
  ['main', 'chen:0', 39, 'Release 2.0.0', { tag: 'v2.0.0', files: { 'version.txt': '2.0.0\n' } }],
  ['hotfix/ACME-27-null-guard', 'ben:1', 40, 'ACME-27: add regression test'],
  ['main', 'ana:0', 41, "Merge branch 'hotfix/ACME-27-null-guard'", { merge: 'hotfix/ACME-27-null-guard' }],
  ['feature/ACME-5-encryption-v3', 'ana:0', 42, 'ACME-5: spike encryption 3.x key format', { fork: 'main', files: { 'src/Acme.Api/Acme.Api.csproj': csproj('net8.0', '3.0.0-beta.1') } }],
  ['feature/ACME-5-encryption-v3', 'ana:0', 44, 'ACME-5: adapt wrapper to the new key id API'],
  ['main', 'dara:0', 45, 'docs: plan and ADR 0004 for ACME-5', { files: { 'docs/adr/0004-pin-encryption-service.md': ADR4, 'docs/superpowers/plans/2026-04-15-acme-5-encryption-upgrade.md': PLAN5 } }],
  ['main', 'chen:1', 46, 'Bump acme.Services.Encryption to 2.4.1', { body: 'Refs: ACME-5', files: { 'src/Acme.Api/Acme.Api.csproj': csproj('net6.0', '2.4.1') } }],
  ['feature/ACME-5-encryption-v3', 'ana:1', 47, 'ACME-5: wire feature flag for dual-write'],
  ['main', 'ana:0', 49, 'Release 2.4.1', { tag: 'v2.4.1', annotated: true, files: { 'version.txt': '2.4.1\n' } }],
  ['release/2.4', 'ben:0', 50, 'ACME-31: backport log fix', { fork: 'main' }],
  ['main', 'eli:0', 52, 'ACME-33: draft key rotation runbook', { files: { 'docs/runbook.md': '# Runbook\n\nKey rotation steps (draft).\n' } }],
];
const WEB_PLAN: CSpec[] = [
  ['main', 'chen:0', 28, 'Initial web skeleton', { files: WEB_ROOT }],
  ['main', 'chen:0', 29, 'WEB-1: scaffold storefront shell'],
  ['main', 'eli:0', 31, 'WEB-2: add product grid'],
  ['main', 'bot:0', 32, 'chore: update lockfile', { files: { 'package-lock.json': WEB_ROOT['package-lock.json']!.replace('"0.0.1"', '"0.0.2"') } }],
  ['main', 'dara:0', 34, 'WEB-2: fix grid keyboard focus'],
  ['feature/WEB-3-token-storage', 'chen:0', 36, 'WEB-3: move token handling to server session', { fork: 'main' }],
  ['main', 'eli:0', 37, 'WEB-4: cart badge'],
  ['feature/WEB-3-token-storage', 'chen:0', 38, 'WEB-3: remove local storage token cache'],
  ['main', 'dara:1', 40, 'WEB-5: search suggestions'],
  ['feature/WEB-3-token-storage', 'ana:0', 41, 'WEB-3: use the encryption helper from ACME-5', { body: 'Depends on ACME-5; behind a flag until it ships.' }],
  ['main', 'chen:0', 43, "Merge branch 'feature/WEB-3-token-storage'", { merge: 'feature/WEB-3-token-storage' }],
  ['main', 'chen:0', 44, 'Release 0.1.0', { tag: 'v0.1.0', files: { 'package.json': WEB_ROOT['package.json']!.replace('0.0.1', '0.1.0') } }],
  ['main', 'pat:0', 46, 'WEB-6: vendor-supplied icon set'],
  ['main', 'eli:0', 48, 'WEB-7: checkout step indicator'],
  ['feature/WEB-8-ui-refresh', 'eli:0', 50, 'WEB-8: refresh checkout layout', { fork: 'main' }],
  ['main', 'dara:0', 51, 'WEB-9: fix price rounding'],
  ['feature/WEB-8-ui-refresh', 'eli:0', 53, 'WEB-8: restyle buttons'],
  ['main', 'bot:0', 54, 'chore: update lockfile', { files: { 'package-lock.json': WEB_ROOT['package-lock.json']!.replace('"0.0.1"', '"0.1.0"') } }],
  ['main', 'chen:1', 56, 'WEB-10: accessibility pass'],
  ['feature/WEB-8-ui-refresh', 'dara:1', 57, 'WEB-8: add responsive breakpoints'],
  ['main', 'chen:0', 58, 'Release 0.2.0', { tag: 'v0.2.0', annotated: true, files: { 'package.json': WEB_ROOT['package.json']!.replace('0.0.1', '0.2.0') } }],
  ['main', 'eli:0', 60, 'WEB-11: analytics opt-out'],
  ['main', 'ana:1', 62, 'Refs ACME-5: document the token storage change', { files: { 'docs/tokens.md': '# Tokens\n\nTokens are held by the API session. See ACME-5 for the encryption helper.\n' } }],
  ['main', 'dara:0', 63, 'WEB-12: tidy build config'],
];

export interface SimCommit { n: number; branch: string; parents: number[]; name: string; email: string; unix: number; subject: string; body: string; ops: { path: string; content: string | null }[]; tags: { name: string; annotated: boolean }[]; who: string }
export interface SimRepo { name: string; commits: SimCommit[]; tips: Record<string, number>; files: Record<string, Record<string, string>>; tagTargets: Record<string, number> }
const identity = (who: string): { name: string; email: string } => {
  const [id, a = '0', e] = who.split(':'), p = person(id!);
  // an alias index past the end of a short list falls back to the last entry, so no author is ever `undefined <undefined>`
  return { name: p.names[Math.min(Number(a), p.names.length - 1)]!, email: p.emails[Math.min(Number(e ?? a), p.emails.length - 1)]! };
};
/** Replays a repository plan without git: every commit with its file operations, branch states and tags. */
export function simulateRepo(name: 'acme-api' | 'acme-web'): SimRepo {
  const plan = name === 'acme-api' ? API_PLAN : WEB_PLAN, ext = name === 'acme-api' ? 'cs' : 'ts', dir = name === 'acme-api' ? 'src/Acme.Api/Features' : 'src/features';
  const state: Record<string, Map<string, string>> = {}, touched: Record<string, Set<string>> = {}, tips: Record<string, number> = {}, tagTargets: Record<string, number> = {};
  const commits: SimCommit[] = [];
  plan.forEach(([branch, who, day, subject, extra], i) => {
    const n = i + 1, ex = extra ?? {};
    let parents: number[] = [];
    if (!state[branch]) {
      const from = ex.fork ?? 'main';
      state[branch] = new Map(state[from] ?? []); touched[branch] = new Set(); if (tips[from] !== undefined) parents = [tips[from]!];
    } else parents = [tips[branch]!];
    const ops: { path: string; content: string | null }[] = [];
    if (ex.merge) {
      parents.push(tips[ex.merge]!);
      for (const p of [...touched[ex.merge]!].sort()) { const c = state[ex.merge]!.get(p); ops.push({ path: p, content: c === undefined ? null : c }); }
    } else {
      const files: Files = ex.files ?? { [f(n, ext, dir)]: `// ${subject}\n// ${sha1(`${name}:${n}`).slice(0, 8)}\nexport const feature${n} = ${n};\n` };
      for (const p of Object.keys(files).sort()) ops.push({ path: p, content: files[p]! });
      if (ex.files && i > 0 && !ex.fork && !Object.keys(files).some((p) => p.startsWith(dir))) ops.push({ path: f(n, ext, dir), content: `// ${subject}\nexport const feature${n} = ${n};\n` });
    }
    for (const o of ops) { if (o.content === null) state[branch]!.delete(o.path); else state[branch]!.set(o.path, o.content); touched[branch]!.add(o.path); }
    const id = identity(who);
    commits.push({ n, branch, parents, name: id.name, email: id.email, unix: Math.round((T0 + day * DAY + (i % 50) * 60000) / 1000), subject, body: ex.body ?? '', ops, tags: ex.tag ? [{ name: ex.tag, annotated: ex.annotated === true }] : [], who });
    if (ex.tag) tagTargets[ex.tag] = n;
    tips[branch] = n;
  });
  const files: Record<string, Record<string, string>> = {};
  for (const b of Object.keys(state)) files[b] = Object.fromEntries([...state[b]!.entries()].sort(([a], [c]) => (a < c ? -1 : 1)));
  return { name, commits, tips, files, tagTargets };
}

/** Creates acme-api and acme-web as real git repositories under root (fixed author dates, so commit ids are stable). */
export function buildAcmeRepos(root: string): { api: string; web: string } {
  const env = { PATH: process.env.PATH ?? '', SYSTEMROOT: process.env.SYSTEMROOT ?? '', HOME: root, USERPROFILE: root, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', TZ: 'UTC' };
  const out: Record<string, string> = {};
  for (const name of ['acme-api', 'acme-web'] as const) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const git = (args: string[], input?: Buffer): void => { execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, ...(input ? { input } : {}), stdio: ['pipe', 'ignore', 'pipe'] }); };
    git(['init', '-q', '-b', 'main']);
    const sim = simulateRepo(name), parts: Buffer[] = [];
    const w = (s: string): void => { parts.push(Buffer.from(s, 'utf8')); };
    const data = (s: string): void => { const b = Buffer.from(s, 'utf8'); w(`data ${b.length}\n`); parts.push(b); w('\n'); };
    for (const c of sim.commits) {
      w(`commit refs/heads/${c.branch}\nmark :${c.n}\nauthor ${c.name} <${c.email}> ${c.unix} +0000\ncommitter ${c.name} <${c.email}> ${c.unix} +0000\n`);
      data(c.body ? `${c.subject}\n\n${c.body}\n` : `${c.subject}\n`);
      if (c.parents[0] !== undefined) w(`from :${c.parents[0]}\n`);
      if (c.parents[1] !== undefined) w(`merge :${c.parents[1]}\n`);
      for (const o of c.ops) { if (o.content === null) w(`D ${o.path}\n`); else { w(`M 100644 inline ${o.path}\n`); data(o.content); } }
      w('\n');
      for (const t of c.tags) {
        if (t.annotated) { w(`tag ${t.name}\nfrom :${c.n}\ntagger ${c.name} <${c.email}> ${c.unix} +0000\n`); data(`${t.name}\n`); } else w(`reset refs/tags/${t.name}\nfrom :${c.n}\n\n`);
      }
    }
    git(['fast-import', '--quiet'], Buffer.concat(parts));
    git(['symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(['reset', '-q', '--hard']);
    out[name] = dir;
  }
  return { api: out['acme-api']!, web: out['acme-web']! };
}

// ---------------------------------------------------------------------------------------------------------------- Azure DevOps (assumed shapes)
const NONGIT_FILES: Record<string, Files> = {
  'acme-batch': { 'src/Acme.Batch/Acme.Batch.csproj': csproj('net6.0', '2.2.0').replace('Microsoft.NET.Sdk.Web', 'Microsoft.NET.Sdk'), 'azure-pipelines.yml': BATCH_PIPELINE },
  'acme-classic-portal': { 'Acme.Portal/Acme.Portal.csproj': csproj('net48', '1.9.0').replace('Microsoft.NET.Sdk.Web', 'Microsoft.NET.Sdk') },
};
const ADO_ORG = 'https://dev.azure.com/acme';
const REPO_DEFS = [{ name: 'acme-api', disabled: false, size: 182000 }, { name: 'acme-web', disabled: false, size: 96000 }, { name: 'acme-batch', disabled: false, size: 41000 }, { name: 'acme-classic-portal', disabled: true, size: 770000 }];
const repoId = (n: string): string => guid(`repo:${n}`);
const adoUser = (id: string): O => ({ displayName: person(id).names[0], uniqueName: person(id).emails[0], id: guid(`ado-user:${id}`), imageUrl: `${ADO_ORG}/_apis/GraphProfile/MemberAvatars/${person(id).id}` });
export function buildAdo(): O {
  const project = { id: guid('ado-project:platform'), name: 'platform', description: 'Acme platform', url: `${ADO_ORG}/_apis/projects/${guid('ado-project:platform')}`, state: 'wellFormed', revision: 41, visibility: 'private', lastUpdateTime: '2026-06-01T10:00:00.000Z' };
  const repos = REPO_DEFS.map((d) => ({ id: repoId(d.name), name: d.name, url: `${ADO_ORG}/${project.id}/_apis/git/repositories/${repoId(d.name)}`, project: { id: project.id, name: project.name }, defaultBranch: 'refs/heads/main', size: d.size, remoteUrl: `${ADO_ORG}/platform/_git/${d.name}`, webUrl: `${ADO_ORG}/platform/_git/${d.name}`, isDisabled: d.disabled, isFork: false }));
  const prs = PR_SPECS.map((p) => ({
    repository: { id: repoId(p.repo), name: p.repo, project: { id: project.id, name: project.name } }, pullRequestId: p.id, codeReviewId: p.id, status: p.status, createdBy: adoUser(p.author), creationDate: isoZ(dayMs(p.createdDay)),
    ...(p.closedDay !== null ? { closeDate: isoZ(dayMs(p.closedDay)) } : {}), title: p.title, description: p.description, sourceRefName: `refs/heads/${p.source}`, targetRefName: `refs/heads/${p.target}`, mergeStatus: p.status === 'active' ? 'succeeded' : 'succeeded',
    isDraft: p.id === 7, ...(p.status === 'completed' ? { lastMergeCommit: { commitId: fakeSha(p.repo, p.lastCommit) } } : {}), lastMergeSourceCommit: { commitId: fakeSha(p.repo, p.lastCommit) },
    reviewers: p.reviewers.map((r, i) => ({ ...adoUser(r), vote: p.status === 'completed' ? 10 : i === 0 ? 5 : 0, isRequired: i === 0 })), labels: [], workItemRefs: p.linked.map((k) => ({ id: k, url: `${SITE}/browse/${k}` })), url: `${ADO_ORG}/${project.id}/_apis/git/repositories/${repoId(p.repo)}/pullRequests/${p.id}`,
  }));
  const threads: O = {};
  for (const p of PR_SPECS) {
    let cid = 1;
    threads[String(p.id)] = { count: p.threads.length, value: p.threads.map((t, i) => ({ id: i + 1, publishedDate: isoZ(dayMs(t.day)), lastUpdatedDate: isoZ(dayMs(t.day)), status: t.status, comments: [{ id: cid++, parentCommentId: 0, author: adoUser(t.by), content: t.text, publishedDate: isoZ(dayMs(t.day)), commentType: 'text' }, ...(t.replies ?? []).map((rp) => ({ id: cid++, parentCommentId: 1, author: adoUser(rp.by), content: rp.text, publishedDate: isoZ(dayMs(t.day + 0.3)), commentType: 'text' }))], isDeleted: false })) };
  }
  const defs = [
    { id: 1, name: 'acme-api-ci', repo: 'acme-api', path: 'azure-pipelines.yml' }, { id: 2, name: 'acme-api-deploy', repo: 'acme-api', path: 'azure-pipelines.yml' },
    { id: 3, name: 'acme-web-ci', repo: 'acme-web', path: 'azure-pipelines.yml' }, { id: 4, name: 'acme-batch-deploy', repo: 'acme-batch', path: 'azure-pipelines.yml' },
  ];
  const pipelines = { count: defs.length, value: defs.map((d) => ({ id: d.id, name: d.name, folder: '\\', revision: 3, url: `${ADO_ORG}/${project.id}/_apis/pipelines/${d.id}`, configuration: { type: 'yaml', path: d.path, repository: { id: repoId(d.repo), name: d.repo, type: 'azureReposGit' } } })) };
  const rr = seeded('ado-runs');
  const runs: Record<string, O> = {};
  for (const d of defs) {
    const n = d.id === 2 ? 5 : 4, list: O[] = [];
    for (let i = 0; i < n; i++) {
      const created = dayMs(ASOF_DAY - 60 + i * 12 + Math.floor(rr() * 3)), result = d.id === 2 && i === 2 ? 'failed' : 'succeeded';
      list.push({ id: d.id * 1000 + i + 1, name: `20260${4 + Math.floor(i / 3)}${String(10 + i).padStart(2, '0')}.${i + 1}`, state: 'completed', result, createdDate: isoZ(created), finishedDate: isoZ(created + 540000), pipeline: { id: d.id, name: d.name }, resources: { repositories: { self: { repository: { id: repoId(d.repo), type: 'azureReposGit' }, refName: 'refs/heads/main', version: fakeSha(d.repo, d.repo === 'acme-api' ? 36 - (4 - i) : 3) } } }, templateParameters: { environment: d.name.endsWith('deploy') ? 'prod' : 'ci' } });
    }
    runs[String(d.id)] = { count: list.length, value: list };
  }
  const manifests: O = {};
  for (const [r, files] of Object.entries(NONGIT_FILES)) manifests[r] = files;
  return {
    projects: { _shape: 'assumed', count: 1, value: [project] }, repositories: { _shape: 'assumed', count: repos.length, value: repos },
    pullrequests: { _shape: 'assumed', count: prs.length, value: prs }, pullrequestThreads: { _shape: 'assumed', byPullRequestId: threads }, pipelines: { _shape: 'assumed', ...pipelines },
    pipelineRuns: { _shape: 'assumed', byPipelineId: runs }, repoManifests: { _shape: 'assumed', _note: 'Files of repositories that are not built as git repositories here; commit ids in other ADO files are derived, not real git hashes.', byRepo: manifests },
  };
}

// ---------------------------------------------------------------------------------------------------------------- Azure (assumed shapes)
const SUBS = [{ key: 'prod', name: 'acme-prod', readable: true }, { key: 'nonprod', name: 'acme-nonprod', readable: true }, { key: 'classic', name: 'acme-classic', readable: false }];
const subId = (k: string): string => guid(`sub:${k}`);
interface SiteDef { name: string; sub: string; rg: string; kind: string; env: string; repo?: string; runtime: string; worker?: string; net?: string; plan: string; funcs?: string[]; mean?: number; stopDay?: number }
const SITES: SiteDef[] = [
  { name: 'prod-acme-api', sub: 'prod', rg: 'rg-acme-prod', kind: 'app,linux', env: 'prod', repo: 'acme-api', runtime: 'dotnet', net: 'v6.0', plan: 'acme-prod-plan' },
  { name: 'prod-acme-jobs', sub: 'prod', rg: 'rg-acme-prod', kind: 'functionapp', env: 'prod', repo: 'acme-batch', runtime: 'dotnet', worker: 'dotnet', net: 'v6.0', plan: 'acme-prod-func-plan', funcs: ['NightlyExport', 'InvoiceSync', 'CacheWarm'], mean: 41000 },
  { name: 'prod-acme-etl', sub: 'prod', rg: 'rg-acme-prod', kind: 'functionapp', env: 'prod', runtime: 'dotnet', worker: 'dotnet', net: 'v6.0', plan: 'acme-prod-func-plan', funcs: ['LoadStaging'], mean: 900, stopDay: 40 },
  { name: 'prod-acme-notify', sub: 'prod', rg: 'rg-acme-prod', kind: 'functionapp', env: 'prod', runtime: 'dotnet', worker: 'dotnet-isolated', net: 'v8.0', plan: 'acme-prod-func-plan', funcs: ['SendEmail', 'SendSms'], mean: 15000 },
  { name: 'prod-acme-webhooks', sub: 'prod', rg: 'rg-acme-prod', kind: 'functionapp', env: 'prod', runtime: 'node', worker: 'node', plan: 'acme-prod-func-plan', funcs: ['Receive'], mean: 6000 },
  { name: 'qa-acme-api', sub: 'nonprod', rg: 'rg-acme-qa', kind: 'app,linux', env: 'qa', repo: 'acme-api', runtime: 'dotnet', net: 'v6.0', plan: 'acme-qa-plan' },
  { name: 'qa-acme-jobs', sub: 'nonprod', rg: 'rg-acme-qa', kind: 'functionapp', env: 'qa', runtime: 'dotnet', worker: 'dotnet', net: 'v6.0', plan: 'acme-qa-plan', funcs: ['NightlyExport'], mean: 300 },
];
const rid = (sub: string, rg: string, provider: string, name: string): string => `/subscriptions/${subId(sub)}/resourceGroups/${rg}/providers/${provider}/${name}`;
export function buildAzure(): O {
  const subscriptions = { _shape: 'assumed', count: 3, value: SUBS.map((s) => ({ id: `/subscriptions/${subId(s.key)}`, subscriptionId: subId(s.key), tenantId: TENANT('corp'), displayName: s.name, state: 'Enabled', authorizationSource: 'RoleBased' })) };
  const resources: Record<string, O> = {};
  for (const s of SUBS) {
    if (!s.readable) { resources[s.key] = { _shape: 'assumed', error: { code: 'AuthorizationFailed', message: `The client 'acme-reader' with object id '${guid('reader-object')}' does not have authorization to perform action 'Microsoft.Resources/subscriptions/resources/read' over scope '/subscriptions/${subId(s.key)}' or the scope is invalid. If access was recently granted, please refresh your credentials.` } }; continue; }
    const list: O[] = [];
    const mine = SITES.filter((x) => x.sub === s.key), rg = s.key === 'prod' ? 'rg-acme-prod' : 'rg-acme-qa';
    for (const x of mine) list.push({ id: rid(x.sub, x.rg, 'Microsoft.Web/sites', x.name), name: x.name, type: 'Microsoft.Web/sites', kind: x.kind, location: 'eastus2', tags: { env: x.env, owner: 'platform', ...(x.repo ? { repo: x.repo } : {}) } });
    for (const p of s.key === 'prod' ? ['acme-prod-plan', 'acme-prod-func-plan'] : ['acme-qa-plan']) list.push({ id: rid(s.key, rg, 'Microsoft.Web/serverfarms', p), name: p, type: 'Microsoft.Web/serverfarms', kind: p.includes('func') ? 'functionapp' : 'linux', location: 'eastus2', sku: { name: p.includes('func') ? 'Y1' : 'P1v3', tier: p.includes('func') ? 'Dynamic' : 'PremiumV3' }, tags: { env: s.key === 'prod' ? 'prod' : 'qa' } });
    const e = s.key === 'prod' ? 'prod' : 'qa';
    list.push({ id: rid(s.key, rg, 'Microsoft.Storage', `storageAccounts/acme${e}store001`), name: `acme${e}store001`, type: 'Microsoft.Storage/storageAccounts', kind: 'StorageV2', location: 'eastus2', sku: { name: 'Standard_LRS' }, tags: { env: e } });
    list.push({ id: rid(s.key, rg, 'Microsoft.KeyVault', `vaults/acme-${e}-kv`), name: `acme-${e}-kv`, type: 'Microsoft.KeyVault/vaults', location: 'eastus2', tags: { env: e } });
    list.push({ id: rid(s.key, rg, 'Microsoft.Sql', `servers/acme-${e}-sql`), name: `acme-${e}-sql`, type: 'Microsoft.Sql/servers', kind: 'v12.0', location: 'eastus2', tags: { env: e } });
    list.push({ id: rid(s.key, rg, 'Microsoft.Sql', `servers/acme-${e}-sql/databases/acme_orders`), name: `acme-${e}-sql/acme_orders`, type: 'Microsoft.Sql/servers/databases', location: 'eastus2', sku: { name: 'S1', tier: 'Standard' }, tags: { env: e } });
    resources[s.key] = { _shape: 'assumed', value: list };
  }
  const sites: Record<string, O> = {}, metrics: Record<string, O> = {};
  const settingsOf = (x: SiteDef): Record<string, string> => ({
    ...(x.kind === 'functionapp' ? { FUNCTIONS_EXTENSION_VERSION: '~4', FUNCTIONS_WORKER_RUNTIME: x.worker!, AzureWebJobsStorage: `@Microsoft.KeyVault(SecretUri=https://acme-${x.env}-kv.vault.azure.net/secrets/storage-conn/)` } : {}),
    ...(x.name.endsWith('-api') ? { AzureAd__RetailTenantId: TENANT('retail'), AzureAd__RetailClientId: APPID('retail', 'api'), AzureAd__WholesaleTenantId: TENANT('wholesale'), AzureAd__WholesaleClientId: APPID('wholesale', 'api'), ConnectionStrings__Orders: `@Microsoft.KeyVault(SecretUri=https://acme-${x.env}-kv.vault.azure.net/secrets/orders-conn/)`, Encryption__KeyVaultName: `acme-${x.env}-kv`, Encryption__Mode: x.env === 'prod' ? 'dual-write' : 'classic' } : {}),
  });
  for (const x of SITES) {
    const id = rid(x.sub, x.rg, 'Microsoft.Web/sites', x.name), fn = x.kind === 'functionapp';
    sites[x.name] = {
      _shape: 'assumed',
      site: { id, name: x.name, type: 'Microsoft.Web/sites', kind: x.kind, location: 'eastus2', tags: { env: x.env, owner: 'platform', ...(x.repo ? { repo: x.repo } : {}) }, properties: { state: 'Running', hostNames: [`${x.name}.azurewebsites.example`], defaultHostName: `${x.name}.azurewebsites.example`, httpsOnly: true, serverFarmId: rid(x.sub, x.rg, 'Microsoft.Web/serverfarms', x.plan), lastModifiedTimeUtc: isoZ(dayMs(ASOF_DAY - 12)) } },
      config: { id: `${id}/config/web`, name: 'web', type: 'Microsoft.Web/sites/config', properties: { ...(x.runtime === 'dotnet' ? { netFrameworkVersion: x.net, ...(fn ? {} : { linuxFxVersion: `DOTNETCORE|${x.net!.slice(1)}` }) } : { nodeVersion: '~18' }), alwaysOn: !fn || x.plan !== 'acme-prod-func-plan', ftpsState: 'Disabled', minTlsVersion: '1.2' } },
      appSettings: { id: `${id}/config/appsettings`, name: 'appsettings', type: 'Microsoft.Web/sites/config', properties: settingsOf(x) },
      functions: fn ? { value: x.funcs!.map((n) => ({ id: `${id}/functions/${n}`, name: `${x.name}/${n}`, type: 'Microsoft.Web/sites/functions', properties: { name: n, language: x.runtime === 'node' ? 'node' : 'dotnet', isDisabled: false, config: { bindings: [{ name: 'trigger', type: n === 'Receive' ? 'httpTrigger' : 'timerTrigger', direction: 'in' }] } } })) } : { value: [] },
    };
    if (fn) {
      const r = seeded(`metrics:${x.name}`);
      for (const span of [30, 90]) {
        const data: O[] = [];
        for (let d = span; d >= 1; d--) {
          const ago = d, dayIdx = ASOF_DAY - ago, active = x.stopDay === undefined || dayIdx < ASOF_DAY - x.stopDay;
          data.push({ timeStamp: isoZ(Date.parse(ACME_ASOF) - ago * DAY), total: active ? Math.round((x.mean ?? 0) * (0.7 + r() * 0.6)) : 0 });
        }
        metrics[`${x.name}-${span}d`] = { _shape: 'assumed', cost: 0, timespan: `${isoZ(Date.parse(ACME_ASOF) - span * DAY)}/${ACME_ASOF}`, interval: 'P1D', namespace: 'microsoft.web/sites', resourceregion: 'eastus2', value: [{ id: `${id}/providers/Microsoft.Insights/metrics/FunctionExecutionCount`, type: 'Microsoft.Insights/metrics', name: { value: 'FunctionExecutionCount', localizedValue: 'Function Execution Count' }, displayDescription: 'Function execution count', unit: 'Count', errorCode: 'Success', timeseries: [{ metadatavalues: [], data }] }] };
      }
    }
  }
  const recordedSettings = { _shape: 'assumed', _note: 'State of production settings as recorded by read-only checks; values that are secrets are never recorded.', records: [
    { app: 'prod-acme-api', subscription: subId('prod'), setting: 'Encryption__Mode', value: 'classic', recordedAt: isoZ(dayMs(ASOF_DAY - 40)), recordedBy: 'ana', source: 'appsettings list' },
    { app: 'prod-acme-api', subscription: subId('prod'), setting: 'Encryption__Mode', value: 'dual-write', recordedAt: isoZ(dayMs(ASOF_DAY - 5)), recordedBy: 'ben', source: 'appsettings list' },
    { app: 'prod-acme-api', subscription: subId('prod'), setting: 'ConnectionStrings__Orders', value: '<key vault reference>', recordedAt: isoZ(dayMs(ASOF_DAY - 5)), recordedBy: 'ben', source: 'appsettings list' },
  ] };
  return { subscriptions, resources, sites, metrics, recordedSettings };
}

// ---------------------------------------------------------------------------------------------------------------- directories (Entra-like, assumed shapes)
const DIRS = [
  { key: 'retail', kind: 'brand', brand: 'acme-retail', name: 'Acme Retail', domain: 'acme-retail.example', roles: ['spa', 'api', 'native', 'system'] },
  { key: 'wholesale', kind: 'brand', brand: 'acme-wholesale', name: 'Acme Wholesale', domain: 'acme-wholesale.example', roles: ['spa', 'api', 'system'] },
  { key: 'help', kind: 'brand', brand: 'acme-help', name: 'Acme Help', domain: 'acme-help.example', roles: ['spa', 'api', 'help-desk', 'system'] },
  { key: 'retail-test', kind: 'test', brand: 'acme-retail', name: 'Acme Retail Test', domain: 'acme-retail-test.example', roles: ['spa', 'api', 'native'] },
  { key: 'sandbox', kind: 'test', brand: null, name: 'Acme Sandbox', domain: 'acme-sandbox.example', roles: ['spa', 'api'] },
];
const ROLE_NAMES: Record<string, string> = { spa: 'Web', api: 'API', native: 'Mobile', 'help-desk': 'Help Desk', system: 'Backend' };
export function buildDirectories(): O {
  const out: O = {}, summary: O[] = [];
  for (const d of DIRS) {
    const tenantId = TENANT(d.key), host = d.domain.replace('.example', '');
    const apps = d.roles.map((role) => {
      const appId = APPID(d.key, role), api = APPID(d.key, 'api');
      const sp = role === 'spa' || role === 'help-desk';
      return {
        id: guid(`app-object:${d.key}:${role}`), appId, displayName: `${d.name} ${ROLE_NAMES[role]}`, signInAudience: d.kind === 'test' || role === 'system' ? 'AzureADMyOrg' : role === 'api' ? 'AzureADMyOrg' : 'AzureADandPersonalMicrosoftAccount',
        identifierUris: role === 'api' ? [`api://${appId}`] : [], createdDateTime: isoZ(dayMs(-30)), _role: role,
        spa: { redirectUris: sp ? [`https://${role === 'help-desk' ? 'desk' : 'app'}.${d.domain}/auth/callback`, ...(d.kind === 'test' ? ['http://localhost:5173/auth/callback'] : [])] : [] },
        web: { redirectUris: role === 'system' ? [] : [], implicitGrantSettings: { enableIdTokenIssuance: false, enableAccessTokenIssuance: false } },
        publicClient: { redirectUris: role === 'native' ? [`msauth://acme.${host}/callback`] : [] }, isFallbackPublicClient: role === 'native', nativeAuth: { enabled: role === 'native' },
        api: { requestedAccessTokenVersion: 2, oauth2PermissionScopes: role === 'api' ? [{ id: guid(`scope:${d.key}`), value: 'access_as_user', type: 'User', isEnabled: true, adminConsentDisplayName: 'Access the API as the signed-in user' }] : [] },
        requiredResourceAccess: role === 'api' ? [] : role === 'system' ? [{ resourceAppId: api, resourceAccess: [{ id: guid(`role:${d.key}`), type: 'Role' }] }] : [{ resourceAppId: api, resourceAccess: [{ id: guid(`scope:${d.key}`), type: 'Scope' }] }, { resourceAppId: guid('directory-graph'), resourceAccess: [{ id: guid('graph-user-read'), type: 'Scope' }] }],
      };
    });
    const sps = apps.map((a) => ({ id: guid(`sp:${d.key}:${a._role}`), appId: a.appId, displayName: a.displayName, accountEnabled: !(d.key === 'retail-test' && a._role === 'native'), servicePrincipalType: 'Application', appRoleAssignmentRequired: a._role === 'system' || a._role === 'help-desk', signInAudience: a.signInAudience, tags: ['WindowsAzureActiveDirectoryIntegratedApp'] }));
    const spOf = (role: string): O => sps.find((s) => apps.find((a) => a.appId === s.appId)!._role === role)!;
    const apiApp = apps.find((a) => a._role === 'api')!;
    const grants = apps.filter((a) => a._role !== 'api').map((a, i) => ({ id: guid(`grant:${d.key}:${a._role}`), clientId: spOf(a._role).id, clientAppId: a.appId, resourceId: spOf('api').id, resourceAppId: apiApp.appId, consentType: a._role === 'system' ? 'Application' : 'AllPrincipals', scope: a._role === 'system' ? 'Orders.ReadWrite.All' : 'access_as_user', _order: i })).map(({ _order, ...g }) => g);
    const attach = (roles: string[]): O[] => roles.filter((x) => d.roles.includes(x)).map((x) => ({ appId: APPID(d.key, x) }));
    const flows = [{ id: guid(`flow:${d.key}`), '@odata.type': '#microsoft.graph.externalUsersSelfServiceSignUpEventsFlow', displayName: `${d.name} sign-up and sign-in`, priority: 100, conditions: { applications: { includeAllApplications: false, includeApplications: attach(d.key === 'help' ? ['spa', 'help-desk'] : d.key === 'wholesale' || d.key === 'sandbox' ? ['spa'] : ['spa', 'native']) } }, onAuthenticationMethodLoadStart: { '@odata.type': '#microsoft.graph.onAuthenticationMethodLoadStartExternalUsersSelfServiceSignUp', identityProviders: [{ id: 'EmailPassword-OAUTH' }] }, onAttributeCollection: { attributes: [{ id: 'email' }, { id: 'displayName' }] } }];
    const ca = [
      { id: guid(`ca:${d.key}:mfa`), displayName: 'Require MFA for staff', state: d.kind === 'test' ? 'disabled' : 'enabled', conditions: { applications: { includeApplications: ['All'] }, users: { includeUsers: ['All'], excludeUsers: [guid(`breakglass:${d.key}`)] }, clientAppTypes: ['all'] }, grantControls: { operator: 'OR', builtInControls: ['mfa'] } },
      { id: guid(`ca:${d.key}:classic`), displayName: 'Block classic authentication', state: 'enabled', conditions: { applications: { includeApplications: ['All'] }, users: { includeUsers: ['All'] }, clientAppTypes: ['exchangeActiveSync', 'other'] }, grantControls: { operator: 'OR', builtInControls: ['block'] } },
      ...(d.key === 'help' ? [{ id: guid(`ca:${d.key}:desk`), displayName: 'Help desk app report-only', state: 'enabledForReportingButNotEnforced', conditions: { applications: { includeApplications: [APPID(d.key, 'help-desk')] }, users: { includeUsers: ['All'] }, clientAppTypes: ['all'] }, grantControls: { operator: 'AND', builtInControls: ['mfa', 'compliantDevice'] } }] : []),
    ];
    out[d.key] = { _shape: 'assumed', directory: { id: tenantId, displayName: d.name, verifiedDomains: [{ name: d.domain, isDefault: true }], _kind: d.kind, _brand: d.brand }, applications: apps, servicePrincipals: sps, oauth2PermissionGrants: grants, userFlows: flows, conditionalAccessPolicies: ca };
    summary.push({ key: d.key, id: tenantId, displayName: d.name, kind: d.kind, brand: d.brand, applications: apps.length, userFlows: flows.length, conditionalAccessPolicies: ca.length });
  }
  return { directories: { _shape: 'assumed', value: summary }, byDirectory: out };
}

export function identityTruth(): O {
  return { people: PEOPLE.map((p) => ({ id: p.id, kind: p.kind, jiraAccountId: p.accountId, names: p.names, emails: p.emails })), note: 'Ground truth for identity resolution: names[i] and emails[i] are used together by the git plan; the same person appears under two names and two emails.' };
}

// ---------------------------------------------------------------------------------------------------------------- world + expected answers
export interface AcmeWorld { jira: AcmeJira; repos: Record<string, SimRepo>; ado: O; azure: O; dirs: O; truth: O }
export function buildAcme(): AcmeWorld {
  return { jira: buildJira(), repos: { 'acme-api': simulateRepo('acme-api'), 'acme-web': simulateRepo('acme-web') }, ado: buildAdo(), azure: buildAzure(), dirs: buildDirectories(), truth: identityTruth() };
}
const KEY_RE = /\b(ACME|WEB)-\d+\b/g;
const readRepoFiles = (w: AcmeWorld, repo: string, branch = 'main'): Record<string, string> => (w.repos[repo] ? (w.repos[repo]!.files[branch] ?? {}) : Object.fromEntries(Object.entries(w.ado.repoManifests.byRepo[repo] ?? {}) as [string, string][]));
const pinOf = (files: Record<string, string>): { version: string; framework: string } | null => {
  for (const [p, t] of Object.entries(files)) {
    if (!p.endsWith('.csproj')) continue;
    const m = /<PackageReference Include="acme\.Services\.Encryption" Version="([^"]+)"/.exec(t), fw = /<TargetFramework>([^<]+)<\/TargetFramework>/.exec(t);
    if (m) return { version: m[1]!, framework: fw ? fw[1]! : 'unknown' };
  }
  return null;
};
const jiraText = (j: AcmeJira, key: string): { summary: string; description: string; comments: { id: string; text: string }[] } => {
  const iss = j.issues[key]!;
  return { summary: iss.fields.summary, description: iss._markdown.description, comments: Object.entries(j.commentMarkdown[key] ?? {}).map(([id, text]) => ({ id, text })) };
};
const adrTitle = (t: string): string => (/^#\s*(.+)$/m.exec(t)?.[1] ?? '');

export function computeExpected(w: AcmeWorld): O {
  const j = w.jira;
  // 1. repos pinning the package
  const q1 = (w.ado.repositories.value as O[]).flatMap((r) => {
    const pin = pinOf(readRepoFiles(w, r.name));
    if (!pin) return [];
    const others = w.repos[r.name] ? Object.keys(w.repos[r.name]!.files).filter((b) => b !== 'main').flatMap((b) => { const p = pinOf(w.repos[r.name]!.files[b]!); return p && (p.version !== pin.version || p.framework !== pin.framework) ? [{ branch: b, ...p }] : []; }).sort((x, y) => (x.branch < y.branch ? -1 : 1)) : [];
    return [{ repo: r.name, version: pin.version, framework: pin.framework, state: r.isDisabled ? 'retired' : 'live', otherBranches: others }];
  }).sort((a, b) => (a.repo < b.repo ? -1 : 1));
  // 2. production function apps on net6 in-process, with executions
  const q2apps: O[] = [], gaps: O[] = [];
  for (const s of w.azure.subscriptions.value as O[]) {
    const res = w.azure.resources[SUBS.find((x) => subId(x.key) === s.subscriptionId)!.key];
    if (res.error) { gaps.push({ subscriptionId: s.subscriptionId, displayName: s.displayName, error: res.error.code }); continue; }
    for (const r of res.value as O[]) {
      if (r.type !== 'Microsoft.Web/sites' || r.kind !== 'functionapp' || r.tags.env !== 'prod') continue;
      const site = w.azure.sites[r.name], settings = site.appSettings.properties;
      if (settings.FUNCTIONS_WORKER_RUNTIME !== 'dotnet' || !String(site.config.properties.netFrameworkVersion ?? '').startsWith('v6')) continue;
      const total = (m: O): number => (m.value[0].timeseries[0].data as O[]).reduce((a, d) => a + d.total, 0);
      q2apps.push({ app: r.name, subscriptionId: s.subscriptionId, runtime: 'net6 in-process', functions: (site.functions.value as O[]).map((f) => f.properties.name), executions30d: total(w.azure.metrics[`${r.name}-30d`]), executions90d: total(w.azure.metrics[`${r.name}-90d`]) });
    }
  }
  q2apps.sort((a, b) => (a.app < b.app ? -1 : 1));
  // 3. everything connected to two tickets
  const q3 = ['ACME-5', 'WEB-3'].map((key) => {
    const prs = (w.ado.pullrequests.value as O[]).filter((p) => p.workItemRefs.some((r: O) => r.id === key)).map((p) => ({ id: p.pullRequestId, repo: p.repository.name, status: p.status, title: p.title })).sort((a, b) => a.id - b.id);
    const commits: Record<string, number> = {};
    for (const [repo, sim] of Object.entries(w.repos)) { const n = sim.commits.filter((c) => (`${c.subject}\n${c.body}`.match(KEY_RE) ?? ([] as string[])).includes(key)).length; if (n) commits[repo] = n; }
    const repos = [...new Set([...prs.map((p) => p.repo), ...Object.keys(commits)])].sort();
    const decisions: O[] = [];
    for (const repo of Object.keys(w.repos)) for (const [p, t] of Object.entries(w.repos[repo]!.files.main!)) if ((p.startsWith('docs/adr/') || p.startsWith('docs/superpowers/plans/')) && new RegExp(`\\b${key}\\b`).test(t)) decisions.push({ repo, path: p, kind: p.startsWith('docs/adr/') ? 'adr' : 'plan', title: adrTitle(t) });
    const iss = j.issues[key]!;
    return { key, summary: iss.fields.summary, status: iss.fields.status.name, commentsCount: iss.fields.comment.total, pullRequests: prs, commitsByRepo: commits, repos, decisions, linkedTickets: (iss.fields.issuelinks as O[]).map((l) => (l.outwardIssue ?? l.inwardIssue).key).sort(keyCmp) };
  });
  // 4. deployed as
  const q4 = deployedAs(w, 'acme-api', 'prod-acme-api');
  const control = deployedAs(w, 'acme-web', 'prod-acme-api');
  // 5. tickets mentioning encryption
  const q5 = j.order.flatMap((key) => {
    const t = jiraText(j, key), where: string[] = [];
    if (/encryption/i.test(t.summary)) where.push('summary');
    if (/encryption/i.test(t.description)) where.push('description');
    for (const c of t.comments) if (/encryption/i.test(c.text)) where.push(`comment:${c.id}`);
    return where.length ? [{ key, summary: t.summary, assignee: j.issues[key]!.fields.assignee?.displayName ?? null, where }] : [];
  });
  // 6. sign-in directories and apps used by acme-api (repo configuration, cross-checked with the deployed settings)
  const cfg = JSON.parse(readRepoFiles(w, 'acme-api')['src/Acme.Api/appsettings.json']!);
  const deployed = w.azure.sites['prod-acme-api'].appSettings.properties as Record<string, string>;
  const q6 = (cfg.Authentication.Directories as O[]).map((d) => {
    const dir = Object.values(w.dirs.byDirectory as O).find((x: O) => x.directory.id === d.TenantId) as O;
    const apiApp = (dir.applications as O[]).find((a) => a.appId === d.ClientId)!;
    const clients = (dir.oauth2PermissionGrants as O[]).filter((g) => g.resourceAppId === apiApp.appId).map((g) => ({ appId: g.clientAppId, displayName: (dir.applications as O[]).find((a) => a.appId === g.clientAppId)!.displayName, role: (dir.applications as O[]).find((a) => a.appId === g.clientAppId)!._role })).sort((a, b) => (a.displayName < b.displayName ? -1 : 1));
    const flows = (dir.userFlows as O[]).map((fl) => fl.displayName);
    const tag = d.Brand === 'acme-retail' ? 'Retail' : 'Wholesale';
    return { brand: d.Brand, directoryId: dir.directory.id, directoryName: dir.directory.displayName, apiApp: { appId: apiApp.appId, displayName: apiApp.displayName }, clientApps: clients, userFlows: flows, matchesDeployedSettings: deployed[`AzureAd__${tag}TenantId`] === d.TenantId && deployed[`AzureAd__${tag}ClientId`] === d.ClientId };
  });
  // 7. recorded production setting state
  const recs = (w.azure.recordedSettings.records as O[]).filter((r) => r.setting === 'Encryption__Mode' && r.app === 'prod-acme-api').sort((a, b) => (a.recordedAt < b.recordedAt ? -1 : 1));
  const latest = recs[recs.length - 1]!, prev = recs.length > 1 ? recs[recs.length - 2]! : null;
  const q7 = { app: latest.app, setting: latest.setting, value: latest.value, recordedAt: latest.recordedAt, recordedBy: latest.recordedBy, previousValue: prev ? prev.value : null, matchesDeployedSettings: deployed[latest.setting] === latest.value };
  return {
    _note: 'Computed by computeExpected() in test/helpers/acme.ts from the fixture; never edit by hand.', asOf: ACME_ASOF,
    q1: { question: 'Which repos pin acme.Services.Encryption, with version, framework and live or retired state?', answer: q1 },
    q2: { question: 'Which production function apps run net6 in-process, and how many executions in 30 days?', answer: q2apps, coverageGaps: gaps },
    q3: { question: 'What is connected to ACME-5 and WEB-3?', answer: q3 },
    q4: { question: 'Is repo acme-api deployed as app prod-acme-api?', answer: q4, control },
    q5: { question: "Which tickets mention 'encryption' in text or comments, and who is assigned?", answer: q5 },
    q6: { question: 'Which sign-in directories and apps does the acme API use?', answer: q6 },
    q7: { question: 'What is the recorded state of the production Encryption__Mode setting?', answer: q7 },
  };
}
/** Is `repo` deployed as `app`? Evidence classes: declared (a file or tag names it), observed (a successful run), inferred (similar names only). */
export function deployedAs(w: AcmeWorld, repo: string, app: string): O {
  const evidence: O[] = [];
  const yaml = readRepoFiles(w, repo)['azure-pipelines.yml'];
  if (yaml && [...yaml.matchAll(/appName:\s*(\S+)/g)].some((m) => m[1] === app)) evidence.push({ kind: 'pipeline-yaml', class: 'declared', source: `${repo}:azure-pipelines.yml`, detail: `appName: ${app}` });
  const defs = (w.ado.pipelines.value as O[]).filter((d) => d.configuration.repository.name === repo && d.name.endsWith('deploy'));
  if (yaml && defs.length && evidence.some((e) => e.kind === 'pipeline-yaml')) {
    for (const d of defs) {
      const ok = (w.ado.pipelineRuns.byPipelineId[String(d.id)].value as O[]).filter((r) => r.result === 'succeeded' && r.templateParameters.environment === 'prod' && r.resources.repositories.self.refName === 'refs/heads/main');
      if (ok.length) { const last = ok[ok.length - 1]!; evidence.push({ kind: 'pipeline-run', class: 'observed', source: `ado pipeline ${d.name} run ${last.id}`, detail: `succeeded ${last.finishedDate}` }); }
    }
  }
  for (const s of w.azure.subscriptions.value as O[]) {
    const res = w.azure.resources[SUBS.find((x) => subId(x.key) === s.subscriptionId)!.key];
    for (const r of (res.value ?? []) as O[]) if (r.name === app && r.tags?.repo === repo) evidence.push({ kind: 'resource-tag', class: 'declared', source: `azure ${app}`, detail: `tag repo=${repo}` });
  }
  const base = app.replace(/^(prod|qa)-/, '');
  if (base === repo || repo.endsWith(`-${base.replace(/^acme-/, '')}`) || base.endsWith(repo.replace(/^acme-/, ''))) evidence.push({ kind: 'name-match', class: 'inferred', source: `${repo} ~ ${app}`, detail: 'names share a stem' });
  const has = (c: string): boolean => evidence.some((e) => e.class === c);
  const confidence = has('declared') && has('observed') ? 'confirmed' : has('declared') ? 'declared' : has('inferred') ? 'inferred' : 'none';
  return { repo, app, deployed: confidence === 'confirmed' || confidence === 'declared', confidence, evidence };
}

// ---------------------------------------------------------------------------------------------------------------- rendering
const json = (o: unknown): string => `${JSON.stringify(o, null, 2)}\n`;
/** Everything that is checked in under test/fixtures/acme (except README.md): relative path -> text. Pure; two calls are identical. */
export function renderAcmeFixture(): Map<string, string> {
  const w = buildAcme(), out = new Map<string, string>();
  const put = (p: string, o: unknown): void => { out.set(p, json(o)); };
  const j = w.jira;
  put('jira/projects.json', j.projects); put('jira/boards.json', j.boards); put('jira/sprints.json', j.sprints); put('jira/versions.json', j.versions); put('jira/statuses.json', j.statuses); put('jira/workflows.json', j.workflows); put('jira/fields.json', j.fields); put('jira/issuelinktypes.json', j.linkTypes);
  put('jira/issues.json', { movedKeys: j.movedKeys, order: j.order, issues: j.issues });
  put('jira/comments.json', { byKey: j.comments, markdownByKey: j.commentMarkdown });
  put('jira/changelogs.json', { note: 'Full histories per key, oldest first. Search with expand=changelog truncates at 100; use issueChangelogPage for the rest.', byKey: j.changelogs });
  put('jira/remotelinks.json', j.remotelinks); put('jira/worklogs.json', j.worklogs);
  put('jira/search-first-page.json', searchPage(j, { pageSize: 10, expandChangelog: true }));
  for (const [k, v] of Object.entries(w.ado)) put(`ado/${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}.json`, v);
  put('azure/subscriptions.json', w.azure.subscriptions);
  for (const [k, v] of Object.entries(w.azure.resources)) put(`azure/resources/${k}.json`, v);
  for (const [k, v] of Object.entries(w.azure.sites)) put(`azure/sites/${k}.json`, v);
  for (const [k, v] of Object.entries(w.azure.metrics)) put(`azure/metrics/${k}.json`, v);
  put('azure/recorded-settings.json', w.azure.recordedSettings);
  put('entra/directories.json', w.dirs.directories);
  for (const [k, v] of Object.entries(w.dirs.byDirectory)) put(`entra/${k}.json`, v);
  put('identity-truth.json', w.truth);
  put('expected.json', computeExpected(w));
  return out;
}
export function writeAcmeFixture(dir: string): string[] {
  const files = renderAcmeFixture();
  for (const [rel, text] of files) { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  return [...files.keys()];
}
