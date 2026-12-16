// The strict YAML subset reader (lib/sources/catalog/yaml.ts): what it reads, what it refuses with a line number, and hostile input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml, YAML_LIMITS } from '../lib/sources/catalog/yaml.ts';
import type { Yaml } from '../lib/sources/catalog/yaml.ts';

const one = (t: string): Yaml => { const d = parseYaml(t); assert.equal(d.length, 1, JSON.stringify(d)); const x = d[0]; assert.ok(x?.ok, JSON.stringify(x)); return (x as { value: Yaml }).value; };
const err = (t: string): string => { const d = parseYaml(t); const x = d.find((e) => !e.ok); assert.ok(x && !x.ok, `expected an error for ${JSON.stringify(t.slice(0, 60))}`); return (x as { error: string }).error; };

test('a Backstage descriptor: nested mappings, lists, comments, quotes, plain URLs, booleans, null', () => {
  const v = one(`# top comment
apiVersion: backstage.io/v1alpha1
kind: Component
metadata:
  name: orders-api   # trailing comment
  description: "Orders: the \\"core\\" service # not a comment"
  annotations:
    github.com/project-slug: acme/orders-api
    backstage.io/source-location: url:https://github.com/acme/orders-api/tree/main/
  tags: [java, 'rest api', "x"]
  links:
    - url: https://acme.example/docs
      title: Docs
    - url: https://acme.example/b
spec:
  type: service
  owner: group:default/team-a
  providesApis:
  - orders-api
  consumesApis:
    - payments-api
    - api:default/other
  active: true
  gone: ~
  empty:
  none: []
  map: {}
`);
  assert.deepEqual(v, {
    apiVersion: 'backstage.io/v1alpha1', kind: 'Component',
    metadata: { name: 'orders-api', description: 'Orders: the "core" service # not a comment', annotations: { 'github.com/project-slug': 'acme/orders-api', 'backstage.io/source-location': 'url:https://github.com/acme/orders-api/tree/main/' }, tags: ['java', 'rest api', 'x'], links: [{ url: 'https://acme.example/docs', title: 'Docs' }, { url: 'https://acme.example/b' }] },
    spec: { type: 'service', owner: 'group:default/team-a', providesApis: ['orders-api'], consumesApis: ['payments-api', 'api:default/other'], active: true, gone: null, empty: null, none: [], map: {} },
  });
});

test('multi-document files, markers, empty documents and one bad document among good ones', () => {
  const d = parseYaml('---\na: 1\n---\n# only a comment\n---\nb: [\n---\nc: 3\n...\n');
  assert.deepEqual(d.map((x) => (x.ok ? JSON.stringify(x.value) : 'ERR')), ['{"a":"1"}', 'ERR', '{"c":"3"}']);
  assert.deepEqual(parseYaml('').length, 0);
  assert.deepEqual(parseYaml('# nothing\n\n').length, 0);
});

test('block scalars: literal, folded, chomping', () => {
  const v = one('a: |\n  one\n  two\n\nb: >\n  fold\n  me\n\n  para\nc: |-\n  strip\nd: |+\n  keep\n\ne: end\n') as Record<string, string>;
  assert.equal(v.a, 'one\ntwo\n');
  assert.equal(v.b, 'fold me\npara\n');
  assert.equal(v.c, 'strip');
  assert.equal(v.d, 'keep\n\n');
  assert.equal(v.e, 'end');
  assert.deepEqual(one('- |\n  x\n  y\n- z'), ['x\ny\n', 'z']);
});

test('sequences of mappings and nested lists under keys', () => {
  assert.deepEqual(one('a:\n  - b: 1\n    c: 2\n  -\n    d: 3\n  - e\n'), { a: [{ b: '1', c: '2' }, { d: '3' }, 'e'] });
  assert.deepEqual(one('- a\n- - b'.replace('- - b', '- b')), ['a', 'b']);
});

test('quoted keys and escapes', () => {
  assert.deepEqual(one('"a b": 1\n\'c: d\': 2\n"u": "\\u0041\\x42\\t"\ns: \'it\'\'s\''), { 'a b': '1', 'c: d': '2', u: 'AB\t', s: "it's" });
  assert.deepEqual(one("it's: fine # c"), { "it's": 'fine' });
});

test('refused with a line number: anchors, aliases, tags, merge, directives, complex keys, flow maps', () => {
  assert.match(err('a: &x 1\n'), /line 1.*anchors/);
  assert.match(err('a: *x\n'), /line 1.*alias/);
  assert.match(err('a: !!str 1\n'), /line 1.*tags/);
  assert.match(err('a: 1\n<<: b\n'), /line 2.*merge/);
  assert.match(err('? a\n: b\n'), /./);
  assert.match(err('%YAML 1.2\n---\na: 1\n'), /directive/);
  assert.match(err('a: {b: c}\n'), /flow mapping/);
  assert.match(err('a: [b, [c]]\n'), /nested flow/);
  assert.match(err('a: [b,\n  c]\n'), /same line/);
  assert.match(err('a: [b, {c: d}]\n'), /nested flow/);
  assert.match(err('a: [b: c]\n'), /mapping inside/);
  assert.match(err('a: [&x b]\n'), /anchors/);
  assert.match(err('&x a: 1\n'), /anchors/);
});

test('refused: tabs, duplicate keys, odd indentation, multi-line scalars, __proto__, bad escapes, content after ---', () => {
  assert.match(err('a:\n\tb: 1\n'), /line 2.*tab/);
  assert.match(err('a: 1\na: 2\n'), /line 2.*twice/);
  assert.match(err('a:\n    b: 1\n  c: 2\n'), /indentation/);
  assert.match(err('a:\n  b: 1\n   c: 2\n'), /indentation|next line/);
  assert.match(err('a: long text\n  continued\n'), /next line/);
  assert.match(err('a: "open\n'), /same line/);
  assert.match(err('a: b: c\n'), /": "/);
  assert.match(err('__proto__: 1\n'), /__proto__/);
  assert.match(err('a: "\\q"\n'), /escape/);
  assert.match(err('--- text\na: 1\n'), /after "---"/);
  assert.match(err('a: |2\n  x\n'), /indentation indicator/);
  assert.match(err('a: 1\n  - b\n'), /indentation|unexpected/);
  assert.match(err('- - a\n'), /list inside a list/);
  assert.match(err('just text\nmore text\n'), /./);
  assert.match(err('a: @x\n'), /quote it/);
  assert.match(err('a: "x" y\n'), /after a quoted/);
});

test('prototype pollution: __proto__ and constructor keys never touch Object.prototype', () => {
  parseYaml('__proto__:\n  polluted: yes\n');
  parseYaml('constructor:\n  prototype:\n    polluted: yes\n');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  const v = one('constructor:\n  prototype: x\n') as Record<string, unknown>;
  assert.deepEqual(Object.keys(v), ['constructor']);
});

test('hostile: deep nesting is refused, not a stack overflow', () => {
  const deep = Array.from({ length: 300 }, (_, i) => `${' '.repeat(i)}k${i}:`).join('\n');
  assert.match(err(deep), /deeper than/);
  assert.match(err('a:\n'.repeat(1) + '  '.repeat(1) + '- '.repeat(1) + '- x'), /./);
  const lists = Array.from({ length: 200 }, (_, i) => `${'  '.repeat(i)}-\n`).join('') + `${'  '.repeat(200)}- x`;
  assert.match(err(lists), /deeper than|indentation/);
});

test('hostile: huge scalars, huge files, many keys, many items, many documents are capped', () => {
  assert.match(err(`a: ${'x'.repeat(YAML_LIMITS.scalar + 1)}\n`), /longer than/);
  assert.match(err(`a: "${'x'.repeat(YAML_LIMITS.scalar + 1)}"\n`), /longer than|too long/);
  assert.match(err(`a: |\n${'  xxxxxxxx\n'.repeat(3000)}`), /longer than/);
  assert.match(err('a: 1\n'.padEnd(YAML_LIMITS.bytes + 10, '#')), /MiB/);
  assert.match(err(Array.from({ length: YAML_LIMITS.keys + 1 }, (_, i) => `k${i}: v`).join('\n')), /keys in one mapping/);
  assert.match(err(Array.from({ length: YAML_LIMITS.items + 1 }, () => '- x').join('\n')), /items in one list/);
  assert.match(err(Array.from({ length: YAML_LIMITS.documents + 2 }, () => '---\na: 1').join('\n')), /documents/);
  assert.match(err(`a: [${Array.from({ length: YAML_LIMITS.items + 1 }, () => 'x').join(',')}]`), /items in one list/);
});

test('hostile: a long line of repeated quote and comment characters is linear', () => {
  const t0 = Date.now();
  parseYaml(`a: ${"'' ".repeat(20000)}\nb: ${'#'.repeat(100000)}\nc: ${'"\\'.repeat(5000)}\n`);
  parseYaml(`a: [${"'a', ".repeat(20000)}]\n`);
  assert.ok(Date.now() - t0 < 3000);
});

test('control characters in a value and binary-looking text are refused; CRLF and BOM are read', () => {
  assert.match(err('a: x\u0001y\n'), /control/);
  assert.deepEqual(one('\ufeffa: 1\r\nb: 2\r\n'), { a: '1', b: '2' });
});
