// plangraph setup harden [--apply]: the optional Claude Code hardening block (docs/JIRA.md, Optional hardening, measured).
// Without --apply it prints the settings file it would change and the block, and writes nothing. With --apply it merges the block into ONE file,
// `<account home>/.claude/settings.json` (the fixed-home rule of lib/fetch/trust.ts configRoot: no environment variable and no repository moves it),
// after the consent gate of `setup trust` (src/commands/shared.ts consentGate; the token binds `harden settings` and the folder), with a backup
// `settings.json.plangraph-backup` of the old bytes, an atomic 0600 write, and a refusal of a symlink or a file owned by another user
// (lib/consent/harden.ts applySettings). It writes no plan data and reads no graph directory.
import path from 'node:path';
import { accountHome, configRoot } from '../../lib/fetch/trust.ts';
import { applySettings, hardenBlock, isApplied } from '../../lib/consent/harden.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { consentGate, usage } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Values = { apply?: boolean; consent?: string };

/** The one file this command may write, and the plangraph config directory the block protects; throws when the account home or the config directory is not usable. */
function targets(ctx: Ctx): { settingsFile: string; configDir: string } {
  const home = accountHome(ctx.env);
  if (!home || !path.isAbsolute(home)) throw usage('setup harden: the home directory of your account cannot be determined, so no settings file is named; nothing was written');
  const root = configRoot(ctx.env);
  if (root.problem !== null) throw usage(`setup harden: ${root.problem}; nothing was written`);
  return { settingsFile: path.join(home, '.claude', 'settings.json'), configDir: path.resolve(root.dir) };
}

/** Does the user's settings file hold the sandbox rule of `setup harden` (the same file and block `--apply` uses)? null when the account home or the config directory is not usable, so nothing can be said. */
export function hardenApplied(ctx: Ctx): boolean | null {
  let t: ReturnType<typeof targets>;
  try { t = targets(ctx); } catch { return null; }
  return isApplied(t.settingsFile, hardenBlock(t.configDir, t.settingsFile));
}
function hardenCmd(ctx: Ctx, args: Args<Values>): number {
  const v = args.values, out = ctx.io.out;
  if (v.consent !== undefined && v.apply !== true) throw usage('setup harden: --consent belongs to --apply');
  const { settingsFile, configDir } = targets(ctx);
  const block = hardenBlock(configDir, settingsFile);
  if (v.apply !== true) {
    out(`settings file: ${oneLine(settingsFile, 300)}`);
    out('block to merge (lists are extended and nothing is removed; run again with --apply to write it):');
    for (const l of JSON.stringify(block, null, 2).split('\n')) out(l);
    out('nothing was written. --apply makes settings.json.plangraph-backup first, writes the file at mode 0600, and needs your approval inside Claude Code');
    ctx.io.data?.({ settingsFile, configDir, block, applied: false });
    return 0;
  }
  consentGate(ctx, 'setup harden', consentAction('harden', 'settings'), v.consent, 'Run it in your own terminal outside Claude Code'); // refuses (exit 2) before anything is written
  let r: ReturnType<typeof applySettings>;
  try { r = applySettings(settingsFile, block); } catch (e) { throw usage(`setup harden: ${oneLine(String((e as Error)?.message ?? e), 400).replace(/^settings: /, '')}`); }
  if (!r.wrote) out(`already applied: ${oneLine(settingsFile, 300)} holds the block (nothing written)`);
  else out(`applied ${r.added} change${r.added === 1 ? '' : 's'} to ${oneLine(settingsFile, 300)}${r.backup === null ? ' (a new file)' : `; the old file is kept as ${oneLine(r.backup, 300)}`}`);
  ctx.io.data?.({ settingsFile, configDir, block, applied: r.wrote, added: r.added, backup: r.backup });
  return 0;
}

export const commands: CommandMap = {
  'setup harden': {
    run: hardenCmd as never, positionals: [0, 0], writes: 'file', guard: 'soft', options: { apply: { type: 'boolean' }, consent: { type: 'string' } },
    summary: '[--apply]: print the optional Claude Code hardening block (Edit deny rules, sandbox on, denyWrite on the plangraph config directory and the settings file, plangraph setup trust * excluded) and the one file it targets, <account home>/.claude/settings.json; --apply merges it there behind the approval dialog, with a backup (settings.json.plangraph-backup), mode 0600, refusing a symlink or another user\'s file; see docs/JIRA.md',
  },
};
