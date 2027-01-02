// Tiny mutation runner: applies a fixed list of one-line source mutations to a COPY of the repo (the working tree is never touched),
// runs the relevant test files against each, and prints which test killed it and the counts. A mutation is killed when a test fails by itself; the run of a
// mutant stops at that first failure. A mutant whose tests only ran out of time, crashed, did not load or ended with no named failure is NOT killed: it is reported apart and fails the run (scripts/mutate-run.ts).
// The mutants run in parallel, one repository copy per worker (scripts/mutate-pool.ts); the report lists survivors in mutant order.
// Usage: node scripts/mutate.ts [--list] [--stale] [--jobs N] [--files a.ts,b.ts] [--shard I/N] [--dry-run] [--control] [--json FILE] (default jobs: half the cores, between min(cores, 4) and 16; MUTATE_JOBS sets it too, --jobs wins). --stale only checks that every entry still matches its file.
// --files runs only the mutants of those source files (a pre-push check of what you changed); --shard runs slice I of N, balanced by the recorded duration of each mutant's tests
// (the CI mutation job runs the slices in parallel; together they are exactly the full run). --stale and --list always cover every entry.
// --control runs the same tests in the same way with NO mutation applied: every run must pass, which shows that the load of N workers fails no test by itself. --json writes the outcome of each mutant to FILE.
// Exit 0 when all mutants are killed, 1 when any survived, timed out or ended in error, 2 on a stale mutation, a red baseline or a bad --jobs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { defaultJobs, pool, parseJobs, parseSelect, selectMutants } from './mutate-pool.ts';
import { killAll, limitMs, runTests } from './mutate-run.ts';
import type { Outcome } from './mutate-run.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const ST = 'test/stale.test.ts', OI = 'test/openitems.test.ts';
const SAN = ['test/sanitize.test.ts', 'test/security.test.ts', 'test/security-final.test.ts'];
const DB = ['test/build-extra.test.ts', 'test/cli-core.test.ts', 'test/security-final.test.ts'];
// [file, exact text (must occur exactly once), replacement, test files]
/** @type {Array<[string, string, string, string[]]>} */
const MUTATIONS: Array<[string, string, string, string[]]> = [
  ['lib/store.ts', 'if (isSet) items = [...new Set(items)].sort();', 'if (isSet) items = [...new Set(items)];', ['test/store.test.ts']],
  ['lib/store.ts', 'if (out[out.length - 1] !== line)', 'if (out[out.length - 1] === line)', ['test/store.test.ts']],
  ['lib/store.ts', ".join('\\x00');\nexport const showKey", ".join('|');\nexport const showKey", ['test/store.test.ts']],
  ['lib/store.ts', 'const keys = Object.keys(obj).filter((k) => obj[k] !== undefined);', 'const keys = Object.keys(obj);', ['test/store.test.ts']],
  ['lib/whatif.ts', '!Number.isInteger(sprint) || sprint < first ||', '!Number.isInteger(sprint) || sprint <= first ||', ['test/whatif.test.ts']],
  ['lib/whatif.ts', '    if (sprint < need) reasons.push', '    if (sprint <= need) reasons.push', ['test/whatif.test.ts']],
  ['lib/whatif.ts', 'if (cc.sprint < need) reasons.push', 'if (cc.sprint <= need) reasons.push', ['test/whatif.test.ts']],
  ['lib/whatif.ts', '|| 0) + sp <= cap) { alt = s; break; }', '|| 0) + sp < cap) { alt = s; break; }', ['test/whatif.test.ts']],
  ['lib/verify.ts', 'if (pc.sprint < need) add(', 'if (pc.sprint <= need) add(', ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (v > cap && withFree', 'if (v >= cap && withFree', ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (v > cap && withFree.has(', 'if (v > cap && !withFree.has(', ['test/frozen-history.test.ts']],
  ['lib/frozen.ts', 'export const linkBinds = (model: Model, frozen: (k: string) => boolean, c: string, p: string): boolean => !isClosed(model, p) && ', 'export const linkBinds = (model: Model, frozen: (k: string) => boolean, c: string, p: string): boolean => ', ['test/frozen-history.test.ts']],
  ['lib/frozen.ts', '&& !(frozen(c) && frozen(p)) &&', '&&', ['test/frozen-history.test.ts']],
  ['lib/frozen.ts', "&& !(model.config.done_consumer_links === 'ignore' && isClosed(model, c));", ';', ['test/frozen.test.ts']],
  ['lib/verify.ts', 'if (v < min) add(', 'if (v <= min) add(', ['test/verify.test.ts']],
  ['lib/verify.ts', 'linkGap(model.config, model.lags, c, p, pp.owner !== pc.owner)', 'linkGap(model.config, model.lags, c, p, pp.owner === pc.owner)', ['test/verify.test.ts']],
  ['lib/verify.ts', " && !isSpKey(k)) add('UNPLACED'", ") add('UNPLACED'", ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (cn === 1) {', 'if (cn === 2) {', ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (p && p.sprint < first && !frozen(k))', 'if (p && p.sprint <= first && !frozen(k))', ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (!p || p.owner !== f.owner || p.sprint !== f.sprint)', 'if (!p || p.owner !== f.owner && p.sprint !== f.sprint)', ['test/verify.test.ts']],
  ['lib/frozen.ts', "new Set(['Done', ...strs(config?.closed_statuses)])", 'new Set([...strs(config?.closed_statuses)])', ['test/verify.test.ts', 'test/frozen-history.test.ts']],
  ['lib/stale.ts', ".replace(/\\r\\n?/g, '\\n')", ".replace(/\\r\\n/g, '\\n')", [ST]],
  ['lib/stale.ts', 'if (fp.jira_updated != null && fp.jira_updated', 'if (fp.jira_updated', [ST]],
  ['lib/openitems.ts', 'due - lead <= currentSprint', 'due - lead < currentSprint', [OI]],
  ['lib/openitems.ts', 'late: due < currentSprint', 'late: due <= currentSprint', [OI]],
  ['lib/openitems.ts', "(o.status === 'done' && !pruneClosed)", "(o.status === 'done')", [OI]],
  ['lib/sanitize.ts', ".replace(/[<>＜＞﹤﹥]/g, '?')", ".replace(/[<＜＞﹤﹥]/g, '?')", SAN],
  ['lib/sanitize.ts', 'if (m[1] !== FENCE_NONCE) continue;', 'if (m[1] !== FENCE_NONCE && false) continue;', SAN],
  ['src/db.ts', 'h.update(`${rel}\\0${(files.get(rel) as SrcRow).hash}\\0`);', 'h.update(`${rel}\\0`);', [...DB, 'test/index-incremental.test.ts']], // the fingerprint covers the content hash of every source file
  ['src/db.ts', "if (h.stale) h.exec('PRAGMA query_only = ON');", 'if (h.stale) { /* query_only left off */ }', DB],
  ['src/db.ts', 'info.some((c) => c.hidden !== 0) || ', '', DB],
  ['src/db.ts', 'if (old || dead) fs.rmSync', 'if (old && dead) fs.rmSync', DB],
  ['lib/gitsafe.ts', 'if (variable > 1) throw', 'if (variable > 9) throw', ['test/gitsafe.test.ts']], // two variable # runs: backtracking
  // deliberately quadratic, output-identical mutants: killed by the deterministic size-axis work counts (test/helpers/perf.ts workScaling,
  // n vs 4n, no clock), so the kill does not depend on the machine; the wall-clock timing checks in the same files time the whole path too
  ['lib/gitsafe.ts', 'nextIndex: (/** @type {string} */ text) => text.search(prefix),', "nextIndex: (/** @type {string} */ text) => { let k = 0; for (let i = 0; i < text.length; i++) k += text.indexOf('\\0', i) >>> 31; return k >= 0 ? text.search(prefix) : -1; },", ['test/gitsafe.test.ts']],
  ['lib/render.ts', 'vc.set(v, (vc.get(v) || 0) + 1); }', "vc.set(v, [...model.tickets.values()].filter((u) => String(u.verdict || 'unrated').slice(0, 20) === String(t.verdict || 'unrated').slice(0, 20)).length); }", ['test/hook.test.ts']],
  // endless lock loops (the counter, the retry guard, the steal result, a held guard): killed by an attempt count, not by this runner's timeout
  ['lib/store.ts', '/* gone */ }\n    return false;', '/* gone */ }\n    return true;', ['test/lock-bound.test.ts']],
  ['lib/store.ts', 'for (let i = 0; ; i++) {', 'for (let i = 0; ; i--) {', ['test/lock-bound.test.ts']],
  ['lib/store.ts', 'if (stolen === true) continue;', 'if (stolen !== true) continue;', ['test/lock-bound.test.ts']],
  ['lib/store.ts', '      if (i >= retries) throw refused ?? locked();\n      sleepMs(waitMs);', '      sleepMs(waitMs);', ['test/lock-bound.test.ts']],
  // Windows "delete pending" on the steal guard: the refusal is retried like the lock's, and thrown as itself when the retries run out
  ['lib/store.ts', 'if (createRefusedOnWindows((e as Coded).code, platform)) return e as Coded;', '', ['test/lock-windows-contention.test.ts']],
  ['lib/store.ts', 'if (stolen !== false) refused = stolen;', '', ['test/lock-windows-contention.test.ts']],
  ['lib/store.ts', "platform === 'win32' && (code === 'EPERM'", "(code === 'EPERM'", ['test/lock-windows-contention.test.ts']],
  // limitations wave: index content digest, swap races, 0-SP capacity
  ['src/db.ts', 'if (got !== want) throw new PlangraphError', 'if (got !== want && false) throw new PlangraphError', ['test/index-integrity.test.ts']],
  ['lib/jsonl.ts', 'if (pre && !sameFile(st, pre, { ctime: true })) throw', 'if (false) throw', ['test/toctou-race.test.ts']],
  ['lib/jsonl.ts', 'sameFile(st, pre, { ctime: true })', 'sameFile(st, pre)', ['test/toctou-race.test.ts']],
  ['src/db.ts', 'mine = fs.fstatSync(tfd); }', 'mine = fs.fstatSync(tfd); fs.closeSync(tfd); }', ['test/toctou-race.test.ts']],
  ['lib/fsafe.ts', "    if (!same(f.lstatSync(tmp), mine)) throw swapped('the temp file');", '', ['test/toctou-race.test.ts']],
  ['lib/whatif.ts', 'if (na > cap && na > nb) {', 'if (na > cap) {', ['test/whatif-zero-sp.test.ts']],
  // fix wave B: each one killed by the test that came with its fix
  ['src/cli.ts', '.slice(0, MAX_NEXT) }; }', '.slice(0, 9) }; }', ['test/cli-core.test.ts']],
  ['src/cli.ts', "  const all = text ? text.split('\\n') : [];", "  if (!text) return ''; const all = text.split('\\n');", ['test/json-envelope.test.ts']],
  ['lib/verify.ts', 'const spanOk = maxS - first <= MAX_SPAN;', 'const spanOk = maxS - first <= MAX_SPAN + 1;', ['test/verify.test.ts']],
  ['lib/verify.ts', 'if (!spanOk && checked.length) add(', 'if (!spanOk) add(', ['test/verify.test.ts']],
  ['lib/model.ts', "if ((e as Coded).code === 'SYMLINK') throw fail('is a symlink', 'SYMLINK');", '', ['test/config-read.test.ts']],
  ['lib/report.ts', 'over: free && c.sp > capacityFor(c.owner, c.sprint, model.capacity ?? [], model.config)', 'over: free && c.sp >= capacityFor(c.owner, c.sprint, model.capacity ?? [], model.config)', ['test/report.test.ts']],
  ['lib/report.ts', '(d === depth.get(v) && cmp(u, prev.get(v)) < 0)', '(d === depth.get(v) && cmp(u, prev.get(v)) > 0)', ['test/report.test.ts']],
  ['lib/graph/blockers.ts', '  if (done) return { found: true, ready: false, done, reasons: [] };', '', ['test/ready.test.ts', 'test/report.test.ts']],
  // bulk ready (`plangraph ticket --person/--sprint`): the scope filter, the verdict group, the cap marker and the exit code
  ['lib/ready.ts', '(owner === undefined || s.owner === owner)', '(owner === undefined || s.owner !== undefined)', ['test/ready-bulk.test.ts', 'test/assure.test.ts']],
  ['lib/ready.ts', "    if (r.reasons.some((x) => x.code === 'VERDICT')) verdict.push(key);", '', ['test/ready-bulk.test.ts', 'test/assure.test.ts']],
  ['src/commands/queries.ts', '`${ks.slice(0, n).map(', '`${ks.slice(0).map(', ['test/ready-bulk.test.ts']],
  ['src/commands/queries.ts', '  return s.ready.length ? 0 : 1;', '  return 0;', ['test/ready-bulk.test.ts']],
  // whatif --relieve: the choice rule, the links inside the cell, both capacity checks, frozen tickets, the budget, the apply order, the CLI
  ['lib/whatif.ts', 'if (x.slip !== y.slip) return x.slip < y.slip;', 'if (x.slip !== y.slip) return x.slip > y.slip;', ['test/whatif-relieve.test.ts', 'test/assure.test.ts']],
  ['lib/whatif.ts', 'if (x.oc !== y.oc) return x.oc < y.oc;', 'if (x.oc !== y.oc) return x.oc > y.oc;', ['test/whatif-relieve.test.ts']],
  ['lib/whatif.ts', 'if (pp && pc && !okLink(pp, pc, e.p, e.c)) { ok = false; break; }', '', ['test/whatif-relieve.test.ts', 'test/assure.test.ts']],
  ['lib/whatif.ts', '        if (cur > capacityFor(to.owner, to.sprint, model.capacity ?? [], cfg)) continue;', '', ['test/whatif-relieve.test.ts', 'test/assure.test.ts']],
  ['lib/whatif.ts', '      if ((loads.get(cellKey(to.owner, to.sprint)) || 0) + sp > capacityFor(to.owner, to.sprint, model.capacity ?? [], cfg)) continue;', '', ['test/whatif-relieve.test.ts', 'test/golden.test.ts']],
  ['lib/frozen.ts', 'if (closed.has(st) || fst.has(st)) return true;', 'if (closed.has(st)) return true;', ['test/frozen.test.ts', 'test/whatif-relieve.test.ts']],
  ['lib/whatif.ts', 'budget = opts.budget ?? RELIEVE_BUDGET;', 'budget = Infinity;', ['test/whatif-relieve.test.ts']],
  ['lib/whatif.ts', 'rest.findIndex((m) => whatif(', 'rest.findIndex((m) => true || whatif(', ['test/whatif-relieve.test.ts', 'test/assure.test.ts']],
  ['src/commands/plan.ts', "  return r.status === 'no_relief' || (r.status === 'none_needed'", '  return 0; void (r.status === \'none_needed\'', ['test/whatif-relieve.test.ts']],
  ['src/commands/plan.ts', "if (v.to !== undefined || (!v.repair && (v['apply-plan'] || v.write))) throw usage(", "if (false) throw usage(", ['test/whatif-relieve.test.ts']],
  // 1.0 store2: the entity store (pg format, nodes, check, resolve, batches, txn, layout)
  ["lib/store2/batches.ts", "const at = wall > latest ? wall : latest;", "const at = wall < latest ? wall : latest;", ["test/store2-batches.test.ts"]],
  ["lib/store2/batches.ts", "if (s.at === at && s.seq > seq) seq = s.seq;", "if (s.seq > seq) seq = s.seq;", ["test/store2-batches.test.ts"]],
  ["lib/store2/batches.ts", "if (seen.has(k)) return false;", "", ["test/store2-batches.test.ts"]],
  ["lib/store2/batches.ts", "|| a.seq - b.seq ||", "|| b.seq - a.seq ||", ["test/store2-batches.test.ts"]],
  ["lib/store2/batches.ts", "if (!opts.ci && process.env.CI !== 'true') throw", "if (false) throw", ["test/store2-batches.test.ts"]],
  ["lib/store2/batches.ts", "if (fl.some((f) => f.bad.length || f.unreadable || f.rows.some((r) => !eventOk(f, r.row)))) {", "if (false) {", ["test/store2-batches.test.ts"]],
  ["lib/store2/check.ts", "for (const e of group) if (e !== keeper) add('DUPLICATE_ID', e.abs, 1);", "", ["test/store2-check.test.ts"]],
  ["lib/store2/check.ts", "for (const dup of group.slice(1)) add('CASE_COLLISION', path.join(root, dup), 0);", "", ["test/store2-check.test.ts"]],
  ["lib/store2/check.ts", "if (target === undefined || !ids.has(target)) add('DANGLING_LINK'", "if (false) add('DANGLING_LINK'", ["test/store2-check.test.ts"]],
  ["lib/store2/check.ts", "if (keeper.abs !== nodePath(root, keeper.kind, keeper.node.id)) add('ID_MISMATCH', keeper.abs, 1);", "", ["test/store2-check.test.ts"]],
  ["lib/store2/check.ts", "if (canonical !== e.text) {", "if (false) {", ["test/store2-check.test.ts"]],
  ["lib/store2/check.ts", "if (m >= 0) { add('CONFLICT_MARKERS', f, m + 1); return; }", "", ["test/store2-check.test.ts"]],
  ["lib/store2/layout.ts", "export const idHash = (id: string): string => sha(id).slice(0, 12);", "export const idHash = (id: string): string => sha(id.toLowerCase()).slice(0, 12);", ["test/store2-layout.test.ts"]],
  ["lib/store2/layout.ts", "const SLUG_MAX = 60;", "const SLUG_MAX = 61;", ["test/store2-layout.test.ts"]],
  ["lib/store2/layout.ts", "const KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;", "const KIND_RE = /^[a-z][a-z0-9-]{0,39}/;", ["test/store2-layout.test.ts"]],
  ["lib/store2/layout.ts", "if (!exists(id)) return id; }", "return id; }", ["test/store2-layout.test.ts"]],
  ["lib/store2/nodes.ts", "else if (abs !== nodePath(root, kind, r.node.id)) problems.push", "else if (false) problems.push", ["test/store2-nodes.test.ts"]],
  ["lib/store2/nodes.ts", "if (fs.existsSync(nodePath(root, kind, to))) throw", "if (false) throw", ["test/store2-nodes.test.ts"]],
  ["lib/store2/nodes.ts", "if (opts.keepAlias) t.write", "if (!opts.keepAlias) t.write", ["test/store2-nodes.test.ts"]],
  ["lib/store2/nodes.ts", "export const MAX_NODE_BYTES = 256 * 1024;", "export const MAX_NODE_BYTES = 512 * 1024;", ["test/store2-nodes.test.ts"]],
  ["lib/store2/nodes.ts", "return { nodes: nodes.sort(sortById), problems: problems.sort(sortByPath) };", "return { nodes, problems: problems.sort(sortByPath) };", ["test/store2-nodes.test.ts"]],
  ["lib/store2/nodes.ts", "if (before && formatPg(before) === text) return 'same';", "if (false) return 'same';", ["test/store2-nodes.test.ts"]],
  ["lib/store2/pg.ts", "if (Buffer.byteLength(row) > MAX_LINE || row.includes('\\u0000')) return bad(at);", "if (Buffer.byteLength(row) > MAX_LINE * 2 || row.includes('\\u0000')) return bad(at);", ["test/store2-pg.test.ts"]],
  ["lib/store2/pg.ts", "if (name === 'id') return bad(at);", "if (false) return bad(at);", ["test/store2-pg.test.ts"]],
  ["lib/store2/pg.ts", "if (!m || m[1] !== idHash(id)) return", "if (!m) return", ["test/store2-pg.test.ts"]],
  ["lib/store2/pg.ts", "if (MARKER_RE.test(rows[i] as string)) return", "if (false) return", ["test/store2-pg.test.ts"]],
  ["lib/store2/pg.ts", ".map(canon).sort(cmp)) lines.push", ".map(canon)) lines.push", ["test/store2-pg.test.ts"]],
  ["lib/store2/pg.ts", "Object.keys(n).filter((k) => k !== 'id' && n[k] !== undefined).sort()", "Object.keys(n).filter((k) => k !== 'id' && n[k] !== undefined)", ["test/store2-pg.test.ts"]],
  ["lib/store2/resolve.ts", "const keep = (r: string) => !base || !base.includes(r) || (ours.includes(r) && theirs.includes(r));", "const keep = (r: string) => true;", ["test/store2-resolve.test.ts"]],
  ["lib/store2/resolve.ts", "if (scalar !== undefined) return [fieldOf(scalar), start];", "", ["test/store2-resolve.test.ts"]],
  ["lib/store2/resolve.ts", "if (!closed) return ['?', start];", "", ["test/store2-resolve.test.ts"]],
  ["lib/store2/txn.ts", "if (journal) rollForward(root, dir, journal);\n    else fs.rmSync", "if (!journal) rollForward(root, dir, journal as unknown as Journal);\n    else fs.rmSync", ["test/store2-txn.test.ts"]],
  ["lib/store2/txn.ts", "if (!fs.existsSync(staged)) return;", "", ["test/store2-txn.test.ts"]],
  ["lib/store2/txn.ts", "parts[0] === TXN) throw", "false) throw", ["test/store2-txn.test.ts"]],
  ["lib/store2/txn.ts", "catch (e) { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }); throw e; }", "catch (e) { throw e; }", ["test/store2-txn.test.ts"]],
  // storage-integrity review: journal validation, damaged-file refusal, strict event time, delta writes, identity
  ["lib/store2/txn.ts", " || (j as Journal).id !== id", "", ["test/store2-security.test.ts"]],
  ["lib/store2/txn.ts", "typeof stage === 'string' && STAGE.test(stage))", "typeof stage === 'string')", ["test/store2-security.test.ts"]],
  ["lib/store2/txn.ts", "if (tracked.has(n)) continue;", "if (false) continue;", ["test/store2-security.test.ts"]],
  ["lib/store2/txn.ts", "assertInside(root, path.dirname(dest)); // before mkdir", "// before mkdir", ["test/store2-security.test.ts"]],
  ["lib/store2/entitystore.ts", "if (t !== null && why !== undefined) refuseOccupied(this.#dir, abs, why);", "if (false) refuseOccupied(this.#dir, abs, why as string);", ["test/store2-security.test.ts"]],
  ["lib/store2/entitystore.ts", "if (r.problem.code !== 'SYMLINK') this.occupied.set(abs, r.problem.code);", "if (false) this.occupied.set(abs, r.problem.code);", ["test/store2-security.test.ts"]],
  ["lib/store2/entitystore.ts", "p.xrefs = [...p.xrefs.filter((x) => !(x.sys === r.sys && x.xid === r.xid)), without(r, ['type', 'id'])];", "p.xrefs = [without(r, ['type', 'id'])];", ["test/store2-security.test.ts"]],
  ["lib/store2/entitystore.ts", "e.parts.xrefs = e.parts.xrefs.filter((x) => !(x.sys === r.sys && x.xid === r.xid));", "e.parts.xrefs = [];", ["test/store2-security.test.ts"]],
  ["lib/store2/nodes.ts", "if (r.node.id !== id) refuseOccupied(root, abs, 'it holds a different id');", "", ["test/store2-security.test.ts"]],
  ["lib/store2/batches.ts", "typeof r.at === 'string' && AT.test(r.at) && Number.isInteger(r.seq)", "typeof r.at === 'string' && Number.isInteger(r.seq)", ["test/store2-security.test.ts"]],
  ["lib/store2/batches.ts", "if (AT.test(s.at) && s.at > latest && s.at <= limit) latest = s.at;", "if (AT.test(s.at) && s.at > latest) latest = s.at;", ["test/store2-security.test.ts"]],
  ["lib/store2/batches.ts", "validEvent(r) && (f.kind !== 'plain' || r.by === f.actor);", "validEvent(r);", ["test/flow-identity.test.ts"]],
  ["lib/store2/batches.ts", "if (e.by !== name) throw", "if (false) throw", ["test/store2-security.test.ts"]],
  ["src/commands/flow-util.ts", "const pos = nextPosition(extras.events, now), where", "const pos = { at: '9999-12-31T23:59:59Z', seq: 0 }, where", ["test/store2-security.test.ts"]],
  ["lib/store2/resolve.ts", "if (dup !== null) { left.push(", "if (false) { left.push(", ["test/store2-security.test.ts"]],
  ["lib/store2/resolve.ts", "if (seen.has(k)) return f; seen.add(k);", "seen.add(k);", ["test/store2-security.test.ts"]],
  ["src/db.ts", "was.ino === ino && was.ctime === ctime && ", "", ["test/index-incremental.test.ts"]],
  ["lib/flow/state.ts", "if (!forced && holding && holder !== null && holder !== e.by) {", "if (false) {", ["test/flow-identity.test.ts"]],
  ["lib/flow/state.ts", "(!holding || forced)) holder = e.by;", "(!holding)) holder = e.by;", ["test/flow-identity.test.ts"]],
  // 1.0 history: git mining, parse, ticket linking
  ["lib/history/git.ts", "if (isShallow(git)) throw new PlangraphError", "if (false) throw new PlangraphError", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/git.ts", "return git('rev-parse', '--is-shallow-repository').trim() === 'true'; } catch { return false; }", "return git('rev-parse', '--is-shallow-repository').trim() !== 'true'; } catch { return false; }", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/git.ts", "try { git('merge-base', '--is-ancestor', cur.sha, 'HEAD'); anc = true; } catch { anc = false; }", "anc = true;", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/git.ts", "const keep = (c: CommitFact): boolean => !ignore.has(c.sha) && Date.parse(c.at) >= cutoffMs;", "const keep = (c: CommitFact): boolean => Date.parse(c.at) >= cutoffMs;", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/git.ts", "if (f.renamedFrom !== undefined) alias.set(f.renamedFrom, p);", "", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/git.ts", "if (n < o.minCochange) continue;", "if (n <= o.minCochange) continue;", ["test/history-git.test.ts","test/ingest-git-command.test.ts"]],
  ["lib/history/link.ts", "const CLOSING_FULL = 0.9, CLOSING_OFF_DEFAULT = 0.4, MIN_CONF = 0.5", "const CLOSING_FULL = 0.9, CLOSING_OFF_DEFAULT = 0.5, MIN_CONF = 0.5", ["test/history-link.test.ts"]],
  ["lib/history/link.ts", "{ closing: p.base !== undefined && p.base === opts.defaultBranch }", "{ closing: true }", ["test/history-link.test.ts"]],
  ["lib/history/link.ts", "const CONF: Record<Source, number> = { branch: 0.95, title: 0.9, commit: 0.75, body: 0.5 };", "const CONF: Record<Source, number> = { branch: 0.95, title: 0.9, commit: 0.95, body: 0.5 };", ["test/history-link.test.ts"]],
  ["lib/history/link.ts", "const PREFIX = /^[A-Z][A-Z0-9_]{0,19}$/;", "const PREFIX = /^[A-Za-z][A-Za-z0-9_]{0,19}$/;", ["test/history-link.test.ts"]],
  ["lib/history/link.ts", "(?<![A-Za-z0-9_])${k}-(\\\\d{1,9})(?![A-Za-z0-9_])", "${k}-(\\\\d{1,9})", ["test/history-link.test.ts"]],
  ["lib/history/parse.ts", "if (this.cur && okPath(r.from) && okPath(tok)) this.cur.files.push", "if (this.cur) this.cur.files.push", ["test/history-git.test.ts","test/history-link.test.ts"]],
  ["lib/history/parse.ts", "if (p === '') { this.renameOf = { a, d }; return; }", "", ["test/history-git.test.ts","test/history-link.test.ts"]],
  ["lib/history/parse.ts", "p.length > 0 && p.length <= MAX_PATH && !CONTROL.test(p)", "p.length > 0 && p.length <= MAX_PATH", ["test/history-git.test.ts","test/history-link.test.ts"]],
  ["lib/history/parse.ts", "createHmac('sha256', key).update(email.trim().toLowerCase())", "createHmac('sha256', key).update(email.trim())", ["test/git-pseudonym.test.ts","test/history-git.test.ts"]],
  ["lib/history/parse.ts", "createHmac('sha256', key).update(email.trim().toLowerCase())", "createHmac('sha256', key).update(email.trim())", ["test/git-pseudonym.test.ts"]],
  ["lib/history/parse.ts", "if (r.from === undefined) { r.from = tok; return; }", "", ["test/history-git.test.ts","test/history-link.test.ts"]],
  // 1.0 ingest: decision records and requirements
  ["lib/ingest/adr.ts", "if (Buffer.byteLength(text) > MAX_DOC_BYTES) return", "if (false) return", ["test/ingest-adr.test.ts"]],
  ["lib/ingest/adr.ts", "s === '' || URLISH.test(s) || s.includes('://') ||", "s === '' ||", ["test/ingest-adr.test.ts"]],
  ["lib/ingest/adr.ts", "/(^|\\/)\\.\\.(\\/|#|$)/.test(s) ||", "", ["test/ingest-adr.test.ts"]],
  ["lib/ingest/adr.ts", "if (source !== undefined) node.source = source;", "node.source = path;", ["test/ingest-adr.test.ts"]],
  ["lib/ingest/adr.ts", "if (head === undefined) return", "if (false) return", ["test/ingest-adr.test.ts"]],
  ["lib/ingest/requirements.ts", "if (Buffer.byteLength(text) > MAX_DOC_BYTES) return", "if (Buffer.byteLength(text) > MAX_DOC_BYTES * 2) return", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "kind, status: 'proposed' };\n    if (clean !== undefined) n.source =", "kind, status: 'proposed' };\n    n.source =", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "kind: 'free', ref, status: 'proposed' };\n    if (scope) n.scope = scope;\n    if (clean !== undefined) n.source =", "kind: 'free', ref, status: 'proposed' };\n    if (scope) n.scope = scope;\n    n.source =", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "if (seen.has(id)) return;", "", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "const TEXT_MAX = 2000, ACC_MAX = 200, ACC_LINES = 50,", "const TEXT_MAX = 2001, ACC_MAX = 200, ACC_LINES = 50,", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "ACC_MAX = 200, ACC_LINES = 50,", "ACC_MAX = 201, ACC_LINES = 50,", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "ACC_LINES = 50,", "ACC_LINES = 51,", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "if (fence) continue;", "", ["test/ingest-requirements.test.ts"]],
  ["lib/ingest/requirements.ts", "if (!hit && bulletIn && inReq) add(", "if (!hit && bulletIn) add(", ["test/ingest-requirements.test.ts"]],
  // 1.0 flow: the task state machine
  ["lib/flow/state.ts", "if (!ev.length) { findings.push({ code: 'DONE_WITHOUT_EVIDENCE'", "if (false) { findings.push({ code: 'DONE_WITHOUT_EVIDENCE'", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "if (!canTransition(from, e.to)) { bad(''); continue; }", "", ["test/flow-state.test.ts","test/flow-state-merge.test.ts"]],
  ["lib/flow/state.ts", "done: ['in_progress', 'in_review', 'removed'],", "done: ['in_progress', 'in_review', 'removed', 'claimed'],", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "cmp(a.at, b.at) || a.seq - b.seq ||", "a.seq - b.seq || cmp(a.at, b.at) ||", ["test/flow-state.test.ts","test/flow-state-merge.test.ts"]],
  ["lib/flow/state.ts", "if (!isState(e.to) || e.to === 'blocked') {", "if (!isState(e.to)) {", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "verified = ev.some((r) => r.startsWith('pr:') && !!opts.merged?.(r));", "verified = ev.some((r) => !!opts.merged?.(r));", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "now - at > (opts.claimDays ?? 7) * DAY", "now - at >= (opts.claimDays ?? 7) * DAY", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "if (to !== 'done') verified = false;", "", ["test/flow-state.test.ts"]],
  ["lib/flow/state.ts", "if (to === 'ready') state = null; else state = to;", "state = to;", ["test/flow-state.test.ts"]],
  // 1.0 docs: regions and the D24 and data-class policy
  ["lib/docs/policy.ts", "{ kind: 'email', re: /[^\\s@<>()]+@[a-z0-9-]+(?:\\.[a-z0-9-]+)+/i },", "", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "{ kind: 'url', re: /\\b[a-z][a-z0-9+.-]*:\\/\\/\\S+/i },", "", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "{ kind: 'host', re: /\\b\\d{1,3}(?:\\.\\d{1,3}){3}\\b/ },", "", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "const names = policy.include.has('names') ? [] :", "const names = false ? [] :", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "if (!isWordChar(line[i - 1]) && !isWordChar(line[i + w.length])) return true;", "return true;", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "const authors = policy.include.has('authors') ? [] :", "const authors =", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "typeof x === 'string' && CLASSES.includes(x)", "typeof x === 'string'", ["test/docs-policy.test.ts"]],
  ["lib/docs/policy.ts", "{ kind: 'account', re: /\\b[0-9a-f]{24}\\b/ },", "", ["test/docs-policy.test.ts"]],
  ["lib/docs/regions.ts", "if (edited && !opts.force) { refused.push({ id: r.id, reason: 'REGION_EDITED' }); continue; }", "", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", "if (edited && !opts.force) {", "if (edited) {", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", ".replaceAll(TAG, ESCAPED_TAG)", "", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", "const ESCAPED_TAG = '<!-- plangraph&#58;';", "const ESCAPED_TAG = '<!-- plangraph:';", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", "if (!edited && block.begin.fp === r.fp && block.begin.v === r.v) continue;", "", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", "if (sc.blocks.filter((b) => b.id === id).length > 1) return 'MARKER_DUPLICATE';", "", ["test/docs-regions.test.ts"]],
  ["lib/docs/regions.ts", "if (bodyHash(bodyOf(sc, block)) !== block.begin.bh) return { id: r.id, status: 'edited' as const };", "", ["test/docs-regions.test.ts"]],
  // 1.0 identity map
  ["lib/identity.ts", "if (!o || typeof o !== 'object' || o.version !== 1 ||", "if (!o || typeof o !== 'object' ||", ["test/identity.test.ts"]],
  ["lib/identity.ts", "if (m && m.persons.length === 1) out.push", "if (m) out.push", ["test/identity.test.ts"]],
  ["lib/identity.ts", "const exact = tier((id, name) => (id === d ? 'id' : name && name === d ? 'name' : null));\n  if (exact) return { ...exact, conf: 'exact' };", "", ["test/identity.test.ts"]],
  ["lib/identity.ts", "writeAtomicSafe(f, `${JSON.stringify({ version: 1, byRef }, null, 2)}\\n`, { root: dir, mode: 0o600 });", "writeAtomicSafe(f, `${JSON.stringify({ version: 1, byRef }, null, 2)}\\n`, { root: dir });", ["test/identity.test.ts"]],
  ["lib/identity.ts", "for (const k of Object.keys(map.byRef).sort())", "for (const k of Object.keys(map.byRef))", ["test/identity.test.ts"]],
  ["lib/identity.ts", "const target = (dir: string, file?: string): string => { const f = file ?? path.join(dir, IDENTITY_FILE); assertInside(dir, f); return f; };", "const target = (dir: string, file?: string): string => { const f = file ?? path.join(dir, IDENTITY_FILE); return f; };", ["test/identity.test.ts"]],
  // 1.0 fetch: GET only, caps, retry-after, paging loop, trust
  ["lib/fetch/confluence.ts", "if (bytes > maxBytes) {", "if (false) {", ["test/fetch-confluence.test.ts"]],
  ["lib/fetch/confluence.ts", "if (want.size && !lab.some((l) => want.has(l))) { skipped++; continue; }", "", ["test/fetch-confluence.test.ts"]],
  ["lib/fetch/confluence.ts", "!/^\\d{1,20}$/.test(o.space)", "false", ["test/fetch-confluence.test.ts"]],
  ["lib/fetch/cursor.ts", "{ mode: 0o600 });\n  return true;\n}\n\n/** Replace", "{ });\n  return true;\n}\n\n/** Replace", ["test/fetch-cursor.test.ts"]],
  ["lib/fetch/gh.ts", "'api', '--include', '--method', 'GET',", "'api', '--include',", ["test/fetch-gh.test.ts","test/fetch-jira.test.ts","test/fetch-confluence.test.ts"]],
  ["lib/fetch/gh.ts", "if ((status === 429 || status === 403 || status === 503) && ra !== undefined)", "if ((status === 429 || status === 503) && ra !== undefined)", ["test/fetch-gh.test.ts"]],
  ["lib/fetch/gh.ts", "if (seen.has(p)) return soft('fetch github: paging loop');", "", ["test/fetch-gh.test.ts"]],
  ["lib/fetch/gh.ts", "if (bytes > maxBytes) { notes.push(`fetch.max_bytes ${maxBytes} reached: ${rows.length} rows kept", "if (false) { notes.push(`fetch.max_bytes ${maxBytes} reached: ${rows.length} rows kept", ["test/fetch-gh.test.ts"]],
  ["lib/fetch/gh.ts", "if (since && updated < since) continue;", "", ["test/fetch-gh.test.ts"]],
  ["lib/fetch/gh.ts", "const etag = status === 'ok' ? firstEtag || orig.etag : orig.etag;", "const etag = firstEtag || orig.etag;", ["test/fetch-gh.test.ts"]],
  ["lib/fetch/gh.ts", "return { kind: 'ok', status, headers: h, body, bytes: Buffer.byteLength(out) };", "return { kind: 'ok', status, headers: h, body, bytes: 0 };", ["test/fetch-gh.test.ts","test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "if (!base || /\\border\\s+by\\b/i.test(base)) return fail(", "if (!base) return fail(", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "if (tokens.has(next)) return fail('aborted',", "if (false) return fail('aborted',", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "if (r.kind === 'retry') { sync(); return fail('retry-after',", "if (r.kind === 'retry') { return fail('retry-after',", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "if (bytes > maxBytes) { sync(); return fail('capped', `fetch.max_bytes", "if (false) { sync(); return fail('capped', `fetch.max_bytes", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "const OVERLAP_MS = 5 * 60 * 1000;", "const OVERLAP_MS = 0;", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/jira.ts", "filter((k) => KEY_RE.test(k)).sort()", "filter((k) => true).sort()", ["test/fetch-jira.test.ts"]],
  ["lib/fetch/trust.ts", "const bad = t.findIndex((x) => !targetOk(x));", "const bad = -1;", ["test/fetch-trust.test.ts"]],
  ["lib/fetch/trust.ts", "&& !t.includes('..') && !t.includes('://') && t === t.trim();", "&& !t.includes('://') && t === t.trim();", ["test/fetch-trust.test.ts"]],
  ["lib/fetch/trust.ts", "&& !t.includes('://') && t === t.trim();", "&& !t.includes('..') && t === t.trim();", ["test/fetch-trust.test.ts"]],
  ["lib/fetch/trust.ts", "[...new Set([...cur.targets, c])].sort()", "[...cur.targets, c].sort()", ["test/fetch-trust.test.ts"]],
  ["lib/fetch/trust.ts", "writeAtomicSafe(f, `${JSON.stringify({ targets: list })}\\n`, { mode: 0o600 });", "writeAtomicSafe(f, `${JSON.stringify({ targets: list })}\\n`);", ["test/fetch-trust.test.ts"]],
  // 1.0 gitsafe spawnLines: the byte cap and the exit handling
  ["lib/gitsafe.ts", "if (total > maxBytes) { fail(", "if (total >= maxBytes) { fail(", ["test/gitsafe-spawn.test.ts"]],
  ["lib/gitsafe.ts", "if (code !== 0) { reject(Object.assign(new Error(`git exited", "if (false) { reject(Object.assign(new Error(`git exited", ["test/gitsafe-spawn.test.ts"]],
  ["lib/gitsafe.ts", "try { if (pendingLen) onLine(Buffer.concat(pending).toString('utf8')); }", "try { }", ["test/gitsafe-spawn.test.ts"]],
  ["lib/gitsafe.ts", "pending.push(from ? Buffer.from(d.subarray(from)) : d); pendingLen += d.length - from;", "pendingLen += d.length - from;", ["test/gitsafe-spawn.test.ts"]],
  // 1.0 commands: a guard, an exit code or a fence skipped
  ["src/commands/docs-build.ts", "    return 2;\n  }\n  for (const r of res.refused)", "    return 0;\n  }\n  for (const r of res.refused)", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "return res.refused.length > 0 ? 1 : 0;", "return 0;", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "for (const i of ids) if (!known.has(i)) throw usage(", "for (const i of ids) if (false) throw usage(", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "out = checkOut(cfg); } catch (e) { ctx.io.err(oneLine((e as Error).message, 200)); return 2; }", "out = checkOut(cfg); } catch (e) { ctx.io.err(oneLine((e as Error).message, 200)); return 0; }", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "...(args.values.force ? { force: true } : {})", "", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "const cfg = args.values['commit-ready'] ? {", "const cfg = false ? {", ["test/docs-command.test.ts"]],
  ["src/commands/docs-build.ts", "if ((e as { code?: string }).code === 'OUT_OUTSIDE_ROOT') {", "if (false) {", ["test/docs-command.test.ts"]],
  ["src/commands/flow-claim.ts", "to: 'claimed'", "to: 'in_progress'", ["test/flow-command.test.ts"]],
  ["src/commands/flow-claim.ts", "positionals: [1, 1], writes: 'text', guard: 'strict',", "positionals: [1, 1], writes: 'text', guard: 'none',", ["test/flow-command.test.ts"]],
  ["src/commands/flow-claim.ts", "by: args.values.by, force: args.values.force }", "by: undefined, force: args.values.force }", ["test/flow-command.test.ts"]],
  ["src/commands/flow-done.ts", "if (!evidence.length) throw usage(", "if (false) throw usage(", ["test/flow-command.test.ts"]],
  ["src/commands/flow-done.ts", "guard: 'strict',", "guard: 'none',", ["test/flow-command.test.ts"]],
  ["src/commands/hook-prompt.ts", "if (seen.has(id)) continue;", "", ["test/hook-prompt.test.ts"]],
  ["src/commands/hook-prompt.ts", "if (lines.length >= MAX_NODES) break;", "", ["test/hook-prompt.test.ts"]],
  ["src/commands/hook-prompt.ts", "if (!gi.split(/\\r?\\n/).some((l) => ['cache/', '/cache/', 'cache'].includes(l.trim()))) return;", "", ["test/hook-prompt.test.ts"]],
  ["src/commands/identity-map.ts", "} else if (name === undefined) {\n    const swapped", "} else if (false) {\n    const swapped", ["test/identity-command.test.ts", "test/identity-create.test.ts"]],
  ["src/commands/identity-map.ts", "  map.byRef[ref] = person;\n", "", ["test/identity-command.test.ts"]],
  ["src/commands/identity-map.ts", "  writeIdentityMap(ctx.dir, map);\n", "", ["test/identity-command.test.ts"]],
  ["src/commands/ingest.ts", "if (repo !== undefined && !REPO_ID.test(repo)) throw usage('--repo: an id of letters, digits and . _ : - (at most 64)');\n  needBrain(ctx);\n  const { ingestGit }", "needBrain(ctx);\n  const { ingestGit }", ["test/ingest-git-command.test.ts"]],
  ["src/commands/ingest.ts", "Promise<number> {\n  if (args.values.prune) throw usage('--prune goes with", "Promise<number> {\n  if (false) throw usage('--prune goes with", ["test/ingest-docs-command.test.ts"]],
  ["src/commands/ingest.ts", "[--dry-run] [--strict]');\n  if (args.values.prune) throw usage('--prune goes with", "[--dry-run] [--strict]');\n  if (false) throw usage('--prune goes with", ["test/ingest-trace.test.ts", "test/ingest-assurance.test.ts"]],
  ["src/commands/ingest.ts", "if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail();", "", ["test/ingest-docs-command.test.ts"]],
  ["src/commands/ingest.ts", "if (key === undefined) { unknown++; continue; }", "", ["test/ingest-links-command.test.ts"]],
  ["src/commands/ingest.ts", "if (has(key, l.repo) || add.some((a) => a.from === key && a.to === l.repo)) { already++; continue; }", "", ["test/ingest-links-command.test.ts"]],
  ["src/commands/ingest.ts", "if (args.values.prune) for (const n of run.gone) {", "if (true) for (const n of run.gone) {", ["test/ingest-docs-command.test.ts","test/ingest-requirements.test.ts","test/ingest-requirements-command.test.ts","test/ingest-assurance.test.ts"]],
  ["src/commands/refresh.ts", "  if (!fast) {\n", "  if (true) {\n", ["test/refresh.test.ts"]],
  ["src/commands/refresh.ts", "try { ctx.git('check-ignore', '-q', `${out}/index.md`); } catch { return; }", "", ["test/refresh.test.ts"]],
  ["src/commands/refresh.ts", "say(`docs: hand edit in", "(`docs: hand edit in", ["test/refresh.test.ts"]],
  ["src/commands/resolve.ts", "return left.length ? 1 : 0;", "return 0;", ["test/resolve-command.test.ts"]],
  ["src/commands/resolve.ts", "  needBrain(ctx);\n", "", ["test/resolve-command.test.ts"]],
  ["src/commands/resolve.ts", "conflicts: left.slice(0, 50)", "conflicts: left.slice(0)", ["test/resolve-command.test.ts"]],
  ["src/commands/resolve.ts", "for (const f of resolved.slice(0, 20))", "for (const f of resolved.slice(0))", ["test/resolve-command.test.ts"]],
  ["src/commands/resolve.ts", "guard: 'soft',", "guard: 'strict',", ["test/resolve-command.test.ts"]],
  ["src/commands/sync-fetch.ts", "return strict && failed ? 1 : 0;", "return 0;", ["test/sync-fetch-command.test.ts"]],
  // the trust boundary (2.5.0): the choke point, the gh runner, the trust variables and the config directory inside Claude Code
  ["src/jira-tenant.ts", "  if (!proofCovers(proof, t.tenant)) throw notTrusted(t, env); // the boundary: nothing below runs for a site that is not trusted\n", "", ["test/trust-boundary.test.ts"]],
  ["src/fetch-runners.ts", "if (!ok.path.startsWith(`repos/${repo}/`)) return refused('the request is not for the trusted repository');", "", ["test/trust-boundary.test.ts"]],
  ["lib/trustenv.ts", "return insideClaudeCode(env) ? undefined : env[name];", "return env[name];", ["test/trust-boundary.test.ts"]],
  ["lib/fetch/trust.ts", "if (realish(dir) === realish(fixed)) return { dir, problem: null };", "if (dir !== '') return { dir, problem: null };", ["test/trust-boundary.test.ts"]],
  ["lib/fetch/trust.ts", "if (c === null || !isTrusted(c, env, stat)) return null;", "if (c === null) return null;", ["test/trust-boundary.test.ts"]],
  ["src/fetch-runners.ts", "['api', '--hostname', 'github.com', ...argv.slice(1)], { env: childEnv('gh', env),", "[...argv], { env: { ...env },", ["test/child-env.test.ts"]],
  ["lib/jira/credentials.ts", "{ env: childEnv(file, env), timeout: 30000,", "{ timeout: 30000,", ["test/child-env.test.ts"]],
  ["lib/trustenv.ts", "Boolean(env.CLAUDECODE) || Boolean(env.CLAUDE_CODE_ENTRYPOINT);", "Object.keys(env).some((k) => k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_'));", ["test/child-env.test.ts"]],
  ["src/jira-tenant.ts", "  if (intercept !== null) throw new JiraError('bad_config', intercept);\n", "", ["test/child-env.test.ts"]],
  ["src/commands/sync-fetch.ts", "if (sys !== undefined && !(SYSTEMS as readonly string[]).includes(sys)) throw usage(", "if (false) throw usage(", ["test/sync-fetch-command.test.ts"]],
  ["src/commands/sync-fetch.ts", "ctx.git('--literal-pathspecs', 'ls-files', '--error-unmatch', '--', path.relative(ctx.root, f).split(path.sep).join('/')); return true;", "return false;", ["test/fetch-security.test.ts"]],
  ["src/commands/sync-fetch.ts", "{ root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }", "{ root: ctx.root }); } catch (e) { refuseWrite(e); }", ["test/sync-fetch-command.test.ts"]],
  // review fixes: trust outside the work tree, pinned resume page, linear globs, fenced flow_next, spawnLines line cap, killable index build
  ["lib/fetch/gh.ts", "&& !pg.includes('://')", "&& true", ["test/fetch-security.test.ts"]],
  ["lib/fetch/cursor.ts", "if (tracked?.(f)) return null;", "", ["test/fetch-security.test.ts"]],
  ["lib/fetch/trust.ts", "fd = openNoFollow(f, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));", "fd = fs.openSync(f, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));", ["test/fetch-security.test.ts"]],
  ["src/fetch-runners.ts", "path.includes('://') || !GH_PATH.test(path)", "!GH_PATH.test(path)", ["test/fetch-security.test.ts"]],
  ["lib/graph/repo.ts", "if (!LINE_END.test(ch)) nxt[t] = 1;", "nxt[t] = 1;", ["test/glob-linear.test.ts"]],
  ["lib/graph/repo.ts", "if (n % 2) toks.push('*');", "toks.push('*');", ["test/glob-linear.test.ts"]],
  ["lib/schema.ts", "const MAX_GLOB_WILDCARDS = 8;", "const MAX_GLOB_WILDCARDS = 9;", ["test/glob-linear.test.ts"]],
  ["src/mcp.ts", "key: ident(k, 40)", "key: k", ["test/mcp-fence.test.ts"]],
  ["src/mcp.ts", "owner: owner(k) === null ? null : ident(owner(k), 40)", "owner: owner(k)", ["test/mcp-fence.test.ts"]],
  ["lib/gitsafe.ts", "if (pendingLen + (i - from) > lineMax) { tooLong(); return; }", "if (pendingLen + (i - from) > lineMax * 100) { tooLong(); return; }", ["test/gitsafe-spawn.test.ts"]],
  ["lib/gitsafe.ts", "if (pendingLen + (d.length - from) > lineMax) { tooLong(); return; }", "if (pendingLen + (d.length - from) > lineMax * 100) { tooLong(); return; }", ["test/gitsafe-spawn.test.ts"]],
  ["src/commands/refresh.ts", "late = true; child.kill('SIGKILL');", "late = true; child.kill('SIGCONT');", ["test/refresh-budget.test.ts"]],
  ["src/commands/refresh.ts", "f.startsWith(`${prefix}-`)", "false", ["test/refresh-budget.test.ts"]],
  ["src/commands/trust.ts", "  needBrain(ctx);\n", "", ["test/trust-command.test.ts"]],
  ["src/commands/trust.ts", "catch (e) { const m = String(", "catch (e) { return 2; const m = String(", ["test/trust-command.test.ts"]],
  ["src/commands/trust.ts", "try { where = recordTrust(target, ctx.env); }", "try { }", ["test/trust-command.test.ts"]],
  // 2.4.0: the takeover counts only label lines that name a stored criterion; the change-impact report fences the data it prints
  ["lib/integrations/superpowers/labels.ts", "return first !== undefined && known.has(first) && (colon", "return first !== undefined && (colon", ["test/takeover-labels.test.ts"]],
  ["lib/docs/generators/impact.ts", "...fencedLines(`requirement:${c.id}`, c.text, 600)", "c.text", ["test/impact.test.ts"]],
  ["src/commands/impact-io.ts", "block: body.length ? fenceBlock('stale-impact', body) : []", "block: body", ["test/impact.test.ts"]],
  ['lib/insight/identity.ts', 'if (x.label || y.label) return false;', '', ['test/insight-identity-people.test.ts']],
  ['lib/insight/identity.ts', '|| ROLE_WORDS.has(at(a.full, 0))) return false;', ') return false;', ['test/insight-identity-people.test.ts']],
  ['lib/insight/identity.ts', 'initials: initials.slice(0, before)', 'initials', ['test/insight-identity-people.test.ts']],
  ['lib/insight/identity.ts', 'match: differ ? [] :', 'match:', ['test/insight-identity-people.test.ts']],
  ['lib/insight/share.ts', 'n > max * total', 'n >= max * total', ['test/identity-share.test.ts']],
];

// --stale: every entry whose `from` text does not occur exactly once in its file, all of them (the run itself stops at the first), no test run.
// test/mutate-stale.test.ts runs it, so an entry left behind by an edited line fails the local suite and not only the CI mutation job.
if (process.argv.includes('--stale')) {
  const stale = MUTATIONS.filter(([file, from]) => { try { return fs.readFileSync(path.join(ROOT, file), 'utf8').split(from).length !== 2; } catch { return true; } });
  for (const [f, a] of stale) console.error(`stale mutation (not exactly one match): ${f}: ${a}`);
  process.exit(stale.length ? 2 : 0);
}
if (process.argv.includes('--list')) { for (const [f, a, b] of MUTATIONS) console.log(`${f}: ${a} -> ${b}`); process.exit(0); }
let jobs = 1, ACTIVE = MUTATIONS, timings: Record<string, number> = {}, jsonFile: string | null = null;
const control = process.argv.includes('--control');
try {
  jobs = parseJobs(process.argv, defaultJobs(os.availableParallelism(), process.env.MUTATE_JOBS));
  const sel = parseSelect(process.argv);
  timings = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'test-timings.json'), 'utf8')) as Record<string, number>;
  const js = process.argv.indexOf('--json');
  if (js >= 0) { jsonFile = process.argv[js + 1] ?? null; if (!jsonFile || jsonFile.startsWith('--')) throw new Error('--json needs a file'); }
  ACTIVE = selectMutants(MUTATIONS, { ...sel, timings });
  if (process.argv.includes('--dry-run')) { const w = ACTIVE.reduce((n, m) => n + m[3].reduce((x, f) => x + (timings[f] ?? 0), 0), 0); console.log(`selected ${ACTIVE.length} mutants, recorded test time ${w} s, ${new Set(ACTIVE.flatMap((m) => m[3])).size} test files`); process.exit(0); }
  if (!ACTIVE.length) { console.log(`mutants 0 selected (${sel.files ? `none is on ${sel.files.join(', ')}` : 'empty slice'}): nothing to run`); process.exit(0); }
} catch (e) { console.error(String((e as Error).message)); process.exit(2); } // as Error: whatever the argument readers threw

/** Run `node --test files` for the unmutated baseline, to the end, keeping the last 40 output lines so a red baseline says which test failed.
 * @param {string} cwd @param {string[]} files @returns {Promise<{ code: number | null, tail: string }>} */
const BASELINE_TIMEOUT_MS = 600000;
const runBaseline = (cwd: string, files: string[]) => new Promise<{ code: number | null, tail: string, timedOut: boolean }>((resolve) => {
  const own = path.join(tmp, 'tmp-baseline'); fs.mkdirSync(own); // removed with `tmp`
  const c = spawn(process.execPath, ['--test', ...files], { cwd, env: { ...process.env, TMPDIR: own, TEMP: own, TMP: own }, stdio: ['ignore', 'pipe', 'pipe'], timeout: BASELINE_TIMEOUT_MS });
  let out = '';
  c.stdout.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-60000); });
  c.stderr.on('data', (d: Buffer) => { out = (out + d.toString()).slice(-60000); });
  const tail = () => out.split('\n').slice(-40).join('\n');
  c.on('error', () => resolve({ code: null, tail: tail(), timedOut: false }));
  c.on('close', (code, signal) => resolve({ code, tail: tail(), timedOut: signal === 'SIGTERM' }));
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-mutate-'));
const copies = Array.from({ length: Math.min(jobs, ACTIVE.length) }, (_, k) => path.join(tmp, `repo-${k}`));
const RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }; // retries: a killed test's child can write one last file while its directory is removed
for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) process.on(sig, () => { killAll(); fs.rmSync(tmp, RM); process.exit(code); });
try {
  for (const work of copies) fs.cpSync(ROOT, work, { recursive: true, filter: (s) => !/(^|\/)(\.git|node_modules)(\/|$)/.test(path.relative(ROOT, s)) });
  const stale = ACTIVE.find(([file, from]) => fs.readFileSync(path.join(copies[0], file), 'utf8').split(from).length !== 2);
  if (stale) { console.error(`stale mutation (not exactly one match): ${stale[0]}: ${stale[1]}`); process.exitCode = 2; }
  else if (await (async () => { const b = await runBaseline(copies[0], [...new Set(ACTIVE.flatMap((m) => m[3]))]); if (b.code !== 0) console.error(b.timedOut ? `baseline timed out after ${BASELINE_TIMEOUT_MS / 1000} s (the listed test files take longer than the limit): refusing to mutate; last output lines:\n${b.tail}` : `baseline is red: refusing to mutate (exit ${b.code}); last output lines:\n${b.tail}`); return b.code; })() !== 0) process.exitCode = 2;
  else {
    // worker w owns copies[w]: it applies one mutant, runs that mutant's tests and restores the file before taking the next mutant
    // the mutants with the longest tests start first, so none of them runs alone at the end; the report keeps the order of the list
    const seconds = (k: number): number => ACTIVE[k][3].reduce((n, f) => n + (timings[f] ?? 0), 0);
    const order = ACTIVE.map((_, k) => k).sort((a, b) => seconds(b) - seconds(a) || a - b), results: Outcome[] = new Array(ACTIVE.length);
    await pool(order, copies.length, async (k, _i, w) => {
      const [file, from, to, tests] = ACTIVE[k];
      const p = path.join(copies[w], file), orig = fs.readFileSync(p, 'utf8');
      if (!control) fs.writeFileSync(p, orig.replace(from, () => to));
      const own = path.join(tmp, `tmp-${w}`); // the fixtures of this mutant's tests
      fs.mkdirSync(own);
      try { results[k] = await runTests(copies[w], tests, limitMs(tests, timings), own); } finally { fs.writeFileSync(p, orig); fs.rmSync(own, RM); }
    });
    if (jsonFile) fs.writeFileSync(jsonFile, `${JSON.stringify(ACTIVE.map(([file, from], k) => ({ file, from, ...results[k] })), null, 1)}\n`);
    const show = (k: number): string => { const by = results[k].by; return by ? `${by.file} > ${by.name} (${by.message})` : `after ${Math.round(results[k].ms / 1000)} s, no test named`; };
    const count = (v: string): number => results.filter((r) => r.verdict === v).length;
    const list = (v: string, line: (name: string, k: number) => string): void => ACTIVE.forEach(([file, from], k) => { if (results[k].verdict === v) console.log(line(`${file}: ${from}`, k)); });
    list('killed', (m, k) => `killed ${m} | by ${show(k)}`);
    console.log(`mutants ${ACTIVE.length}, killed ${count('killed')}, survived ${count('survived')}, timed out ${count('timeout')}, errors ${count('error')}${control ? ' (control: no mutation applied, every run must pass)' : ''}`);
    if (!control) list('survived', (m) => `SURVIVED ${m}`);
    list('timeout', (m, k) => `TIMEOUT ${m} | ${show(k)}`);
    list('error', (m, k) => `ERROR ${m} | ${show(k)}`);
    process.exitCode = count(control ? 'survived' : 'killed') === ACTIVE.length ? 0 : 1;
  }
} finally { fs.rmSync(tmp, RM); }
