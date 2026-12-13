// setup doctor: the automation section. Info lines only; settings files are read capped and only fixed words are printed.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { cleanup, git, run, tmp, world } from './helpers/hook-world.ts';

after(cleanup);
const home = (settings: string | Buffer | null): string => { const h = tmp(); if (settings !== null) { fs.mkdirSync(path.join(h, '.claude')); fs.writeFileSync(path.join(h, '.claude', 'settings.json'), settings); } return h; };
const auto = (out: string[]): string[] => out.filter((l) => l.startsWith('automation:'));

test('doctor reports options, disabled hooks, the fingerprint-driven refresh and the missing status line; exit code equals the code without settings', async () => {
  const w = world(); await run(w.root, ['maintain', 'build']);
  const base = await run(w.root, ['setup', 'doctor']);
  const h = home(JSON.stringify({ disableAllHooks: true, pluginConfigs: { 'plangraph@x': { options: { card: 'auto', auto_refresh: 'off' } } } }));
  const r = await run(w.root, ['setup', 'doctor'], { env: { HOME: h } });
  assert.equal(r.code, base.code);
  const text = auto(r.out).join('\n');
  assert.match(text, /hooks are switched off by disableAllHooks in user settings/); assert.match(text, /card auto/); assert.match(text, /auto_refresh off/);
  assert.match(text, /refresh is fingerprint-driven/); assert.match(text, /status line not used/); assert.match(text, /last refresh never/);
  assert.ok(!r.out.join('\n').includes('git config core.hooksPath'));
});

test('hooksPath set or not prints the same line; a refresh 3 minutes ago is shown; documents are counted', async () => {
  const w = world(); await run(w.root, ['maintain', 'build']); await run(w.root, ['docs', 'build']);
  const a = auto((await run(w.root, ['setup', 'doctor'])).out).filter((l) => l.includes('fingerprint-driven'));
  git(w.root, 'config', 'core.hooksPath', '.githooks');
  const b = auto((await run(w.root, ['setup', 'doctor'])).out).filter((l) => l.includes('fingerprint-driven'));
  assert.deepEqual(a, b);
  const at = path.join(w.dir, 'cache', 'refresh.at'); fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.writeFileSync(at, `${new Date(1795305600 * 1000 - 180_000).toISOString().slice(0, 19)}Z\n`);
  const t = auto((await run(w.root, ['setup', 'doctor'])).out).join('\n');
  assert.match(t, /last refresh 3 minutes ago/); assert.match(t, /live documents: 11 built, 0 stale/); assert.match(t, /graph 6 tickets, card validated, intent facts too small/);
});

test('a 2 MiB or invalid settings file is ignored without an error; no settings value other than fixed words is printed', async () => {
  const w = world(); await run(w.root, ['maintain', 'build']);
  const base = (await run(w.root, ['setup', 'doctor'])).code;
  for (const content of [Buffer.alloc(2 << 20, 0x20), '{not json']) { const r = await run(w.root, ['setup', 'doctor'], { env: { HOME: home(content) } }); assert.equal(r.code, base); assert.match(auto(r.out).join('\n'), /plugin options card auto, prompt_hook auto, auto_refresh on/); }
  const hostile = home(JSON.stringify({ pluginConfigs: { 'plangraph@x': { options: { card: 'EVIL <x> $(rm)', prompt_hook: '\u001b[31m' } } } }));
  const r = await run(w.root, ['setup', 'doctor'], { env: { HOME: hostile } });
  assert.ok(!auto(r.out).join('\n').match(/EVIL|\$\(|\u001b/)); assert.match(auto(r.out).join('\n'), /card auto, prompt_hook auto/);
});
