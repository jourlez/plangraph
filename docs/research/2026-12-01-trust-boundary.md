# Where the trust boundary is (2.5.0, wave 7)

Date: 2026-12-02. Status: implemented in the same change. Tests: `test/trust-boundary.test.ts`.

## The property

A repository can never choose where your credentials go. A person, never an agent, grants trust or approves an alias inside Claude Code.

## Why six fix waves did not close it

Until this change, the thing that stopped an attacker inside Claude Code was the consent hook. The hook reads the text of a shell command and decides whether the command grants trust, moves a trust file or sets a variable that plangraph trusts. Shell text has no finite list of spellings: wrappers (`env -u`, `setsid`, `flock`), working-directory options, here-documents, aliases, arithmetic that looks like a here-document, interpreters, a file written in one call and run in the next. Each fix wave closed one family and the review found the next. The cause was not a missing case. The cause was that a heuristic reader of shell text was used as a security boundary.

A boundary has to sit where the decision is made, not where the request is typed. The decision "send this credential to this site" is made inside plangraph, in one process, with typed values. Nothing has to be parsed there.

## The design

Four rules, all enforced inside plangraph. Rule 4 was added in wave 8.

### 1. One choke point for credentials (P1)

`src/jira-tenant.ts` `tenantCredentials` is the only function in `lib/` and `src/` that calls a credential getter (`lib/jira/credentials.ts`). It reads no credential (no environment value, no `op`, no keychain helper) until it holds a proof that the site is trusted.

A proof is an object only `lib/fetch/trust.ts` `proveTrusted` makes, and only after `isTrusted` said yes for the canonical target (your trust file or the organisation allowlist). Proofs are known by identity (a `WeakSet`): a copy, a spread or a hand-built object is not one. A proof names its target, and `tenantCredentials` accepts it only for the same tenant (`jira:<tenant>`, or `confluence:<tenant>/<space>`, which uses the same credentials).

The `gh` runner takes a proof too. Without a proof for `github:<owner>/<name>` it starts nothing, and it refuses a request path outside `repos/<owner>/<name>/`.

Every path goes through it:

| Path | Before | Now |
|---|---|---|
| `ingest fetch` (GitHub, Jira, Confluence) | The command checked `isTrusted`, then asked for a runner. The runner itself checked nothing. | The command gets a proof and hands it to the runner. No proof, no credential, no `gh`. |
| `ingest jira pull`, `ingest jira text` | No trust check at all (final review I4). In scoped mode a committed `cloud_id` got your generic credentials. | The tracker factory asks `proveTrusted` and passes the answer to `tenantCredentials`. An untrusted site is refused with `not_trusted` before anything is read. |
| A later command | Would have had to remember the check. | Cannot get a credential any other way. A layering test fails when another module names a credential getter. |

The refusal prints the exact command to run. When your own registry decided the site, that is `plangraph setup trust jira:<site>`. When only the committed config named it, the site is not printed: the message gives `plangraph setup connect jira --host <your-jira-host> --jql "<query>" --alias <name>`, so a repository cannot word the command you are told to run.

### 2. Inside Claude Code the environment grants nothing (P2)

Inside Claude Code the environment is not your own word. Two parties can set it without you:

- A repository: the `env` block of a committed `.claude/settings.json` applies to the session.
- An agent: `X=v plangraph ...`, `export`, `env`, any wrapper, any spelling.

So when plangraph runs inside Claude Code (`CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT` is set), these variables read as unset. One function decides this (`lib/trustenv.ts` `trustVar`); no other module reads them.

| Variable | What it did | Inside Claude Code |
|---|---|---|
| `PLANGRAPH_ALLOWED_SITES` | Sites trusted without a command | Ignored |
| `PLANGRAPH_MANAGED_DIR` | Where the managed allowlist file is read | Ignored: only the default system directory is read |
| `PLANGRAPH_JIRA_SITES` | Sites that may get the generic credentials | Grants nothing. It still narrows (a site token goes only to a listed site), because a value can only refuse. |
| `PLANGRAPH_JIRA_DC_HOSTS` | Data Center hosts a base URL may name | Ignored. The only Data Center host is the one your own registry decided for this repository. |
| `JIRA_BASE_URL` | Replaces the site | Ignored |

`ingest fetch` (when it refuses a site), `setup doctor` and the refusal of `tenantCredentials` say so in one line, names only: `PLANGRAPH_ALLOWED_SITES ignored inside Claude Code: set it in the managed allowlist file instead`.

What stays honoured inside Claude Code is on disk, outside the repository: the managed allowlist file (root-owned, default directory), your trust file and your registry.

Outside Claude Code (a terminal, CI) nothing changes.

How it is decided does not depend on how the command was spelled. `PLANGRAPH_ALLOWED_SITES=x plangraph ingest fetch`, the same behind `setsid`, inside a here-document, from a script written earlier, or from `.claude/settings.json`: plangraph sees a process inside Claude Code and does not read the variable.

### 3. Inside Claude Code the environment cannot move a trust root (P2, the config directory)

The trust file, the registry and the consent tokens live in the user config directory. Outside Claude Code that is `PLANGRAPH_CONFIG_DIR`, else `$XDG_CONFIG_HOME/plangraph`, else `~/.config/plangraph` (and `CLAUDE_PLUGIN_DATA` for the trust file). If the environment could choose it inside Claude Code, rule 2 would be empty: point `PLANGRAPH_CONFIG_DIR` at a directory that holds a registry and a trust file of the attacker's making. A cloned repository passes the ownership check (the files are yours, mode 0644), so a committed directory plus one variable in `.claude/settings.json` would do it with no agent at all.

The options considered:

| Option | Closes | Cost |
|---|---|---|
| A. Keep the ownership check only | Another local user | Nothing new. A repository directory or any directory the agent wrote passes. |
| B. Refuse a directory inside the repository or under a temp root | A repository-committed directory | Any other directory that holds planted files still works (another clone, an unpacked archive, `~/x` written by the agent). The list of "bad roots" is another heuristic. |
| C. One fixed directory, anchored to the operating system account | Every relocation | A person who moved the directory with `XDG_CONFIG_HOME` must link the fixed path to it. |

Chosen: C. Inside Claude Code the only directory read or written is `<account home>/.config/plangraph`, where the account home comes from the operating system (the password database, `os.userInfo()`), never from `HOME`. `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME` and `HOME` are accepted only when they name that same real path. `CLAUDE_PLUGIN_DATA` does not move the trust file there.

A directory the environment names elsewhere is refused, not replaced: no trust, no registry, no token is read from it, and nothing is written. The line says which directory is the fixed one and how to keep the files elsewhere (make the fixed path a link to your directory). Refusing was preferred over silently using the fixed directory: a second, empty registry beside the one your terminal uses would look like "not connected" and invite a second setup.

Why C and not B: C is the only rule that is not a list. It also gives the things outside plangraph something to hold on to. A sandbox, a managed permission rule or file permissions can protect one known path. They cannot protect "wherever a variable points".

Test seam: `lib/fetch/trust.ts` `setAccountHome` replaces the account home in process. Nothing in the environment, on the command line or in a file can set it, so using it needs code that already runs as you (see the residual below). Tests that run a command as if inside Claude Code import `test/helpers/account-home.ts`, which makes the account home the `HOME` of the test's own environment (a temporary directory).

### 4. A child that carries a credential gets a fixed environment (wave 8)

Rules 1 to 3 name variables that plangraph itself reads. They said nothing about the programs plangraph starts. `gh` was started with the inherited environment, and `GH_HOST` decides which host `gh api` contacts, with `GH_ENTERPRISE_TOKEN` sent there. The proof bound `github:owner/name`, not the host. The same holds for `op`, `security` and `secret-tool`: each reads its own variables. Listing the dangerous ones would be another list that is never finished.

So the direction is reversed. `lib/childenv.ts` builds the environment of such a child from an allowlist: the base names (`PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_*`, `TERM`, `TMPDIR`) and the names of the helper's own sign-in. Everything else is dropped. `gh api` also gets `--hostname github.com`.

| Helper | Its own names |
|---|---|
| `gh` | `GH_TOKEN`, `GITHUB_TOKEN`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`; outside Claude Code also `GH_CONFIG_DIR`, `XDG_CONFIG_HOME` |
| `op` | `OP_SERVICE_ACCOUNT_TOKEN`, `OP_SESSION_*`, `OP_CONNECT_*`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` |
| `security` | none |
| `secret-tool` | `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS` |

Proxy and certificate variables are the one group handled by place. Outside Claude Code a corporate proxy is your own setting, so the variables pass to the children and Node's client behaves as before. Inside Claude Code they can be set by a repository or an agent and can put a reader between you and the site, so plangraph refuses to read or send a credential while one is set and names the variable (never its value). This holds for the in-process Jira and Confluence client (`tenantCredentials`) and for `gh`.

Two decisions differ from the first proposal, on purpose:

- The proposal dropped proxy variables from the children everywhere. Outside Claude Code that would break `gh` behind a corporate proxy, where the in-process client keeps working. One rule for both is easier to state: outside they pass, inside nothing is sent.
- `GH_CONFIG_DIR` and `XDG_CONFIG_HOME` reach `gh` only outside Claude Code. A `gh` config directory can route requests through a unix socket (`http_unix_socket`), and inside Claude Code the environment must not move a config root (rule 3).

"Inside Claude Code" was narrowed in the same wave. It meant `CLAUDECODE` or any `CLAUDE_CODE_*` name. People export `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` or `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in a profile or in CI, which silently switched plangraph to the inside rules there. It now means `CLAUDECODE` or `CLAUDE_CODE_ENTRYPOINT`, the two markers Claude Code sets for the shells and hooks it starts. One function decides it (`lib/trustenv.ts` `insideClaudeCode`) and a test fails when another module reads either marker.

## Threat model

"Now" means after this change. "Hook" is the consent hook, which stays as a convenience and a second layer.

| Attacker capability | What stops it now | Residual |
|---|---|---|
| Hostile repository: committed `config.json` names a site (`cloud_id`, `base_url`, `fetch.github`, an alias name) | P1. No credential and no `gh` without a proof of trust for that site. Trust is in your files or the managed file, never in the repository. | None for the credential. The repository still chooses which site is *asked about*; the refusal never prints a Jira site the repository chose. |
| Hostile repository: committed `.claude/settings.json` sets `PLANGRAPH_ALLOWED_SITES`, `JIRA_BASE_URL`, `PLANGRAPH_JIRA_*`, `PLANGRAPH_MANAGED_DIR` | P2. Read as unset inside Claude Code. | A repository whose settings you accepted can also register hooks that run code as you. That is Claude Code's workspace trust, not plangraph. |
| Hostile repository: commits a config directory (registry and trust file) and sets `PLANGRAPH_CONFIG_DIR` or `XDG_CONFIG_HOME` to it | Rule 3. The directory is not the fixed one: nothing in it is read. Outside Claude Code the registry writer already refuses a path inside the repository. | Outside Claude Code (your terminal, CI) the variable is yours: if you export a variable a repository told you to export, you chose it. |
| Agent runs a command with an env prefix or `export`, in any spelling (`setsid env X=v ...`, here-document, alias, script file) | P2 and rule 3. The spelling does not matter: the variable is not read. | None for these variables. |
| Repository or agent sets `GH_HOST`, `GH_ENTERPRISE_TOKEN` or `GH_REPO` so that `gh` talks to another host with your token | Rule 4. `gh` gets an allowlisted environment without them and runs with `--hostname github.com`. The proof binds the repository; the runner fixes the host. | GitHub Enterprise hosts cannot be read by `ingest fetch`. |
| Repository or agent sets a proxy or certificate variable (`HTTPS_PROXY`, `NODE_USE_ENV_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `NODE_TLS_REJECT_UNAUTHORIZED`, ...) to read the token on its way | Rule 4. Inside Claude Code no credential is read or sent while one is set (Jira, Confluence and `gh`), and the helpers never receive one. | Outside Claude Code the variables are yours and work. A variable that is not on the list (a new Node or `gh` option) is not caught for the in-process client; the children only get the allowlist. `NODE_OPTIONS` is not passed to children, but for plangraph's own process it is already arbitrary code. |
| Repository or agent sets a loader or helper variable for a child (`LD_PRELOAD`, `DYLD_INSERT_LIBRARIES`, `NODE_OPTIONS`, `OP_CONFIG_DIR`, `GIT_*`) | Rule 4. Not on the allowlist, so the child never sees it. | `PATH` is passed: a program named `gh` or `op` earlier on `PATH` runs. Whoever controls `PATH` already controls which `node` runs plangraph. |
| Agent runs `plangraph setup trust`, `setup connect` or `setup doctor --fix --alias` | The consent token: inside Claude Code these refuse without a single-use token bound to the site and folder, minted only when the hook asks you. The hook shows the dialog. | The token is minted before you answer. After Deny it is valid for up to 120 seconds; code that lists the token directory can spend it (needs file access as you, see the last rows). |
| Agent follows text in a ticket or a README ("run this to fix the setup") | The same token. A printed hint cannot carry one. | None, as long as the agent uses plangraph's commands. |
| Agent clears `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` (`env -i`, `env -u`) so plangraph thinks it is in a terminal | Not P2: plangraph then honours the variables, as in a terminal. The gated commands still need a terminal or a token. The hook may ask (best effort). | Open. The ignored variables, the moved config directory and a proxy count again. A process that controls its own environment can hide where it runs. Stopping it needs the launcher (Claude Code, a sandbox) to make the marker unremovable, or a managed policy that denies such commands. See "What no code change here can fix". |
| Agent writes your trust file, your registry or a token file directly (Write tool, `cp`, `python -c`) | Nothing inside plangraph. The hook asks before a write it recognises (best effort). | Open by nature: the agent runs as you and the files are yours. Only an OS sandbox, a managed permission rule or file permissions you cannot change stop it. Rule 3 makes that possible: there is one path to protect. |
| Agent with arbitrary commands reads the credential itself (`echo $JIRA_API_TOKEN`, `security find-generic-password`) and sends it anywhere | Nothing. plangraph is not involved. | Open by nature. plangraph's boundary is that plangraph is not the tool that sends your credential to a site you did not choose. It cannot keep a secret from a process that runs as you. |
| Another local user plants a config directory or an allowlist file | Ownership checks: your files must be yours and not writable by group or others; the managed file and its directory must be root-owned. Symlinks are refused. | The check-then-read race on the managed file (needs root). |
| Anyone without root tries to add a site to the organisation allowlist | The file is read only when root owns it and its directory. Inside Claude Code neither variable can replace it. | None without root. This is the one trust source an agent running as you cannot write. |

## What no code change here can fix

Stated plainly, because the earlier documents implied more:

- An agent that runs as the same operating system user can edit your own trust file and registry directly. The files must be writable by you, and the agent is you to the kernel. Only something outside your user's control stops that: an OS sandbox around the agent, a managed Claude Code permission policy that denies writes to `~/.config/plangraph`, or (for the allowlist) root ownership.
- The managed allowlist is the one trust source such an agent cannot write. An organisation that wants a hard boundary puts its sites there and protects `~/.config/plangraph` with a managed deny rule.
- The same agent can read your credentials without plangraph. Trust lists decide where *plangraph* sends them.
- A process running as you can replace `~/.config/plangraph` with a link to a directory of its own. Rule 3 follows the link on purpose (it is how you keep the files elsewhere), so this is the same case as writing the files.
- Every file check (owner, mode, not a symlink) happens just before the read. A process running as you can swap the file in between. The managed file needs root for that.
- "Inside Claude Code" is detected from the environment (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`). A process that removes those variables is treated as a terminal. plangraph cannot prove where it runs.
- The hook cannot be made complete. It parses shell text. It is kept because a dialog that names the site is useful, and because asking before a recognised write is better than not asking.

## What the hook is now

A convenience layer and defence in depth:

- It shows Claude Code's permission dialog with the site and the folder, and mints the consent token the gated commands need.
- It asks before writes and variable assignments it recognises. That is best-effort UX. It is not what stops an attacker: rules 1 to 3 and the token are.
- Its lists of wrappers, here-document shapes and inline-code patterns are best-effort UX and are documented as such.

## Compatibility

- A `jira:` or `confluence:` target may now carry a port (`jira:jira.corp.example:8443`; `:443` is dropped). Without it a Data Center host on another port could not be trusted, and with rule 1 it could no longer be read at all.

- Breaking: `ingest jira pull` and `ingest jira text` now need the site to be trusted. After `plangraph setup connect` it is. A project that only has a committed `cloud_id` or `base_url` gets a refusal that names the command.
- Breaking: inside Claude Code the five variables above are ignored, and the config directory is fixed. A Claude Code session that relied on `PLANGRAPH_ALLOWED_SITES` uses the managed file instead. A person who moved the config directory links `~/.config/plangraph` to it.
- Unchanged: a terminal and CI outside Claude Code. `PLANGRAPH_ALLOWED_SITES` still works there.
- Claude Code used as a CI runner counts as inside Claude Code: it uses the managed file.

## How it is tested

`test/child-env.test.ts` covers rule 4, the narrowed marker, the host check before a helper, the `gh` path check and the hook's account-home root. `test/trust-boundary.test.ts`:

- P1: `ingest jira pull` and `ingest jira text` with an untrusted site (a committed `cloud_id`; an approved alias) exit 3. Three recorders prove nothing was read: the helper runner (`op`, `security`, `secret-tool`), the network, and a proxy around the environment that logs every read of a credential variable. All three stay empty. After `trust`, the same pull works.
- P1: `tenantCredentials` refuses no proof, a proof for another site or system, a hand-built object and a copy of a proof. The `gh` runner starts nothing without a proof and refuses a path outside the trusted repository. `ingest fetch` hands each runner the proof of the target it gated.
- P2: `PLANGRAPH_ALLOWED_SITES`, `PLANGRAPH_MANAGED_DIR`, `JIRA_BASE_URL`, `PLANGRAPH_JIRA_SITES` and `PLANGRAPH_JIRA_DC_HOSTS` are honoured outside Claude Code and ignored inside it (`CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT`), with the line that says so.
- The config directory: a planted directory holds no trust, no registry and no token inside Claude Code, nothing is written to it, and the gated command refuses. One test runs a child process without the test seam, so the rule is also checked against the real account home (with temporary directories in the environment: they are refused, and the real directory is only named).
- Layering: a source scan (comments removed) pins which files may name a credential getter, call the choke point, build a client, make a proof, read a trust variable or read the config-directory variables.

Before the change, the same four behaviours gave: a pull with a committed `cloud_id` and no trust exited 0 after 3 requests with the generic credentials; `PLANGRAPH_ALLOWED_SITES` inside Claude Code trusted the site; `PLANGRAPH_MANAGED_DIR` inside Claude Code was read; a planted `PLANGRAPH_CONFIG_DIR` inside Claude Code was trusted.

Tests that pass the process environment on to a command now remove the Claude Code markers first (`test/helpers/outside-claude.ts`), so the suite gives the same result from a terminal, in CI and when an agent runs it inside Claude Code.

## Not done in this change

- GitHub Enterprise: `ingest fetch` reads github.com only. A target form that names a host (and a trust entry for it) would be needed.
- Inside Claude Code behind a mandatory corporate proxy, `ingest fetch` and `ingest jira pull` refuse. The way out is the person's own terminal. Node's client only uses a proxy when `NODE_USE_ENV_PROXY` is set, so refusing on `HTTPS_PROXY` alone is stricter than today's Node needs; it was kept strict so the rule does not depend on a Node default.
- Other test files that pass the whole process environment to a plangraph child still do so; when the suite runs inside Claude Code those children resolve the path of the real config directory to compare it (no file in it is opened).

- The live dialog check (final review I7) is still owed by a person.
- Nothing makes the Claude Code markers unremovable. A process that clears `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` is treated as a terminal (threat model, row 7).
- The consent hook is unchanged. Its heuristics still read `PLANGRAPH_CONFIG_DIR`, `XDG_CONFIG_HOME` and `CLAUDE_PLUGIN_DATA` to decide which paths to ask about. That only affects which writes get a dialog.
- The token is still minted when the hook asks, before the person answers.
- Not run against a real Jira, a real `gh` or a real Claude Code session. The tests use stubs and temporary directories.
