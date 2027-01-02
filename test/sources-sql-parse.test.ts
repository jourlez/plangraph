// The pure parts of the sql source: the T-SQL tokenizer, what a .sql file defines and uses, the .sqlproj file list, the model of one project, and what application code uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../lib/sources/sql/tokenize.ts';
import { parseSql } from '../lib/sources/sql/refs.ts';
import { buildModel, projectFiles } from '../lib/sources/sql/project.ts';
import { codeUses } from '../lib/sources/sql/code.ts';

const uses = (sql: string): string[] => parseSql(sql, 'dbo').refs.map((r) => `${r.access} ${r.schema ? `${r.schema}.` : ''}${r.name}`).sort();

test('tokenize: comments (nested), strings, quoted names, variables and temporary tables', () => {
  assert.deepEqual(tokenize("-- FROM a\n/* x /* FROM b */ FROM c */ SELECT [a]]b], \"q\", N'it''s', @v, #t FROM x;").map((t) => `${t.k}:${t.v}`),
    ['w:SELECT', 'id:a]b', 'p:,', 'id:q', 'p:,', "str:it''s", 'p:,', 'var:@v', 'p:,', 'tmp:#t', 'w:FROM', 'w:x', 'p:;']);
});
test('tokenize: an unterminated comment, string or name ends the text, in linear time', () => {
  for (const open of ['/*', "'", '[', '"']) assert.ok(tokenize(`SELECT ${open}${"a'".repeat(200000)}`).length >= 1, open);
});

test('refs: reads, writes, calls and what is not a database object', () => {
  assert.deepEqual(uses(`CREATE PROCEDURE shop.usp_Place @p shop.LineList READONLY AS BEGIN
    DECLARE @t TABLE (a int); CREATE TABLE #tmp (a int);
    WITH recent AS (SELECT * FROM shop.Orders o JOIN [Customers] c ON c.id = o.cid), more (a) AS (SELECT 1 FROM recent)
    INSERT INTO shop.Audit (a) SELECT a FROM recent, shop.Rates r;
    UPDATE o SET o.x = shop.fn_Total(o.id) FROM shop.Orders AS o;
    DELETE TOP (1) FROM shop.Queue WHERE 1=0;
    MERGE shop.Stock AS s USING shop.Feed f ON f.id = s.id WHEN MATCHED THEN UPDATE SET s.q = f.q WHEN NOT MATCHED THEN INSERT (q) VALUES (f.q);
    TRUNCATE TABLE shop.Scratch;
    SELECT * INTO #copy FROM @t; SELECT * FROM OPENJSON(@p) j; SELECT NEXT VALUE FOR shop.OrderNo;
    EXEC @rc = shop.usp_Notify @p; EXEC sys.sp_help; FETCH NEXT FROM cur INTO @t;
  END`), [
    'call shop.fn_Total', 'call shop.LineList', 'sql_exec shop.usp_Notify', 'sql_exec sys.sp_help',
    'sql_read Customers', 'sql_read shop.Feed', 'sql_read shop.OrderNo', 'sql_read shop.Orders', 'sql_read shop.Orders', 'sql_read shop.Rates',
    'sql_write shop.Audit', 'sql_write shop.Orders', 'sql_write shop.Queue', 'sql_write shop.Scratch', 'sql_write shop.Stock',
  ].sort());
});
test('refs: foreign keys, triggers, views, altered tables and synonyms name their owner', () => {
  const p = parseSql(`CREATE TABLE dbo.Line (id int, oid int REFERENCES dbo.Orders (id) ON DELETE CASCADE ON UPDATE NO ACTION);
GO
ALTER TABLE dbo.Line ADD CONSTRAINT FK_x FOREIGN KEY (id) REFERENCES Items(id);
GO
CREATE TRIGGER dbo.tr_Line ON dbo.Line AFTER INSERT, UPDATE AS BEGIN IF UPDATE(id) INSERT dbo.LineLog SELECT * FROM inserted; END
GO
CREATE OR ALTER VIEW [rpt].[OpenLines] AS SELECT * FROM Line WHERE x IS DISTINCT FROM y
GO
CREATE SYNONYM dbo.Legacy FOR dbo.Items;`, 'dbo');
  assert.deepEqual(p.defs.map((d) => `${d.kind} ${d.schema}.${d.name}`), ['table dbo.Line', 'trigger dbo.tr_Line', 'view rpt.OpenLines', 'synonym dbo.Legacy']);
  assert.deepEqual(p.refs.map((r) => `${r.owner?.name ?? '-'} ${r.access} ${r.name}`), [
    'Line sql_foreign_key Orders', 'Line sql_foreign_key Items', 'tr_Line sql_trigger Line', 'tr_Line sql_write LineLog', 'OpenLines sql_read Line', 'Legacy sql_read Items',
  ]);
});
test('refs: dynamic SQL is flagged with its owner, not followed', () => {
  const p = parseSql(`CREATE PROC dbo.usp_a AS EXEC (@s)
GO
CREATE PROC dbo.usp_b AS EXEC sp_executesql @s
GO
CREATE PROC dbo.usp_c AS BEGIN EXEC @name; EXECUTE AS OWNER; END`, 'dbo');
  assert.deepEqual(p.dynamic.map((d) => d.name), ['usp_a', 'usp_b', 'usp_c']);
  assert.deepEqual(p.refs, []);
});

test('sqlproj: a classic project builds what it lists; an SDK project globs unless it says not to', () => {
  const files = ['db/Tables/A.sql', 'db/Tables/B.sql', 'db/Old/C.sql', 'db/bin/D.sql', 'db/post.sql', 'other/E.sql'];
  const classic = '<Project><ItemGroup><!-- <Build Include="Old\\C.sql" /> --><Build Include="tables\\a.sql" /><Build Include="Tables\\Gone.sql"/><None Include="Tables\\B.sql"/><PostDeploy Include="post.sql"/></ItemGroup></Project>';
  assert.deepEqual(projectFiles(classic, 'db', files), { files: ['db/Tables/A.sql'], missing: ['Tables/Gone.sql'] });
  const sdk = '<Project><Sdk Name="Microsoft.Build.Sql" Version="2.3.0" /><ItemGroup><Build Remove="Old\\**\\*.sql" /><PostDeploy Include="post.sql" /></ItemGroup></Project>';
  assert.deepEqual(projectFiles(sdk, 'db', files).files, ['db/Tables/A.sql', 'db/Tables/B.sql']);
  const off = '<Project Sdk="Microsoft.Build.Sql/2.0.0"><PropertyGroup><EnableDefaultSqlItems>false</EnableDefaultSqlItems></PropertyGroup><ItemGroup><Build Include="**\\*.sql" Exclude="bin\\**;Old\\**;post.sql" /></ItemGroup></Project>';
  assert.deepEqual(projectFiles(off, 'db', files).files, ['db/Tables/A.sql', 'db/Tables/B.sql']);
});

const MODEL = () => buildModel([
  { path: 'Tables/Orders.sql', text: 'CREATE TABLE dbo.Shop_Orders (id int)' },
  { path: 'Tables/Application.sql', text: 'CREATE TABLE dbo.Application (id int)' },
  { path: 'Tables/Application2.sql', text: 'CREATE TABLE audit.Shop_Orders (id int)' },
  { path: 'Procs/place.sql', text: 'CREATE PROCEDURE dbo.usp_Place AS INSERT shop_orders DEFAULT VALUES; SELECT * FROM dbo.Nowhere; SELECT * FROM other.dbo.X; SELECT * FROM sys.objects; EXEC(@q)' },
  { path: 'Views/v.sql', text: 'CREATE VIEW audit.vw_All AS SELECT * FROM Shop_Orders' },
], 'dbo');

test('model: names resolve case-insensitively, the schema of the module first; what does not resolve is counted', () => {
  const m = MODEL();
  assert.equal(m.objects.size, 5);
  assert.deepEqual(m.links.map((l) => `${l.from} ${l.to} ${l.accesses.join('+')}`).sort(), ['audit.vw_all audit.shop_orders sql_read', 'dbo.usp_place dbo.shop_orders sql_write']);
  assert.deepEqual([...m.unresolved], [['dbo.Nowhere', 1]]);
  assert.deepEqual(m.dynamic, ['dbo.usp_Place']);
  assert.equal(m.crossDatabase, 1);
});

const codeOf = (ext: string, text: string): string[] => codeUses(text, ext, MODEL().names).uses.map((u) => `${u.access} ${u.key}`).sort();
test('code: SQL in a literal, a bare or qualified name, and EF mappings; comments count for nothing', () => {
  assert.deepEqual(codeOf('cs', `
    // db.Execute("DELETE FROM dbo.Application");
    /* "usp_Place" */
    var a = "usp_Place";
    var b = @"SELECT *
      FROM [dbo].[Shop_Orders] WHERE x = ''";
    var c = $"UPDATE Application SET x = {x}";
    var d = """
      INSERT INTO audit.Shop_Orders (id) VALUES (1)
      """;
    entity.ToTable("Application", tb => tb.HasTrigger("t"));
    modelBuilder.Entity<V>().ToView("vw_All", "audit");
    [Table("Shop_Orders", Schema = "audit")]
  `), ['ef_mapping audit.shop_orders', 'ef_mapping audit.vw_all', 'ef_mapping dbo.application', 'name_literal dbo.usp_place', 'sql_read dbo.shop_orders', 'sql_write audit.shop_orders', 'sql_write dbo.application']);
});
test('code: a generic name alone is not linked and is counted; a qualified one is', () => {
  const r = codeUses('const a = "Application"; const b = "dbo.Application"; log(`Application ${x} failed`); const c = "usp_Missing";', 'ts', MODEL().names);
  assert.deepEqual(r.uses.map((u) => `${u.access} ${u.key}`), ['name_literal dbo.application']);
  assert.deepEqual([...r.generic], [['Application', 1]]);
  assert.deepEqual([...r.unresolved], [['usp_Missing', 1]]);
});
test('code: a bare name held by two schemas means dbo; other languages keep their quoting', () => {
  assert.deepEqual(codeOf('py', "# 'usp_Place'\nq = '''select id from shop_orders'''"), ['sql_read dbo.shop_orders']);
  assert.deepEqual(codeOf('js', "const re = /\"/g; run('Shop_Orders') // \"usp_Place\""), ['name_literal dbo.shop_orders']);
});

test('refs: a column named apply, an OUTPUT INTO before the alias is declared, and a function called by one name', () => {
  assert.deepEqual(uses('CREATE TABLE dbo.t (Apply DECIMAL (18, 5) NOT NULL)'), []);
  assert.deepEqual(uses('UPDATE c SET c.a = 1 OUTPUT inserted.a INTO @done FROM dbo.Claims AS c'), ['sql_read dbo.Claims', 'sql_write dbo.Claims']);
  assert.deepEqual(uses('SELECT TRIM(@c FROM replace(@x, 1, 2))'), ['call replace']);
});
test('code: a hole, a schema no project has and an ordinary word are not unresolved names', () => {
  const r = codeUses([
    'var a = $"SELECT * FROM dbo.{table} WHERE 1 = 1";', 'var b = $"SELECT * FROM {schema}.Shop_Orders_Old";', 'var c = $"SELECT * FROM dbo.{x}_Custom";',
    'var d = "SELECT x FROM needed.Check";', 'var g = $"SELECT * FROM [dbo].[{x}_Custom]";', 'var h = "SELECT * FROM dbo.[{}]";', 'var e = "SELECT x FROM parentFolderId";', 'var f = "SELECT x FROM dbo.Shop_Gone";',
  ].join('\n'), 'cs', MODEL().names);
  assert.deepEqual([...r.unresolved.keys()], ['dbo.Shop_Gone']);
});
