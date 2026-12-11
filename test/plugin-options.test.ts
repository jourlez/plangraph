import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { pluginOptionsLine } from '../lib/integrations/plugin-options.ts';

// Synthetic HOME only. The line names what settings.json stores, so an owner who switched an option on in the UI can see that it did not stick.
const home = (settings: unknown) => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'plangraph-po-')); fs.mkdirSync(path.join(h, '.claude')); if (settings !== undefined) fs.writeFileSync(path.join(h, '.claude/settings.json'), typeof settings === 'string' ? settings : JSON.stringify(settings)); return h; };

test('mcp off and the others unset: each option is named with its stored value and the effect of off', () => {
  const l = pluginOptionsLine(home({ pluginConfigs: { 'plangraph@plangraph-marketplace': { options: { mcp: 'off' } } } }));
  assert.match(l ?? '', /plugin options in settings\.json: mcp off, card unset \(off\), prompt_hook unset \(off\)/);
  assert.match(l ?? '', /connects with no tools/);
});

test('all on: no warning about off', () => {
  const l = pluginOptionsLine(home({ pluginConfigs: { 'plangraph@x': { options: { mcp: 'on', card: 'auto', prompt_hook: 'on' } } } }));
  assert.match(l ?? '', /mcp on, card auto, prompt_hook on/);
  assert.doesNotMatch(l ?? '', /connects with no tools/);
});

test('no plangraph entry, no file or a damaged file: nothing to say', () => {
  assert.equal(pluginOptionsLine(home({ pluginConfigs: { 'other@y': { options: {} } } })), null);
  assert.equal(pluginOptionsLine(home(undefined)), null);
  assert.equal(pluginOptionsLine(home('{ not json')), null);
});
