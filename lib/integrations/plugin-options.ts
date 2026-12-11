// lib/integrations/plugin-options.ts: what the user settings file stores for the three plangraph plugin options (mcp, card, prompt_hook).
// Read only, capped, never throws. A plugin option shown as on in a UI but stored off leaves the MCP server connected with an empty tool list
// and the card and the prompt hook silent; this line lets `setup doctor` show the stored values. Nothing from the file is printed except those three values.
import fs from 'node:fs';
import path from 'node:path';

const MAX = 1_048_576;
const NAMES = ['mcp', 'card', 'prompt_hook'] as const;
const shown = (v: unknown): string => (typeof v === 'string' && /^[a-z]{1,8}$/.test(v) ? v : 'unset (off)');

/** One line for `setup doctor`, or null when settings.json has no plangraph plugin entry (or cannot be read). */
export function pluginOptionsLine(home: string): string | null {
  try {
    const f = path.join(home, '.claude', 'settings.json');
    const st = fs.statSync(f);
    if (!st.isFile() || st.size > MAX) return null;
    const cfg = (JSON.parse(fs.readFileSync(f, 'utf8')) as { pluginConfigs?: Record<string, { options?: Record<string, unknown> }> }).pluginConfigs;
    if (!cfg || typeof cfg !== 'object') return null;
    const key = Object.keys(cfg).find((k) => k.startsWith('plangraph@'));
    if (!key) return null;
    const o = cfg[key]?.options ?? {};
    const parts = NAMES.map((n) => `${n} ${shown(o[n])}`);
    const mcpOff = shown(o.mcp) !== 'on';
    return `info: plugin options in settings.json: ${parts.join(', ')}${mcpOff ? '; with mcp off the MCP server connects with no tools (switch it on with /plugin, then restart)' : ''}`;
  } catch { return null; }
}
