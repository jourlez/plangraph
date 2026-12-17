// plangraph setup harden [--apply | --managed]: the optional Claude Code hardening block (docs/JIRA.md, Optional hardening, measured).
// Without --apply it prints the settings file it would change and the block, and writes nothing. With --apply it merges the block into ONE file,
// `<account home>/.claude/settings.json` (the fixed-home rule of lib/fetch/trust.ts configRoot: no environment variable and no repository moves it),
// after the consent gate of `setup trust` (src/commands/shared.ts consentGate; the token binds `harden settings` and the folder), with a backup
// `settings.json.plangraph-backup` of the old bytes, an atomic 0600 write, and a refusal of a symlink or a file owned by another user
// (lib/consent/harden.ts applySettings). It writes no plan data and reads no graph directory.
// --managed prints a managed-settings.json for an administrator to deploy (lib/consent/harden.ts managedSettings) and a short deployment note; it reads
// no file and writes nothing anywhere. The MCP tool apply_hardening (src/mcp-consent.ts) runs applyHardening, the same work as --apply.
import path from 'node:path';
import { accountHome, configRoot } from '../../lib/fetch/trust.ts';
import { applySettings, hardenBlock, isApplied, managedSettings } from '../../lib/consent/harden.ts';
import { consentAction } from '../../lib/consent/token.ts';
import { oneLine } from '../../lib/sanitize.ts';
import { tokenApprover, usage, type Approver } from './shared.ts';
import type { Ctx, Args } from '../context.ts';
import type { CommandMap } from '../registry.ts';

type Values = { apply?: boolean; consent?: string; managed?: boolean; 'plugin-id'?: string; 'otel-endpoint'?: string };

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
/**
 * The work of `setup harden --apply`, behind `approve` (src/commands/shared.ts Approver): the CLI passes the consent token or a terminal, the MCP tool
 * apply_hardening (src/mcp-consent.ts) the person's answer to Claude Code's prompt. Merges the block into the one settings file (lib/consent/harden.ts
 * applySettings) and prints what it did. Returns the settings file it targets.
 */
export function applyHardening(ctx: Ctx, approve: Approver): string {
  const out = ctx.io.out, { settingsFile, configDir } = targets(ctx);
  const block = hardenBlock(configDir, settingsFile);
  approve('setup harden', consentAction('harden', 'settings'), { elsewhere: 'Run it in your own terminal outside Claude Code', route: { tool: 'apply_hardening', input: { settings_file: settingsFile }, terminal: 'plangraph setup harden --apply' } }); // refuses (exit 2) before anything is written
  let r: ReturnType<typeof applySettings>;
  try { r = applySettings(settingsFile, block); } catch (e) { throw usage(`setup harden: ${oneLine(String((e as Error)?.message ?? e), 400).replace(/^settings: /, '')}`); }
  if (!r.wrote) out(`already applied: ${oneLine(settingsFile, 300)} holds the block (nothing written)`);
  else out(`applied ${r.added} change${r.added === 1 ? '' : 's'} to ${oneLine(settingsFile, 300)}${r.backup === null ? ' (a new file)' : `; the old file is kept as ${oneLine(r.backup, 300)}`}`);
  ctx.io.data?.({ settingsFile, configDir, block, applied: r.wrote, added: r.added, backup: r.backup });
  return settingsFile;
}
/** The settings file `setup harden --apply` writes (what the MCP tool apply_hardening must be asked for); throws when the account home or the config directory is not usable. */
export const hardenSettingsFile = (ctx: Ctx): string => targets(ctx).settingsFile;

/** `setup harden --managed`: print the managed-settings document and the deployment note (lib/consent/harden.ts managedSettings). Reads nothing, writes nothing. */
function managedCmd(ctx: Ctx, v: Values): number {
  let m: ReturnType<typeof managedSettings>;
  try { m = managedSettings({ ...(v['plugin-id'] === undefined ? {} : { pluginId: v['plugin-id'] }), ...(v['otel-endpoint'] === undefined ? {} : { otelEndpoint: v['otel-endpoint'] }) }); }
  catch (e) { throw usage(`setup harden --managed: ${oneLine(String((e as Error)?.message ?? e), 300)}`); }
  const lines = ['managed-settings.json (for the administrator; plangraph writes nothing):', ...JSON.stringify(m.document, null, 2).split('\n'), 'keys:',
    ...m.keys.map((k) => `- ${k.key}: ${k.optional ? 'optional' : 'required'}. ${k.why} (${k.doc})`), 'deploy:', ...m.deploy.map((l) => `- ${l}`)];
  ctx.io.raw(lines.join('\n')); // the whole document, past the 40-line bound of out(): a cut JSON document cannot be deployed
  ctx.io.data?.({ document: m.document, keys: m.keys, deploy: m.deploy });
  return 0;
}

function hardenCmd(ctx: Ctx, args: Args<Values>): number {
  const v = args.values, out = ctx.io.out;
  if (v.consent !== undefined && v.apply !== true) throw usage('setup harden: --consent belongs to --apply');
  if (v.managed === true && v.apply === true) throw usage('setup harden: --managed prints a document for the administrator and writes nothing; it does not go with --apply');
  if ((v['plugin-id'] !== undefined || v['otel-endpoint'] !== undefined) && v.managed !== true) throw usage('setup harden: --plugin-id and --otel-endpoint belong to --managed');
  if (v.managed === true) return managedCmd(ctx, v);
  if (v.apply === true) { applyHardening(ctx, tokenApprover(ctx, v.consent)); return 0; }
  const { settingsFile, configDir } = targets(ctx);
  const block = hardenBlock(configDir, settingsFile);
  out(`settings file: ${oneLine(settingsFile, 300)}`);
  out('block to merge (lists are extended and nothing is removed; run again with --apply to write it):');
  for (const l of JSON.stringify(block, null, 2).split('\n')) out(l);
  out('nothing was written. --apply makes settings.json.plangraph-backup first, writes the file at mode 0600, and needs your approval inside Claude Code');
  ctx.io.data?.({ settingsFile, configDir, block, applied: false });
  return 0;
}

export const commands: CommandMap = {
  'setup harden': {
    run: hardenCmd as never, positionals: [0, 0], writes: 'file', guard: 'soft', options: { apply: { type: 'boolean' }, consent: { type: 'string' }, managed: { type: 'boolean' }, 'plugin-id': { type: 'string' }, 'otel-endpoint': { type: 'string' } },
    summary: '[--apply | --managed [--plugin-id ID] [--otel-endpoint URL]]: print the optional Claude Code hardening block (Edit deny rules, sandbox on, denyWrite on the plangraph config directory and the settings file, plangraph setup trust * excluded) and the one file it targets, <account home>/.claude/settings.json; --apply merges it there behind the approval dialog, with a backup (settings.json.plangraph-backup), mode 0600, refusing a symlink or another user\'s file; --managed prints a managed-settings.json for an administrator (bypass mode off, deny rules on the trust files and the gated commands, plangraph\'s hooks only, strict sandbox, optional audit telemetry) and writes nothing; see docs/JIRA.md',
  },
};
