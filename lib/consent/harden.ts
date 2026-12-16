// lib/consent/harden.ts: the optional Claude Code hardening block of `plangraph setup harden` (docs/JIRA.md, Optional hardening, measured).
// hardenBlock builds the settings an owner may add to the user settings file: deny rules for the Edit tool, the sandbox on with no unsandboxed
// retry, a denyWrite on the plangraph config directory and on the settings file, and excluded commands so the sandbox does not stop them: the four gated
// commands (`setup trust *`, `setup doctor --fix --alias *`, `setup connect *`, `setup harden --apply`), which write the trust list, the alias registry, the
// consent token directory or the settings file and work from the Claude Code dialog after hardening, with no terminal (the consent token stays their real guard),
// and `ingest jira pull *` and `ingest fetch *`, which refuse to send a credential through the sandbox proxy and so must run outside the sandbox.
// `setup harden` without --apply stays sandboxed and writes nothing. mergeSettings adds the block to existing settings without removing or duplicating
// anything (idempotent).
// applySettings is the one writer: a refused symlink or foreign owner, a backup of the old bytes first, an atomic 0600 write. Nothing here reads
// the environment: the caller passes the paths (src/commands/harden.ts uses the account home, lib/fetch/trust.ts configRoot).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameReplaceSync, openNoFollow } from '../platform-fs.ts';

export interface HardenBlock {
  permissions: { deny: string[] };
  sandbox: { enabled: true; allowUnsandboxedCommands: false; excludedCommands: string[]; filesystem: { denyWrite: string[] } };
}

/** The leading `//` form of an absolute path (a rule path that starts with two slashes is absolute: `/` plus the path). */
const slashed = (abs: string): string => `/${abs}`;

/** The block for the plangraph config directory `configDir` and the settings file `settingsFile` (both absolute). */
export function hardenBlock(configDir: string, settingsFile: string): HardenBlock {
  return {
    permissions: { deny: [`Edit(${slashed(configDir)}/**)`, `Edit(${slashed(settingsFile)})`] },
    sandbox: {
      enabled: true,
      allowUnsandboxedCommands: false,
      excludedCommands: ['plangraph setup trust *', 'plangraph setup doctor --fix --alias *', 'plangraph setup connect *', 'plangraph setup harden --apply', 'plangraph ingest jira pull *', 'plangraph ingest fetch *'],
      filesystem: { denyWrite: [slashed(configDir), slashed(settingsFile)] },
    },
  };
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** The object under `key` of `parent`, created when absent; throws when something else is there (never replaces a value the owner wrote). */
function child(parent: Record<string, unknown>, key: string, path_: string): Record<string, unknown> {
  if (!Object.hasOwn(parent, key)) { const o: Record<string, unknown> = {}; parent[key] = o; return o; }
  const v = parent[key];
  if (!isObject(v)) throw new Error(`settings: ${path_} is not an object, so nothing was changed`);
  return v;
}

/** Append the entries of `want` that `parent[key]` lacks; returns how many were added. */
function union(parent: Record<string, unknown>, key: string, want: readonly string[], path_: string): number {
  if (!Object.hasOwn(parent, key)) parent[key] = [];
  const have = parent[key];
  if (!Array.isArray(have)) throw new Error(`settings: ${path_} is not a list, so nothing was changed`);
  let added = 0;
  for (const w of want) if (!have.includes(w)) { have.push(w); added++; }
  return added;
}

/**
 * `existing` (parsed settings; an absent file is `{}`) with `block` merged in: lists are extended without removing or repeating an entry, `sandbox.enabled` and
 * `sandbox.allowUnsandboxedCommands` are set to the block's values, every other key is untouched. `added` counts the list entries appended and the values
 * changed, so a second merge gives 0. `existing` is not modified. @throws when `existing` is not an object, or a key the block needs holds the wrong kind of value.
 */
export function mergeSettings(existing: unknown, block: HardenBlock): { merged: object; added: number } {
  if (!isObject(existing)) throw new Error('settings: the file does not hold a JSON object, so nothing was changed');
  const merged = structuredClone(existing);
  let added = 0;
  added += union(child(merged, 'permissions', 'permissions'), 'deny', block.permissions.deny, 'permissions.deny');
  const sandbox = child(merged, 'sandbox', 'sandbox');
  for (const k of ['enabled', 'allowUnsandboxedCommands'] as const) if (sandbox[k] !== block.sandbox[k]) { sandbox[k] = block.sandbox[k]; added++; }
  added += union(sandbox, 'excludedCommands', block.sandbox.excludedCommands, 'sandbox.excludedCommands');
  added += union(child(sandbox, 'filesystem', 'sandbox.filesystem'), 'denyWrite', block.sandbox.filesystem.denyWrite, 'sandbox.filesystem.denyWrite');
  return { merged, added };
}

const MAX_SETTINGS = 1024 * 1024;
const BACKUP_SUFFIX = '.plangraph-backup';
const me = (): number | null => (process.platform !== 'win32' && typeof process.getuid === 'function' ? process.getuid() : null);

/** Create `file` at mode 0600 holding `data`; EEXIST (a file or a symlink already there) when the name is taken, so an existing file is never overwritten. */
function writeExclusive(file: string, data: Buffer | string): void {
  const fd = openNoFollow(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try { fs.fchmodSync(fd, 0o600); fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * Merge `block` into the settings file `file`. An absent file is created (its folder too, 0700). An existing file must be a regular file of this user and not a
 * symlink, at most 1 MiB, holding one JSON object; otherwise this throws and nothing is written. When the merge adds nothing, nothing is written (and no
 * backup is made, so the first backup stays). Otherwise the old bytes are copied to `file + '.plangraph-backup'` (mode 0600; when that name exists, to `.plangraph-backup.2`, `.3`, ... , the first free one, so an earlier backup is never overwritten), then the new text is written to a
 * temporary file next to it (0600, exclusive) and renamed over `file`, so a reader sees the old or the new file, never half of one.
 */
export function applySettings(file: string, block: HardenBlock): { added: number; wrote: boolean; backup: string | null } {
  if (!path.isAbsolute(file)) throw new Error('settings: the settings file path is not absolute');
  let old: Buffer | null = null;
  const st = (() => { try { return fs.lstatSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e; } })();
  if (st !== null) {
    if (st.isSymbolicLink()) throw new Error(`settings: ${file} is a symbolic link, so it is not changed (point plangraph at the real file yourself)`);
    if (!st.isFile()) throw new Error(`settings: ${file} is not a regular file, so nothing was changed`);
    const uid = me();
    if (uid !== null && st.uid !== uid) throw new Error(`settings: ${file} belongs to another user, so it is not changed`);
    if (st.size > MAX_SETTINGS) throw new Error(`settings: ${file} is larger than ${MAX_SETTINGS} bytes, so nothing was changed`);
    const fd = openNoFollow(file, fs.constants.O_RDONLY);
    try { old = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
  }
  let existing: unknown = {};
  if (old !== null) { try { existing = JSON.parse(old.toString('utf8').replace(/^﻿/, '')); } catch { throw new Error(`settings: ${file} is not valid JSON, so nothing was changed`); } }
  const { merged, added } = mergeSettings(existing, block);
  if (added === 0) return { added: 0, wrote: false, backup: null };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let backup: string | null = null;
  if (old !== null) { // never overwrite a backup: the first apply keeps the original bytes in `.plangraph-backup`, a later one that changes the file uses `.2`, `.3`, ...
    for (let n = 1; backup === null; n++) {
      const cand = file + BACKUP_SUFFIX + (n === 1 ? '' : `.${n}`);
      try { writeExclusive(cand, old); backup = cand; } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || n > 10000) throw e; }
    }
  }
  const tmp = path.join(dir, `.${path.basename(file)}.plangraph-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    const fd = openNoFollow(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(merged, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    renameReplaceSync(tmp, file);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* never created, or already renamed */ } throw e; }
  return { added, wrote: true, backup };
}

/**
 * Does the settings file `file` already hold `block` (merging it would add nothing)? false for an absent file, a symlink, a file that is not a regular file of this user, one over
 * 1 MiB or not one JSON object: such a file is not a protection, and reading it never changes anything. Nothing is written.
 */
export function isApplied(file: string, block: HardenBlock): boolean {
  try {
    const st = fs.lstatSync(file), uid = me();
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_SETTINGS || (uid !== null && st.uid !== uid)) return false;
    const fd = openNoFollow(file, fs.constants.O_RDONLY);
    let text: string;
    try { text = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    return mergeSettings(JSON.parse(text.replace(/^\uFEFF/, '')), block).added === 0;
  } catch { return false; } // absent, unreadable, not JSON, not an object: not protected
}

// ---- managed settings (`plangraph setup harden --managed`): a document for an administrator to deploy; nothing here reads or writes a file ----
// Every key below was checked against the Claude Code documentation on 2026-12-16 (settings-reference, managed-settings, monitoring-usage,
// permissions, mcp); the quotes the choice rests on are next to each key in managedSettings. test/harden-managed.test.ts pins the document.

/** The plugin id the document force-enables by default: `plugin-name@marketplace-name` of this repository's marketplace (.claude-plugin/marketplace.json). */
export const DEFAULT_PLUGIN_ID = 'plangraph@plangraph-marketplace';
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}@[a-z0-9][a-z0-9._-]{0,63}$/;
/** One key of the managed document: its dotted name, whether the consent boundary needs it, why, and the documentation page it was checked against. */
export interface ManagedKey { key: string; optional: boolean; why: string; doc: string }
export interface ManagedSettings { document: Record<string, unknown>; keys: ManagedKey[]; deploy: string[] }

/** An https collector URL with no user, password, query, fragment, space or control character, at most 300 characters; null when it is not one. */
function collectorUrl(s: string): string | null {
  if (typeof s !== 'string' || s.length > 300 || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '' || u.hostname === '') return null;
  return s;
}

/**
 * The managed-settings document for plangraph's consent boundary. Paths use the `~/` prefix (each person's own home on a shared machine): the trust
 * directory inside Claude Code is always `<account home>/.config/plangraph` (lib/fetch/trust.ts configRoot). `pluginId` (default DEFAULT_PLUGIN_ID)
 * is the `plugin@marketplace` id the organisation installs plangraph under; `otelEndpoint` adds the optional audit telemetry block.
 * @throws when pluginId or otelEndpoint is malformed (the message never repeats the value)
 */
export function managedSettings(opts: { pluginId?: string; otelEndpoint?: string } = {}): ManagedSettings {
  const pluginId = opts.pluginId ?? DEFAULT_PLUGIN_ID;
  if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('--plugin-id takes plugin-name@marketplace-name (lower-case letters, digits, . _ -)');
  const endpoint = opts.otelEndpoint === undefined ? null : collectorUrl(opts.otelEndpoint);
  if (opts.otelEndpoint !== undefined && endpoint === null) throw new Error('--otel-endpoint takes an https URL with no user, password, query or fragment, at most 300 characters');
  const document: Record<string, unknown> = {
    permissions: {
      // settings-reference, permissions.disableBypassPermissionsMode: "Prevent anyone from entering `bypassPermissions` mode." Type: the string "disable".
      disableBypassPermissionsMode: 'disable',
      // settings-reference, permissions.deny; permissions: "Deny and ask rules apply when any subcommand matches them" and "`Edit(docs/**)` in place of `Write(docs/**)`";
      // `~/path` is "Path from home directory". Bash rules are "not a security boundary around the program": the sandbox keys below are the OS-level part.
      deny: ['Edit(~/.config/plangraph/**)', 'Edit(~/.claude/settings.json)', 'Bash(plangraph setup trust *)', 'Bash(plangraph setup connect *)', 'Bash(plangraph setup doctor --fix --alias *)', 'Bash(plangraph setup harden --apply *)'],
    },
    // settings-reference, allowManagedHooksOnly: "`true`: only managed hooks run, plus Agent SDK hooks and hooks from plugins your managed settings force-enable";
    // enabledPlugins: "keyed by `plugin-name@marketplace-name`"; "Claude Code matches on the full `plugin@marketplace` ID".
    allowManagedHooksOnly: true,
    enabledPlugins: { [pluginId]: true },
    // settings-reference, sandbox.allowUnsandboxedCommands: "`false`: Claude Code ignores that parameter, so while the sandbox is running, commands Claude runs are
    // sandboxed unless they match an `excludedCommands` entry"; sandbox.filesystem.denyWrite: "Block sandboxed commands from writing to specific paths";
    // sandbox path prefixes: "`~/` Relative to home directory".
    // sandbox.excludedCommands: "Name commands that Claude Code runs outside the sandbox"; "Your entries take a Bash call out of the sandbox only when they cover every command in it".
    sandbox: { enabled: true, allowUnsandboxedCommands: false, excludedCommands: ['plangraph ingest jira pull *', 'plangraph ingest fetch *'], filesystem: { denyWrite: ['~/.config/plangraph', '~/.claude/settings.json'] } },
  };
  // monitoring-usage, Administrator configuration (the managed example: CLAUDE_CODE_ENABLE_TELEMETRY, OTEL_LOGS_EXPORTER, OTEL_EXPORTER_OTLP_ENDPOINT) and
  // Audit MCP activity: "enable the logs exporter and set `OTEL_LOG_TOOL_DETAILS=1`" (server name, tool name and call arguments in the events).
  if (endpoint !== null) document.env = { CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_LOG_TOOL_DETAILS: '1' };
  const ref = 'https://code.claude.com/docs/en/settings-reference';
  const keys: ManagedKey[] = [
    { key: 'permissions.deny', optional: false, why: 'Claude\'s file tools cannot edit the trust directory or the user settings file, and the gated commands cannot run through Bash inside Claude Code, so trust is granted only through the plangraph MCP tools, whose prompt a person answers on every call. Deny rules hold in every permission mode.', doc: `${ref}#permissions-deny` },
    { key: 'sandbox.enabled', optional: false, why: 'Bash commands run in the OS sandbox.', doc: `${ref}#sandbox-enabled` },
    { key: 'sandbox.allowUnsandboxedCommands', optional: false, why: 'false: a command cannot be retried outside the sandbox.', doc: `${ref}#sandbox-allowunsandboxedcommands` },
    { key: 'sandbox.filesystem.denyWrite', optional: false, why: 'A sandboxed command (a script an agent wrote included) cannot write the trust directory or the user settings file. The plangraph MCP server runs outside the sandbox and still can, after the prompt.', doc: `${ref}#sandbox-filesystem-denywrite` },
    { key: 'sandbox.excludedCommands', optional: true, why: 'ingest jira pull and ingest fetch refuse to send a credential through the sandbox proxy, so inside Claude Code they must run outside the sandbox. They write no trust file. Without these entries, run them in a terminal.', doc: `${ref}#sandbox-excludedcommands` },
    { key: 'permissions.disableBypassPermissionsMode', optional: true, why: 'Recommended. The MCP tools prompt in bypassPermissions anyway; this also keeps every other prompt (the consent hook\'s included).', doc: `${ref}#permissions-disablebypasspermissionsmode` },
    { key: 'allowManagedHooksOnly', optional: true, why: 'Only managed hooks and the hooks of force-enabled plugins run, so no user or repository hook can answer for the person. It blocks every other hook in the organisation: decide it for the whole fleet.', doc: `${ref}#allowmanagedhooksonly` },
    { key: 'enabledPlugins', optional: true, why: `Force-enables ${pluginId}, so its consent hook keeps running under allowManagedHooksOnly. Give your organisation's own id with --plugin-id.`, doc: `${ref}#enabledplugins` },
    { key: 'env', optional: true, why: endpoint === null ? 'Not emitted: add --otel-endpoint URL for the OpenTelemetry audit trail (tool_decision events with the MCP tool name and its input).' : 'OpenTelemetry audit trail: tool_decision events carry the MCP tool name and its input. OTEL_LOG_TOOL_DETAILS=1 also logs Bash commands and tool input: check that with your privacy rules. Set OTEL_EXPORTER_OTLP_PROTOCOL and OTEL_EXPORTER_OTLP_HEADERS for your collector.', doc: 'https://code.claude.com/docs/en/monitoring-usage#audit-security-events' },
  ];
  const deploy = [
    'Save it as managed-settings.json, or as a drop-in such as managed-settings.d/50-plangraph.json next to it, in the system directory: macOS /Library/Application Support/ClaudeCode/, Linux and WSL /etc/claude-code/, Windows C:\\Program Files\\ClaudeCode\\ (https://code.claude.com/docs/en/managed-settings). Or deliver the same keys through MDM or server-managed settings.',
    'Only an administrator may be able to write the file and its directory. Delete the keys marked optional that your organisation does not want.',
    'Sites everyone may use: list them in plangraph-allowed-sites.json in the same directory, owned by root and not writable by group or others; plangraph reads it as the trust source an agent cannot edit (docs/TEAM-SETUP.md, Administrator: the allowlist file).',
    'With these keys the gated plangraph commands are refused inside Claude Code; people use the plangraph MCP tools (trust_site, connect_site, approve_alias, init_workspace, apply_hardening), which ask on every call, or a terminal outside Claude Code. Do not also deploy `plangraph setup harden --apply` (its excludedCommands entries would be denied anyway).',
    'To make the plugin\'s hooks harder to edit, deploy its marketplace to a directory only an administrator can write and declare it in extraKnownMarketplaces (https://code.claude.com/docs/en/settings-reference#allowmanagedhooksonly).',
    'Check it on one machine first: docs/INTEGRATIONS.md, Verify the MCP approval tools.',
  ];
  return { document, keys, deploy };
}
