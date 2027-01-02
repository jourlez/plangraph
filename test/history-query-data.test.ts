// `impact` on a database object: writers, readers and repositories with exact totals (more than 100 users), the repositories that reach it through procedures, names that stand for one or several
// objects, through main() and the MCP argv.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.ts';
import { buildIndex } from '../src/db.ts';
import { toolArgv, TOOLS } from '../src/mcp.ts';
import { FORMAT_VERSION, writeFormat } from '../lib/store.ts';
import { writeHistoryRows } from '../lib/history/shards.ts';
import { SAMPLES, SEEN } from './helpers/history-gen.ts';

type R = Record<string, unknown>;
const draft = (kind: string, over: R): R => { const { seen: _s, first_seen: _f, h: _h, ...rest } = SAMPLES[kind] as R; return { ...rest, ...over }; };
const DB = 'local/shop-db:db/Shop.sqlproj';
const id = (name: string, schema = 'dbo'): string => `${DB}#${schema}.${name}`.toLowerCase().replace(DB.toLowerCase(), DB);
const obj = (name: string, object_kind: string, schema = 'dbo'): R => draft('data_object', { id: id(name, schema), database: DB, schema, name, full_name: `${schema}.${name}`, object_kind, repo: 'local/shop-db', file: `db/${name}.sql` });
const uses = (from: string, to: string, ...kinds: string[]): R => draft('edge', { id: `uses|${from}|${to}`, type: 'uses', from, to, confidence: 'deterministic', evidence: kinds.map((kind) => ({ kind, ref: `src/${from.split('#').at(-1)}.x`, weight: 1 })), confidence_history: [] });

let dir = '';
const readers = Array.from({ length: 130 }, (_, i) => `vw_Read${String(i).padStart(3, '0')}`);
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-data-'));
  writeFormat(dir, { format_version: FORMAT_VERSION, min_reader: FORMAT_VERSION, storage: 'entity' });
  const put = (kind: string, rows: R[]): void => { writeHistoryRows(dir, kind, rows as never, { seen: SEEN }); };
  put('data_object', [obj('Orders', 'table'), obj('Lines', 'table'), obj('Orders', 'table', 'audit'), obj('usp_Place', 'procedure'), obj('usp_Outer', 'procedure'), obj('Lonely', 'table'), obj('Busy', 'table'), ...readers.map((n) => obj(n, 'view'))]);
  put('edge', [...readers.map((n) => uses(id(n), id('Orders'), 'sql_read')), uses(id('usp_Place'), id('Orders'), 'sql_read', 'sql_write'), uses(id('usp_Outer'), id('usp_Place'), 'sql_exec'), uses(id('Lines'), id('Orders'), 'sql_foreign_key'),
    uses('local/web', id('Orders'), 'ef_mapping'), uses('local/api', id('usp_Outer'), 'name_literal'), uses('local/lines-only', id('Lines'), 'sql_read'), ...Array.from({ length: 13 }, (_, i) => uses(`local/busy${String(i).padStart(2, '0')}`, id('Busy'), 'sql_read'))]);
  buildIndex({ dir });
});
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

async function run(...argv: string[]): Promise<{ code: number; text: string; lines: string[]; data: Record<string, any> }> {
  const out: string[] = [];
  const io = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), raw: (s: string) => out.push(s) };
  const code = await main([...argv, '--dir', dir], { io, env: { ...process.env }, cwd: dir } as never);
  const text = out.join('\n');
  return { code, text, lines: text.split('\n'), data: argv.includes('--json') ? JSON.parse(text).data : {} };
}

test('impact of a table: exact totals, writers before readers, repositories direct and through procedures; a foreign key does not carry repositories over', async () => {
  const r = await run('impact', 'audit.Orders');
  assert.equal(r.code, 0);
  assert.match(r.text, /audit\.Orders \(table\)[^\n]*used directly by 0 database objects and 0 repositories/);
  const t = await run('impact', id('Orders'), '--json');
  assert.deepEqual(t.data.counts, { sql_write: 1, sql_read: 131, sql_exec: 0, sql_trigger: 0, sql_foreign_key: 1, ef_mapping: 1, name_literal: 0 });
  assert.equal(t.data.objects.length, 132);
  assert.deepEqual(t.data.repositories.map((x: R) => x.id), ['local/web']);
  assert.deepEqual(t.data.through.map((x: R) => [x.id, x.objects]), [['local/api', ['dbo.usp_Outer']]]);
});

test('impact prints within the 40 line bound with totals, and -v lists every user', async () => {
  const short = await run('impact', '[dbo].[Lines]');
  assert.match(short.text, /used directly by 0 database objects and 1 repository$/m);
  const r = await run('impact', 'dbo.Orders');
  assert.ok(r.lines.length <= 42, `${r.lines.length} lines`);
  assert.match(r.lines[0] as string, /used directly by 132 database objects and 1 repository; 1 more repository reaches it through those objects$/);
  assert.match(r.text, /writes \(1\): dbo\.usp_Place/);
  assert.match(r.text, /reads \(130\):/);
  assert.match(r.text, /repository web: ef_mapping/);
  assert.match(r.text, /through objects: api \(dbo\.usp_Outer\)/);
  assert.match(r.text, /refreshed: sql never refreshed/);
  const all = await run('impact', 'dbo.Orders', '-v');
  for (const n of readers) assert.ok(all.text.includes(`dbo.${n}`), n);
  assert.ok(r.text.indexOf('writes (') < r.text.indexOf('reads ('));
});

test('impact counts of one are singular', async () => {
  assert.match((await run('impact', 'dbo.usp_Place')).lines[0] as string, /used directly by 1 database object and 0 repositories; 1 more repository reaches it through those objects$/);
  assert.match((await run('impact', 'dbo.Busy')).text, /^\.\.\. 1 more repository \(use -v\)$/m);
});

test('a bare name: one object answers; several are listed; --side keeps the plain walk', async () => {
  const one = await run('impact', 'lonely');
  assert.equal(one.code, 0);
  assert.match(one.text, /dbo\.Lonely \(table\)/);
  const two = await run('impact', 'Orders');
  assert.equal(two.code, 1);
  assert.match(two.text, /2 database objects are named Orders[^\n]*audit\.orders[^\n]*dbo\.orders|2 database objects are named Orders[\s\S]*#audit\.orders[\s\S]*#dbo\.orders/);
  const walk = await run('impact', 'dbo.Orders', '--side', 'down', '--depth', '1');
  assert.match(walk.text, /^resolved |nodes/);
  assert.ok(walk.text.includes('down 1 data_object'));
  assert.equal((await run('impact', 'dbo.Nothing')).code, 1);
});

test('find and trace know a database object', async () => {
  assert.match((await run('find', 'Lonely')).text, /data_object [^\n]*dbo\.lonely dbo\.Lonely \(table\)/);
  assert.match((await run('trace', id('Lines'), '--depth', '1')).text, /-> uses [^\n]*dbo\.orders/);
});

test('the impact tool: one id or name, passed after --; nothing else', () => {
  assert.ok(TOOLS.some((t) => t.name === 'impact'));
  assert.deepEqual(toolArgv('impact', { id: '-x' }), ['impact', '--', '-x']);
  assert.deepEqual(toolArgv('impact', { id: 'dbo.Orders', verbose: true }), ['impact', '-v', '--', 'dbo.Orders']);
  for (const bad of [{}, { id: '' }, { id: 'a\nb' }, { id: 'x', side: 'up' }]) assert.throws(() => toolArgv('impact', bad));
});
