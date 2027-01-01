// The SharePoint source (docs/sources/SHAREPOINT.md): the documents of SharePoint document libraries (and OneDrive libraries, by the address of
// the personal site) through an injected, read-only Microsoft Graph client, as `doc` rows. Unit = one site; each document library (drive) of the
// site is read with driveItem delta (`GET /drives/{id}/root/delta`): the first read walks the whole library, the `@odata.deltaLink` it ends with is
// the watermark of that library, and the next read asks only for what changed. 410 Gone (a stale token) starts a full read again. An item with the
// `deleted` facet is marked gone. Rows are keyed by the stable item id, never by path, so a rename or a move changes the row and does not replace it.
// Text is extracted only from .md, .markdown, .txt, .csv and .docx (a bounded zip reader, zip.ts); any other file gets a row with title, size and
// modified time and no text. Read-only by construction (the client sends GET only); an item or site the app cannot read is an `access` open item.
import { createHash } from 'node:crypto';
import type { AzClient } from '../../fetch/az.ts';
import { AzError, azPages } from '../../fetch/az.ts';
import { HISTORY_VERSION, MAX_ROW_BYTES } from '../../history/kinds.ts';
import { redactText } from '../../secrets/redact.ts';
import { docFacts, docKindOf } from '../docs/classify.ts';
import { capBytes } from '../git/source.ts';
import { ticketKeys } from '../git/parse.ts';
import type { HistoryRowDraft, HistorySink, OpenItemDraft, PutResult, Source, SourceContext, SourceRun, SourceUnit } from '../port.ts';
import { parseSite } from './site.ts';
import type { SiteAddress } from './site.ts';
import { ZipRefused, docxText } from './zip.ts';

const SYSTEM = 'sharepoint';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_TEXT_BYTES = 200_000;
const MAX_FOLDERS_SEEN = 100_000; // not kept: folders are only counted, so memory stays bounded by max_files
const MAX_DOWNLOAD = 8 * 1024 * 1024; // a text file larger than this is not downloaded, whatever max_text_bytes says
const MAX_DOCX = 10 * 1024 * 1024, MAX_DOCX_XML = 16 * 1024 * 1024; // compressed file and inflated word/document.xml
const ITEM_ID = /^[A-Za-z0-9!_.-]{1,128}$/, DRIVE_ID = /^[A-Za-z0-9!_-]{1,200}$/, SITE_ID = /^[A-Za-z0-9.,_-]{1,300}$/;
const TEXT_EXT = /\.(md|markdown|txt|csv)$/i, DOCX_EXT = /\.docx$/i;
const SELECT = 'id,name,size,file,folder,package,deleted,root,remoteItem,lastModifiedDateTime,webUrl,parentReference,eTag';
const ACCESS = new Set(['forbidden', 'not_found', 'auth', 'bad_request']);
const by = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '').slice(0, 60);

export interface SharepointDeps {
  tenant: string;
  /** site addresses, for example https://acme.sharepoint.com/sites/engineering */
  sites: readonly string[];
  /** the read-only Graph client bound to the trusted `sharepoint:TENANT` target (azRunner) */
  client: Pick<AzClient, 'get' | 'download'>;
  /** the deltaLink stored by the last complete read of a library (by watermark key), if any */
  watermark?: (key: string) => string | undefined;
  /** ignore the watermarks: read every library whole */
  full?: boolean;
  maxFiles?: number;
  maxTextBytes?: number;
  tracker?: string;
  projects?: readonly string[];
}

/** A run plus what the caller stores for the next load: one deltaLink per library read to its end. */
export interface SharepointRun extends SourceRun { mode: 'full' | 'delta'; watermarks: Record<string, string> }
export interface SharepointSource extends Source { load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SharepointRun> }

/** The watermark key of a library: its repo id, so a renamed library (a new repo id) is read whole under its new name. */
export const watermarkKey = (repo: string): string => `${SYSTEM}:${repo}`;

const NEEDS = 'an admin grant: give the app Microsoft Graph Sites.Selected (application permission, admin consent) and a read grant on the site (POST /sites/{site-id}/permissions with roles ["read"]); see docs/sources/SHAREPOINT.md';

export function sharepointSource(deps: SharepointDeps): SharepointSource {
  const tenant = deps.tenant.toLowerCase(), maxFiles = deps.maxFiles ?? DEFAULT_MAX_FILES, maxText = deps.maxTextBytes ?? DEFAULT_MAX_TEXT_BYTES;
  const tracker = deps.tracker ?? 'jira', projects = deps.projects ? new Set(deps.projects.map((p) => p.toUpperCase())) : undefined;
  const sites = new Map<string, { address: SiteAddress; url: string }>();
  for (const url of deps.sites) {
    const address = parseSite(url);
    if (address === null) continue;
    let id = `${SYSTEM}/${tenant}/${address.slug}`;
    if (sites.has(id)) id = `${id}-${createHash('sha256').update(address.host).digest('hex').slice(0, 6)}`;
    if (!sites.has(id)) sites.set(id, { address, url });
  }

  return {
    id: SYSTEM,
    kinds: ['doc'],
    async plan(): Promise<SourceUnit[]> { return [...sites.entries()].map(([id, s]) => ({ id, label: `${s.address.host}/${s.address.segments.join('/')}` })).sort((a, b) => by(a.id, b.id)); },
    async load(unit: SourceUnit, sink: HistorySink, ctx: SourceContext): Promise<SharepointRun> {
      const site = sites.get(unit.id);
      if (site === undefined) throw new RangeError(`sharepoint: unit ${JSON.stringify(unit.id)} is not a configured site`);
      return loadSite(unit.id, site.address, deps, { tenant, maxFiles, maxText, tracker, projects }, sink, ctx);
    },
  };
}

interface Opts { tenant: string; maxFiles: number; maxText: number; tracker: string; projects: Set<string> | undefined }
interface Item { id: string; name: string; size: number; webUrl?: string; modified?: string; mime?: string }

const accessItem = (subject: string, e: AzError, what: string): OpenItemDraft => ({ class: 'access', subject, text: `${what}: the service answered ${e.status ?? e.code}; nothing was read from it.`, needs: NEEDS });

async function loadSite(unitId: string, address: SiteAddress, deps: SharepointDeps, o: Opts, sink: HistorySink, ctx: SourceContext): Promise<SharepointRun> {
  const seen = ctx.now().toISOString(), get = deps.client.get;
  if (deps.client.download === undefined) throw new RangeError('sharepoint: the client cannot download files');
  const run: SharepointRun = { source: SYSTEM, unit: unitId, fetched: 0, written: { added: 0, changed: 0, same: 0 }, excluded: [], openItems: [], errors: [], mode: 'full', watermarks: {} };
  const fail = (subject: string, e: unknown, what: string): void => {
    if (!(e instanceof AzError)) throw e;
    if (ACCESS.has(e.code)) run.openItems.push(accessItem(subject, e, what)); else run.errors.push(`${what}: ${e.message}`);
  };

  // 1. the site and its document libraries
  let siteId: string;
  const drives: Array<{ id: string; name: string; web: string }> = [];
  try {
    const s = (await get(`${GRAPH}${address.apiPath}?$select=id`)).json;
    siteId = isObj(s) && typeof s.id === 'string' && SITE_ID.test(s.id) ? s.id : '';
    if (siteId === '') { run.errors.push(`the site ${address.host}/${address.segments.join('/')} answered without a usable id`); return run; }
    for await (const page of azPages(get, `${GRAPH}/sites/${siteId}/drives?$select=id,name,driveType,webUrl`, 'graph')) {
      for (const d of page.items) if (isObj(d) && d.driveType === 'documentLibrary' && typeof d.id === 'string' && DRIVE_ID.test(d.id)) drives.push({ id: d.id, name: str(d.name) ?? 'drive', web: str(d.webUrl) ?? '' });
    }
  } catch (e) { fail(`${SYSTEM}:${unitId}`, e, `SharePoint site ${address.host}/${address.segments.join('/')}`); return run; }

  // repo ids: one per library; two libraries with one name keep apart by a short hash of the drive id
  const names = new Map<string, number>();
  for (const d of drives) names.set(slug(d.name) || 'drive', (names.get(slug(d.name) || 'drive') ?? 0) + 1);
  const lib = drives.map((d) => { const base = slug(d.name) || 'drive'; return { ...d, repo: `${unitId}/${(names.get(base) ?? 0) > 1 ? `${base}-${createHash('sha256').update(d.id).digest('hex').slice(0, 6)}` : base}` }; }).sort((a, b) => by(a.repo, b.repo));

  let anyDelta = false, siteComplete = true;
  for (const d of lib) {
    const r = await readDrive(d, deps, o, run, sink, seen, fail);
    if (r.delta) anyDelta = true;
    if (!r.complete) siteComplete = false;
  }
  run.mode = anyDelta ? 'delta' : 'full';

  // rows of libraries the site no longer has (a library was deleted or renamed): gone, only when the library list was read whole
  if (siteComplete) {
    const current = new Set(lib.map((d) => d.repo));
    const orphans = (await sink.existingIds('doc', `${unitId}/`)).filter((i) => { const m = /^(.*?\/[^/]+\/[^/]+\/[^/]+):items\//.exec(i); return m !== null && !current.has(m[1] as string); });
    if (orphans.length > 0) await sink.markGone('doc', orphans.sort(), seen);
  }
  run.openItems.sort((a, b) => by(a.subject, b.subject) || by(a.text, b.text));
  return run;
}

/** The path of a library item below the library root, from its web address (always present in a delta answer, and the same in a full and in a delta read). */
function relPath(webUrl: string | undefined, libWeb: string, name: string): string {
  try {
    const a = new URL(webUrl ?? '').pathname.split('/').filter(Boolean), b = new URL(libWeb).pathname.split('/').filter(Boolean);
    if (b.length > 0 && b.length < a.length && b.every((s, i) => s.toLowerCase() === a[i]?.toLowerCase())) return a.slice(b.length).map((s) => decodeURIComponent(s)).join('/');
  } catch { /* fall through */ }
  return name;
}

async function readDrive(d: { id: string; name: string; web: string; repo: string }, deps: SharepointDeps, o: Opts, run: SharepointRun, sink: HistorySink, seen: string, fail: (subject: string, e: unknown, what: string) => void): Promise<{ delta: boolean; complete: boolean }> {
  const get = deps.client.get, key = watermarkKey(d.repo), base = `${GRAPH}/drives/${d.id}/`;
  const stored = deps.full === true ? undefined : deps.watermark?.(key);
  let link = stored !== undefined && stored.startsWith(base) ? stored : undefined, delta = link !== undefined;
  const files = new Map<string, Item>(), deleted = new Set<string>();
  let deltaLink: string | undefined, capped = false, folders = 0;

  // 2. the changes (or the whole library): by item id, the last occurrence of an item wins
  for (;;) {
    files.clear(); deleted.clear(); deltaLink = undefined; capped = false; folders = 0;
    try {
      pages: for await (const page of azPages(get, link ?? `${GRAPH}/drives/${d.id}/root/delta?$select=${SELECT}&$top=200`, 'graph')) {
        for (const raw of page.items) {
          if (!isObj(raw)) continue;
          const id = str(raw.id);
          if (id === undefined || !ITEM_ID.test(id)) continue;
          if (isObj(raw.deleted)) { files.delete(id); deleted.add(id); continue; }
          deleted.delete(id);
          if (isObj(raw.folder) || isObj(raw.root) || isObj(raw.package) || isObj(raw.remoteItem) || !isObj(raw.file)) { files.delete(id); if (isObj(raw.folder) && ++folders > MAX_FOLDERS_SEEN) { capped = true; break pages; } continue; }
          if (!files.has(id) && files.size >= o.maxFiles) { capped = true; break pages; }
          const mod = typeof raw.lastModifiedDateTime === 'string' && Number.isFinite(Date.parse(raw.lastModifiedDateTime)) ? new Date(raw.lastModifiedDateTime).toISOString() : undefined;
          files.set(id, { id, name: (str(raw.name) ?? id).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 255), size: typeof raw.size === 'number' && Number.isSafeInteger(raw.size) && raw.size >= 0 ? raw.size : 0, ...(str(raw.webUrl) !== undefined ? { webUrl: raw.webUrl as string } : {}), ...(mod !== undefined ? { modified: mod } : {}), ...(isObj(raw.file) && str(raw.file.mimeType) !== undefined ? { mime: raw.file.mimeType as string } : {}) });
        }
        const j = page.reply.json;
        const dl = isObj(j) ? str(j['@odata.deltaLink']) : undefined;
        if (dl !== undefined) deltaLink = dl;
      }
    } catch (e) {
      if (e instanceof AzError && e.code === 'gone' && delta) { link = undefined; delta = false; continue; } // a stale token: a full read from the start
      fail(d.repo, e, `SharePoint library ${d.name}`);
      return { delta, complete: false };
    }
    break;
  }
  if (capped) run.openItems.push({ class: 'limit', subject: d.repo, text: `The library has more than ${o.maxFiles} files (or ${MAX_FOLDERS_SEEN} folders); the rest was not read and no watermark was stored.`, needs: 'a higher sources.sharepoint.caps.max_files, or a narrower site' });
  let complete = !capped && deltaLink !== undefined;
  if (!capped && deltaLink === undefined) run.errors.push(`${d.repo}: the answer ended without a deltaLink; no watermark was stored`);

  // 3. rows: text of the files that carry text, in id order
  const rows: HistoryRowDraft[] = [];
  let stopDownloads = false;
  for (const it of [...files.values()].sort((a, b) => by(a.id, b.id))) {
    const id = `${d.repo}:items/${it.id}`, path = relPath(it.webUrl, d.web, it.name);
    const row: HistoryRowDraft = { v: HISTORY_VERSION, kind: 'doc', id, src: { system: SYSTEM, tenant: o.tenant, native_id: it.id, ...(it.webUrl !== undefined ? { url: it.webUrl } : {}) }, repo: d.repo, path: `items/${it.id}`, doc_kind: docKindOf(path), size: it.size, ...(it.modified !== undefined ? { last_modified: it.modified } : {}) };
    const x: Record<string, unknown> = { 'sharepoint.name': it.name, 'sharepoint.path': path };
    row.title = it.name.replace(/\.(md|markdown|txt|csv|docx)$/i, '');
    const text = TEXT_EXT.test(it.name), docx = DOCX_EXT.test(it.name);
    if ((text || docx) && !stopDownloads) {
      const cap = docx ? MAX_DOCX : MAX_DOWNLOAD;
      if (it.size > cap) {
        x['sharepoint.no_text'] = 'too_large';
        run.openItems.push({ class: 'limit', subject: id, text: `The file is ${it.size} bytes, over the ${cap} that is read; its text was not read.` });
      } else {
        try {
          const got = await (deps.client.download as NonNullable<AzClient['download']>)(`${GRAPH}/drives/${d.id}/items/${it.id}/content`, cap);
          const full = extract(got.body ?? Buffer.alloc(0), docx, row);
          if (full === null) x['sharepoint.no_text'] = x['sharepoint.no_text'] ?? 'not_text';
          else finishText(row, x, full, o, id, run);
        } catch (e) {
          if (e instanceof ZipRefused) { x['sharepoint.no_text'] = 'refused'; run.openItems.push({ class: 'unverified', subject: id, text: `The Word document was not read: ${e.reason}.` }); }
          else if (e instanceof AzError && e.code === 'too_large') { x['sharepoint.no_text'] = 'too_large'; run.openItems.push({ class: 'limit', subject: id, text: `The file is over the ${cap} bytes that are read; its text was not read.` }); }
          else if (e instanceof AzError && ACCESS.has(e.code)) { x['sharepoint.no_text'] = 'denied'; run.openItems.push(accessItem(id, e, `File ${it.name}`)); }
          else if (e instanceof AzError) { run.errors.push(`${id}: ${e.message}`); complete = false; stopDownloads = e.code === 'rate_limited' || e.code === 'rate_limit_wait' || e.code === 'network'; }
          else throw e;
        }
      }
    } else if (text || docx) { x['sharepoint.no_text'] = 'stopped'; }
    row.x = x;
    rows.push(row);
  }
  if (rows.length > 0) { const r: PutResult = await sink.put('doc', rows, { seen, source: SYSTEM, unit: run.unit, complete: false }); run.written.added += r.added; run.written.changed += r.changed; run.written.same += r.same; run.fetched += rows.length; }

  // 4. gone: the `deleted` facet (by item id); after a whole read, every row of the library that was not returned
  const existing = await sink.existingIds('doc', `${d.repo}:items/`);
  const goneIds = new Set<string>();
  for (const i of deleted) goneIds.add(`${d.repo}:items/${i}`);
  if (!delta && !capped && deltaLink !== undefined) { const have = new Set(rows.map((r) => r.id)); for (const i of existing) if (!have.has(i)) goneIds.add(i); }
  const known = new Set(existing), toGone = [...goneIds].filter((i) => known.has(i)).sort();
  if (toGone.length > 0) await sink.markGone('doc', toGone, seen);

  if (complete && deltaLink !== undefined) run.watermarks[key] = deltaLink;
  return { delta, complete };
}

/** The text of a downloaded file, or null when it is not text. Fills the title and headings of a Word document. */
function extract(body: Buffer, docx: boolean, row: HistoryRowDraft): string | null {
  if (docx) {
    const r = docxText(body, MAX_DOCX_XML);
    if (r.title !== undefined) row.title = r.title;
    row.headings = r.headings;
    return r.text;
  }
  if (body.subarray(0, 8192).includes(0)) return null; // binary content under a text name
  return body.toString('utf8').replace(/^\uFEFF/, '');
}

function finishText(row: HistoryRowDraft, x: Record<string, unknown>, raw: string, o: Opts, id: string, run: SharepointRun): void {
  const cleaned = redactText(raw), full = cleaned.text; // before the text is read for headings, hashed or cut
  if (row.headings === undefined) { const f = docFacts(full); row.headings = f.headings; if (/\.(md|markdown)$/i.test(String(x['sharepoint.name'])) && f.title !== undefined) row.title = f.title; }
  const keys = ticketKeys(full, { projects: o.projects }, 50);
  if (keys.length > 0) row.refs = { work_items: keys.map((k) => `${o.tracker}:${k}`) };
  row.h_content = `sha256:${createHash('sha256').update(full).digest('hex')}`;
  let cap = o.maxText, t = capBytes(full, cap);
  row.text = t.text;
  while (Buffer.byteLength(JSON.stringify(row)) > MAX_ROW_BYTES && cap > 1024) { cap = Math.floor(cap / 2); t = capBytes(full, cap); row.text = t.text; }
  if (t.cut) x['sharepoint.truncated'] = true;
  const hints = [...new Set(cleaned.rules)];
  if (hints.length > 0) { x['sharepoint.secret_hints'] = hints; run.openItems.push({ class: 'unverified', subject: id, text: `The text held ${hints.join(', ')}. It was removed before storing.`, needs: 'a person to rotate the value if it is real, and to take it out of the document' }); }
}
