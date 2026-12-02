# Team setup: who does what for trackers, trust and consent

Written for a team lead and for developers who adopt plangraph for a whole team (2.5.0 and later). The install and the day-to-day of a second teammate are in [TEAM.md](TEAM.md). This page is about one question: how does `plangraph ingest fetch` get permission to read your Jira, GitHub or Confluence, and who gives it?

## The short version

- A repository can name a tracker in its committed `.plangraph/config.json`. For `ingest fetch`, a repository cannot give itself permission to use your credentials there. You do that, on your own machine, once per site. (`ingest jira pull` is older and works differently: in scoped mode a committed `cloud_id` still chooses which Cloud site your generic token is presented for, always at Atlassian's own API host. See [SECURITY.md](../SECURITY.md), Trust boundaries.)
- Permission is kept outside the repository, in a list of sites that belongs to you (or, for a whole organisation, to an administrator). One site, one entry: it works from every repository.
- Inside Claude Code, granting permission shows Claude Code's own permission dialog. You click Allow. You do not copy tokens or retype hosts.
- The committed config holds only an alias name (for example `"tenant": "work"`). The host, the query and the names of your credential variables live in your own file, `jira-sites.json` in your user config directory.

## Who does what

| Role | What they do | How often |
|---|---|---|
| Administrator (optional) | Puts the approved sites in the allowlist file `plangraph-allowed-sites.json`, in the Claude Code managed directory. | Once per organisation, then when a site is added |
| Developer who fetches from a tracker | Runs `plangraph setup connect` once for each site, and puts their own credentials in the environment variables they name. | Once per person and site |
| Developer who only reads the plan | Nothing. Reading the plan, `plangraph status` and the generated documents need no trust and no credential. | Never |
| Refresher or CI job (no terminal) | Gets its sites from `PLANGRAPH_ALLOWED_SITES` (or the administrator's file). For Jira it also needs a hand-written `projects` entry, because an alias cannot be approved without a terminal or a dialog (see below). | Once per job definition |
| Someone who opens a stranger's fork | Nothing in advance. Any site the fork names that you did not trust before is refused, and `ingest fetch` prints the command that would allow it. Granting it raises the dialog. | Each new site |

### Administrator: the allowlist file

The file is `plangraph-allowed-sites.json`, in this directory:

- macOS: `/Library/Application Support/ClaudeCode`
- Linux and WSL: `/etc/claude-code`

Its content lists canonical targets:

```json
{ "sites": ["jira:acme.atlassian.net", "github:acme/widgets", "confluence:acme.atlassian.net/12345"] }
```

Plangraph reads the file only when it is safe to trust: a regular file (not a symlink), no larger than 64 KiB, owned by root and not writable by group or others, in a directory that is owned by root and not writable by group or others. Anything else is ignored and reported with a problem line. A missing file is not an error. A site in the file counts as trusted for `ingest fetch`; nobody has to run a command.

To test the setup somewhere else, `PLANGRAPH_MANAGED_DIR` replaces the directory. Do not set it in production: whoever sets it chooses the file.

### Developer who fetches: connect once

Run this once per site. It trusts the site, writes the alias to your own registry, approves the alias for this repository, and leaves only the alias name in the committed config:

```bash
plangraph setup connect jira --host acme.atlassian.net --jql "project = ABC" --alias work --email-env WORK_JIRA_EMAIL --token-env WORK_JIRA_TOKEN
```

- `--email-env` and `--token-env` are not part of what the consent token binds (it binds the site, the alias and the folder). They are visible in the command the dialog shows, but an agent could name any variable there, so read them before you click Allow.
- `--email-env` and `--token-env` take the NAMES of two environment variables. The values stay in your environment. A value that looks like a token is refused and is not written anywhere. Leave both out to use the generic sources (`JIRA_EMAIL` with `JIRA_API_TOKEN`, or `JIRA_OP_REF`; the OS keychain is also read). Details and token scopes: [JIRA.md](JIRA.md).
- `ingest fetch` uses plangraph's own Jira client with a credential from an environment variable, a 1Password reference or the OS keychain. It does not use an Atlassian connector sign-in.
- In a terminal outside Claude Code, running the command is your consent. Inside Claude Code, ask Claude to run it as a plain command. Claude Code shows the dialog, naming the site, the alias and the repository folder. Allow runs it.
- Every check runs first. If a step fails, the earlier steps are undone.
- For GitHub and Confluence the command trusts the target and nothing more: `plangraph setup connect github --repo OWNER/NAME` and `plangraph setup connect confluence --host H --space ID`. You still list the repository or the space in `config.json` (`fetch.github`, `fetch.confluence.space`).
- For a host that is not `*.atlassian.net`, the alias is recorded as Data Center. `ingest jira pull` reads that. `ingest fetch` does not support it, and the command says so.

To trust one target without a registry entry, `plangraph setup trust SYS:TARGET` does only the trust step (`github:owner/repo`, `jira:host`, `confluence:host/SPACE`).

Do this each time a developer joins: the alias in the committed config is the same for everyone, but each person connects on their own machine with their own credentials.

### Refresher or CI: no terminal

A job without a terminal cannot answer a dialog. It uses the allowlist instead. Set `PLANGRAPH_ALLOWED_SITES` to a comma-separated list of the same canonical targets:

```bash
PLANGRAPH_ALLOWED_SITES="jira:acme.atlassian.net,github:acme/widgets" plangraph ingest fetch
```

This replaces only the trust step. For GitHub that is all the job needs (plus a signed-in `gh`).

For Jira it is not enough on its own. An alias resolves only for an approved repository, and the approval can be written only by `plangraph setup connect` or `plangraph setup doctor --fix --alias`, which both exit 2 without a terminal or a consent token. So a CI job does not use the alias. It uses a `projects` entry in its own `jira-sites.json`, keyed by the absolute path of the checkout. A `projects` entry that names a tenant wins over the committed alias, and it needs no approval:

```json
{ "projects": { "/home/runner/work/widgets/widgets": { "cloud_id": "<your cloud id>", "jql": "project = ABC" } } }
```

Put that file in the directory `PLANGRAPH_CONFIG_DIR` names, outside the checkout, owned by the job's user and not writable by group or others. Then trust the same tenant and give the credentials:

```bash
PLANGRAPH_ALLOWED_SITES="jira:<your cloud id>" JIRA_EMAIL=... JIRA_API_TOKEN=... plangraph ingest fetch --sys jira --strict
```

This is the scoped mode (an API token presented at `api.atlassian.com`), where the tenant `ingest fetch` checks is the cloud id. A test runs exactly this recipe with a stubbed network (`test/jira-alias.test.ts`, "the CI recipe"). It was not run in a real CI job; try it on a throwaway branch first. Without such an entry, Jira fetch in CI is not supported; GitHub fetch works through the allowlist alone.

`plangraph setup trust` and `plangraph setup connect` with no terminal and no token exit with 2 and write nothing. That is intended: CI must use the allowlist.

## Public and private repositories are treated the same

There is no "public repository" mode and no "private repository" mode. The rule is identical:

- The committed `config.json` holds at most an alias name (`"tenant": "work"`), plus `sprint_field` and `full_reconcile_every`. No host, no query, no credential name.
- The host, the query and the credential variable names are in your registry, outside the repository.
- A site is trusted by you (or the administrator), not by the repository.

So a private repository's Jira host never reaches a public fork, and through `ingest fetch` a public fork cannot aim your credentials at a site you did not trust. `ingest jira pull` does not check that list: in scoped mode a committed `cloud_id` chooses which Cloud site your generic token is presented for, always at Atlassian's own API host ([SECURITY.md](../SECURITY.md), Trust boundaries).

## What the consent hook and token protect, and what they do not

Plangraph ships a Claude Code `PreToolUse` hook (`plangraph maintain consent-hook`). It is on whenever the plugin is enabled. Before a command that grants trust, approves an alias or connects a site, and before a file write that would change your trust files, it makes Claude Code show its permission dialog. When the command has a simple shape, the hook also adds a single-use consent token (valid for 120 seconds, tied to that site or alias and the repository folder) so the command that runs is the one the dialog named.

Threat it addresses: text in a repository or a ticket that tells an AI agent "run this command to fix the setup". Without the gate, an agent could follow that text and aim your credentials at a site an attacker chose. With it, you see the site and the folder and decide.

What it does NOT do:

- It does not stop an agent that clears the `CLAUDECODE` and `CLAUDE_CODE_*` variables and can drive a pseudo-terminal. That agent looks like a person at a terminal.
- It does not stop an agent or script that edits your trust file or `jira-sites.json` directly, or that writes a token file itself. Such code runs as you.
- It does not see a gated command hidden in a script that is written first and run later. The command then fails closed (no token, exit 2) unless it is run in your own terminal.
- It asks before a Bash command assigns a variable that decides trust or where credentials go (`PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `CLAUDE_PLUGIN_DATA`, `JIRA_BASE_URL`, `PLANGRAPH_JIRA_DC_HOSTS`, `PLANGRAPH_JIRA_SITES`, and `HOME` given to plangraph), also behind wrappers with their options, such as `env -u X` or `sudo -u USER`. When the same call also trusts, approves or connects, it refuses the call and names both, so the dialog never shows only the site: run them one at a time. Reading such a variable (`echo`, `test -n`) is not gated. Inline code (`node -e`, `python -c`) is matched by pattern only (`X =`, `['X'] =`, `X:`, `putenv('X'`): a name built from pieces is not seen. It looks through a fixed table of wrappers (for example `sudo`, `timeout`, `setsid`, `caffeinate`, `arch`, `script`, `flock`, `watch`), follows `env -C DIR` and `sudo -D DIR` like a `cd`, asks on `launchctl setenv` of such a variable, and asks when another command (not `git`, `gh` or a reader such as `echo`) carries a word that assigns one, for example `docker run -e PLANGRAPH_ALLOWED_SITES=...`. A wrapper outside that table is still best effort. A here-document body is plain text only in the canonical commit and pull request shapes Claude Code writes (`git commit -m "$(cat <<'EOF' ... EOF)"`, `gh pr create --body "$(cat <<'EOF' ... EOF)"`, `git commit -F - <<'EOF'`, with a single-quoted delimiter): such a message may name these variables or plangraph's files without a dialog. Every other here-document is read as code and may ask, so write files with the Write or Edit tool rather than `cat > FILE <<'EOF'`. It does not see such a variable set in the environment Claude Code started with, in `.claude/settings.json` (`env`), in your shell profile, or by a script written first and run later. Whoever sets them decides which sites are trusted.
- If the hook times out (5 seconds) or Node is missing, Claude Code lets the call run. A gated command still fails closed without a token, but a direct Write to a trust file then goes unasked.
- It is best effort. It reads shell commands by heuristics and asks when unsure, but it can be fooled by unusual spellings. The known gaps are listed in [INTEGRATIONS.md](INTEGRATIONS.md), section Hooks.
- After you click Deny, the token the hook already minted stays valid for up to 120 seconds. A script that lists the token directory could spend it.
- In any permission mode other than `default`, `plan` and `acceptEdits`, the hook denies instead of asking (for example `auto`, `dontAsk` and `bypassPermissions`). Switch to a mode that asks, then retry.
- A command you type yourself with `!` inside Claude Code gets no dialog and no token. Ask Claude to run it, or use a terminal outside Claude Code.

The allowlist protects against a different thing: a user or an agent adding sites the organisation did not approve. It only helps if the file is owned by root, as above.

Treat the whole thing as a guard against the hostile-repository case and against mistakes. It is not a sandbox. Hooks and commands run as you. More in [SECURITY.md](../SECURITY.md).

## Troubleshooting

| What you see | What it means | What to run |
|---|---|---|
| `refused jira:acme.atlassian.net: not trusted yet; to allow it run:` followed by a command | `ingest fetch` found a site in the config that you have not trusted. | Run the command it prints, for example `plangraph setup trust jira:acme.atlassian.net`. If the repository has no alias yet, `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`. |
| `setup trust needs an interactive terminal on stdin or a consent token from the Claude Code dialog; nothing was written.` | No terminal and no token. | Run it in a terminal, or in CI use `PLANGRAPH_ALLOWED_SITES`. |
| `setup trust needs your approval inside Claude Code: ask Claude to run it as a plain command so the permission dialog appears` | You are inside Claude Code and the command did not go through the dialog. | Ask Claude to run it as a plain command (no `&&`, no pipe, no variables). |
| `the consent token is not valid (unknown, already used, older than 120 seconds, or approved for another command or folder)` | The token was spent, expired or belongs to another site or folder. | Run the command again and approve the dialog. |
| The same `consent token is not valid` right after you clicked Allow, every time | `PLANGRAPH_CONFIG_DIR` or `XDG_CONFIG_HOME` differs between Claude Code's environment (where the hook writes the token) and the shell the command runs in (where it looks for it). | Set the same value in both, or in neither, restart Claude Code, then retry. |
| `jira: not connected for this repository: ...` followed by a command | The committed alias is not defined in your registry, or not approved for this clone, so no Jira site is decided. | Run the command printed on the next line (`plangraph setup connect jira ...` or `plangraph setup doctor --fix --alias NAME`). |
| `alias work is not approved for this repository; only you can approve it: ...` | The alias exists but this clone is not approved, for example after moving the clone. | `plangraph setup doctor --fix --alias work` (in Claude Code, the dialog appears and you click Allow). |
| `trust: no such site; did you mean jira:acme.atlassian.net` | You typed a bare name that starts a host in your registry. Nothing was recorded. | Run the command with the full name it suggests. |
| The hook says the session "runs in" a mode and asks you to switch | The permission mode cannot show the dialog. | Switch to `default`, `plan` or `acceptEdits`, then retry. |
| `warning: trust source ignored: ...` (from `ingest fetch` when it refuses a site, and from `setup doctor`) about the allowlist file or its directory | The file is not owned by root, or group or others can write it, or it is a symlink or too large. A bad entry is named by its number. | Make root the owner of the file and its directory, and remove group and other write permission from both. |
| `warning: trust source ignored: ...` about your own `trusted-sites.json` or its `trust` directory | The file or directory is not owned by you, or group or others can write it, or it is a symlink: it trusts nothing. | `chmod 600` the file and `chmod 700` the directory (both must be yours). |
| `setup takeover` skips the tracker and prints `run: ...` | The same as the first row. | Run the command it prints. |

## Moving from 2.4.0

- Trust is now one list per user, keyed by the site. The older per-repository trust files are no longer read. Nothing is deleted, but a repository you trusted in 2.4.0 is not trusted now: `ingest fetch` will print `not trusted yet`. Run `plangraph setup connect` (Jira, with an alias) or `plangraph setup trust SYS:TARGET` once per site.
- Committed `config.json` files that still hold a Jira host, query or `cloud_id` are still read as untrusted data for `ingest jira pull` (see [JIRA.md](JIRA.md)). To move them out, run `plangraph setup connect jira ...`, which rewrites the committed `jira` block to the alias name.
- `plangraph setup trust` without a terminal now exits 2. A script or CI job that called it must use the allowlist (`PLANGRAPH_ALLOWED_SITES` or the managed file) instead.
- The consent hook is registered by the plugin. After the plugin updates, restart Claude Code so the new hook is loaded. Everyone on the repository should update together (see [TEAM.md](TEAM.md), section Upgrade together).

## Status

The hook's output and the commands are covered by tests. Nobody has yet watched the live dialog in VS Code: that the dialog shows the command with the token appended, and that Allow runs it, is not verified by a person at the time of writing. See [research/2026-12-01-consent-gate-spike.md](research/2026-12-01-consent-gate-spike.md). If the dialog does not appear for you, tell us.
