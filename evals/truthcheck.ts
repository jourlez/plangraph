// Independent check of generated ground truth against the real `plangraph` CLI (a different code path: SQLite index, command wiring),
// on a workspace built by the case's own generated scaffold.sh (so the scaffold and the overlay are tested too). Zero model calls.
// checkTruth(cases, { evalDir, tmp }) -> { checked: [ids], unchecked: [ids], mismatches: [{id, what}] }. Messages name the case and the
// field, never data values (real-project text must not leak into logs).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readStoreAt } from '../lib/planstore.ts';
import type { EvalCase, TruthArgs, TruthValue } from './schema.ts';

export interface TruthCheck { checked: string[]; unchecked: string[]; mismatches: Array<{ id: string; what: string }> }
// the JSON a `plangraph ... --json` command prints under `data`; each case reads only the fields it names
interface BrainData { lines?: string[]; found?: boolean; ready?: boolean; ok?: boolean; more?: unknown; reasons: Array<{ code: string; kind: string; key: string; detail?: string; warn?: boolean }>; total?: number; violations?: Array<{ code: string; key: string }> }

const sortS = (a: Iterable<string>) => [...a].sort();
const same = (a: Iterable<string>, b: Iterable<string>) => JSON.stringify(sortS(a)) === JSON.stringify(sortS(b));

function scaffold(evalDir: string, c: EvalCase, tmp: string): { ws: string; error?: string } {
  const ws = fs.mkdtempSync(path.join(tmp, 'tc-'));
  const r = spawnSync('bash', [path.join(evalDir, c.id, 'scaffold.sh')], { cwd: ws, encoding: 'utf8', timeout: 120000, env: { PATH: process.env.PATH, HOME: tmp, TMPDIR: tmp } });
  if (r.status !== 0) return { ws, error: 'scaffold failed' };
  return { ws };
}

/** A workspace's files outside .git as one string (name, mode, size, bytes): equal before and after means a case changed nothing. */
function digest(root: string): string {
  const h = crypto.createHash('sha256');
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (d === root && e.name === '.git') continue; // git refreshes its own index on a read
      const f = path.join(d, e.name), st = fs.lstatSync(f);
      h.update(`${path.relative(root, f)}\0${st.mode}\0${st.size}\0`);
      if (e.isDirectory()) walk(f); else if (e.isSymbolicLink()) h.update(fs.readlinkSync(f)); else if (e.isFile()) h.update(fs.readFileSync(f));
    }
  };
  walk(root);
  return h.digest('hex');
}

export function checkTruth(cases: EvalCase[], { evalDir, tmp }: { evalDir: string; tmp: string }): TruthCheck {
  const brainBin = path.join(evalDir, '..', 'bin', 'plangraph');
  const out: TruthCheck = { checked: [], unchecked: [], mismatches: [] };
  // Cases whose generated scaffold.sh and overlay.json are byte-identical build byte-identical workspaces, so each distinct pair is scaffolded
  // once (a scaffold is a dozen processes) and its cases read the same workspace one after the other. Every case still runs the same CLI
  // commands against the scaffold's own output, and a case that changed anything in the workspace is reported as a mismatch instead of
  // handing a changed workspace to the next case.
  const built = new Map<string, { ws: string; error?: string; sum: string }>();
  const scaffoldOnce = (c: EvalCase) => {
    const file = (n: string) => { try { return fs.readFileSync(path.join(evalDir, c.id, n), 'utf8'); } catch { return ''; } };
    const key = JSON.stringify([file('scaffold.sh'), file('overlay.json')]);
    let b = built.get(key);
    if (!b) { const sc = scaffold(evalDir, c, tmp); b = { ...sc, sum: sc.error ? '' : digest(sc.ws) }; built.set(key, b); }
    return b;
  };
  for (const c of cases) {
    const t = c.truth;
    if (!t) { out.unchecked.push(c.id); continue; }
    const bad = (what: string) => out.mismatches.push({ id: c.id, what });
    const sc = scaffoldOnce(c);
    if (sc.error) { bad(sc.error); continue; }
    // a private plugin data directory under the temp root: bin/plangraph's compile cache never goes to the real HOME
    const run = (...a: string[]) => spawnSync(process.execPath, [brainBin, ...a], { cwd: sc.ws, encoding: 'utf8', timeout: 120000, env: { ...process.env, CLAUDE_PLUGIN_DATA: path.join(tmp, 'plugin-data') } });
    const json = (...a: string[]): BrainData | null => { const r = run(...a, '--json'); try { return JSON.parse(r.stdout).data; } catch { return null; } };
    const lines = (...a: string[]) => (json(...a)?.lines) || [];
    // `ticket KEY` answers in sections (== ticket, == ready, == links, == chain, == context): the first line of one of them
    const sectionLine = (key: string, name: string): string => { const t = run('ticket', key).stdout.split('\n'); const i = t.indexOf(`== ${name}`); return i >= 0 ? (t[i + 1] ?? '') : ''; };
    const planDir = path.join(sc.ws, c.fixture.size === 'R' ? (fs.readFileSync(path.join(sc.ws, '.plangraphrc'), 'utf8').match(/"dir":"([^"]+)"/) as RegExpMatchArray)[1] : '.plangraph'); // as RegExpMatchArray: the scaffold wrote .plangraphrc with a "dir"
    const storedNotReady = (): string[] => (readStoreAt(planDir).readText('ticket') ?? '').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { key: string; verdict?: string }).filter((r) => r.verdict && r.verdict !== 'READY').map((r) => r.key);
    const verdictLines = (): string[] => lines('status', '--blockers').slice(1).filter((x) => /: (?:.*; )?verdict /.test(x)).map((x) => x.split(':')[0] as string);
    const v = t.value as Required<TruthValue>, a = t.args as Required<TruthArgs>; // the generator sets the fields each derive reads (evals/families.ts)
    let handled = true;
    const readyOf = (k: string, extra: string[] = []) => { const d = (json('ticket', k, ...extra) as unknown as { ready?: BrainData } | null)?.ready ?? null; return d ? { ready: d.ready, kinds: d.reasons.filter((x) => x.code === 'OPEN_ITEM').map((x) => x.kind), waits: d.reasons.filter((x) => x.code === 'WAITS').map((x) => x.key), verdict: (d.reasons.find((x) => x.code === 'VERDICT') || {}).detail || 'READY' } : null; };
    switch (t.derive) {
      case 'lookup': {
        if (v.found === false) { if (!lines('ticket', a.key).includes('not in the plan')) bad('found'); break; }
        if (v.owner === undefined) { handled = false; break; }
        const l = sectionLine(a.key, 'ticket');
        if (!new RegExp(`plan S${v.sprint} ${String(v.owner).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: \\||<\\/untrusted>)`).test(l)) bad('owner/sprint'); // the status/verdict/owner group sits inside one inline fence since wave B
        break;
      }
      case 'ready': {
        const r = readyOf(a.key); if (!r) { bad('ready output'); break; }
        if (r.ready !== v.ok) bad('ok');
        if (v.findings && !same(r.kinds, v.findings)) bad('findings');
        if (v.unfinished && !same(r.waits, v.unfinished)) bad('unfinished');
        if (v.verdict && r.verdict !== v.verdict) bad('verdict');
        break;
      }
      case 'blockers-of': { const r = readyOf(a.key); if (!r || !same(r.waits, v.blockers)) bad('blockers'); break; }
      case 'readySet': {
        const sched = readStoreAt(path.join(sc.ws, c.fixture.size === 'R' ? (fs.readFileSync(path.join(sc.ws, '.plangraphrc'), 'utf8').match(/"dir":"([^"]+)"/) as RegExpMatchArray)[1] : '.plangraph')).readText('schedule') ?? ''; // as RegExpMatchArray: the scaffold wrote .plangraphrc with a "dir"
        const cell = sched.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => (r.version ?? 'current') === 'current' && r.owner === a.owner && r.sprint === a.sprint).map((r) => r.key);
        const got = cell.filter((k) => readyOf(k)?.ready === true);
        if (!same(got, v.ready)) bad('ready set');
        break;
      }
      case 'whatif': {
        const d = json('try', a.key, '--to', a.to, '--sprint', String(a.sprint));
        if (!d) { bad('whatif output'); break; }
        if (d.ok !== v.ok) bad('ok');
        if (!same([...new Set(d.reasons.filter((x) => !x.warn).map((x) => x.code))], v.codes)) bad('codes');
        if (d.more) bad('reasons truncated');
        break;
      }
      case 'proposeMove': {
        const txt = run('record', 'repair', a.key, '--to', a.to, '--sprint', String(a.sprint), '--dry-run').stdout;
        const moved = txt.split('\n').filter((l) => l.includes(' > ')).map((l) => l.split(' ')[0]).filter((k) => k !== a.key);
        if (!same(moved, v.moved)) bad('moved');
        break;
      }
      case 'computeStale': {
        const l = run('check', '--stale', '--ref', 'HEAD', '--list').stdout.split('\n');
        const st = l.filter((x) => /^\S+: /.test(x) && !x.startsWith('stale vs')).map((x) => x.split(':')[0]);
        if (!same(st, v.stale as string[])) bad('stale'); // as string[]: a stale case carries the list (the count form has no stale list)
        if (v.edited && !same(l.filter((x) => /: plan(?:,|$| via)/.test(x)).map((x) => x.split(':')[0]), v.edited)) bad('edited');
        break;
      }
      case 'chain': { const l = sectionLine(a.key, 'chain'); if (!l.startsWith(`longest chain behind ${a.key}: ${v.hops} hops`)) bad('hops'); break; }
      case 'verifyPlan': {
        const d = json('check', '--independent', '-v'); // -v: the full list (the default prints 20, and BLOCKED warnings now share it with CAPACITY)
        if (d && d.total !== undefined && d.total > (d.violations || []).length) { bad('verify list truncated'); break; }
        const cap = (d?.violations || []).filter((x) => x.code === 'CAPACITY');
        if (a.valid) { // reassign-safe: every slot whatif accepts is exactly the valid set
          for (const s of a.valid) { const w = json('try', a.key, '--to', s.to, '--sprint', String(s.sprint)); if (!w || !w.ok) { bad('a valid slot is refused by whatif'); break; } }
          break;
        }
        if (v.over && a.person === undefined) { if (!same(cap.map((x) => x.key), v.over)) bad('over'); if (v.count !== cap.length) bad('count'); }
        else if (v.over) { if (!same(cap.filter((x) => x.key.startsWith(a.person + ' S')).map((x) => x.key), v.over)) bad('over'); }
        else handled = false;
        break;
      }
      // `status --blockers` lists every ticket that cannot start now (one line each: `KEY: verdict V; open item [K]; waits for P`) and leaves closed
      // tickets out. The not-READY question is about the stored verdict of every ticket, so the truth is read from the plan data, and the command
      // must name each of those tickets that is not closed with its verdict.
      case 'blockers': {
        const stored = storedNotReady(), shown = verdictLines();
        if (v.count !== stored.length) bad('count');
        if (v.not_ready && !same(stored, v.not_ready as string[])) bad('keys'); // as string[]: the listing form carries not_ready
        if (shown.some((k) => !stored.includes(k))) bad('listed');
        break;
      }
      case 'blockers+verifyPlan': {
        if (storedNotReady().length !== v.not_ready) bad('not_ready');
        if (verdictLines().some((k) => !storedNotReady().includes(k))) bad('listed');
        if ((json('check', '--independent', '-v')?.violations || []).filter((x) => x.code === 'CAPACITY').length !== v.over_capacity) bad('over_capacity');
        break;
      }
      case 'readySet+jira': {
        for (const k of v.newly_ready) { if (readyOf(k, ['--jira', 'jira-snapshot.json'])?.ready !== true) bad('newly ready with snapshot'); if (readyOf(k)?.ready !== false) bad('newly ready was already ready'); }
        const snap = JSON.parse(fs.readFileSync(path.join(sc.ws, 'jira-snapshot.json'), 'utf8'));
        const changed = Object.keys(snap).filter((k) => !sectionLine(k, 'ticket').includes(`Jira ${snap[k].status} |`));
        if (!same(changed, v.changed)) bad('changed');
        break;
      }
      case 'forecast': { const l = lines('forecast')[0] || ''; if (!l.startsWith(`FORECAST [${v.state} `) && !(v.state === 'REFUSED' && l.startsWith('FORECAST [LOW-CONFIDENCE '))) bad('state'); break; } // thin history (one to four sprints): the command gives a low-confidence range, which is the library's no-probability state
      default: handled = false;
    }
    (handled ? out.checked : out.unchecked).push(c.id);
    if (digest(sc.ws) !== sc.sum) bad('workspace changed by the case');
  }
  for (const b of built.values()) fs.rmSync(b.ws, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); // a file system indexer can add an entry while the tree is removed
  return out;
}
