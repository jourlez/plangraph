// What the code has, the documents describe: every source and its setting keys, every top-level config key, every secret rule, every check code, every
// command and option, the docs index and every relative link. The lists are read from the code (the settings parser is asked for its known keys, the
// code unions are read from the source files), so a new one without a document fails here.
// NOT covered: that the description is right.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { registry } from '../src/registry.ts';
import { RULES } from '../lib/secrets/rules.ts';
import { SOURCE_IDS, parseSourcesConfig } from '../lib/sources/config.ts';

/** GitHub's heading anchor (as test/readme.test.ts computes it). */
const slug = (h: string): string => h.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const ROOT = path.join(import.meta.dirname, '..');
const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const list = (dir: string, ext: string): string[] => fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith(ext)).map((f) => `${dir}/${f.replaceAll('\\', '/')}`);
const pages = [...list('docs', '.md').filter((f) => !/^docs\/(superpowers|research)\//.test(f)), 'README.md', 'UPGRADING.md', 'CONTRIBUTING.md'];
const all = pages.map(read).join('\n');

const PAGE: Record<string, string> = { jira: 'JIRA', git: 'GIT', docs: 'GIT', settings: 'SETTINGS', openapi: 'OPENAPI', sql: 'SQL', catalog: 'CATALOG', symbols: 'SYMBOLS', confluence: 'CONFLUENCE', sharepoint: 'SHAREPOINT', ado: 'ADO', github: 'GITHUB', azure: 'AZURE-SOURCE', entra: 'ENTRA' };
/** The `## ...` sections of CONFIG.md whose heading names `name`, without the code fences. */
const sections = (name: string): string => read('docs/sources/CONFIG.md').split(/^## /m).slice(1).filter((s) => (s.split('\n')[0] as string).includes(`\`${name}\``)).join('\n');
/** The keys the parser knows at a place, from its own message about a key it does not know. */
function known(config: unknown, at: string): string[] {
  const m = parseSourcesConfig(config).problems.map((p) => p.match(/^(.*?): is not a known key \((.*)\)$/)).find((x) => x?.[1] === `${at}.zz_probe`);
  assert.ok(m, `the parser did not name the keys of ${at}`);
  return (m[2] as string).split(', ');
}
const probe = { zz_probe: 1 };
/** A key is documented when it stands in code marks, alone or as the end of a dotted name, or is a key of a JSON example. */
const names = (text: string, key: string): boolean => new RegExp(`\`(?:[\\w.]+\\.)?${key}(?:\\.\\w+)?\`|"${key}"\\s*:`).test(text);

test('every source has a section in CONFIG.md, a page, and a place in INGEST.md', () => {
  const ingest = read('docs/sources/INGEST.md');
  assert.deepEqual(Object.keys(PAGE).sort(), [...SOURCE_IDS].sort(), 'a new source needs a page here');
  for (const id of SOURCE_IDS) {
    assert.ok(fs.existsSync(path.join(ROOT, `docs/sources/${PAGE[id]}.md`)), `${id}: no page`);
    assert.ok(read('docs/sources/CONFIG.md').includes(`\`${id}\``), `${id} is not in docs/sources/CONFIG.md`);
    assert.ok(new RegExp(`SRC:[^\\n]*\\b${id}\\b`).test(ingest), `${id} is not in the synopsis of docs/sources/INGEST.md`);
  }
});

test('every setting key the parser knows is documented on the source page or in its CONFIG.md section', () => {
  const missing: string[] = [];
  const check = (id: string, keys: readonly string[], text: string): void => { for (const k of keys) if (!names(text, k)) missing.push(`${id}.${k}`); };
  for (const id of SOURCE_IDS) check(`sources.${id}`, known({ sources: { [id]: probe } }, `sources.${id}`), `${read(`docs/sources/${PAGE[id]}.md`)}\n${sections(`sources.${id}`)}`);
  check('identity', known({ identity: probe }, 'identity'), sections('identity') || read('docs/sources/CONFIG.md'));
  assert.deepEqual(missing, []);
});

test('every snake_case config.json key the code reads is documented', () => {
  const keys = new Set<string>();
  for (const f of [...list('lib', '.ts'), ...list('src', '.ts')]) for (const m of read(f).matchAll(/\b(?:cfg|config)\??\.([a-z]+(?:_[a-z]+)+)\b/g)) keys.add(m[1] as string);
  assert.ok(keys.size > 10, 'the scan is broken');
  const doc = `${read('docs/CONFIGURATION.md')}\n${read('README.md')}`;
  assert.deepEqual([...keys].filter((k) => !names(doc, k)).sort(), []);
});

test('every secret rule is named in HISTORY.md', () => {
  const hist = read('docs/HISTORY.md');
  assert.deepEqual(RULES.map((r) => r.name).filter((n) => !hist.includes(`\`${n}\``)), []);
});

test('every check code of the source is in CHECK-CODES.md', () => {
  const codes = new Set<string>(), quoted = (s: string): string[] => [...s.matchAll(/'([A-Z]+(?:_[A-Z]+)*)'/g)].map((m) => m[1] as string);
  const unions: Record<string, string[]> = { 'lib/history/check.ts': ['HistoryCode'], 'lib/store2/check.ts': ['ViolationCode'], 'lib/graph/integrity.ts': ['IntegrityCode'], 'lib/graph/files.ts': ['GraphDataErrorCode'], 'lib/verify.ts': ['ViolationCode'], 'lib/code-drift.ts': ['CodeDriftCode'] };
  for (const [f, types] of Object.entries(unions)) for (const t of types) {
    const m = read(f).match(new RegExp(`type ${t} = ([^;]+);`));
    assert.ok(m, `${f}: ${t} not found`);
    for (const c of quoted(m[1] as string)) codes.add(c);
  }
  for (const c of quoted(read('lib/graph/drift.ts').match(/DRIFT_CODES = Object\.freeze\(\[([^\]]+)\]/)?.[1] ?? '')) codes.add(c);
  for (const f of ['src/commands/queries.ts', 'src/commands/spec-io.ts', 'lib/insight/share.ts']) for (const m of read(f).matchAll(/(?:[`']|code: ')(?:(?:error|warning): )?([A-Z]+_[A-Z_]*[A-Z])(?=[ '])/g)) codes.add(m[1] as string);
  assert.ok(codes.size > 60, `only ${codes.size} codes found: the scan is broken`);
  const doc = read('docs/CHECK-CODES.md');
  assert.deepEqual([...codes].filter((c) => !doc.includes(`\`${c}\``)).sort(), []);
});

test('every command and option of the registry appears in the documents', () => {
  const missing: string[] = [];
  for (const [name, c] of registry) {
    if (!all.includes(`plangraph ${name}`) && !all.includes(`\`${name}`)) missing.push(name);
    for (const o of Object.keys(c.options ?? {})) if (!all.includes(`--${o}`)) missing.push(`${name} --${o}`);
  }
  assert.deepEqual(missing, []);
});

test('the docs index links every page', () => {
  const index = read('docs/README.md');
  const absent = [...list('docs', '.md')].filter((f) => !/^docs\/(superpowers|research)\//.test(f) && f !== 'docs/README.md').map((f) => f.slice('docs/'.length)).filter((f) => !index.includes(`](${f})`));
  assert.deepEqual(absent, []);
});

test('every relative link and anchor of the documents resolves', () => {
  const broken: string[] = [];
  const anchors = (f: string): Set<string> => new Set([...read(f).replace(/^```[\s\S]*?^```/gm, '').matchAll(/^#{1,6} (.+)$/gm)].map((m) => slug(m[1] as string)));
  for (const f of pages) {
    const text = read(f).replace(/^```[\s\S]*?^```/gm, '').replace(/`[^`\n]*`/g, '');
    for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const url = m[1] as string;
      if (/^(https?:|mailto:)/.test(url)) continue;
      const [file, anchor] = url.split('#') as [string, string | undefined];
      const target = file === '' ? f : path.posix.join(path.posix.dirname(f), file);
      if (!fs.existsSync(path.join(ROOT, target))) broken.push(`${f}: ${url}`);
      else if (anchor !== undefined && target.endsWith('.md') && !anchors(target).has(anchor)) broken.push(`${f}: ${url} (no heading)`);
    }
  }
  assert.deepEqual(broken, []);
});
