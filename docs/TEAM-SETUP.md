# Team setup: who does what for trackers, trust and consent

Written for a team lead and for developers who adopt plangraph for a whole team. The install and the day-to-day of a second teammate are in [TEAM.md](TEAM.md). This page is about one question: how does `plangraph ingest fetch` get permission to read your Jira, GitHub or Confluence, and who gives it?

## The short version

- A repository can name a tracker in its committed `.plangraph/config.json`. A repository cannot give itself permission to use your credentials there. You do that, on your own machine, once per site. This holds for every command that reads a tracker: `ingest fetch`, `ingest jira pull` and `ingest jira text` read a credential only for a site you trusted. See [SECURITY.md](../SECURITY.md), Trust boundaries.
- Permission is kept outside the repository, in a list of sites that belongs to you (or, for a whole organisation, to an administrator). One site, one entry: it works from every repository.
- Inside Claude Code, granting permission shows Claude Code's own permission dialog. You click Allow. You do not copy tokens or retype hosts.
- Inside Claude Code the plugin's MCP server also offers the grants as tools (`trust_site`, `connect_site`, `approve_alias`, `init_workspace`, `apply_hardening`). Claude Code asks you on every call, in every permission mode, `bypassPermissions` included. They work where the Bash sandbox stops the command line route. The command line route stays for terminals.
- The committed config holds only an alias name (for example `"tenant": "work"`). The host, the query and the names of your credential variables live in your own file, `jira-sites.json` in your user config directory.

## Who does what

| Role | What they do | How often |
|---|---|---|
| Administrator (optional) | Puts the approved sites in the allowlist file `plangraph-allowed-sites.json`, in the Claude Code managed directory. Optionally deploys the managed settings that `plangraph setup harden --managed` prints. | Once per organisation, then when a site is added |
| Developer who fetches from a tracker | Runs `plangraph setup connect` once for each site, and puts their own credentials in the environment variables they name. | Once per person and site |
| Developer who only reads the plan | Nothing. Reading the plan, `plangraph status` and the generated documents need no trust and no credential. | Never |
| Refresher or CI job (no terminal, outside Claude Code) | Gets its sites from `PLANGRAPH_ALLOWED_SITES` (or the administrator's file). For Jira it also needs a hand-written alias that lists the checkout's key, because an alias cannot be approved without a terminal or a dialog (see below). | Once per job definition |
| Someone who opens a stranger's fork | Nothing in advance. Any site the fork names that you did not trust before is refused, and `ingest fetch` prints the command that would allow it. Granting it raises the dialog. | Each new site |

### Administrator: the allowlist file

The file is `plangraph-allowed-sites.json`, in this directory:

- macOS: `/Library/Application Support/ClaudeCode`
- Linux and WSL: `/etc/claude-code`

Its content lists canonical targets:

```json
{ "sites": ["jira:acme.atlassian.net", "github:acme/widgets", "confluence:acme.atlassian.net/12345"] }
```

Plangraph reads the file only when it is safe to trust: a regular file (not a symlink), no larger than 64 KiB, owned by root and not writable by group or others, in a directory that is owned by root and not writable by group or others. Anything else is ignored and reported with a problem line. A missing file is not an error. A site in the file counts as trusted; nobody has to run a command. This file is the one trust source an agent running as a developer cannot change.

To test the setup somewhere else, `PLANGRAPH_MANAGED_DIR` replaces the directory. Do not set it in production: whoever sets it chooses the file. Inside Claude Code it is ignored: only the default directory is read there.

### Administrator: managed settings (optional)

`plangraph setup harden --managed` prints a `managed-settings.json` and a deployment note; it writes nothing. Deployed by an administrator (file, MDM or server-managed settings), it denies Claude's file tools and Bash the trust files and the gated `plangraph setup` commands, turns on a strict sandbox with a `denyWrite` on `~/.config/plangraph`, and, optionally, turns off `bypassPermissions`, runs only managed and plangraph's own hooks, and sends an OpenTelemetry audit trail. With it, inside Claude Code trust is granted only through the MCP approval tools, which ask a person on every call. Each key, and which ones are optional: [JIRA.md](JIRA.md), For an administrator.

### Developer who fetches: connect once

Run this once per site. It trusts the site, writes the alias to your own registry, approves the alias for this repository, and leaves only the alias name in the committed config:

```bash
plangraph setup connect jira --host acme.atlassian.net --jql "project = ABC" --alias work --email-env WORK_JIRA_EMAIL --token-env WORK_JIRA_TOKEN
```

- `--email-env` and `--token-env` are not part of what the consent token binds (it binds the site, the alias and the folder). They are visible in the command the dialog shows, but an agent could name any variable there, so read them before you click Allow.
- `--email-env` and `--token-env` take the NAMES of two environment variables. The values stay in your environment. A value that looks like a token is refused and is not written anywhere. Leave both out to use the generic sources (`JIRA_EMAIL` with `JIRA_API_TOKEN`, or `JIRA_OP_REF`; the OS keychain is also read). Details and token scopes: [JIRA.md](JIRA.md).
- `ingest fetch` uses plangraph's own Jira client with a credential from an environment variable, a 1Password reference or the OS keychain. It does not use an Atlassian connector sign-in.
- In a terminal outside Claude Code, running the command is your consent. Inside Claude Code, ask Claude to run it as a plain command. Claude Code shows the dialog, naming the site, the alias and the repository folder. Allow runs it.
- Inside Claude Code you can instead ask Claude to use the MCP tool `connect_site` (`trust_site`, `approve_alias` for the single steps). Claude Code shows its prompt for the tool on every call, whatever the permission mode, and the plugin's server does the same steps outside the sandbox. Use it when the sandbox is on: there the command cannot spend its token, and its refusal names the tool to use.
- Every check runs first. If a step fails, the earlier steps are undone.
- For GitHub and Confluence the command trusts the target and nothing more: `plangraph setup connect github --repo OWNER/NAME` and `plangraph setup connect confluence --host H --space ID`. So do `plangraph setup connect ado --org ORG`, `azure --subscription GUID` and `entra --tenant GUID`, which take no credential option (they read with your own `az login`, docs/AZURE.md). You still list the repository or the space in `config.json` (`fetch.github`, `fetch.confluence.space`).
- For a host that is not `*.atlassian.net`, the alias is recorded as Data Center. `ingest jira pull` reads that. `ingest fetch` does not support it, and the command says so. Outside Claude Code the host must also be in `PLANGRAPH_JIRA_DC_HOSTS`; inside Claude Code that variable is ignored and the host of your approved alias is the one allowed.

To trust one target without a registry entry, `plangraph setup trust SYS:TARGET` does only the trust step (`github:owner/repo`, `jira:host`, `confluence:host/SPACE`).

Do this each time a developer joins: the alias in the committed config is the same for everyone, but each person connects on their own machine with their own credentials.

### Refresher or CI: no terminal

A job without a terminal cannot answer a dialog. It uses the allowlist instead. Outside Claude Code, set `PLANGRAPH_ALLOWED_SITES` to a comma-separated list of the same canonical targets (inside Claude Code, also when Claude Code itself is the CI runner, the variable is ignored: put the sites in the administrator's file):

```bash
PLANGRAPH_ALLOWED_SITES="jira:acme.atlassian.net,github:acme/widgets" plangraph ingest fetch
```

This replaces only the trust step. For GitHub that is all the job needs (plus a signed-in `gh`).

For Jira it is not enough on its own. An alias resolves only for an approved repository, and the approval can be written only by `plangraph setup connect` or `plangraph setup doctor --fix --alias`, which both exit 2 without a terminal or a consent token. A CI job therefore writes the alias, and its approval, into its own `jira-sites.json`, outside the checkout: the approval is only the SHA-256 of the real path of the checkout's git common directory in the alias's `repos` list. Compute it in the checkout (use `shasum -a 256` where there is no `sha256sum`):

```bash
printf '%s' "$(cd "$(git rev-parse --git-common-dir)" && pwd -P)" | sha256sum
```

The committed `config.json` names the alias (`{"jira": {"tenant": "work"}}`, as `plangraph setup connect` writes it), and the job's file defines it:

```json
{ "aliases": { "work": { "cloud_id": "<your cloud id>", "jql": "project = ABC", "repos": ["<the sha256 above>"] } } }
```

(A path-keyed `projects` entry is no longer read; see docs/JIRA.md.) Put that file in the directory `PLANGRAPH_CONFIG_DIR` names, outside the checkout, owned by the job's user and not writable by group or others. Then trust the same tenant and give the credentials:

```bash
PLANGRAPH_ALLOWED_SITES="jira:<your cloud id>" JIRA_EMAIL=... JIRA_API_TOKEN=... plangraph ingest fetch --sys jira --strict
```

This is the scoped mode (an API token presented at `api.atlassian.com`), where the tenant `ingest fetch` checks is the cloud id. A test runs exactly this recipe with a stubbed network (`test/jira-alias.test.ts`, "the CI recipe"). It was not run in a real CI job; try it on a throwaway branch first. Without such an alias, Jira fetch in CI is not supported; GitHub fetch works through the allowlist alone.

`plangraph setup trust` and `plangraph setup connect` with no terminal and no token exit with 2 and write nothing. That is intended: CI must use the allowlist.

## Public and private repositories are treated the same

There is no "public repository" mode and no "private repository" mode. The rule is identical:

- The committed `config.json` holds at most an alias name (`"tenant": "work"`), plus `sprint_field` and `full_reconcile_every`. No host, no query, no credential name.
- The host, the query and the credential variable names are in your registry, outside the repository.
- A site is trusted by you (or the administrator), not by the repository.

So a private repository's Jira host never reaches a public fork, and a public fork cannot aim your credentials at a site you did not trust: no command reads a credential for an untrusted site ([SECURITY.md](../SECURITY.md), Trust boundaries).

## Where the boundary is, and what the consent hook adds

Three rules inside plangraph keep a repository from choosing where your credentials go. None of them depends on how a command was typed.

1. A credential is read only for a trusted site. One function reads credentials, and it reads none until the site is in your trust list or the administrator's file. Every command passes through it.
2. Inside Claude Code five named variables grant no trust. `PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `JIRA_BASE_URL` and `PLANGRAPH_JIRA_DC_HOSTS` are ignored there, and `PLANGRAPH_JIRA_SITES` no longer gives a site the generic credentials. A repository can set a session's environment (`.claude/settings.json`, `env`) and an agent can prefix any command, so inside Claude Code those variables are not your word. `ingest fetch` and `setup doctor` print `ignored inside Claude Code: set it in the managed allowlist file instead`.
"Inside Claude Code" means `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` is set. Settings you export yourself, such as `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, do not count: a CI job that has them keeps `PLANGRAPH_ALLOWED_SITES`.

3. Inside Claude Code your trust files are in one fixed place, `~/.config/plangraph` (of your operating system account). `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME` and `CLAUDE_PLUGIN_DATA` do not move them there. If one of them names another directory, plangraph refuses and says so. To keep the files elsewhere, make `~/.config/plangraph` a link to your directory.

4. `gh` and the credential helpers (`op`, `security`, `secret-tool`) do not inherit your whole environment. They get a short fixed list of variables, and `gh` is always asked for github.com: `GH_HOST` and an enterprise token are not passed. Inside Claude Code, a proxy or certificate variable (`HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS` and the like) makes plangraph refuse to read or send a credential, because it could put a reader between you and the site.

In a terminal and in CI outside Claude Code, the variables work normally, a proxy included.

Granting trust is the fourth piece. Inside Claude Code, `plangraph setup trust`, `plangraph setup connect`, `plangraph setup doctor --fix --alias` and `plangraph setup harden --apply` (the four gated forms) need a single-use consent token (valid for 30 seconds, tied to that site, alias or settings file and the repository folder).

Plangraph ships a Claude Code `PreToolUse` hook (`plangraph maintain consent-hook`). It is on whenever the plugin is enabled. It is a convenience layer, not the boundary:

- Before a command that grants trust, approves an alias or connects a site, it makes Claude Code show its permission dialog with the site and the folder, and it adds the consent token so the command that runs is the one the dialog named.
- It also asks before a file write that would change your trust files and before a Bash command that assigns one of the variables above, when it recognises them. That is best-effort UX. It reads shell text by heuristics, so it can miss a spelling or ask too often. A miss means a missing dialog; rules 1 to 3 still hold.

Threat the token addresses: text in a repository or a ticket that tells an AI agent "run this command to fix the setup". An agent that follows that text gets no token. You see the site and the folder and decide.

The MCP approval tools are the second route, and the one meant for Claude Code. Each tool is marked so that Claude Code asks a person on every call: the documentation says the prompt appears "even in `acceptEdits`, `auto`, and `bypassPermissions`", that allow rules and a hook's `allow` do not skip it, and that `dontAsk` and `claude -p` deny the call. The person's answer to that prompt is the boundary of this route; there is no token. What an agent can and cannot do there:

- It can call a tool. It cannot make the call run without the prompt, and it cannot grant more than the input names: the server takes one canonical site (no wildcard, no URL, no path), only this repository's folder, only your own settings file, and the command code refuses when what it is about to do differs from what the input named.
- It can word its request to you persuasively. Read the site and the folder in the prompt. Whether Claude Code's prompt shows the tool input was not verified yet ([INTEGRATIONS.md](INTEGRATIONS.md), Verify the MCP approval tools).
- It cannot read a secret through a tool: none reads or returns a credential; Jira takes variable NAMES only.
- It can still do what an agent running as you can always do (next list): the tools add a route, they remove none. Only an OS sandbox, managed deny rules or root ownership close the direct routes; `plangraph setup harden --managed` prints the managed settings that do.

The token stays for a terminal outside Claude Code and for a host with no MCP. In a sandboxed session the command cannot spend it (the token directory is not writable there), and the refusal names the tool and its input.

What plangraph cannot stop:

- An agent that runs as your operating system user can edit your trust file or `jira-sites.json` directly, write a token file itself, or read your credentials without plangraph. The files are yours and the agent is you. Only an OS sandbox around the agent, a managed Claude Code permission rule that denies writes to `~/.config/plangraph`, or root ownership stops that. The administrator's allowlist file is the one trust source such an agent cannot write.
- An agent that clears the `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` variables looks like a terminal to plangraph: the variables of rule 2 count again, and with a pseudo-terminal it looks like a person.
- A gated command hidden in a script that is written first and run later gets no dialog. The command then fails closed (no token, exit 2) unless it is run in your own terminal.
- If the hook times out (5 seconds) or Node is missing, Claude Code lets the call run. A gated command still fails closed without a token, but a direct Write to a trust file then goes unasked.
- After you click Deny, the token the hook already minted stays valid for up to 30 seconds. A script that lists the token directory could spend it.
- In `dontAsk` (which turns every ask into a deny), or when Claude Code names no mode or a mode the hook does not know, the hook denies instead of asking. Switch to a mode that asks, then retry. `default`, `plan`, `acceptEdits` and `auto` show the dialog. `bypassPermissions` is the choice to be asked nothing: the hook attaches the token and allows the token-bound commands (`setup trust`, `setup connect`, `setup doctor --fix --alias`) without a dialog; a write into the trust files, a trust variable and a script that holds one of them still ask, and every refusal stands.
- A command you type yourself with `!` inside Claude Code gets no dialog and no token. Ask Claude to run it, or use a terminal outside Claude Code.

Best-effort UX of the hook (what it recognises in order to ask; none of this is the boundary): it asks before a Bash command assigns `PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `CLAUDE_PLUGIN_DATA`, `JIRA_BASE_URL`, `PLANGRAPH_JIRA_DC_HOSTS` or `PLANGRAPH_JIRA_SITES` (and `HOME` given to plangraph), also behind wrappers with their options, such as `env -u X` or `sudo -u USER`. When the same call also trusts, approves or connects, it refuses the call and names both: run them one at a time. Reading such a variable (`echo`, `test -n`) is not gated. It asks when a plangraph command meets an expanding variable only if the variable could make the command `setup trust|connect|doctor`: a `$` inside single quotes (a regex anchor), a variable after a fixed subcommand other than `setup` (`plangraph record link person "$1"`), a variable a `for` loop over literal words sets (each value is checked as if written out), a path or value that merely contains the text `plangraph` (`.plangraph/cache`, `PLANGRAPH_DIR=.plangraph`) and `plangraph explain ...` or `--help` do not ask. A variable as the command word or after `setup` still does. Inline code (`node -e`, `python -c`) is matched by pattern only (`X =`, `['X'] =`, `X:`, `putenv('X'`). It looks through a fixed table of wrappers (for example `sudo`, `timeout`, `setsid`, `caffeinate`, `arch`, `script`, `flock`, `watch`), follows `env -C DIR` and `sudo -D DIR` like a `cd`, asks on `launchctl setenv` of such a variable, and asks when another command (not `git`, `gh` or a reader such as `echo`) carries a word that assigns one, for example `docker run -e PLANGRAPH_ALLOWED_SITES=...`. A here-document body is plain text only in the canonical commit and pull request shapes Claude Code writes (`git commit -m "$(cat <<'EOF' ... EOF)"`, `gh pr create --body "$(cat <<'EOF' ... EOF)"`, `git commit -F - <<'EOF'`, with a single-quoted delimiter). Every other here-document is read as code and may ask, so write files with the Write or Edit tool rather than `cat > FILE <<'EOF'`. The known gaps are listed in [INTEGRATIONS.md](INTEGRATIONS.md), section Hooks.

The allowlist protects against a different thing: a user or an agent adding sites the organisation did not approve. It only helps if the file is owned by root, as above.

It is not a sandbox. Hooks and commands run as you. More in [SECURITY.md](../SECURITY.md) and in [research/2026-12-01-trust-boundary.md](research/2026-12-01-trust-boundary.md), which has the threat model.

## Administrator: pin the plugin and run channels

This section is for an administrator who wants the fleet on one reviewed release of plangraph, and optionally a stable and a latest channel. It follows the Claude Code pages [Host and distribute marketplaces](https://code.claude.com/docs/en/plugins/host-marketplace.md) and [Manage Claude Code plugins for your organization](https://code.claude.com/docs/en/plugins/org.md) and the [marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md), read on 2026-12-16. Nothing here was run against a live Claude Code.

Why the entry in this repository does not pin. `.claude-plugin/marketplace.json` lists plangraph with `"source": "./"`, a path inside the same repository. The documented fields `ref` and `sha` exist only for the `github`, `url` and `git-subdir` source types, so a relative-path entry cannot carry them, and this file adds none. The plugin's `version` lives in `.claude-plugin/plugin.json` (the documentation says to set it in one of the two places, and a test here keeps the marketplace entry free of it). The pin belongs in a marketplace file that you own.

Steps.

1. Pick a release. Releases are tags `vX.Y.Z` on `main`. Take the full commit id: `git ls-remote https://github.com/jourlez/plangraph 'refs/tags/vX.Y.Z^{}'` (the release notes also say `Commit: <sha>`). Check the release asset: `gh attestation verify plangraph-X.Y.Z.tar.gz --repo jourlez/plangraph` and compare `sha256sum -c plangraph-X.Y.Z.tar.gz.sha256`. The SBOM is the asset `plangraph-sbom.cdx.json` (SECURITY.md).
2. Create a marketplace repository of your own, for example `acme-corp/plugins`, with `.claude-plugin/marketplace.json`:

```json
{
  "name": "acme-plugins",
  "owner": { "name": "Acme Platform Team" },
  "plugins": [
    {
      "name": "plangraph",
      "source": { "source": "github", "repo": "jourlez/plangraph", "ref": "vX.Y.Z", "sha": "<the full 40-character lowercase commit id of step 1>" }
    }
  ]
}
```

   When `ref` and `sha` are both set, Claude Code checks out the `sha`, so the install still works if the tag is later moved or deleted. Do not add a `version` here: plangraph sets it in `plugin.json`, and setting both is reported by `claude plugin validate`. Run `claude plugin validate .` in the repository before you commit.
3. Register it for everyone in managed settings, and turn the plugin on. Pin the marketplace repository itself to a reviewed commit with a full SHA in `ref` (needs Claude Code 2.1.324 or later on every machine), and decide auto-update yourself:

```json
{
  "extraKnownMarketplaces": {
    "acme-plugins": {
      "source": { "source": "github", "repo": "acme-corp/plugins", "ref": "<full commit id of your marketplace repository>" },
      "autoUpdate": false
    }
  },
  "enabledPlugins": { "plangraph@acme-plugins": true }
}
```

4. Move to a new release by review: change `ref` and `sha` in your marketplace file, commit, and move the `ref` of step 3 to that commit. Users receive the new copy because the plugin's version (from `plugin.json`) changed; a pin that moves without a version change would leave them on the cached copy.
5. Optional lock-down: `strictKnownMarketplaces` in managed settings is the allowlist of marketplaces users may add (see "Restrict what users can install" in the organization page); `DISABLE_AUTOUPDATER` in the managed `env` block turns plugin auto-update off for the fleet.

Stable and latest channels. Host two marketplaces with different `name` values (Claude Code identifies a marketplace by its name, so one user cannot register two with the same name): `acme-stable` with the `ref` and `sha` of the reviewed release, and `acme-latest` with `"ref": "main"` and no `sha`. Give each user group the matching `extraKnownMarketplaces` entry through that group's managed settings (a managed settings file or MDM profile per group, a gateway policy per group, or server-managed settings per group on an Enterprise plan; a group's settings do not merge with the organization-wide ones, so list every marketplace the group needs). Because the plugin sets `version` in `plugin.json`, the `latest` channel moves when a new version is committed on `main`, and a commit that does not change the version does not reach users with a cached copy.

A single developer who wants a fixed release without an administrator can add the catalog at a tag: `/plugin marketplace add jourlez/plangraph#vX.Y.Z` (documented: `#<ref>` on the add command pins the branch or tag of the catalog).

## Troubleshooting

| What you see | What it means | What to run |
|---|---|---|
| `refused jira:acme.atlassian.net: not trusted yet; to allow it run:` followed by a command | `ingest fetch` found a site in the config that you have not trusted. | Run the command it prints, for example `plangraph setup trust jira:acme.atlassian.net`. If the repository has no alias yet, `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`. |
| `setup trust needs an interactive terminal on stdin or a consent token from the Claude Code dialog; nothing was written.` | No terminal and no token. | Run it in a terminal, or in CI use `PLANGRAPH_ALLOWED_SITES`. |
| `setup trust needs your approval inside Claude Code: ask Claude to run it as a plain command so the permission dialog appears` | You are inside Claude Code and the command did not go through the dialog. | Ask Claude to run it as a plain command (no `&&`, no pipe, no variables). |
| `the consent token is not valid: <reason>` (the reason is one of: not a 32-character hex token, unknown or already used (the message names the token directory it looked in), the token directory does not exist (the hook and the shell read different config directories), older than 30 seconds (the message gives its age), minted in the future of the command's clock (the hook and the command read different clocks), approved for another query (both digests), approved for another command, approved for another folder (both named)) | The token was spent, expired or belongs to another command, query or folder, or the hook and the command disagree on the config directory. | Run the command again and approve the dialog within 30 seconds. If the directory differs, make the hook and the shell see the same `HOME`, `XDG_CONFIG_HOME` and `PLANGRAPH_CONFIG_DIR`. |
| `Denied, not asked: plangraph cannot add its one-time approval token to this command as written` | A `setup trust`, `setup connect`, `setup doctor --fix --alias` or `setup harden --apply` that the hook cannot rewrite: a `cd DIR &&` before it, a pipe, chain, comment or wrapper around it, a variable, an `--option=value` form, or (connect) a query written with an escape (`\"`), `$'...'` or a line break. No dialog could make it run, so none was shown. | Run exactly the form the message prints, as one plain command. A Jira query that holds quotes goes in a file: `--jql-file FILE`. |
| `setup trust: the consent token directory is not writable here (EPERM, a sandbox): use the MCP tool mcp__plugin_plangraph_plangraph__trust_site {...}` (or `connect_site`, `approve_alias`, `apply_hardening`) | The Bash sandbox stops the command from spending its token. No token can work here. | Ask Claude to use the tool it names, with that input: Claude Code asks you, and the plugin's server does it outside the sandbox. Or run the command the message prints in a terminal outside Claude Code. |
| `setup trust needs your approval inside Claude Code: use the MCP tool ...` | Inside Claude Code the command got no token. | Ask Claude to use the tool it names, or to run the command as one plain command so the dialog appears. |
| `invalid arguments: ...; nothing was written` from an MCP approval tool | The tool refused its input: a site that is not one canonical target, a folder that is not this repository, a missing or unknown field. | Ask again with the canonical site (`jira:host`, lower case) and the absolute path of the repository. |
| `inside Claude Code plangraph reads and writes its trust files only in .../.config/plangraph; the environment (PLANGRAPH_CONFIG_DIR, XDG_CONFIG_HOME or HOME) names ...` | Inside Claude Code the config directory is fixed and your environment names another one. Nothing was read or written. | Unset the variable for Claude Code, or make `~/.config/plangraph` a link to your directory. |
| `warning: trust source ignored: PLANGRAPH_ALLOWED_SITES ignored inside Claude Code: set it in the managed allowlist file instead` | Inside Claude Code that variable grants no trust. | Put the site in the administrator's file, or trust it yourself with `plangraph setup trust` or `plangraph setup connect`. |
| `HTTPS_PROXY is set inside Claude Code and could redirect or intercept the request that carries your credential, so no credential was read or sent` (or another proxy or certificate variable) | Inside Claude Code plangraph sends no credential through a proxy or with a certificate override it cannot vouch for. | With the hardening block of `plangraph setup harden` (2.10.4 and later) `ingest jira pull` and `ingest fetch` are excluded from the sandbox, so Claude Code's own sandbox proxy is not set for them: re-run `plangraph setup harden --apply` to pick the entries up. Otherwise run the fetch or pull in your own terminal, where your proxy works, or start Claude Code without that variable. |
| A CI job or a terminal behaves as if it were inside Claude Code (`ignored inside Claude Code`, a refused config directory) | `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` is set in that environment. Other `CLAUDE_CODE_...` settings do not cause this. | Unset those two variables there, or use the managed allowlist file. |
| `ingest jira pull` says `the Jira site this repository names is not trusted on this machine, so no credential was read` | The repository names a Jira site in its committed config and you have not trusted it. | `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`. |
| `ingest jira pull` says `jira:... is not trusted yet on this machine ...; to allow it run: plangraph setup trust jira:...` | Your own registry names the site but it is not in your trust list. | Run the command it prints. |
| `jira: not connected for this repository: ...` followed by a command | The committed alias is not defined in your registry, or not approved for this clone, so no Jira site is decided. | Run the command printed on the next line (`plangraph setup connect jira ...` or `plangraph setup doctor --fix --alias NAME`). |
| `alias work is not approved for this repository; only you can approve it: ...` | The alias exists but this clone is not approved, for example after moving the clone. | `plangraph setup doctor --fix --alias work` (in Claude Code, the dialog appears and you click Allow). |
| `trust: no such site; did you mean jira:acme.atlassian.net` | You typed a bare name that starts a host in your registry. Nothing was recorded. | Run the command with the full name it suggests. |
| The hook says the session "runs in" a mode and asks you to switch | The permission mode cannot show the dialog. | Switch to `default`, `plan` or `acceptEdits`, then retry. |
| `warning: trust source ignored: ...` (from `ingest fetch` when it refuses a site, and from `setup doctor`) about the allowlist file or its directory | The file is not owned by root, or group or others can write it, or it is a symlink or too large. A bad entry is named by its number. | Make root the owner of the file and its directory, and remove group and other write permission from both. |
| `warning: trust source ignored: ...` about your own `trusted-sites.json` or its `trust` directory | The file or directory is not owned by you, or group or others can write it, or it is a symlink: it trusts nothing. | `chmod 600` the file and `chmod 700` the directory (both must be yours). |
| `setup takeover` skips the tracker and prints `run: ...` | The same as the first row. | Run the command it prints. |

## Status

The MCP approval tools are covered by tests that speak to the real server over stdio; that Claude Code shows their prompt in every mode and that the prompt shows the input are not yet verified by a person (checklist: [INTEGRATIONS.md](INTEGRATIONS.md), Verify the MCP approval tools). The managed settings of `setup harden --managed` were checked against the documentation, not deployed on a managed machine.

The hook's output and the commands are covered by tests. Nobody has yet watched the live dialog in VS Code: that the dialog shows the command with the token appended, and that Allow runs it, is not verified by a person at the time of writing. See [research/2026-12-01-consent-gate-spike.md](research/2026-12-01-consent-gate-spike.md). If the dialog does not appear for you, tell us.
