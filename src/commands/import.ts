// plangraph ingest saved --sys S FILE... [--tenant ALIAS] [--ledger FILE]: turn data another tool saved to a file (a Jira issue export, a superpowers plan,
// a plangraph-ext-batch@1 batch) into observations in the uncommitted cache <dir>/cache/<S>.jsonl (git-ignored, mode 0600). No network, no
// credentials. An observation is advisory: this command never writes tickets, edges, schedule or any other plan file, and never prints text
// from the input. Re-importing the same input gives the same cache bytes (the `seen` day aside).
import fs from 'node:fs';
import path from 'node:path';
import { readCapped, parseJsonl } from '../../lib/jsonl.ts';
import { oneLine, ident } from '../../lib/sanitize.ts';
import { isoDay } from '../../lib/clock.ts';
import { redactRows, RUN } from '../../lib/secrets/redact.ts';
import { assertInside, writeAtomicSafe } from '../../lib/fsafe.ts';
import { canonFile } from '../../lib/store.ts';
import { SOURCE_RE } from '../../lib/knowledge.ts';
import { MAX_FIELDS } from '../../lib/graph/obs.ts';
import { PlangraphError } from '../errors.ts';
import { aliasSites, dataError, needBrain, precheckTargets, readJiraInput, readJsonInput, refuseWrite, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';
import type { ObsRow, ProviderGap } from '../../lib/graph/provider.ts';

const IGNORE = 'cache/'; // the plan dir's .gitignore line that keeps every observation out of git

const keyOf = (o: { sys: string; xid: string }): string => `${o.sys}\0${o.xid}`;
const rowKey = (r: Record<string, unknown>): string => `${String(r.sys)}\0${String(r.xid)}`;
const oneError = (e: unknown): string => oneLine(String((e as { message?: unknown } | null)?.message ?? e).split('\n')[0], 300);

/** Append the cache line to the plan dir's .gitignore (created when missing); every user line stays byte for byte. */
function ignoreCache(ctx: Ctx): void {
  const gi = path.join(ctx.dir, '.gitignore');
  precheckTargets(ctx, [gi]);
  let old: string | null = null; try { old = readCapped(gi, 1024 * 1024); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw dataError('cannot read the graph directory .gitignore'); }
  if (old !== null && old.split(/\r?\n/).some((l) => l.trim() === IGNORE || l.trim() === '/cache/' || l.trim() === 'cache')) return;
  const eol = old?.includes('\r\n') ? '\r\n' : '\n';
  const next = old === null ? `${IGNORE}\n` : `${old}${old === '' || old.endsWith('\n') ? '' : eol}${IGNORE}${eol}`;
  try { writeAtomicSafe(gi, next, { root: ctx.root }); } catch (e) { refuseWrite(e); }
}

async function importCmd(ctx: Ctx, args: Args<{ sys?: string; tenant?: string; ledger?: string; source?: string; 'allow-duplicate'?: boolean }>): Promise<number> {
  const { providerOf, MAX_INPUT_BYTES, MAX_OBSERVATIONS, OBS_COLUMNS, obsProblem, fingerprint, olderThan } = await import('../../lib/graph/provider.ts');
  const v = args.values, files = args.positionals;
  if (!v.sys || !files.length) throw usage('usage: plangraph ingest saved --sys jira|sp|generic|github FILE... [--tenant ALIAS] [--ledger FILE]');
  const provider = providerOf(v.sys);
  if (!provider) throw usage(`unknown provider ${oneLine(v.sys, 40)}; known: generic, github, jira, sp`);
  if (v.ledger !== undefined && (v.sys !== 'sp' || files.length !== 1)) throw usage('--ledger goes with --sys sp and exactly one plan file');
  if (v.sys === 'generic' && v.source === undefined) throw usage('--sys generic needs --source LABEL (for example slack, drive, atlassian-mcp): the origin of the saved output');
  if (v.source !== undefined && v.sys !== 'generic') throw usage('--source goes with --sys generic');
  if (v.source !== undefined && !SOURCE_RE.test(v.source)) throw usage('--source: a label of lowercase letters, digits and - (at most 32)');
  needBrain(ctx);
  const cfgTenant = (ctx.config() as { jira?: { tenant?: unknown } }).jira?.tenant;
  let tenant = v.tenant ?? (typeof cfgTenant === 'string' ? cfgTenant : '');
  const day = isoDay(ctx.now()), cache = path.join(ctx.dir, 'cache'), file = path.join(cache, `${v.sys}.jsonl`);

  // what the cache holds now, keyed sys+xid (an unreadable or hand-damaged cache is a data error: delete the file and import again)
  const old = new Map<string, Record<string, unknown>>();
  try {
    const text = fs.existsSync(file) ? readCapped(file, 64 * 1024 * 1024, { follow: false }) : '';
    for (const r of parseJsonl(text, `cache/${v.sys}.jsonl`, { validate: obsProblem })) old.set(rowKey(r), r);
  } catch (e) { throw dataError(`cache/${v.sys}.jsonl: ${oneError(e)}`, 'delete the cache file and import again'); }
  if (v.sys === 'jira') {
    if (!tenant) { // no --tenant and no config tenant: the one alias already in the cache is the answer
      const aliases = [...new Set([...old.values()].map((r) => String(r.sys)).filter((s) => s.startsWith('jira:')).map((s) => s.slice(5)))].sort();
      if (aliases.length === 1) { tenant = aliases[0] as string; ctx.io.out(`tenant ${ident(tenant)} (from cache/jira.jsonl)`); }
      else if (aliases.length > 1) throw dataError(`the cache holds several jira tenants (${aliases.slice(0, 10).map((a) => ident(a)).join(', ')}): say which one`, 'plangraph ingest saved --sys jira FILE --tenant ALIAS');
      else throw dataError('jira needs a tenant alias', 'plangraph ingest saved --sys jira FILE --tenant ALIAS (or set jira.tenant in config.json)');
    }
  }
  const prev = new Map<string, ObsRow>([...old].map(([k, r]) => [k, r as unknown as ObsRow]));
  const sites = v.sys === 'jira' ? aliasSites(ctx) : {}, mineSite = sites[tenant];
  // the copy held under another alias of the same site is the copy of this issue too: the newer of the two is what the input is measured against
  if (mineSite !== undefined) for (const r of old.values()) {
    const row = r as unknown as ObsRow, k = `jira:${tenant}\0${row.xid}`, p = prev.get(k);
    if (row.sys.startsWith('jira:') && row.sys !== `jira:${tenant}` && sites[row.sys.slice(5)] === mineSite && (p === undefined || olderThan(p.fields.updated, row.fields.updated))) prev.set(k, { ...row, sys: `jira:${tenant}`, links: row.links.map((l) => ({ ...l, sys: l.sys === row.sys ? `jira:${tenant}` : l.sys })) });
  }

  const cwd = ctx.cwd as string; // makeContext always sets it
  const fresh = new Map<string, ObsRow>(); let dropped = 0, late = 0; const warnings: string[] = [], gaps = new Map<string, ProviderGap>(), open = new Map<string, readonly string[]>();
  for (const f of files) {
    const shown = oneLine(path.basename(String(f)), 80);
    let input: unknown;
    if (v.sys === 'jira') input = readJiraInput(f, MAX_INPUT_BYTES);
    else if (provider.input === 'json') input = readJsonInput(f, 'input file', MAX_INPUT_BYTES);
    else {
      let planText: string, ledgerText: string | undefined;
      try {
        planText = readCapped(path.resolve(cwd, f), MAX_INPUT_BYTES);
        if (v.ledger !== undefined) ledgerText = readCapped(path.resolve(cwd, v.ledger), MAX_INPUT_BYTES);
      } catch { throw dataError(`cannot read input file ${shown}`, 'check the path'); }
      const abs = path.resolve(cwd, f), inside = (() => { try { assertInside(ctx.root, abs); return true; } catch { return false; } })();
      input = { name: inside ? path.relative(fs.realpathSync.native(ctx.root), fs.realpathSync.native(abs)).split(path.sep).join('/') : path.basename(abs), text: planText, ...(ledgerText !== undefined ? { ledger: ledgerText } : {}) };
    }
    let batch: ReturnType<typeof provider.normalize>;
    try { batch = provider.normalize(input, { tenant, now: day, prev, open }); } catch (e) { throw dataError(`${shown}: ${oneError(e)}`); }
    dropped += batch.dropped;
    for (const w of batch.warnings) warnings.push(w);
    for (const g of batch.gaps ?? []) { const p = gaps.get(g.code); gaps.set(g.code, p ? { ...p, count: p.count + g.count } : g); }
    late += batch.behind?.size ?? 0;
    for (const [k, fields] of batch.open ?? []) open.set(k, fields);
    for (const o of batch.observations) {
      // a row the input is older than was not seen today: it keeps its day; the next file is measured against what this one gave
      if (v.source === undefined) { const k = keyOf(o), row = { ...o, seen: batch.behind?.has(o.xid) ? prev.get(k)?.seen ?? day : day }; fresh.set(k, row); if (v.sys === 'jira') prev.set(k, row); continue; }
      const fields = Object.fromEntries(Object.entries({ ...o.fields, source: v.source, fetched_at: day }).sort((a, b) => (a[0] < b[0] ? -1 : 1))); // the stamp: where the saved output came from and when (the injected clock)
      if (Object.keys(fields).length > MAX_FIELDS) { dropped++; continue; }
      fresh.set(keyOf(o), { ...o, fields, fp: fingerprint(o.type, fields, o.links), seen: day });
    }
    if (fresh.size > MAX_OBSERVATIONS) throw dataError(`more than ${MAX_OBSERVATIONS} observations`);
  }
  if (!fresh.size && !late) throw dataError(`no observation could be read from the input (${dropped} dropped)`);
  for (const w of warnings.slice(0, 20)) ctx.io.err(`warning: ${oneLine(w, 160)}`);

  const merged = new Map<string, Record<string, unknown>>(old);
  // A Jira key held under ANOTHER label of the SAME site (the registry points both aliases at one host or cloud id) is the same issue: this import supersedes
  // those copies instead of filing a second one, so the cache never holds a site's issue twice. A label of another or an unknown site is left alone (two sites
  // can share a key), and said below.
  const superseded = new Map<string, number>();
  if (v.sys === 'jira') {
    const xids = new Set([...fresh.values()].map((o) => String(o.xid)));
    if (mineSite !== undefined) for (const [k, r] of old) {
      const label = String(r.sys), alias = label.slice(5);
      if (label.startsWith('jira:') && label !== `jira:${tenant}` && sites[alias] === mineSite && xids.has(String(r.xid))) { merged.delete(k); superseded.set(label, (superseded.get(label) ?? 0) + 1); }
    }
  }
  const mine = `jira:${tenant}`, elsewhere = new Map<string, number>();
  if (v.sys === 'jira') {
    const heldAs = new Map<string, string[]>(); // xid -> the other jira labels it is cached under (one pass over the cache, not one per imported issue)
    for (const r of old.values()) if (String(r.sys).startsWith('jira:') && r.sys !== mine) { const l = heldAs.get(String(r.xid)); if (l) l.push(String(r.sys)); else heldAs.set(String(r.xid), [String(r.sys)]); }
    for (const o of fresh.values()) for (const sys of heldAs.get(String(o.xid)) ?? []) if (!superseded.has(sys)) elsewhere.set(sys, (elsewhere.get(sys) ?? 0) + 1);
    if (elsewhere.size && !v['allow-duplicate'] && cfgTenant !== tenant) {
      const [other] = [...elsewhere.keys()].sort() as [string];
      throw new PlangraphError('REFUSED', `${[...elsewhere.values()].reduce((x, y) => x + y, 0)} of ${fresh.size} issue(s) are already cached under ${ident(other, 80)}, which is not the same Jira site as ${ident(mine, 80)} (and ${ident(mine, 80)} is not the alias jira.tenant names): importing would hold them twice; nothing was written`, { hint: `plangraph ingest saved --sys jira FILE --tenant ${ident(other.slice(5), 60)} (the alias of the same site), or plangraph ingest drop --sys ${ident(other, 80)} first; pass --allow-duplicate to keep both on purpose` });
    }
  }
  const clear = redactRows('observation', [...fresh.values()] as unknown as Record<string, unknown>[], RUN).rows;
  [...fresh.keys()].forEach((k, i) => { merged.set(k, clear[i] as Record<string, unknown>); });
  if (merged.size > MAX_OBSERVATIONS) throw dataError(`the cache would hold more than ${MAX_OBSERVATIONS} observations`, 'delete the cache file and import again');
  const body = canonFile([...merged.values()], { order: [...OBS_COLUMNS], id: rowKey });

  // the ignore line first: there is never a moment when the cache exists and git would pick it up
  ignoreCache(ctx);
  precheckTargets(ctx, [file]);
  try { const st = fs.lstatSync(cache); if (!st.isDirectory()) throw new Error('not a directory'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw dataError('the cache path is not a directory'); fs.mkdirSync(cache, { mode: 0o700 }); }
  try { writeAtomicSafe(file, body, { root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }

  const changed = [...fresh].filter(([k, r]) => old.get(k)?.fp !== r.fp).length;
  // The same Jira key under another alias label is a second observation of it (two sites can share a key, so this cannot be merged silently):
  // say it, with the label ingest fetch files under and the command that updates the rows already there.
  if (v.sys === 'jira') {
    for (const [label, n] of [...superseded].sort()) {
      const rest = [...old.values()].filter((r) => r.sys === label).length - n;
      ctx.io.out(`${n} issue(s) were held under ${ident(label, 80)}, an alias of the same Jira site as ${ident(`jira:${tenant}`, 80)}: this import replaced those copies, so the cache holds each once${rest > 0 ? `; the other ${rest} of ${ident(label, 80)} stay until you run: plangraph ingest drop --sys ${ident(label, 80)}` : ''}`);
    }
    for (const [other, count] of [...elsewhere].sort().slice(0, 5)) ctx.io.out(`${count} of ${fresh.size} issue(s) are already in the cache under ${ident(other, 80)}; this import filed them under ${ident(mine, 80)} (${v.tenant !== undefined ? '--tenant' : 'jira.tenant in config.json'}), so the cache now holds them twice; ingest fetch files under the alias jira.tenant names; to update the rows already there run: plangraph ingest saved --sys jira FILE --tenant ${ident(other.slice(5), 60)}`);
  }
  // what the input could not say, by name: nothing is left out silently (the texts are plangraph's own words, never text of the input)
  for (const g of gaps.values()) ctx.io.out(`gap ${ident(g.code, 40)}${g.count ? ` (${g.count} issue${g.count === 1 ? '' : 's'})` : ''}: ${oneLine(g.text, 300)}`);
  ctx.io.out(`imported ${fresh.size} observation(s) from ${files.length} file(s) into cache/${v.sys}.jsonl (changed ${changed}, dropped ${dropped}); cache now ${merged.size}`);
  ctx.io.data?.({ sys: v.sys, imported: fresh.size, changed, dropped, cache: merged.size, ...(v.sys === 'jira' ? { gaps: [...gaps.values()] } : {}) }, { next: [] });
  return 0;
}

/** plangraph ingest drop --sys jira:LABEL: forget the cached rows of one Jira alias label (and its fetch cursor). The cache is a copy of the tracker, so
 *  nothing is lost that `ingest fetch` cannot bring back; the label the repository's jira.tenant names is refused (it is the label in force). */
async function dropCmd(ctx: Ctx, args: Args<{ sys?: string; 'dry-run'?: boolean }>): Promise<number> {
  const { OBS_COLUMNS, obsProblem } = await import('../../lib/graph/provider.ts');
  const label = args.values.sys ?? '', alias = label.slice(5);
  // any label `ingest saved --tenant X --allow-duplicate` can have written is droppable, not only an alias-shaped one (`--tenant WRONG` left a label that could not be removed)
  if (!label.startsWith('jira:') || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(alias)) throw usage('usage: plangraph ingest drop --sys jira:ALIAS (the label of one Jira alias, as the cache and `check --drift` name it)');
  needBrain(ctx);
  const cfgTenant = (ctx.config() as { jira?: { tenant?: unknown } }).jira?.tenant;
  if (cfgTenant === alias) throw new PlangraphError('REFUSED', `${ident(label, 80)} is the alias jira.tenant names, the one in force: dropping it would empty the cache this repository reads`, { hint: 'drop the old label instead, or change jira.tenant first' });
  const file = path.join(ctx.dir, 'cache', 'jira.jsonl'), rows: Array<Record<string, unknown>> = [];
  try { const text = fs.existsSync(file) ? readCapped(file, 64 * 1024 * 1024, { follow: false }) : ''; for (const r of parseJsonl(text, 'cache/jira.jsonl', { validate: obsProblem })) rows.push(r); }
  catch (e) { throw dataError(`cache/jira.jsonl: ${oneError(e)}`, 'delete the cache file and fetch again'); }
  const keep = rows.filter((r) => r.sys !== label), gone = rows.length - keep.length;
  const cursor = path.join(ctx.dir, 'cache', `${label.replace(/[:/]/g, '_')}.cursor`), hasCursor = fs.existsSync(cursor);
  if (!gone && !hasCursor) { ctx.io.out(`nothing to drop: the cache holds no row and no cursor of ${ident(label, 80)}`); ctx.io.data?.({ sys: label, dropped: 0 }, { next: [] }); return 0; }
  if (args.values['dry-run']) { ctx.io.out(`dry run: would drop ${gone} row(s) of ${ident(label, 80)} from cache/jira.jsonl${hasCursor ? ' and its fetch cursor' : ''}; ${keep.length} would remain. nothing was written`); ctx.io.data?.({ sys: label, dropped: 0, wouldDrop: gone, remaining: keep.length }, { next: [] }); return 0; }
  precheckTargets(ctx, [file, ...(hasCursor ? [cursor] : [])]);
  if (gone) try { writeAtomicSafe(file, canonFile(keep, { order: [...OBS_COLUMNS], id: rowKey }), { root: ctx.root, mode: 0o600 }); } catch (e) { refuseWrite(e); }
  if (hasCursor) try { fs.unlinkSync(cursor); } catch { /* a cursor that cannot be removed only makes the next fetch start where it was */ }
  ctx.io.out(`dropped ${gone} row(s) of ${ident(label, 80)} from cache/jira.jsonl${hasCursor ? ' and its fetch cursor' : ''}; ${keep.length} remain. run plangraph maintain build to refresh the index`);
  ctx.io.data?.({ sys: label, dropped: gone, remaining: keep.length }, { next: [] });
  return 0;
}

const S = { type: 'string' };
export const commands: CommandMap = {
  'ingest saved': {
    run: importCmd as never, positionals: [0, Infinity], writes: 'text', guard: 'soft',
    options: { sys: S, tenant: S, ledger: S, source: S, 'allow-duplicate': { type: 'boolean' } },
    summary: '--sys jira|sp|generic|github FILE... [--tenant ALIAS] [--ledger FILE] [--source LABEL (generic: required)] [--allow-duplicate]: saved tool output to observations in the git-ignored cache (advisory; never writes plan files)',
  },
  'ingest drop': {
    run: dropCmd as never, positionals: [0, 0], writes: 'text', guard: 'soft',
    options: { sys: S, 'dry-run': { type: 'boolean' } },
    summary: '--sys jira:ALIAS [--dry-run]: forget the cached rows and fetch cursor of one Jira alias label (a leftover label that holds the same issues twice); the alias jira.tenant names is refused',
  },
};
