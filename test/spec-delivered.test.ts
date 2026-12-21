// The delivered layer: ticket and statement states, the two bounds, the evidence rules (pure), and the layer end to end on a synthetic project (Acme data only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { bounds, delivLists, docsOnly, prMerged, skipSubject, statementState, ticketState } from '../lib/spec/delivered.ts';
import type { DelivTicket, TicketVerdict } from '../lib/spec/delivered.ts';
import { specWorld, fixTickets, fixProject, addProjectRequirements, FLAT_PROFILE } from './helpers/spec-world.ts';
import type { World } from './helpers/world.ts';
import { openStore } from '../lib/planstore.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN, workItem } from './helpers/history-gen.ts';
import type { Row } from '../lib/history/kinds.ts';

const L = delivLists({}, ['Done']);
const base: DelivTicket = { key: 'T-1', obs: null, planKnown: true, planDone: false, flowDone: false, flowStarted: false, proven: false, code: 0 };
const obs = (status: string, category: string, resolution = '', tier: 'history' | 'cache' = 'history'): DelivTicket['obs'] => ({ tier, status, category, resolution, at: '2026-12-01' });
const st = (t: Partial<DelivTicket>): string => ticketState({ ...base, ...t }, L).state;

test('a ticket: the newest tracker observation beats the plan status, in both directions', () => {
  assert.equal(st({ planDone: false, obs: obs('Done', 'done') }), 'claimed_done', 'the plan lags: the tracker wins');
  assert.equal(ticketState({ ...base, obs: obs('Done', 'done') }, L).disagree, 'plan_lags');
  assert.equal(st({ planDone: true, obs: obs('In Progress', 'indeterminate') }), 'conflicted', 'the plan says done, the tracker says not: not settled');
  assert.equal(ticketState({ ...base, planDone: true, obs: obs('To Do', 'new') }, L).disagree, 'reopened');
  assert.equal(st({ planDone: true }), 'claimed_done', 'no observation: the plan status stands');
  assert.equal(st({ planKnown: false, planDone: false }), 'ticketed');
  assert.equal(ticketState({ ...base, planKnown: false }, L).tier, 'none');
  assert.equal(ticketState({ ...base, planDone: true }, L).tier, 'plan');
  assert.equal(ticketState({ ...base, obs: obs('Done', 'done', '', 'cache') }, L).tier, 'cache');
  assert.equal(st({ planKnown: false, obs: obs('Done', 'done') }), 'claimed_done', 'a ticket the plan holds no status for follows the tracker without a disagreement');
  assert.equal(ticketState({ ...base, planKnown: false, obs: obs('Done', 'done') }, L).disagree, null);
});

test('a ticket: the resolution is read, not only the status; Won\'t Do, Duplicate and Cannot Reproduce are never delivered', () => {
  for (const r of ["Won't Do", 'Duplicate', 'Cannot Reproduce', 'No se hará', 'Duplicado', 'REJECTED']) assert.equal(st({ planDone: true, obs: obs('Done', 'done', r) }), 'dropped', r);
  assert.equal(st({ obs: obs('Done', 'done', 'Done') }), 'claimed_done', 'a Done resolution is delivered');
  assert.equal(st({ obs: obs('Done', 'done', 'Fixed') }), 'claimed_done');
});

test('a ticket: code evidence needs a done signal; proof wins; started work is in progress', () => {
  assert.equal(st({ planDone: true, code: 2 }), 'code_evidenced');
  assert.equal(st({ planDone: true, code: 2, proven: true }), 'verified');
  assert.equal(st({ planDone: true, proven: true }), 'verified');
  assert.equal(st({ code: 3 }), 'in_progress', 'a commit alone does not make a ticket delivered');
  assert.equal(st({ flowStarted: true }), 'in_progress');
  assert.equal(st({ obs: obs('In Progress', 'indeterminate'), planDone: false }), 'in_progress');
  assert.equal(st({ obs: obs('To Do', 'new'), planDone: false }), 'ticketed');
  assert.equal(st({ flowDone: true, planKnown: false }), 'claimed_done', 'the flow says done and nothing else speaks');
  const closed = delivLists({}, ['Done', 'Shipped']);
  assert.equal(ticketState({ ...base, planDone: false, obs: obs('Shipped', '') }, closed).state, 'claimed_done', 'a configured closed status counts without a category (a cache observation)');
});

test('evidence rules: a revert, a merge-only or a docs-only commit is not evidence; a merged pull request is; the lists come from data and the config replaces them', () => {
  assert.equal(skipSubject('Revert "Add routes"', L), true);
  assert.equal(skipSubject('Merge branch main into feature', L), true);
  assert.equal(skipSubject('Revertir cambio de rutas', L), true);
  assert.equal(skipSubject('Add revert button', L), false);
  assert.equal(docsOnly(['docs/a.md', 'README.MD'], L), true);
  assert.equal(docsOnly(['docs/a.md', 'src/a.ts'], L), false);
  assert.equal(docsOnly([], L), false, 'no path list: nothing says it is docs');
  assert.equal(prMerged('completed', '', L), true);
  assert.equal(prMerged('abandoned', '', L), false);
  assert.equal(prMerged('closed', 'abc123', L), true, 'a merge commit says it merged');
  const own = delivLists({ notDelivered: ['Out of scope'], skipPrefixes: ['chore'], docsExt: ['.csv'], mergedStates: ['landed'] }, []);
  assert.equal(ticketState({ ...base, obs: obs('Done', 'done', 'Out of scope') }, own).state, 'dropped');
  assert.equal(ticketState({ ...base, obs: obs('Done', 'done', "Won't Do") }, own).state, 'claimed_done', 'a list of the config replaces the shipped one: Won\'t Do is no longer a not-delivered resolution here');
  assert.equal(skipSubject('chore: tidy', own), true);
  assert.equal(skipSubject('Revert x', own), false);
  assert.equal(docsOnly(['a.csv'], own), true);
  assert.equal(prMerged('landed', '', own), true);
});

const tv = (state: TicketVerdict['state']): TicketVerdict => ({ state, tier: 'plan', disagree: null, why: '' });
test('a statement takes the weakest state of its tickets; a requirement with no ticket is specified; nothing reaching it is not_specified', () => {
  const ts = new Map<string, TicketVerdict>([['A', tv('verified')], ['B', tv('claimed_done')], ['C', tv('code_evidenced')], ['D', tv('in_progress')], ['E', tv('dropped')], ['F', tv('conflicted')]]);
  const s = (tickets: string[], coverage = 'covered', emptyNodes = 0) => statementState({ coverage, tickets, emptyNodes }, ts);
  assert.deepEqual([s(['A', 'C']).state, s(['A', 'B']).state, s(['C', 'D']).state, s(['B', 'E']).state, s(['B', 'F']).state], ['code_evidenced', 'claimed_done', 'in_progress', 'dropped', 'conflicted']);
  assert.deepEqual(s(['A', 'B']).weakest, ['B']);
  assert.deepEqual(s(['A', 'C']), { state: 'code_evidenced', weakest: ['C'], allDone: true, allEvidenced: true });
  assert.equal(s(['A', 'B']).allEvidenced, false);
  assert.equal(s(['A', 'B']).allDone, true);
  assert.equal(s(['B', 'F']).allDone, false, 'a conflicted ticket is in neither bound');
  assert.equal(s([], 'specified').state, 'specified');
  assert.equal(s(['A'], 'covered', 1).state, 'specified', 'an accepted requirement no ticket satisfies makes the statement specified');
  assert.equal(s(['A'], 'uncovered').state, 'not_specified');
  assert.equal(s(['A'], 'pending').state, 'not_specified');
  assert.equal(s(['Z']).state, 'specified', 'tickets the plan does not know give nothing to stand on');
});

test('the two bounds: the lower counts code evidence and proof only; the upper adds claimed_done; a partial cover is in neither; unverified is reported, never merged', () => {
  const ts = new Map<string, TicketVerdict>([['A', tv('verified')], ['B', tv('claimed_done')], ['C', tv('code_evidenced')], ['D', tv('ticketed')]]);
  const row = (tickets: string[], coverage: string) => ({ verdict: statementState({ coverage, tickets, emptyNodes: 0 }, ts), covered: coverage === 'covered' });
  const b = bounds([row(['A'], 'covered'), row(['B'], 'covered'), row(['C'], 'covered'), row(['D'], 'covered'), row(['B'], 'partial'), row([], 'uncovered')]);
  assert.deepEqual({ lower: b.lower, upper: b.upper, pctLower: b.pctLower, pctUpper: b.pctUpper, unverified: b.unverified, n: b.statements }, { lower: 2, upper: 3, pctLower: 33, pctUpper: 50, unverified: 1, n: 6 });
  assert.equal(b.states.claimed_done, 2, 'the partial statement shows in the state counts');
  assert.equal(b.states.not_specified, 1);
  assert.equal(bounds([]).pctLower, null);
});

// ---------------------------------------------------------------- end to end
const json = async (w: World, argv: string[]): Promise<Record<string, any>> => (JSON.parse((await w.run([...argv, '--json'])).out.join('\n')) as { data: Record<string, any> }).data;
const text = async (w: World, argv: string[]): Promise<string> => { const r = await w.run(argv); assert.equal(r.code, 0, `${argv.join(' ')}: ${r.out.join(' ')} ${r.err.join(' ')}`); return [...r.out, ...r.err].join('\n'); };
const reqId = (w: World, re: RegExp): string => String((openStore({ dir: w.dir, root: w.root }).readKind('requirement', { defaults: false }) as Array<Record<string, unknown>>).find((n) => re.test(String(n.text)) && n.gone !== true)?.id);
const item = (n: number, over: Record<string, unknown>): Row => ({ ...workItem('ACM', n), ...over });
const commitRow = (sha: string, workItems: string[], over: Record<string, unknown> = {}): Row => ({ ...SAMPLES.commit_ref, id: `host/acme/app@${sha}`, repo: 'host/acme/app', sha, date: '2026-12-01T00:00:00.000Z', subject: 'Add routes', work_items: workItems, ...over });

async function deliveredWorld(): Promise<{ w: World; a: string; b: string; c: string; d: string; e: string }> {
  const w = await specWorld({ profiles: [FLAT_PROFILE], tickets: fixTickets('flat-es.work-items.jsonl'), docs: ['flat-es.md'] });
  const p = await addProjectRequirements(w, fixProject('flat-es.project.jsonl'));
  await text(w, ['spec', 'ingest']);
  const a = reqId(w, /asignar rutas a los vehículos/), b = reqId(w, /programar los mantenimientos preventivos/), c = reqId(w, /registrar pagos parciales/), d = reqId(w, /ruta más corta/);
  const e = reqId(w, /emitir las facturas del servicio/);
  for (const [r, ref] of [[a, 'P1'], [b, 'P3'], [c, 'P4'], [d, 'P2'], [e, 'P5']] as const) await text(w, ['spec', 'accept', r, String(p.get(ref))]);
  const store = openStore({ dir: w.dir, root: w.root });
  // format 6: the plan stores no status. FL-2, FL-9 and FL-6 are Done in the plan through the done marker (FL-9 is In Progress in the tracker: reopened); FL-1 and FL-10 are Done in the tracker and the owner reopens them below (the plan lags)
  store.writeKind('ticket', (store.readKind('ticket', { defaults: false }) as Array<Record<string, unknown>>).map((t) => (['FL-2', 'FL-9', 'FL-6'].includes(String(t.key)) ? { ...t, impl_status: 'done' } : t)) as never);
  // FL-1 has a second xref whose older observation does not win; FL-10 is known to the tracker cache only (no work item row in the history tier)
  store.writeKind('xref', [['FL-1', 1], ['FL-1', 11], ['FL-2', 2], ['FL-9', 9], ['FL-6', 6], ['FL-10', 10]].map(([k, n]) => ({ type: 'ticket', id: k, sys: 'jira', xid: `ACM-${n}` })) as never);
  const fs = await import('node:fs'), path = await import('node:path'), cache = (xid: string, status: string, seen: string) => ({ sys: 'jira:t', xid, type: 'ticket', seen, fields: { status }, links: [], fp: '0123456789abcdef' });
  fs.mkdirSync(path.join(w.dir, 'cache'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'cache', 'jira.jsonl'), `${[cache('ACM-11', 'To Do', '2026-11-01'), cache('ACM-10', 'Done', '2026-12-10')].map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeHistoryRows(w.dir, 'work_item', [item(50, { status: 'Done', status_category: 'done' }), item(1, { status: 'Done', status_category: 'done', resolution: 'Done' }), item(2, { status: 'Done', status_category: 'done', resolution: 'Fixed' }), item(9, { status: 'In Progress', status_category: 'indeterminate' }), item(6, { status: 'Done', status_category: 'done', resolution: "Won't Do" })], { seen: SEEN });
  writeHistoryRows(w.dir, 'commit_ref', [commitRow('a'.repeat(40), ['jira:ACM-1']), commitRow('b'.repeat(40), ['jira:ACM-2'], { subject: 'Revert "Add routes"' }), commitRow('c'.repeat(40), ['jira:ACM-2'], { paths: ['docs/readme.md'] }), commitRow('d'.repeat(40), ['jira:ACM-50'])], { seen: SEEN });
  writeHistoryRows(w.dir, 'pull_request', [{ ...SAMPLES.pull_request, id: 'host/acme/app#9', repo: 'host/acme/app', state: 'completed', work_items: ['jira:ACM-50'] }], { seen: SEEN });
  assert.equal((await w.run(['record', 'reopen', 'FL-1', 'FL-10', '--reason', 'the plan lags: the tracker says Done and the owner has not confirmed it'])).code, 0);
  assert.equal((await w.run(['maintain', 'build'])).code, 0);
  return { w, a, b, c, d, e };
}

test('status --spec shows the delivered states, both bounds and what is unverified; the plan lag, a reopen, a resolution and no-code are told apart', async () => {
  const { w } = await deliveredWorld();
  const j = await json(w, ['status', '--spec']), dl = j.delivered;
  // a: FL-1 tracker Done + a commit that names it -> code_evidenced (the plan says To Do: it lags)
  // b: FL-2 Done, its only commits are a revert and a docs-only one (no evidence) -> claimed_done; FL-9 reopened in the tracker -> conflicted, the weakest
  // c: FL-6 resolved Won't Do -> dropped; d: P2 has no ticket -> specified
  assert.deepEqual({ code_evidenced: dl.states.code_evidenced, conflicted: dl.states.conflicted, dropped: dl.states.dropped, specified: dl.states.specified, claimed_done: dl.states.claimed_done }, { code_evidenced: 1, conflicted: 1, dropped: 1, specified: 1, claimed_done: 1 });
  assert.deepEqual(dl.tickets.disagree, { plan_lags: 2, reopened: 1 }, 'FL-1 and FL-10 are done in the tracker and not in the plan');
  assert.deepEqual(dl.tickets.by_tier, { history: 4, cache: 1, plan: 0, none: 0 });
  assert.equal(dl.tickets.with_revert, 1);
  assert.deepEqual(dl.code_rows, { commits: 4, pullRequests: 1 }, 'rows that name no ticket of the plan are counted as rows and used for nothing');
  assert.deepEqual({ lower: dl.lower, upper: dl.upper, unverified: dl.unverified }, { lower: 1, upper: 2, unverified: 1 });
  const out = await text(w, ['status', '--spec']);
  assert.match(out, /^headline: % with evidence \(unaudited\) \d+%; delivered with evidence \(unaudited\) 3% to 6% \(lower bound: code evidence or proof only; upper bound/m);
  assert.match(out, /^not published as % covered or % delivered: no audit labels are recorded/m);
  assert.match(out, /^delivered states: .*specified 1.*dropped 1.*conflicted 1.*code_evidenced 1; unverified \(done by the tracker or the plan, no code linked\) 1$/m);
  const list = await text(w, ['spec', 'delivered']);
  assert.match(list, /code_evidenced <- FL-1 code_evidenced via history \(plan_lags\): done, with code linked by key/);
  assert.match(list, /conflicted <- FL-9 conflicted via history \(reopened\): the plan says done, the newest tracker observation says it is not/);
  assert.match(list, /dropped <- FL-6 dropped via history: the tracker resolved it as not delivered/);
  assert.match(list, /claimed_done <- FL-10 claimed_done via cache \(plan_lags\): done by the tracker or the plan, no code linked/);
  assert.match(await text(w, ['spec', 'delivered', '--state', 'dropped']), /^1 statement\(s\) in state dropped/m);
  const bad = await w.run(['spec', 'delivered', '--state', 'nope']);
  assert.equal(bad.code, 2);
});

test('a graph with no commit or pull request rows says so: no code evidence is possible, claimed_done stays reported apart and "no commit found" is never "not delivered"', async () => {
  const { w } = await deliveredWorld();
  const fs = await import('node:fs'), path = await import('node:path');
  for (const k of ['commit_ref', 'pull_request']) fs.rmSync(path.join(w.dir, 'history', k), { recursive: true, force: true });
  const j = await json(w, ['status', '--spec']);
  assert.equal(j.delivered.states.code_evidenced, 0);
  assert.equal(j.delivered.states.claimed_done, 2, 'tracker done, no code: reported apart');
  assert.deepEqual({ lower: j.delivered.lower, upper: j.delivered.upper, unverified: j.delivered.unverified }, { lower: 0, upper: 2, unverified: 2 });
  assert.match(await text(w, ['status', '--spec']), /the graph holds no commit or pull request rows, so no statement can be code evidenced \(no commit found means unverified, never not delivered\)/);
});

test('a merged pull request that names the ticket is code evidence; an abandoned one is not', async () => {
  const { w } = await deliveredWorld();
  const fs = await import('node:fs'), path = await import('node:path');
  fs.rmSync(path.join(w.dir, 'history', 'commit_ref'), { recursive: true, force: true });
  const pr = (n: number, state: string): Row => ({ ...SAMPLES.pull_request, id: `host/acme/app#${n}`, repo: 'host/acme/app', state, work_items: ['jira:ACM-1'] });
  writeHistoryRows(w.dir, 'pull_request', [pr(1, 'abandoned')], { seen: SEEN });
  assert.equal((await json(w, ['status', '--spec'])).delivered.states.code_evidenced, 0);
  writeHistoryRows(w.dir, 'pull_request', [pr(2, 'completed')], { seen: SEEN });
  assert.equal((await json(w, ['status', '--spec'])).delivered.states.code_evidenced, 1);
});
