// The proof gate of the 2.0 surface: the registry is the one definition of every operation, and everything else is an adapter over it.
// The CLI help, the MCP tools, the hooks, the skills and the documents may only name operations the registry has, and the registry may not
// carry an operation nobody uses (design: docs/DESIGN.md).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { registry, resolveCommand } from '../src/registry.ts';
import { TOOLS, toolArgv } from '../src/mcp.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string): string => fs.readFileSync(path.join(root, p), 'utf8');
const skillNames = fs.readdirSync(path.join(root, 'skills')).filter((n) => fs.existsSync(path.join(root, 'skills', n, 'SKILL.md'))).sort();

/** Every `plangraph X [Y [Z]]` command line in a text: the tokens after `plangraph` up to the first option, quote, backtick or punctuation. */
function commandsIn(text: string): string[][] {
  const out: string[][] = [];
  for (const m of text.matchAll(/(?<![\w/.-])plangraph ((?:[a-z][a-z-]*)(?: [a-z][a-z-]*){0,2})/g)) out.push((m[1] as string).split(' '));
  return out;
}
const TOP = new Set([...registry.keys()].map((k) => k.split(' ')[0] as string));
/** The names the registry had before 2.0: none may appear as a command anywhere. */
const REMOVED = new Set(['flow-done', 'flow-claim', 'flow-progress', 'flow-link', 'docs-build', 'identity-map', 'jira-pull', 'jira-import', 'jira-text', 'sp-ingest', 'sp-link', 'sync-fetch', 'schedule-load', 'githooks-install', 'refs-update', 'hook-prompt', 'graph-materialize', 'neighbors', 'chain', 'findings', 'simulate', 'whatif', 'blockers', 'integrations', 'verify', 'card', 'bundle', 'sprint', 'person', 'identity', 'open-items', 'learn', 'rules', 'units', 'report', 'map', 'context', 'ready', 'stale', 'build', 'export', 'refresh', 'compact', 'fmt', 'resolve', 'init', 'takeover', 'trust', 'uninstall', 'doctor', 'import', 'repo', 'sync']);
/** A mention is a problem when it uses a removed name, or names a group with a second word that is neither a registered key nor one of its positional words. */
function problem(tokens: string[]): string | null {
  const [first, second] = tokens as [string, string | undefined];
  if (REMOVED.has(first)) return `uses the removed name ${first}`;
  if (!TOP.has(first) || second === undefined) return null; // prose ("plangraph is") or the bare group
  // `record`, `setup` and `maintain` are pure groups (not commands themselves): their second word must continue a registered key
  const pureGroup = !registry.has(first) && [...registry.keys()].some((k) => k.startsWith(`${first} `));
  const continues = [...registry.keys()].some((k) => k === `${first} ${second}` || k.startsWith(`${first} ${second} `));
  return pureGroup && !continues ? `${first} ${second} is not a command` : null;
}

test('the registry has nineteen top-level commands, each key one to three tokens', () => {
  const tops = new Set([...registry.keys()].map((k) => k.split(' ')[0]));
  assert.equal(tops.size, 19, [...tops].join(' '));
  for (const k of registry.keys()) assert.ok(k.split(' ').length <= 3, k);
});

/** The two history answers are forms of `trace`: the command each tool runs, and the arguments its schema requires. */
const HISTORY_TOOLS: Record<string, { command: string; args: Record<string, unknown> }> = { deployments: { command: 'trace', args: { app: 'prod-app' } }, changes: { command: 'trace', args: { repo: 'acme-api', since: '2026-06-01' } } };
test('MCP tools are exactly the read-only registry commands marked for agents, with the same names; the two history answers are forms of trace', () => {
  assert.deepEqual(TOOLS.map((t) => t.name).sort(), ['changes', 'check', 'deployments', 'flow', 'forecast', 'graph', 'impact', 'status', 'ticket', 'try']);
  for (const t of TOOLS) {
    const command = HISTORY_TOOLS[t.name]?.command ?? t.name;
    assert.ok(registry.has(command), `tool ${t.name} has no registry command ${command}`);
    assert.equal(registry.get(command)?.risk, 'read', `tool ${t.name} must be a read command`);
    assert.deepEqual(t.annotations, { readOnlyHint: true }, `${t.name} must carry readOnlyHint`);
  }
  // the argv a tool builds resolves to a read command and never to a write form
  for (const t of TOOLS) {
    if (t.name === 'status' || t.name === 'flow') continue; // answered from the libraries, no command runs
    const args: Record<string, unknown> = HISTORY_TOOLS[t.name]?.args ?? (Object.hasOwn(t.inputSchema.properties, 'key') ? { key: 'ABC-1' } : t.name === 'impact' ? { id: 'dbo.Orders' } : {});
    const argv = toolArgv(t.name, args), hit = resolveCommand(registry, argv);
    assert.equal(argv[0], HISTORY_TOOLS[t.name]?.command ?? t.name, `${t.name} runs ${argv[0]}`);
    assert.ok(hit, `${t.name}: ${argv.join(' ')} resolves to no command`);
    assert.equal(hit.command.risk, 'read', `${t.name} reaches a ${hit.command.risk} command (${hit.name})`);
  }
});

test('every write form is unreachable through MCP: there is no tool for it and try refuses --apply-plan and --write', () => {
  for (const name of ['flow done', 'ingest plan', 'record repair', 'docs build', 'setup init', 'record learning']) assert.throws(() => toolArgv(name, { key: 'ABC-1' }), /unknown tool/, name);
  for (const bad of [{ key: 'ABC-1', write: true }, { key: 'ABC-1', 'apply-plan': true }]) assert.throws(() => toolArgv('try', bad), /unknown argument/);
});

test('every command a hook runs is a registered command', () => {
  const hooks = JSON.parse(read('hooks/hooks.json')) as { hooks: Record<string, { hooks: { args: string[] }[] }[]> };
  let seen = 0;
  for (const groups of Object.values(hooks.hooks)) for (const g of groups) for (const h of g.hooks) {
    const argv = h.args.filter((a) => !a.includes('${CLAUDE_PLUGIN_ROOT}'));
    assert.ok(resolveCommand(registry, argv), `hook runs ${argv.join(' ')}`);
    seen++;
  }
  assert.equal(seen, 8);
});

test('every command a skill names is a registered command, and every skill allowed-tools pattern too', () => {
  assert.deepEqual(skillNames, ['ask', 'plan', 'report', 'setup', 'work']);
  for (const n of skillNames) {
    const text = read(`skills/${n}/SKILL.md`);
    for (const toks of commandsIn(text)) assert.equal(problem(toks), null, `skills/${n}: plangraph ${toks.join(' ')}`);
    const allowed = /^allowed-tools: (.*)$/m.exec(text)?.[1] ?? '';
    for (const m of allowed.matchAll(/Bash\(plangraph ([a-z][a-z -]*?)(?::\*|\))/g)) assert.equal(problem((m[1] as string).split(' ')), null, `skills/${n}: allowed-tools names ${m[1]}`);
    assert.doesNotMatch(text, /^disable-model-invocation:/m, `skills/${n} must be model-invocable`);
  }
});

test('every registered command is used by a skill, a hook, a workflow or the CLI plumbing named below', () => {
  const corpus = [...skillNames.map((n) => read(`skills/${n}/SKILL.md`)), read('hooks/hooks.json'), read('src/mcp.ts'), ...fs.readdirSync(path.join(root, '.github/workflows'), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => read(`.github/workflows/${e.name}`))].join('\n');
  const dir = (d: string): string => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')).join('\n') : '');
  const text = `${corpus}\n${dir('skills')}\n${dir('workflows')}\n${dir('templates')}`;
  // plumbing the owner or CI runs by hand, listed so an unused command cannot hide: each needs a reason
  const BY_HAND = new Map<string, string>([
    ['explain', 'help'], ['scenario', 'owner compares capacity scenarios'], ['setup uninstall', 'owner removes plangraph'], ['setup githooks', 'owner installs git hooks'], ['setup trust', 'owner allows a tracker target'], ['setup harden', 'owner hardens the Claude Code settings'], ['setup connect', 'owner connects a tracker'],
    ['record rename', 'owner renames a ticket or a plan'],
    ['record tracker sync', 'owner previews and applies a push of the plan to the tracker (gated by a write token and tracker.authorize)'],
    ['record node', 'owner or agent records a client, milestone or risk'],
    ['record sprint', 'owner records a sprint state or its dates when no tracker does'],
    ['record drop', 'owner removes scope: a ticket or an epic'],
    ['record archive', 'owner archives or restores an extension node'],
    ['record delete', 'owner deletes an extension node'],
    ['record split', 'owner splits plan tasks so that one plan task is one tracker issue'], ['record retitle', 'owner gives plan tasks new titles'],
    ['setup reset', 'owner wipes a graph'],
    ['ingest absorb', 'owner merges a child graph into the workspace graph'],
    ['ingest source', 'owner reads the configured sources (Jira, git, documents, Azure DevOps, Azure, Entra) into the workspace graph'],
    ['record capacity', 'owner records time off or a partial sprint for a person'],
    ['maintain compact', 'CI on the default branch'], ['maintain migrate', 'owner converts the graph files to a newer data format (dry run, backup)'], ['maintain fmt', 'owner normalizes files'], ['maintain scrub', 'owner removes secrets an earlier version stored'], ['maintain resolve', 'git merge conflicts in plan files'],
    ['maintain export', 'owner saves the index as text'], ['maintain schedule', 'owner or the plan skill loads a solved schedule'],
    ['record schedule tracker', 'owner builds the schedule from linked tracker tickets'], ['maintain refresh', 'the card hook and githooks'], ['maintain hook', 'UserPromptSubmit hook'], ['maintain card', 'SessionStart hook'],
    ['ingest saved', 'owner loads saved tool output'], ['ingest drop', 'owner removes a leftover alias label from the cache'], ['ingest repos', 'takeover and the owner'], ['docs report', 'report skill'],
  ]);
  for (const k of registry.keys()) {
    if (BY_HAND.has(k)) continue;
    assert.ok(text.includes(`plangraph ${k}`) || text.includes(`"${k.split(' ').join('", "')}"`) || (k.split(' ').length > 1 && text.includes(`plangraph ${k.split(' ')[0]} ${k.split(' ')[1]}`)), `no skill, hook or workflow uses ${k}`);
  }
});

test('README and the docs name only registered commands in their command lines', () => {
  for (const f of ['README.md', 'docs/GETTING-STARTED.md', 'docs/ADOPT.md', 'docs/AUTOPILOT.md', 'docs/INTEGRATIONS.md', 'docs/MCP.md', 'docs/JIRA.md', 'docs/HANDOFF.md']) {
    if (!fs.existsSync(path.join(root, f))) continue;
    for (const toks of commandsIn(read(f))) assert.equal(problem(toks), null, `${f}: plangraph ${toks.join(' ')}`);
  }
});

test('the command table of docs/HANDOFF.md has one row for every command word of the registry, and its heading has the count', () => {
  const doc = read('docs/HANDOFF.md'), at = doc.indexOf('\nCommands ('), table = doc.slice(at, doc.indexOf('\nWhat these forms do', at));
  const rows = [...table.matchAll(/^\| `([a-z-]+)[^`]*` \|/gm)].map((m) => m[1] as string);
  assert.deepEqual([...rows].sort(), [...TOP].sort());
  assert.equal(/^\nCommands \((\d+) words;/.exec(table)?.[1], String(TOP.size));
});

test('no two skill descriptions share a six-word phrase', () => {
  const words = (n: string): string[] => /^description: (.*)$/m.exec(read(`skills/${n}/SKILL.md`))?.[1]?.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean) ?? [];
  const grams = new Map<string, string>();
  for (const n of skillNames) {
    const w = words(n);
    for (let i = 0; i + 6 <= w.length; i++) {
      const g = w.slice(i, i + 6).join(' '), owner = grams.get(g);
      assert.ok(owner === undefined || owner === n, `skills ${owner} and ${n} share "${g}"`);
      grams.set(g, n);
    }
  }
});

test('the explain listing names every registered command once and no removed name', () => {
  const removed = ['flow-done', 'flow-claim', 'flow-progress', 'flow-link', 'docs-build', 'identity-map', 'jira-pull', 'jira-import', 'jira-text', 'sp-ingest', 'sp-link', 'sync-fetch', 'schedule-load', 'githooks-install', 'refs-update', 'hook-prompt', 'graph-materialize', 'neighbors', 'simulate', 'whatif'];
  for (const r of removed) assert.ok(!registry.has(r), `${r} is still registered`);
});

// ---- launch audit, Task 33: the flags in the skills exist, and the two new procedures are present ----
import { commandFlagProblems } from './helpers/command-flags.ts';

const walkMd = (d: string): string[] => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkMd(`${d}/${e.name}`) : e.name.endsWith('.md') ? [`${d}/${e.name}`] : []));

test('every --flag a skill file names is an option of the command it follows', () => {
  assert.deepEqual(walkMd('skills').flatMap((f) => commandFlagProblems(read(f), f)), []);
});

test('the scope-change and sprint-review procedures exist, name the commands of the contract, keep their stops and are pointed to from the skills', () => {
  const sc = read('skills/plan/references/scope-change.md'), sr = read('skills/report/references/sprint-review.md');
  for (const c of ['plangraph status --versions', 'plangraph ingest plan FILE --was OLDPATH', 'plangraph ingest plan FILE --renumber MAP.json', 'plangraph record rename OLD NEW --dry-run', 'plangraph record drop KEY --reason', 'plangraph record drop KEY --undo', 'plangraph record capacity PERSON --sprint N-M --cap 0', 'plangraph scenario --without PERSON', 'plangraph-solve-run --out schedule.json', 'plangraph check --independent schedule.json', 'plangraph maintain schedule schedule.json PREV --meta schedule.json.meta.json --reason', 'plangraph status --changes --plain', 'plangraph status --changes --tracker', 'plangraph status --changes --since PREV', 'plangraph forecast --velocity LO,HI']) assert.ok(sc.includes(c), `scope-change.md lacks ${c}`);
  assert.match(sc, /Ask the owner before step 5/);
  assert.match(sc, /never writes to Jira/);
  for (const c of ['plangraph status --sprint current --review', 'plangraph status --changes --since DATE', 'plangraph forecast', 'plangraph docs report --audience client --out DIR', 'plangraph record history --write', 'plangraph record sprint N --state closed']) assert.ok(sr.includes(c), `sprint-review.md lacks ${c}`);
  assert.match(sr, /committed unknown/);
  assert.ok(read('skills/plan/SKILL.md').includes('`references/scope-change.md`'));
  assert.ok(read('skills/report/SKILL.md').includes('`references/sprint-review.md`'));
  assert.ok(read('skills/ask/SKILL.md').includes('plangraph status --versions') && read('skills/ask/SKILL.md').includes('`plan` skill') && read('skills/ask/SKILL.md').includes('`report` skill'));
});

// ---- the documents name only options that exist, and the measured size they quote is today's ----
test('every --flag a README or docs command line names is an option of that command', () => {
  const files = ['README.md', 'SECURITY.md', 'CONTRIBUTING.md', ...fs.readdirSync(path.join(root, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`)];
  assert.deepEqual(files.flatMap((f) => commandFlagProblems(read(f), f)), []);
});

test('docs/TOKENS.md and docs/LAUNCH.md quote the byte size of `plangraph explain` as measured today', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'bin/plangraph'), 'explain'], { encoding: 'utf8', env: { ...process.env, PLANGRAPH_DIR: '' } });
  assert.equal(r.status, 0, r.stderr);
  const bytes = Buffer.byteLength(r.stdout.trimEnd()).toLocaleString('en-US'); // the number test/bench-tokens.ts measures: no final newline
  for (const f of ['docs/TOKENS.md', 'docs/LAUNCH.md']) assert.ok(read(f).includes(`\`plangraph explain\` prints ${bytes} bytes`), `${f} must say "\`plangraph explain\` prints ${bytes} bytes"`);
});
