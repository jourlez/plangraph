// lib/sources/sharepoint/source.ts: the corners of the SharePoint source on a scripted Graph client: odd site lists and answers, libraries that share a name, odd delta items,
// a stale token, caps, downloads that fail in each way, and text that is binary, huge, secret-looking or titled by its own heading.
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { AzError } from '../lib/fetch/az.ts';
import type { AzReply } from '../lib/fetch/az.ts';
import { sharepointSource } from '../lib/sources/sharepoint/index.ts';
import type { SharepointRun } from '../lib/sources/sharepoint/index.ts';
import { memorySink } from './helpers/memory-sink.ts';
import type { MemorySink } from './helpers/memory-sink.ts';
const xs = (r: unknown, k: string): unknown => ((r as { x?: Record<string, unknown> } | undefined)?.x ?? {})[k];

const G = 'https://graph.microsoft.com/v1.0', SITE = 'https://acme.sharepoint.com/sites/Engineering', SITE_ID = 'acme.sharepoint.com,s-1,w-1', TENANT = 'acme-tenant';
const UNIT = `sharepoint/${TENANT}/engineering`;
const ctx = { now: () => new Date('2026-12-16T10:00:00Z'), person: () => 'person:x' };
type Obj = Record<string, unknown>;
const ok = (json: unknown): AzReply => ({ status: 200, headers: {}, json });
const LIB_WEB = `${SITE}/Shared%20Documents`;
const item = (id: string, name: string, extra: Obj = {}): Obj => ({ id, name, size: 10, file: { mimeType: 'text/plain' }, lastModifiedDateTime: '2026-12-01T00:00:00Z', webUrl: `${LIB_WEB}/${name}`, ...extra });
const lib = (id: string, name: string | undefined, web = LIB_WEB): Obj => ({ id, ...(name !== undefined ? { name } : {}), driveType: 'documentLibrary', webUrl: web });

interface Script { site?: () => unknown; drives?: () => unknown; delta: Record<string, () => unknown>; bodies?: Record<string, Buffer | Error | undefined>; noDownload?: boolean; got?: string[] }
function client(s: Script) {
  const answer = (f: () => unknown): AzReply => { const r = f(); if (r instanceof Error) throw r; return ok(r); };
  return {
    async get(url: string): Promise<AzReply> {
      s.got?.push(url.replace(G, ''));
      if (url.startsWith(`${G}/sites/acme.sharepoint.com:`)) return answer(s.site ?? (() => ({ id: SITE_ID })));
      if (url.startsWith(`${G}/sites/${SITE_ID}/drives`)) return answer(s.drives ?? (() => ({ value: [lib('b!d1', 'Documents')] })));
      const m = /drives\/([^/]+)\/root\/delta/.exec(url), key = m ? (url.includes('token=') ? url.slice(url.indexOf('token=')) : `first:${m[1]}`) : url;
      const h = s.delta[key] ?? s.delta[url] ?? (key.startsWith('first:') ? s.delta.first : undefined);
      if (!h) throw new Error(`unexpected GET ${url}`);
      return answer(h);
    },
    ...(s.noDownload ? {} : {
      async download(url: string): Promise<AzReply> {
        const id = /items\/([^/]+)\/content/.exec(url)?.[1] as string, b = s.bodies?.[id];
        if (b instanceof Error) throw b;
        return { status: 200, headers: {}, json: undefined, ...(b === undefined ? {} : { body: b }) };
      },
    }),
  } as never;
}
const make = (s: Script, over: Obj = {}) => sharepointSource({ tenant: TENANT, sites: [SITE], client: client(s), ...over } as never);
async function go(src: ReturnType<typeof make>, sink: MemorySink = memorySink()): Promise<{ r: SharepointRun; sink: MemorySink }> {
  const [unit] = await src.plan(ctx);
  return { r: await src.load(unit as never, sink, ctx), sink };
}
const done = (t = 'T1') => ({ '@odata.deltaLink': `${G}/drives/b!d1/root/delta?token=${t}` });
const one = (items: unknown[], extra: Obj = {}) => ({ first: () => ({ value: items, ...done(), ...extra }) });
const zip = (xml: string): Buffer => {
  const data = Buffer.from(xml), body = deflateRawSync(data), n = Buffer.from('word/document.xml');
  const loc = Buffer.alloc(30); loc.writeUInt32LE(0x04034b50, 0); loc.writeUInt16LE(8, 8); loc.writeUInt16LE(n.length, 26);
  const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(8, 10); cen.writeUInt32LE(body.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(n.length, 28);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + n.length, 12); eocd.writeUInt32LE(30 + n.length + body.length, 16);
  return Buffer.concat([loc, n, body, cen, n, eocd]);
};
const text = (r: SharepointRun): string => r.openItems.map((i) => `${i.class}: ${i.text}`).join('\n');

test('the site list: an invalid address is dropped, two sites with one slug on different hosts get a hash, an unknown unit is a RangeError, a client that cannot download is refused', async () => {
  const src = sharepointSource({ tenant: TENANT, sites: ['http://acme.sharepoint.com/sites/x', SITE, 'https://other.sharepoint.com/sites/Engineering', 'https://other.sharepoint.com/sites/Engineering'], client: client({ delta: {} }) });
  const ids = (await src.plan(ctx)).map((u) => u.id);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(UNIT) && ids.some((i) => /^sharepoint\/acme-tenant\/engineering-[0-9a-f]{6}$/.test(i)));
  await assert.rejects(src.load({ id: 'sharepoint/x/y', label: 'y' }, memorySink(), ctx), RangeError);
  await assert.rejects(go(make({ delta: {}, noDownload: true })), /cannot download/);
});
test('the site answer: no usable id is an error, a denied site is an access item, another service error is an error, a crash is not swallowed', async () => {
  assert.match((await go(make({ delta: {}, site: () => ({ id: 'bad id!' }) }))).r.errors.join(), /without a usable id/);
  assert.match((await go(make({ delta: {}, site: () => 'text' }))).r.errors.join(), /without a usable id/);
  assert.match(text((await go(make({ delta: {}, site: () => new AzError('forbidden', 'no', 403) }))).r), /access: .*answered 403/);
  assert.equal((await go(make({ delta: {}, drives: () => new AzError('http', 'server down', 500) }))).r.errors.length, 1);
  await assert.rejects(go(make({ delta: {}, site: () => new TypeError('crash') })), /crash/);
});
test('libraries: only document libraries with a usable id count; unnamed ones are drive; two with one name are told apart by a hash', async () => {
  const src = make({
    drives: () => ({ value: [lib('b!a', 'Reports'), lib('b!b', 'Reports'), lib('b!c', undefined), lib('b!d', '***'), lib('bad id', 'Skip'), { id: 'b!e', name: 'Lists', driveType: 'genericList' }, 'junk'] }),
    delta: { 'first:b!a': () => ({ value: [], ...done() }), 'first:b!b': () => ({ value: [], ...done() }), 'first:b!c': () => ({ value: [], ...done() }), 'first:b!d': () => ({ value: [], ...done() }) },
  });
  const { r } = await go(src);
  assert.deepEqual(r.errors, []);
  const repos = Object.keys(r.watermarks).sort();
  assert.equal(repos.length, 4);
  assert.ok(repos.filter((k) => /reports-[0-9a-f]{6}$/.test(k)).length === 2);
  assert.ok(repos.some((k) => k.endsWith(`${UNIT}/drive`)) || repos.some((k) => /\/drive/.test(k)));
});
test('delta items: junk entries, odd ids, folders, packages, remote items and file-less items are skipped; names, sizes and dates are cleaned', async () => {
  const items = ['junk', null, { name: 'no id' }, { id: 'bad id', name: 'x.md', file: {} }, item('F1', 'folder', { folder: {}, file: undefined }), item('P1', 'pkg', { package: {} }), item('R1', 'rem', { remoteItem: {} }), item('N1', 'nofile', { file: undefined }), { id: 'root1', root: {}, name: 'root' },
    { id: 'W1', file: {}, size: -5, lastModifiedDateTime: 'not a date', name: undefined }, item('C1', 'ctl\u0001name.bin', { size: 1.5, webUrl: undefined })];
  const { r, sink } = await go(make({ delta: one(items) }));
  assert.deepEqual(r.errors, []);
  const rows = sink.rows('doc');
  assert.deepEqual(rows.map((x) => x.src.native_id), ['C1', 'W1']);
  const w = rows.find((x) => x.src.native_id === 'W1');
  assert.equal(w?.size, 0);
  assert.equal(w?.last_modified, undefined);
  assert.equal(w?.title, 'W1');
  const c = rows.find((x) => x.src.native_id === 'C1');
  assert.equal(c?.size, 0);
  assert.equal(c?.src.url, undefined);
  assert.equal(xs(c, 'sharepoint.name'), 'ctl name.bin');
  assert.equal(xs(c, 'sharepoint.path'), 'ctl name.bin');
});
test('paths below the library: an address under the library gives its path; a foreign or undecodable address falls back to the name', async () => {
  const items = [item('A1', 'a.bin', { webUrl: `${LIB_WEB}/Sub%20Folder/a.bin` }), item('A2', 'b.bin', { webUrl: 'https://elsewhere.example/x/b.bin' }), item('A3', 'c.bin', { webUrl: `${LIB_WEB}/%E0%A4%A/c.bin` }), item('A4', 'd.bin', { webUrl: 'not a url' })];
  const { sink } = await go(make({ delta: one(items) }));
  const path = (id: string) => xs(sink.rows('doc').find((x) => x.src.native_id === id), 'sharepoint.path');
  assert.equal(path('A1'), 'Sub Folder/a.bin');
  assert.equal(path('A2'), 'b.bin');
  assert.equal(path('A3'), 'c.bin');
  assert.equal(path('A4'), 'd.bin');
});
test('a deleted item wins over an earlier change and a later change wins over a delete; max_files stops the read with a limit item and no watermark', async () => {
  const { r, sink } = await go(make({ delta: one([item('I1', 'a.bin'), { id: 'I1', deleted: {} }, item('I2', 'b.bin'), { id: 'I2', deleted: {} }, item('I2', 'b.bin'), item('I3', 'c.bin'), item('I4', 'd.bin')]) }, { maxFiles: 2 }));
  assert.deepEqual(sink.rows('doc').map((x) => x.src.native_id), ['I2', 'I3']);
  assert.match(text(r), /more than 2 files/);
  assert.deepEqual(r.watermarks, {});
});
test('an answer that ends without a deltaLink is an error and stores no watermark', async () => {
  const { r } = await go(make({ delta: { first: () => ({ value: [item('I1', 'a.bin')] }) } }));
  assert.match(r.errors.join(), /without a deltaLink/);
  assert.deepEqual(r.watermarks, {});
});
test('a stored link of another library is ignored; a stale token (410) starts a full read; a 410 on a full read is an error; a denied library is an access item; a crash is not swallowed', async () => {
  const got: string[] = [];
  const stale = new AzError('gone', 'stale', 410);
  const base = `${G}/drives/b!d1/`;
  const s: Script = { got, delta: { [`${base}root/delta?token=OLD`]: () => stale, first: () => ({ value: [item('I1', 'a.bin')], ...done('NEW') }) } };
  const a = await go(make(s, { watermark: () => `${base}root/delta?token=OLD` }));
  assert.equal(a.r.mode, 'full');
  assert.equal(a.r.watermarks[`sharepoint:${UNIT}/documents`], `${base}root/delta?token=NEW`);
  const other = await go(make({ got: [], delta: { first: () => ({ value: [], ...done() }) } }, { watermark: () => `${G}/drives/other/root/delta?token=X` }));
  assert.equal(other.r.mode, 'full');
  assert.match((await go(make({ delta: { first: () => stale } }))).r.errors.join(), /SharePoint library Documents/);
  assert.match(text((await go(make({ delta: { first: () => new AzError('forbidden', 'no', 403) } }))).r), /access: .*Documents/);
  assert.match(text((await go(make({ delta: { first: () => new AzError('auth', 'no', 401) } }))).r), /access/);
  await assert.rejects(go(make({ delta: { first: () => new TypeError('crash') } })), /crash/);
});
test('a delta read that starts from a stored link is a delta read and the full flag ignores the link', async () => {
  const base = `${G}/drives/b!d1/`, got: string[] = [];
  const s: Script = { got, delta: { [`${base}root/delta?token=T0`]: () => ({ value: [item('I9', 'z.bin')], ...done('T1') }), first: () => ({ value: [], ...done('F') }) } };
  const d = await go(make(s, { watermark: () => `${base}root/delta?token=T0` }));
  assert.equal(d.r.mode, 'delta');
  assert.equal(d.r.watermarks[`sharepoint:${UNIT}/documents`], `${base}root/delta?token=T1`);
  const f = await go(make(s, { watermark: () => `${base}root/delta?token=T0`, full: true }));
  assert.equal(f.r.mode, 'full');
});
test('a library that no longer exists and a row the full read no longer returns are marked gone', async () => {
  const sink = memorySink();
  await sink.put('doc', [`${UNIT}/old-lib:items/Z1`, `${UNIT}/documents:items/Z2`, `${UNIT}/documents:items/I1`].map((id) => ({ v: 1, kind: 'doc', id, src: { system: 'sharepoint', tenant: TENANT, native_id: id } }) as never), { seen: 'x', source: 'sharepoint', unit: UNIT, complete: false });
  await go(make({ delta: one([item('I1', 'a.bin')]) }), sink);
  assert.deepEqual(sink.gone('doc'), [`${UNIT}/documents:items/Z2`, `${UNIT}/old-lib:items/Z1`]);
});

test('large files are not downloaded: a text file over 8 MiB and a Word file over 10 MiB leave limit items and no text', async () => {
  const { r, sink } = await go(make({ delta: one([item('T1', 'big.txt', { size: 9 * 1024 * 1024 }), item('W1', 'big.docx', { size: 11 * 1024 * 1024 })]) }));
  assert.equal(r.openItems.filter((i) => i.class === 'limit').length, 2);
  assert.deepEqual(sink.rows('doc').map((x) => xs(x, 'sharepoint.no_text')), ['too_large', 'too_large']);
});
test('downloads that fail: too large, denied, another service error and a Word refusal each leave their mark; a crash is not swallowed', async () => {
  const items = ['A', 'B', 'C', 'D'].map((n) => item(n, `${n}.txt`));
  const { r, sink } = await go(make({ delta: one(items), bodies: { A: new AzError('too_large', 'big'), B: new AzError('forbidden', 'no', 403), C: new AzError('http', 'server', 500), D: Buffer.from('fine') } }));
  const nt = Object.fromEntries(sink.rows('doc').map((x) => [x.src.native_id, xs(x, 'sharepoint.no_text')]));
  assert.deepEqual(nt, { A: 'too_large', B: 'denied', C: undefined, D: undefined });
  assert.match(r.errors.join(), /server/);
  assert.deepEqual(r.watermarks, {});
  const w = await go(make({ delta: one([item('W', 'bad.docx')]), bodies: { W: Buffer.from('not a zip at all, just some text bytes') } }));
  assert.equal(xs(w.sink.rows('doc')[0], 'sharepoint.no_text'), 'refused');
  assert.match(text(w.r), /Word document was not read/);
  await assert.rejects(go(make({ delta: one([item('X', 'x.txt')]), bodies: { X: new TypeError('crash') } })), /crash/);
});
test('after a throttled download the remaining text files are not downloaded and say so', async () => {
  const { sink } = await go(make({ delta: one([item('A', 'a.txt'), item('B', 'b.md'), item('C', 'c.docx'), item('D', 'd.png')]), bodies: { A: new AzError('rate_limited', 'slow', 429) } }));
  const nt = Object.fromEntries(sink.rows('doc').map((x) => [x.src.native_id, xs(x, 'sharepoint.no_text')]));
  assert.deepEqual(nt, { A: undefined, B: 'stopped', C: 'stopped', D: undefined });
});
test('text: binary content under a text name has no text; a missing body is empty text; a BOM is dropped; a markdown title wins; a docx without a title keeps its file name', async () => {
  const xml = '<w:document><w:body><w:p><w:r><w:t>Body only</w:t></w:r></w:p></w:body></w:document>';
  const { sink } = await go(make({
    delta: one([item('B', 'bin.txt'), item('E', 'empty.txt'), item('M', 'doc.md'), item('W', 'memo.docx'), item('P', 'plain.md')]),
    bodies: { B: Buffer.from([65, 0, 66]), M: Buffer.from('﻿# Real Title\n\ntext'), W: zip(xml), P: Buffer.from('no heading here') },
  }));
  const row = (id: string) => sink.rows('doc').find((x) => x.src.native_id === id);
  assert.equal(xs(row('B'), 'sharepoint.no_text'), 'not_text');
  assert.equal(row('E')?.text, '');
  assert.equal(row('M')?.title, 'Real Title');
  assert.equal(String(row('M')?.text).startsWith('#'), true);
  assert.equal(row('W')?.title, 'memo');
  assert.deepEqual(row('W')?.headings, []);
  assert.equal(row('P')?.title, 'plain');
});
test('text: a cap cuts and marks it; a row over the row limit is halved; secret-looking text is reported, never copied', async () => {
  const key = ['AK', 'IA', 'ABCDEFGHIJKLMNOP'].join('');
  const cut = await go(make({ delta: one([item('A', 'a.txt')]), bodies: { A: Buffer.from(`${key} ${'word '.repeat(100)}`) } }, { maxTextBytes: 50 }));
  const row = cut.sink.rows('doc')[0];
  assert.equal(xs(row, 'sharepoint.truncated'), true);
  assert.deepEqual(xs(row, 'sharepoint.secret_hints'), ['cloud access key id']);
  assert.doesNotMatch(text(cut.r), new RegExp(key));
  const huge = await go(make({ delta: one([item('H', 'h.txt', { size: 5 })]), bodies: { H: Buffer.from('word '.repeat(1_500_000)) } }, { maxTextBytes: 7_000_000 }));
  assert.ok(Buffer.byteLength(JSON.stringify(huge.sink.rows('doc')[0])) <= 4 * 1024 * 1024);
});
