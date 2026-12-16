// The SharePoint source (lib/sources/sharepoint) and the Graph file download of lib/fetch/az.ts, against injected doubles: a fake Graph client for
// the source, a fake fetch and token source for the client, and hand-built zip fixtures for .docx. No network, no real credential.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { AzError, makeAzClient } from '../lib/fetch/az.ts';
import type { AzClient, AzReply, AzTokenSource } from '../lib/fetch/az.ts';
import { registerSecret } from '../lib/jira/redact.ts';
import { parseSite, sharepointSource, watermarkKey } from '../lib/sources/sharepoint/index.ts';
import type { SharepointRun } from '../lib/sources/sharepoint/index.ts';
import { ZipRefused, docxText, readZipEntry } from '../lib/sources/sharepoint/zip.ts';
import { memorySink } from './helpers/memory-sink.ts';
import path from 'node:path';
import { buildSteps } from '../lib/sources/build.ts';
import type { SourceDeps } from '../lib/sources/build.ts';
import { parseSourcesConfig } from '../lib/sources/config.ts';
import type { Prepared, Skipped } from '../lib/sources/run.ts';
import { watermarkStore } from '../lib/sources/state.ts';
import { canonicalTarget } from '../lib/fetch/trust.ts';
import { connectBinding, connectProblem, connectSubject } from '../lib/consent/connect.ts';
import { azRunner } from '../lib/fetch/az.ts';

const TENANT = '11111111-2222-3333-4444-555555555555', SITE = 'https://acme.sharepoint.com/sites/Engineering';
const G = 'https://graph.microsoft.com/v1.0';
const SITE_ID = 'acme.sharepoint.com,s-1,w-1', DRIVE = 'b!drive1', REPO = `sharepoint/${TENANT}/engineering/documents`, UNIT = `sharepoint/${TENANT}/engineering`;
const ctx = { now: () => new Date('2026-12-16T10:00:00Z'), person: () => 'person:x' };

// ---- zip fixtures ----
function zip(name: string, data: Buffer, opts: { method?: 0 | 8; usize?: number } = {}): Buffer {
  const method = opts.method ?? 8, body = method === 8 ? deflateRawSync(data) : data, n = Buffer.from(name);
  const loc = Buffer.alloc(30); loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(20, 4); loc.writeUInt16LE(method, 8); loc.writeUInt32LE(body.length, 18); loc.writeUInt32LE(opts.usize ?? data.length, 22); loc.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(method, 10); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(opts.usize ?? data.length, 24); cen.writeUInt16LE(n.length, 28); cen.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + n.length, 12); eocd.writeUInt32LE(30 + n.length + body.length, 16);
  return Buffer.concat([loc, n, body, cen, n, eocd]);
}
const P = (text: string, style?: string): string => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const docx = (xml = `<?xml version="1.0"?><w:document><w:body>${P('Quarterly Plan', 'Title')}${P('Scope', 'Heading1')}${P('Fish &amp; chips for PLAT-42 and 100 &lt; 200')}</w:body></w:document>`): Buffer => zip('word/document.xml', Buffer.from(xml));

test('docx: the paragraphs, headings and title come out of word/document.xml, entities decoded', () => {
  const r = docxText(docx(), 1 << 20);
  assert.equal(r.title, 'Quarterly Plan');
  assert.deepEqual(r.headings, ['Scope']);
  assert.match(r.text, /Fish & chips for PLAT-42 and 100 < 200/);
});
test('zip: a stored entry reads; a missing entry is null; garbage, a lying size, a truncated archive and a bomb are refused', () => {
  assert.equal(readZipEntry(zip('a.txt', Buffer.from('hi'), { method: 0 }), 'a.txt', { maxEntryBytes: 100 })?.toString(), 'hi');
  assert.equal(readZipEntry(zip('a.txt', Buffer.from('hi')), 'b.txt', { maxEntryBytes: 100 }), null);
  assert.throws(() => readZipEntry(Buffer.from('not a zip at all, just text'), 'a', { maxEntryBytes: 100 }), ZipRefused);
  assert.throws(() => docxText(zip('other.xml', Buffer.from('x')), 100), /no word\/document\.xml/);
  const ok = docx();
  assert.throws(() => readZipEntry(ok.subarray(0, ok.length - 30), 'word/document.xml', { maxEntryBytes: 1 << 20 }), ZipRefused);
  const bomb = Buffer.alloc(20 * 1024 * 1024, 0x61); // 20 MiB of one letter deflates to about 20 KiB
  const honest = zip('word/document.xml', bomb);
  assert.ok(honest.length < 100_000);
  assert.throws(() => docxText(honest, 16 * 1024 * 1024), /over 16777216/); // refused by its declared size
  const liar = zip('word/document.xml', bomb, { usize: 10 }); // declares 10 bytes, inflates to 20 MiB
  assert.throws(() => docxText(liar, 16 * 1024 * 1024), /decompression bomb/); // refused by the output limit, never buffered
});

// ---- a fake Graph ----
type Item = Record<string, unknown>;
const file = (id: string, name: string, extra: Item = {}): Item => ({ id, name, size: 10, file: { mimeType: 'text/plain' }, lastModifiedDateTime: '2026-12-01T00:00:00Z', webUrl: `https://acme.sharepoint.com/sites/Engineering/Shared%20Documents/${name}`, parentReference: { id: 'root' }, ...extra });
const folder = (id: string, name: string): Item => ({ id, name, folder: {}, parentReference: { id: 'root' } });
interface World { calls: string[]; downloads: string[]; bodies: Map<string, Buffer | Error>; delta: Map<string, () => AzReply | Error>; client: Pick<AzClient, 'get' | 'download'> }
const ok = (json: unknown): AzReply => ({ status: 200, headers: {}, json });
function world(): World {
  const w: World = { calls: [], downloads: [], bodies: new Map(), delta: new Map(), client: undefined as never };
  w.client = {
    async get(url: string): Promise<AzReply> {
      w.calls.push(url.replace(G, ''));
      if (url.startsWith(`${G}/sites/acme.sharepoint.com:/sites/Engineering`)) return ok({ id: SITE_ID });
      if (url.startsWith(`${G}/sites/${SITE_ID}/drives`)) return ok({ value: [{ id: DRIVE, name: 'Documents', driveType: 'documentLibrary', webUrl: 'https://acme.sharepoint.com/sites/Engineering/Shared%20Documents' }, { id: 'b!list', name: 'Lists', driveType: 'genericList', webUrl: 'x' }] });
      const key = url.replace(`${G}/drives/${DRIVE}/root/delta`, '').replace(/^\?\$select=[^&]*&\$top=200$/, '');
      const h = w.delta.get(key === '' ? 'first' : key) ?? w.delta.get(url);
      if (h === undefined) throw new Error(`unexpected GET ${url}`);
      const r = h(); if (r instanceof Error) throw r; return r;
    },
    async download(url: string): Promise<AzReply> {
      const id = /items\/([^/]+)\/content/.exec(url)?.[1] as string; w.downloads.push(id);
      const b = w.bodies.get(id);
      if (b instanceof Error) throw b;
      if (b === undefined) throw new AzError('not_found', 'no body', 404);
      return { status: 200, headers: {}, json: undefined, body: b };
    },
  };
  return w;
}
const D = (t: string): string => `${G}/drives/${DRIVE}/root/delta?token=${t}`;
function make(w: World, marks: Map<string, string>, over: Partial<Parameters<typeof sharepointSource>[0]> = {}) {
  return sharepointSource({ tenant: TENANT, sites: [SITE], client: w.client, watermark: (k) => marks.get(k), ...over });
}
async function run(src: ReturnType<typeof make>, sink = memorySink(), marks?: Map<string, string>): Promise<{ r: SharepointRun; sink: ReturnType<typeof memorySink> }> {
  const [unit] = await src.plan(ctx);
  const r = await src.load(unit as never, sink, ctx);
  if (marks) for (const [k, v] of Object.entries(r.watermarks)) marks.set(k, v);
  return { r, sink };
}

test('plan: one unit per site; the site address must be a plain https SharePoint address', async () => {
  assert.deepEqual(await make(world(), new Map()).plan(ctx), [{ id: UNIT, label: 'acme.sharepoint.com/sites/Engineering' }]);
  assert.equal(parseSite('http://acme.sharepoint.com/sites/x'), null);
  assert.equal(parseSite('https://evil.example.com/sites/x'), null);
  assert.equal(parseSite('https://acme.sharepoint.com:444/sites/x'), null);
  assert.equal(parseSite('https://u:p@acme.sharepoint.com/sites/x'), null);
  assert.equal(parseSite('https://acme.sharepoint.com/sites/../x'), null);
  assert.equal(parseSite('https://acme.sharepoint.com')?.apiPath, '/sites/acme.sharepoint.com');
});

test('a paged delta read writes one doc row per file keyed by item id; text only for text files and .docx; refs and url filled', async () => {
  const w = world(), marks = new Map<string, string>();
  w.delta.set('first', () => ok({ value: [folder('F1', 'specs'), file('I1', 'notes.md'), file('I2', 'photo.png', { file: { mimeType: 'image/png' }, size: 99 })], '@odata.nextLink': D('p2') }));
  w.delta.set(D('p2'), () => ok({ value: [file('I3', 'plan.docx', { size: 500 }), file('I4', 'data.csv')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('# Roadmap\n\nSee PLAT-7.\n'));
  w.bodies.set('I3', docx());
  w.bodies.set('I4', Buffer.from('a,b\n1,2\n'));
  const { r, sink } = await run(make(w, marks, { projects: ['PLAT'] }), memorySink(), marks);
  const rows = sink.rows('doc');
  assert.deepEqual(rows.map((x) => x.id), ['I1', 'I2', 'I3', 'I4'].map((i) => `${REPO}:items/${i}`));
  const by = Object.fromEntries(rows.map((x) => [(x.src.native_id as string), x]));
  assert.equal(by.I1?.title, 'Roadmap'); assert.deepEqual(by.I1?.headings, ['Roadmap']); assert.deepEqual(by.I1?.refs, { work_items: ['jira:PLAT-7'] });
  assert.equal(by.I1?.repo, REPO); assert.equal(by.I1?.path, 'items/I1'); assert.equal(by.I1?.src.url, 'https://acme.sharepoint.com/sites/Engineering/Shared%20Documents/notes.md');
  assert.deepEqual(by.I3?.refs, { work_items: ['jira:PLAT-42'] }); assert.equal(by.I3?.title, 'Quarterly Plan'); assert.deepEqual(by.I3?.headings, ['Scope']);
  assert.equal(by.I4?.text, 'a,b\n1,2\n');
  assert.equal(by.I2?.text, undefined); assert.equal(by.I2?.title, 'photo.png'); assert.equal(by.I2?.size, 99); assert.equal(by.I2?.last_modified, '2026-12-01T00:00:00.000Z');
  assert.deepEqual(w.downloads, ['I1', 'I3', 'I4']); // the image is never downloaded
  assert.equal(r.mode, 'full'); assert.equal(r.fetched, 4);
  assert.deepEqual(r.watermarks, { [watermarkKey(REPO)]: D('T1') });
  assert.deepEqual(r.openItems, []); assert.deepEqual(r.errors, []);
});

test('deltaLink reuse: the second run asks the stored link, reads nothing new and writes nothing; --full ignores it', async () => {
  const w = world(), marks = new Map<string, string>();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('hello'));
  const sink = memorySink();
  await run(make(w, marks), sink, marks);
  w.delta.set(D('T1'), () => ok({ value: [], '@odata.deltaLink': D('T2') }));
  w.downloads.length = 0; const before = sink.batches.length;
  const { r } = await run(make(w, marks), sink, marks);
  assert.equal(r.mode, 'delta'); assert.equal(r.fetched, 0); assert.deepEqual(w.downloads, []); assert.equal(sink.batches.length, before);
  assert.equal(marks.get(watermarkKey(REPO)), D('T2'));
  assert.ok(w.calls.includes(`/drives/${DRIVE}/root/delta?token=T1`));
  const full = await run(make(w, marks, { full: true }), sink, marks);
  assert.equal(full.r.mode, 'full'); assert.equal(full.r.written.same, 1); // the same row again: idempotent
});

test('a watermark of another drive, or of another host, is never followed', async () => {
  const w = world(); w.delta.set('first', () => ok({ value: [], '@odata.deltaLink': D('T1') }));
  const { r } = await run(make(w, new Map([[watermarkKey(REPO), 'https://graph.microsoft.com/v1.0/drives/other/root/delta?token=x']])));
  assert.equal(r.mode, 'full');
});

test('410 Gone on a stored link: a full resync, rows not returned any more are marked gone', async () => {
  const w = world(), marks = new Map<string, string>();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt'), file('I2', 'b.txt')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('one')); w.bodies.set('I2', Buffer.from('two'));
  const sink = memorySink(); await run(make(w, marks), sink, marks);
  w.delta.set(D('T1'), () => new AzError('gone', 'the service answered 410', 410));
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt')], '@odata.deltaLink': D('T9') }));
  const { r } = await run(make(w, marks), sink, marks);
  assert.equal(r.mode, 'full'); assert.deepEqual(sink.gone('doc'), [`${REPO}:items/I2`]);
  assert.equal(marks.get(watermarkKey(REPO)), D('T9'));
});

test('a deleted facet marks the row gone by item id; an unknown deleted id is ignored', async () => {
  const w = world(), marks = new Map<string, string>();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt'), file('I2', 'b.txt')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('one')); w.bodies.set('I2', Buffer.from('two'));
  const sink = memorySink(); await run(make(w, marks), sink, marks);
  w.delta.set(D('T1'), () => ok({ value: [{ id: 'I2', deleted: {} }, { id: 'NEVER', deleted: {} }], '@odata.deltaLink': D('T2') }));
  const { r } = await run(make(w, marks), sink, marks);
  assert.equal(r.mode, 'delta'); assert.deepEqual(sink.gone('doc'), [`${REPO}:items/I2`]);
});

test('a rename keeps the row id: the same item id with a new name and address changes the row, nothing is marked gone', async () => {
  const w = world(), marks = new Map<string, string>();
  w.delta.set('first', () => ok({ value: [file('I1', 'old.md')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('# Same\n'));
  const sink = memorySink(); await run(make(w, marks), sink, marks);
  w.delta.set(D('T1'), () => ok({ value: [file('I1', 'new.md')], '@odata.deltaLink': D('T2') }));
  const { r } = await run(make(w, marks), sink, marks);
  assert.equal(r.written.changed, 1); assert.equal(r.written.added, 0);
  assert.deepEqual(sink.rows('doc').map((x) => [x.id, (x.x as Record<string, unknown>)['sharepoint.name']]), [[`${REPO}:items/I1`, 'new.md']]);
  assert.deepEqual(sink.gone('doc'), []);
});

test('the same item twice in a delta: the last occurrence wins; a delete after a change wins', async () => {
  const w = world();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt'), file('I1', 'b.txt'), file('I2', 'c.txt'), { id: 'I2', deleted: {} }], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', Buffer.from('x'));
  const { sink } = await run(make(w, new Map()));
  assert.deepEqual(sink.rows('doc').map((x) => (x.x as Record<string, unknown>)['sharepoint.name']), ['b.txt']);
});

test('a denied site is an access open item with the grant to ask for; nothing is written', async () => {
  const w = world(); const orig = w.client.get;
  w.client.get = async (u: string) => { if (u.includes('/sites/acme')) throw new AzError('forbidden', 'the service answered 403', 403); return orig(u); };
  const { r, sink } = await run(make(w, new Map()));
  assert.equal(r.openItems.length, 1); assert.equal(r.openItems[0]?.class, 'access'); assert.match(r.openItems[0]?.needs ?? '', /Sites\.Selected/);
  assert.deepEqual(sink.kinds(), []);
});

test('a denied drive and a denied file are access open items; the file keeps its row without text', async () => {
  const w = world();
  w.delta.set('first', () => ok({ value: [file('I1', 'secret.md')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', new AzError('forbidden', 'the service answered 403', 403));
  const { r, sink } = await run(make(w, new Map()));
  assert.equal(r.openItems[0]?.class, 'access'); assert.equal(r.openItems[0]?.subject, `${REPO}:items/I1`);
  assert.equal(sink.rows('doc')[0]?.text, undefined);
  const w2 = world(); w2.delta.set('first', () => new AzError('forbidden', 'the service answered 403', 403));
  assert.equal((await run(make(w2, new Map()))).r.openItems[0]?.subject, REPO);
});

test('a zip bomb inside a .docx is refused: the row has no text and an open item says why; a binary file under a text name gets no text', async () => {
  const w = world();
  w.delta.set('first', () => ok({ value: [file('I1', 'bomb.docx', { size: 25_000 }), file('I2', 'bin.txt')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', zip('word/document.xml', Buffer.alloc(20 * 1024 * 1024, 0x61), { usize: 10 }));
  w.bodies.set('I2', Buffer.from([0x50, 0, 1, 2]));
  const { r, sink } = await run(make(w, new Map()));
  assert.equal(sink.rows('doc').every((x) => x.text === undefined), true);
  assert.match(r.openItems.map((o) => o.text).join('|'), /decompression bomb/);
});

test('caps: max_files stops the read with a limit open item and no watermark; max_text_bytes truncates the stored text', async () => {
  const w = world();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt'), file('I2', 'b.txt'), file('I3', 'c.txt')], '@odata.deltaLink': D('T1') }));
  for (const i of ['I1', 'I2', 'I3']) w.bodies.set(i, Buffer.from('x'.repeat(5000)));
  const { r, sink } = await run(make(w, new Map(), { maxFiles: 2 }));
  assert.equal(sink.rows('doc').length, 2); assert.deepEqual(r.watermarks, {}); assert.equal(r.openItems[0]?.class, 'limit');
  const r2 = await run(make(w, new Map(), { maxTextBytes: 1024 }));
  assert.equal(Buffer.byteLength(r2.sink.rows('doc')[0]?.text as string), 1024); assert.equal(((r2.sink.rows('doc')[0]?.x ?? {}) as Record<string, unknown>)['sharepoint.truncated'], true);
});

test('a library that is gone (renamed or removed) marks its rows gone after a whole site read', async () => {
  const w = world(), sink = memorySink();
  await sink.put('doc', [{ kind: 'doc', id: `${UNIT}/old-library:items/Z`, src: { system: 'sharepoint' }, repo: `${UNIT}/old-library`, path: 'items/Z' }], { seen: 'x', source: 'sharepoint', unit: UNIT, complete: false });
  w.delta.set('first', () => ok({ value: [], '@odata.deltaLink': D('T1') }));
  await run(make(w, new Map()), sink);
  assert.deepEqual(sink.gone('doc'), [`${UNIT}/old-library:items/Z`]);
});

test('a throttled download that gives up keeps the rows but stores no watermark, so the next run reads again', async () => {
  const w = world();
  w.delta.set('first', () => ok({ value: [file('I1', 'a.txt'), file('I2', 'b.txt')], '@odata.deltaLink': D('T1') }));
  w.bodies.set('I1', new AzError('rate_limited', 'rate limited after 4 retries', 429)); w.bodies.set('I2', Buffer.from('x'));
  const { r, sink } = await run(make(w, new Map()));
  assert.equal(sink.rows('doc').length, 2); assert.deepEqual(r.watermarks, {}); assert.equal(r.errors.length, 1); assert.deepEqual(w.downloads, ['I1']);
});

// ---- the client: 429/503 Retry-After, 410, the download redirect ----
const TOKEN = 'FAKE-sp-token-0123456789abcdef.aaa.bbb';
function client(replies: Array<() => Response>, extra: Record<string, unknown> = {}) {
  registerSecret({ raw: TOKEN });
  const seen: Array<{ url: string; headers: Record<string, string> }> = [], sleeps: number[] = []; let i = 0;
  const tokens: AzTokenSource = { get: async () => TOKEN, forget: () => {} };
  const c = makeAzClient({ tokens, tenant: TENANT, fetchImpl: async (url, init) => { seen.push({ url, headers: init.headers as Record<string, string> }); return (replies[Math.min(i++, replies.length - 1)] as () => Response)(); }, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, ...extra });
  return { c, seen, sleeps };
}
const res = (status: number, body: string | null = '{}', headers: Record<string, string> = {}) => (): Response => new Response(body, { status, headers });
const codeOf = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'ok'; } catch (e) { return e instanceof AzError ? e.code : `other:${(e as Error).message}`; } };

test('client: 429 and (for SharePoint) 503 wait at least Retry-After; a plain client still treats 503 as an error; 410 is `gone`', async () => {
  const a = client([res(429, '{}', { 'retry-after': '7' }), res(200, '{"value":[]}')]);
  await a.c.get(`${G}/drives/${DRIVE}/root/delta`);
  assert.ok((a.sleeps[0] as number) >= 7000);
  const b = client([res(503, '{}', { 'retry-after': '3' }), res(200, '{"value":[]}')], { retryUnavailable: true });
  await b.c.get(`${G}/drives/${DRIVE}/root/delta`);
  assert.ok((b.sleeps[0] as number) >= 3000);
  assert.equal(await codeOf(client([res(503, '{}', { 'retry-after': '3' })]).c.get(`${G}/drives/${DRIVE}/root/delta`)), 'http');
  assert.equal(await codeOf(client([res(410, '{"error":{"code":"resyncRequired"}}')]).c.get(`${G}/drives/${DRIVE}/root/delta?token=T`)), 'gone');
  assert.equal(await codeOf(client([res(429, '{}', { 'retry-after': '9999' })]).c.get(`${G}/drives/${DRIVE}/root/delta`)), 'rate_limit_wait');
});

test('client download: Graph /content is followed once to a SharePoint file host WITHOUT the token; other hosts, http and ports are refused', async () => {
  const redirect = (to: string) => res(302, null, { location: to });
  const a = client([redirect('https://acme.sharepoint.com/_layouts/15/download.aspx?id=1'), res(200, 'file body')]);
  const r = await a.c.download?.(`${G}/drives/${DRIVE}/items/I1/content`, 1000);
  assert.equal(r?.body?.toString(), 'file body');
  assert.equal(a.seen[0]?.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(a.seen[1]?.url, 'https://acme.sharepoint.com/_layouts/15/download.aspx?id=1');
  assert.equal(a.seen[1]?.headers.Authorization, undefined);
  for (const to of ['https://evil.example.com/x', 'http://acme.sharepoint.com/x', 'https://acme.sharepoint.com:8443/x', 'https://u@acme.sharepoint.com/x', 'https://acme.sharepoint.com.evil.com/x']) {
    assert.equal(await codeOf(client([redirect(to)]).c.download?.(`${G}/drives/${DRIVE}/items/I1/content`, 1000) as Promise<unknown>), 'redirect', to);
  }
  assert.equal(await codeOf(client([redirect('https://acme.sharepoint.com/x'), res(200, 'x'.repeat(50))]).c.download?.(`${G}/drives/${DRIVE}/items/I1/content`, 10) as Promise<unknown>), 'too_large');
  assert.equal(await codeOf(client([res(302, null, { location: 'https://acme.sharepoint.com/x' })]).c.get(`${G}/drives/${DRIVE}/items/I1/content`)), 'redirect'); // plain get never follows
});

// ---- settings, trust target, build step ----
test('settings: tenant and sites are required and checked; caps are bounded; an unknown key is a problem', () => {
  const ok = parseSourcesConfig({ sources: { sharepoint: { tenant: TENANT.toUpperCase(), sites: [SITE], caps: { max_files: 50, max_text_bytes: 4096 } } } });
  assert.deepEqual(ok.problems, []); assert.deepEqual(ok.sources.sharepoint, { tenant: TENANT, sites: [SITE], maxFiles: 50, maxTextBytes: 4096 });
  for (const bad of [{ sites: [SITE] }, { tenant: TENANT }, { tenant: 'x', sites: [SITE] }, { tenant: TENANT, sites: ['http://acme.sharepoint.com/sites/a'] }, { tenant: TENANT, sites: [SITE, SITE] }, { tenant: TENANT, sites: [SITE], caps: { max_files: 0 } }, { tenant: TENANT, sites: [SITE], extra: 1 }]) {
    assert.notEqual(parseSourcesConfig({ sources: { sharepoint: bad } }).problems.length, 0, JSON.stringify(bad));
  }
});
test('trust: sharepoint:TENANT is a target of its own; connect takes --tenant only and no credential; the runner reads only Graph for that tenant', async () => {
  assert.equal(canonicalTarget(`sharepoint:${TENANT.toUpperCase()}`), `sharepoint:${TENANT}`);
  assert.equal(canonicalTarget('sharepoint:not-a-guid'), null);
  assert.deepEqual(connectSubject('sharepoint', { tenant: TENANT }), { target: `sharepoint:${TENANT}` });
  assert.equal(connectBinding({ target: `sharepoint:${TENANT}` }), `sharepoint:${TENANT}`);
  assert.equal(connectProblem('sharepoint', { tenant: TENANT }), null);
  assert.match(connectProblem('sharepoint', { 'token-env': 'T' }) ?? '', /takes no credential option/);
  assert.match(connectProblem('sharepoint', { org: 'o' }) ?? '', /does not take --org/);
  const refused = azRunner(null, { exec: async () => ({ stdout: '', stderr: '' }) });
  assert.equal(await codeOf(refused.download?.(`${G}/drives/x/items/y/content`, 10) as Promise<unknown>), 'not_trusted');
});
test('build: the step needs a trusted sharepoint:TENANT, names the connect command otherwise, reads with the stored watermark and hands the new ones back', async () => {
  const marks = watermarkStore(null, { full: false }), asked: string[] = [];
  const mk = (trusted: boolean) => {
    const w = world(); w.delta.set('first', () => ok({ value: [file('I1', 'a.txt')], '@odata.deltaLink': D('T1') })); w.bodies.set('I1', Buffer.from('x'));
    const deps = { jira: async () => { throw new Error('no'); }, proof: (t: string) => { asked.push(t); return trusted ? ({ target: t } as never) : null; }, az: () => w.client as never } as unknown as SourceDeps;
    const steps = buildSteps({ settings: { sharepoint: { tenant: TENANT, sites: [SITE] } }, deps, marks, full: false, rootOverride: [], workspaceRoot: path.resolve('ws'), graphDir: path.resolve('ws', '.graph'), repoIds: async () => [] } as never);
    return steps.find((s) => s.id === 'sharepoint') as { prepare(): Promise<Prepared | Skipped> };
  };
  const refused = await mk(false).prepare() as Skipped;
  assert.equal(refused.kind, 'refused'); assert.deepEqual(refused.lines, [`plangraph setup connect sharepoint --tenant ${TENANT}`]);
  const p = await mk(true).prepare() as Prepared;
  const [unit] = await p.source.plan(ctx), r = await p.source.load(unit as never, memorySink(), ctx);
  assert.equal(p.isDelta(unit as never, r), false);
  p.after?.(unit as never, r);
  assert.equal(marks.peek(watermarkKey(REPO)), D('T1'));
});
