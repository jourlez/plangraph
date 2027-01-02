# Read-only MCP server

The same server also carries five approval tools that do write, each behind Claude Code's own prompt on every call: see [Approval tools](#approval-tools-they-write-behind-a-prompt-on-every-call). Everything else on this page is about the read-only tools.

`mcp/plangraph-mcp.ts` is a small MCP server (stdio) with ten read-only tools, `ticket`, `status`, `graph`, `check`, `forecast`, `impact`, `try` (dry run only),
`flow` (the read form `flow next`), `deployments` and `changes` (two forms of `trace`: section [History answers](#history-answers-deployments-and-changes)), and two read-only resource templates. They are exactly the registry's read commands that an agent benefits from
(the command registry marks them for MCP); every write command (`ingest`, `record`, `docs build`, `setup`, `maintain`, `record repair`, `flow claim|progress|done|link`) is
absent from them. The only writers are the five approval tools below, each behind a prompt. The plugin bundles it in `mcp/servers.json` (declared in `plugin.json` as `mcpServers`; there is no `.mcp.json` at the repository root, which Claude Code would load as a broken project server), and it is opt-in:
the plugin option `mcp` defaults to `off` (the benchmark ruling in docs/BENCHMARK.md: no benefit measured, +25 percent cost in the coding arm).
Turn it on with `/plugin configure plangraph@plangraph-marketplace` (`mcp` = `on`).
Start it through `mcp/entry.js`, which is plain JavaScript: on a Node below the floor (26.0) it answers the handshake with no tools and an `instructions` line that says to install Node 26, instead of exiting, because Claude Code reports a server that exits at once as a failed connection in every session. On a supported Node it loads `mcp/plangraph-mcp.ts`.

Known gaps: the server implements the handshake-era `initialize` flow and not `server/discover` (section Protocol); the server with its first seven tools was exercised by its test suite and a test client, and in a live Claude Code session (`claude mcp list` showed it connected); `deployments` and `changes` were exercised by the test suite only (`test/history-answers.test.ts`).

It duplicates part of the CLI. `plangraph ticket KEY`, `plangraph status`, `plangraph graph KEY`, `plangraph check`, `plangraph forecast`, `plangraph try KEY ...`, `plangraph flow next`, `plangraph trace APP --deployments` and `plangraph trace REPO --changes --since DATE` answer
through Bash with the same bytes. Turn it on only if your own evals show the MCP condition is no worse than the CLI (success within noise,
median total tokens not worse by more than 25%). Two reasons you might: a client with no
shell, or a locked-down session where you would rather grant ten read-only tools than `Bash(plangraph *)`.

## Turning it on or off, or on without the plugin

- Plugin option `mcp` (`/plugin configure`, `on` or `off`, default `off`, in `plugin.json` `userConfig`): `mcp/servers.json` passes it to the server as
  `PLANGRAPH_MCP_OPTION=${user_config.mcp}` (`${user_config.KEY}` substitution in MCP `env` is documented at code.claude.com plugins-reference); it uses its own variable name so that a `PLANGRAPH_MCP=on` in your shell is not overridden.
  With `off` the server still connects: `initialize` succeeds with `capabilities` `{ "tools": {} }` and a one-line `instructions` saying it is off, `tools/list` is empty, a `tools/call` gets one fixed error result, nothing goes to stderr and it exits 0 when stdin ends. You can also toggle
  the plugin's server off in `/mcp`.
- No graph directory in the repository: the same connected, empty server (its `instructions` say "no graph directory: run `plangraph setup init`"), so a project
  that does not use the plugin pays nothing and sees no noise.
- When the plugin starts the server, `mcp/servers.json` passes `PLANGRAPH_PROJECT_DIR=${CLAUDE_PROJECT_DIR}` and the server resolves the plan from that directory when it holds a graph directory, else from its working directory (https://code.claude.com/docs/en/plugins-reference, "Where each variable resolves"). A hand-added server sets `PLANGRAPH_PROJECT_DIR` the same way, to an absolute path.
- Without the plugin, the server finds the repository from its working directory, the way `plangraph` does (the nearest `.git`, then
  `PLANGRAPH_DIR`, `.plangraphrc` or `.plangraph`):

  ```
  claude mcp add plangraph -- node /absolute/path/to/plangraph/mcp/entry.js
  ```

  or a project `.mcp.json` you commit in YOUR repository (Claude Code asks each person to approve it once):

  ```json
  {
    "mcpServers": {
      "plangraph": {
        "type": "stdio",
        "command": "node",
        "args": ["/absolute/path/to/plangraph/mcp/entry.js"]
      }
    }
  }
  ```

  The server is strictly opt-in: it runs only when the value `on` reaches it through the plugin option `mcp` (`PLANGRAPH_MCP_OPTION`, or `CLAUDE_PLUGIN_OPTION_MCP`) or a `PLANGRAPH_MCP=on` variable (when you start it by hand, add `--env PLANGRAPH_MCP=on` to `claude mcp add`, or `"env": { "PLANGRAPH_MCP": "on" }` to the JSON above). Unset, empty or any other value gives the one "disabled" error and exit 0.

  Node 26.0 or newer is needed.

For evals, `claude --strict-mcp-config --mcp-config <file>` runs a session with only the servers in that file (condition C of the
eval plan), so other servers do not skew the token counts.

`status --module` and `status --portfolio` are CLI-only: the `status` tool's bound is unchanged.

## Tools

| tool | arguments | same text as |
|---|---|---|
| `ticket` | `key`, `verbose` | `plangraph ticket KEY [-v]` (the sections `== ticket`, `== ready`, `== links`, `== chain`, `== context`) |
| `status` | `detail` | `plangraph status`, the repository and plan overview of `lib/digest.ts` `buildMap`, bound 500 est tokens (detailed: 1,500, repos listed) |
| `graph` | `key`, `rel`, `depth`, `reverse`, `detail` | `plangraph graph KEY [--rel R,..] [--depth N] [--reverse]`; `detailed` adds `-v` and, without `depth`, `--depth=2` |
| `check` | `verbose` | `plangraph check [-v]`: is the plan sound (handoff rule, capacity, loops) |
| `forecast` | `verbose` | `plangraph forecast [-v]`: delivery forecast from history; refuses on thin history |
| `try` | `key`, `to`, `sprint`, `earlier`, `owner_change`, `slip`, `strict`, `verbose` | `plangraph try KEY [--to P] [--sprint N] [flags] [-v]`, never `record repair`, `--apply-plan` or `--write` |
| `flow` | `for`, `limit` | `plangraph flow next [--for PERSON] [--limit N]`: tasks in state `ready` (events, dependencies and closed status through `lib/flow`), the person's own first, then by sprint and key; default 5, at most 50 |
| `deployments` | `app`, `verbose` | `plangraph trace APP --deployments [-v]`: what was deployed to an app and when ([History answers](#history-answers-deployments-and-changes)) |
| `changes` | `repo`, `since`, `until`, `verbose` | `plangraph trace REPO --changes --since DATE [--until DATE] [-v]`: the commits and pull requests of a repository in a period |

`status` and `flow` call the libraries on the model read from the plan files (`lib/model.ts`, `lib/extras.ts`); they do
not run a command and write nothing (no index is written; the index is opened read-only for the fingerprint of `status`). Every tool has the bare
`outputSchema` `{ "type": "object" }` (a richer schema costs about 225 tokens in every session and no client was observed using it) and returns
`structuredContent` next to the text answer, and it never repeats that text: every tool returns `{ key, exit }`; a verbose call (`verbose`, or
`detail: detailed` on `graph`) also carries `data`, the command's `--json` data (a second run), capped for `graph`. `graph` and `flow` keep their
`resource_link` entries, the machine-readable list of nodes a client can open. `status` also takes `sprint` or `person`
(the CLI's `status --sprint N` and `--person NAME`, one call). A refused forecast (thin history) is the forecast's answer: `isError` is false. Summaries and other
free text inside the `data` of a verbose call is fenced inline (`<untrusted n="..">..</untrusted>`) exactly as in the text. `resource_link`
entries (`plangraph://node/...`) carry the bulk detail: the nodes of a `graph` answer and the ready tasks of `flow`. `detail` is `concise` (default) or `detailed`.
The server `instructions` (1,500 characters at most) lead with search keywords.

## History answers: `deployments` and `changes`

Two tools answer from the history tier (the rows `plangraph ingest source` loaded), not from the plan. Each runs one form of `trace` and returns its text; `docs/QUERY.md` (sections "Deployments of an app" and "Changes of a repository over a period") describes the answers line by line.

| tool | argument | meaning |
|---|---|---|
| `deployments` | `app` (required) | a resource id, such as `azure:<subscription id>/<app name>`, or the name of one app; at most 300 characters |
| | `verbose` | `true`: the newest 100 records instead of 10, and the `--json` data as `structuredContent.data` |
| `changes` | `repo` (required) | a repo id, such as `azure-devops/<org>/<project>/<repo>`, or the name of one repository; at most 300 characters |
| | `since` (required) | first day of the period, `YYYY-MM-DD`, counted in UTC |
| | `until` | last day of the period, `YYYY-MM-DD`; default today |
| | `verbose` | `true`: the newest 100 commits and 100 pull requests instead of 15 each, and the data |

- **How old the data is.** The last line of every answer is `refreshed:`, with the last run of each source the rows come from: `azure` and `ado` for `deployments` (the records, and the pipeline runs they are matched against); `git` and the source of the repository's host (`ado` or `github`) for `changes`. A source reads `<name> 2026-12-27T05:12Z (full run)`, with `delta` for a run that read only what changed and `, N errors` when that run reported errors, or `<name> never refreshed` when it never ran. The line is also printed when nothing was found, so "no record" can be told from "never loaded". A run limited with `--unit` counts as the last run of its source: the line states when the source last ran, not that every unit was read then.
- **Bounded.** 10 deployments, or 15 commits and 15 pull requests, newest first (100 with `verbose`); the counts in the first line are exact, and one line `... N more ...` says what was left out. Every line is cut to a fixed width, the short answer is at most 40 lines, and the server cuts any tool text at 256 KB.
- **People are person ids** (`person:<slug>`), as in `trace`; no name or address is printed. Text from the sources is untrusted: every angle bracket in it is replaced and it stays on its own line, so it cannot open or close a fence. In the `changes` answer, commit subjects, pull request titles and target branches are also inside an inline `<untrusted n="...">` fence, in the text and in the verbose data; the tool and branch names of the `deployments` answer are not fenced.
- **Nothing found is an answer**, not an error: `isError` is false and `structuredContent` is `{ key, exit: 1 }` (`key` is the `app` or `repo` as given). A name that several apps or repositories have is answered with their ids. A bad argument (no `since`, a date that is not a calendar day, an unknown argument) is `isError: true` with one fixed line, and no command runs.
- **Read-only.** Both read the index and write nothing (`test/history-answers.test.ts` compares every file of the graph directory before and after). A stale index is refused like every reader: the answer is then the one line that says to run `plangraph maintain build`.

`graph`: `key` is a ticket key or a canonical `pg:<type>/<id>` URI (a bare id of another node type must be given as the URI; this also
keeps every non-graph node id out of reach). `rel` is known relation names, comma separated; `depth` is 1 to 20.
The result carries the command's text, then `structuredContent` (`{ key, exit }`; with `detail: detailed` also `data`, the `--json` data of the same
call, at most 500 nodes) and up to 10 `resource_link` entries (`plangraph://node/...`) for the nodes reached. `graph` runs a second time only to
name those nodes; when that run does not give the envelope, the text stands alone.

## Approval tools (they write, behind a prompt on every call)

Five tools perform the gated actions of the `plangraph setup` commands themselves: `trust_site`, `connect_site`, `approve_alias`, `init_workspace` and `apply_hardening` (`src/mcp-consent.ts`). Each `tools/list` entry carries `"_meta": { "anthropic/requiresUserInteraction": true }`. Claude Code documents what that does (https://code.claude.com/docs/en/mcp#require-approval-for-a-specific-tool, read 2026-12-16): it "shows that tool's permission prompt on every call Claude makes, even in `acceptEdits`, `auto`, and `bypassPermissions`", offers no "don't ask again", allow rules do not skip it, a hook's `allow` does not skip it (hooks reference), a mod's `tool.check` approval does not skip it (permissions reference, 2.1.292 and later), and in `dontAsk` or a `-p` run with nobody to answer, "Claude Code denies the call instead". So the prompt on the call is the consent: no token file and no hook are involved. Inside Claude Code their names are `mcp__plugin_plangraph_plangraph__<tool>`.

They are served when `PLANGRAPH_CONSENT_TOOLS` is `on`. The plugin's `mcp/servers.json` sets it, so a plugin install has them whether the read-only option `mcp` is on or off, and with no graph directory too (`init_workspace` makes one; the other tools say what they need). A server you add by hand lists them only with `PLANGRAPH_CONSENT_TOOLS=on` in its environment. With the option `mcp` off the server answers `initialize` with the one "is off" line plus one line naming the approval tools, and `tools/list` holds only the five.

| tool | input (all strings; nothing else accepted) | what it runs (the CLI's own function) |
|---|---|---|
| `trust_site` | `site`: one canonical target, `jira:HOST`, `confluence:HOST/SPACE`, `github:OWNER/REPO`, `ado:ORG`, `azure:GUID`, `entra:GUID` | `src/commands/trust.ts` `trustSite`, as `plangraph setup trust SITE` |
| `connect_site` | `site`, `folder`; for `jira:` also `alias`, `jql`, optional `email_env` with `token_env` (variable NAMES) | `src/commands/connect.ts` `connectSite`, as `plangraph setup connect ...` |
| `approve_alias` | `alias`, `folder` | `src/commands/plan.ts` `approveAliasHere`, as `plangraph setup doctor --fix --alias NAME` |
| `init_workspace` | `folder` | `src/commands/plan.ts` `init` with `--workspace`, as `plangraph setup init --workspace` |
| `apply_hardening` | `settings_file`: must be `<account home>/.claude/settings.json` | `src/commands/harden.ts` `applyHardening`, as `plangraph setup harden --apply` |

How a call is checked, before anything is written:

- The input names what is granted, so the prompt can show it: the canonical site, the repository folder, the alias, the settings file. The server never widens it: a `site` must be exactly its canonical spelling (a lower-case host, no trailing dot, no `:443`), one target of a known system with no wildcard, URL, space, backslash, path or query (`jira:*`, `jira:https://...`, `jira:host/x`, `jira:host?x`, `evil:host` are refused).
- `folder` must be the absolute, normalized path of the repository the server serves (`PLANGRAPH_PROJECT_DIR`, which the plugin sets from `${CLAUDE_PROJECT_DIR}`, else the server's working directory, resolved to its repository root); `..`, a relative path, a trailing separator, another directory or a file are refused.
- Unknown or missing fields, a non-string, an empty value, a value over its cap (site 300, alias 32, jql 2,000, names 64, paths 4,096 characters), a control or bidirectional character, or arguments over 8 KiB are refused.
- The command code then recomputes what it is about to do from its own parsed input (the same consent action string the token path binds, `src/commands/shared.ts` `promptApprover`) and refuses unless it is exactly what the tool input named. Inside Claude Code the config directory must be the fixed one, as for the token path.
- A refusal is a tool result with `isError: true` and a fixed message (`invalid arguments: ...; nothing was written`) that never repeats the value. A failed action returns the command's own error lines. No tool reads a credential or returns a secret: Jira takes variable NAMES, and a value that looks like a token is refused and not written.
- Each tool is idempotent: a second identical call changes nothing and says so.

The server is a local stdio server and runs outside the Bash sandbox ("Command hooks and local MCP servers run outside the sandbox, with the same access you have", https://code.claude.com/docs/en/sandboxing), so it can write `~/.config/plangraph` where a sandboxed `plangraph setup trust` cannot claim its token. When the CLI meets that case (the token directory is not writable: `EPERM`, `EACCES`, `EROFS`), or runs inside Claude Code with no token, its refusal names the tool with its input and the exact command for a terminal outside Claude Code.

Tested here: `test/mcp-consent.test.ts` (in process: every tool, idempotence, hostile input) and `test/mcp-consent-stdio.test.ts` (the real server process over stdio: `initialize`, `tools/list` with the flag, `tools/call` against a temporary config directory, refusals, a repeat). Not tested here, because it needs Claude Code itself: that the prompt appears in every mode, that it shows the input, and the data directory question. The checklist to verify them by hand is in [INTEGRATIONS.md](INTEGRATIONS.md), section Verify the MCP approval tools.

Cost: with tool search (the Claude Code default) only the five names load at session start ("Only tool names and server instructions load at session start", mcp reference); without it the definitions load up front (the approval rows of the table below). Their own bound is 2,700 characters (`test/mcp-consent.test.ts`, `test/bench-mcp.ts`); the read-only `tools/list` bound below is measured without them and is unchanged.

## Resources (read only)

`resources/templates/list` gives `plangraph://node/{type}/{id}` and `plangraph://graph/{type}/{id}{?rel,depth}`. `resources/read` returns
the same text as `plangraph graph pg:<type>/<id>` (node form: depth 1; graph form: `--rel` and `--depth`) as `text/plain`.
`resources/list` is always empty (bounded) and there are no subscriptions. `{id}` is percent-encoded exactly as
`encodeURIComponent` writes it, one spelling per node; `{type}` is a node type; the id follows the graph id rule. A URI outside this
grammar (other scheme or path, wrong encoding, unknown or repeated query key, `rel` or `depth` out of range, a query on the node form)
gets -32602 "resource URI is not in the grammar"; a node that is not in the graph gets -32002 "resource not found". Both messages are
fixed and never repeat the input. The `tools/list` reply is bounded at 4,000 characters (currently 3,860; 3,500 and 3,497 before `impact`; 2,700 and 2,659 before `deployments` and `changes`) (`test/bench-mcp.ts` and `test/mcp-tools.test.ts` fail above it).

Not exposed: `--jira FILE` (a path), `--dir`, `--json`, and every command that writes. The bulk forms `plangraph status --ready --person NAME
--sprint N` and `plangraph try --relieve NAME --sprint N` are read-only and bounded, but they are CLI-only on purpose: adding their
arguments would raise the up-front tool-definition cost every MCP session pays (the table below).

A call runs the same command through the CLI runner (`src/cli.ts`) with a collecting output, so fencing of untrusted text, output
sanitization, the 40-line bound, the stale-index refusal and the error lines are the CLI's own. The result is one text item: the command's
stdout lines, then its stderr lines (as `plangraph ... 2>&1` would print them in that order), cut at 256 KiB with a marker line.
`isError` is true only for exit codes 2 and up (usage, data, environment, refused); `NOT READY` and a `NO:` dry run are answers (exit 1),
not errors.

## Safety

- Arguments are checked against fixed shapes before anything runs: `key` is a Jira key (`ABC-123`) or a superpowers key
  (`sp:<plan>/<task>`); `to` is a person name (letters, digits, space, `. _ ' -`, at most 80, starting with a letter or digit); `sprint`
  is a whole number from 0 to 100000; flags are JSON booleans. Any other property, including `__proto__`, is refused. A bad argument
  returns `isError: true` with a fixed message that never repeats the value.
- The argv is built from a fixed list: the command name, `--to=`/`--sprint=` with the checked value, the allowed flags, then `--` and
  the key. `--write`, `--apply-plan`, `--jira` and `--dir` cannot be built (checked twice). No shell, no paths from arguments.
- Read-only: no read-only tool writes (the approval tools are the writers, section Approval tools). `test/mcp.test.ts` hashes the whole fixture repository before and after a session of every tool,
  `try` included, and finds it byte-identical; it also checks that nothing appears in HOME.
- No network: none of the MCP tools fetches (`ingest fetch` and the Azure, Jira and GitHub readers are not tools). A command never reads stdin (stdin is the protocol stream; commands get an empty one).
- One message line may be at most 1 MiB; a longer one is answered with one error and skipped up to its newline without being kept.
  Messages are handled one at a time, in order, and input is only read after the previous chunk is answered, so memory stays bounded.
- Rate limiting: the spec says servers MUST rate limit tool invocations. Calls here are sequential and local (tens of milliseconds);
  there is no other limit.

## Protocol

Hand-written JSON-RPC 2.0, no SDK, no runtime dependency. What it does, and where each behavior comes from:

| behavior | source |
|---|---|
| stdio: one JSON-RPC message per line, no embedded newlines, nothing but MCP messages on stdout, nothing logged on stderr | spec 2025-06-18 basic/transports, verified |
| No Content-Length framing (that is LSP). A `Content-Length:` line is invalid JSON and gets a parse error | spec: stdio messages are newline-delimited, verified |
| `initialize`: echo the requested version if supported (2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05), else answer 2025-11-25 | spec 2025-06-18 basic/lifecycle "Version Negotiation", verified |
| capabilities `{ tools: { listChanged: false }, resources: { subscribe: false, listChanged: false } }`, serverInfo name and version, `instructions` (under 1,500 characters, search keywords first) | spec lifecycle and server/tools, verified; how Claude Code truncates or uses `instructions` is unverified |
| `ping` answered with `{}` at any time, also before `initialize` | spec basic/utilities/ping, verified |
| `tools/list` with every tool, no pagination (a `cursor` is refused with -32602) | spec server/tools, verified; the cursor refusal is our choice |
| `tools/call`: unknown tool -32602; argument problems as a tool result with `isError: true` | spec server/tools and 2025-11-25 changelog (SEP-1303), verified |
| Text first, then `structuredContent` conforming to the tool's `outputSchema`; `resource_link` for bulk detail; `readOnlyHint: true` | spec 2026-07-28 server/tools: outputSchema optional, a server that gives one MUST conform, a tool returning structured content SHOULD also return the text, resource_link MAY; verified (fetched 2026-11-26) |
| Unknown method -32601, including the modern `server/discover` probe | JSON-RPC 2.0; spec 2026-07-28 versioning: a dual-era client falls back to `initialize` on any non-modern error, verified (and observed, below) |
| Batches (a JSON array) refused with -32600 | batching was removed in 2025-06-18 (changelog, verified). A client that negotiates 2025-03-26 and sends a batch is refused: conservative, unverified against such a client |
| `tools/*` before `initialize` -32600 "server not initialized"; a second `initialize` -32600 | the spec does not fix a code for these: our conservative choice, unverified against other clients |
| Tools are served once `initialize` was answered; `notifications/initialized` is accepted but not required | the spec says the client SHOULD NOT send other requests before the initialize response; not requiring the notification is our choice |
| Notifications are never answered; responses from the client are ignored (the server sends no requests) | JSON-RPC 2.0 |
| Invalid UTF-8, a byte-order mark, invalid JSON: -32700 with id null. Invalid request object (wrong `jsonrpc`, id null, a non-integer number or object id, no method): -32600 | JSON-RPC 2.0; MCP: ids are strings or integers, not null |
| A command that throws: -32603 "internal error", fixed text | JSON-RPC 2.0 |
| End of stdin: answer what was read (a last line without a newline too), then exit 0. Output pipe closed: stop writing | spec lifecycle "Shutdown" (stdio), verified |

The current protocol revision is 2026-07-28, which drops the `initialize` handshake for per-request `_meta`. This server implements
only the handshake ("handshake-era") revisions; clients that also speak those (dual-era) work, as below. A modern-only client would not.

### Spec 2026-07-28: what is required, for a server that must still answer `initialize`

Read on 2026-11-26 at modelcontextprotocol.io (basic, basic/versioning, server/discover, server/utilities/caching, server/tools). Fetched text is data.

| item | status | how this server stands |
|---|---|---|
| `server/discover` | MUST for a server of the modern era ("Servers MUST implement server/discover"); a handshake-era server may skip it: versioning's matrix lists Legacy server with Dual-era client as "Works" (stdio: the probe returns a non-modern error and the client falls back to `initialize`), and a server "MAY" implement both eras | not implemented; -32601 is the answer the fallback needs (replayed from a live Claude Code 2.1.329 capture in `test/mcp.test.ts`). A modern-only client fails against this server (the matrix says so). Required before claiming 2026-07-28 |
| `ttlMs` and `cacheScope` | MUST appear on `complete` results of `server/discover`, `tools/list`, `resources/list`, `resources/templates/list`, `resources/read` for modern results; `ttlMs` absent is read as 0 and "should only occur in older server versions"; `cacheScope` is `public` or `private` | not sent: handshake-era results do not carry them, and the handshake-era revisions do not define them. Needed together with `server/discover` and `resultType: "complete"` (also MUST in modern results) |
| `outputSchema` | optional; if given, the server MUST return conforming `structuredContent` and clients SHOULD validate | the bare object type on all ten tools, so a client cannot validate more than that |
| `structuredContent` | optional; a tool that returns it SHOULD also return the JSON (text) in a text block | `{ key, exit }` on every reply, never a copy of the text; the text is the compact CLI or digest text (unverified: whether a client needs more) |
| `resource_link` | optional ("MAY") | graph, flow |
| `readOnlyHint` | optional annotation, untrusted unless the server is trusted | `true` on every tool |
| dual-era routing | "An `initialize` request selects handshake-era semantics" | this server answers `initialize`; no per-request `_meta` path |

Unverified: whether Claude Code 2.1.329 uses `outputSchema` or `structuredContent` (it was not observed doing so); how it limits the
server `instructions`; whether `${user_config.mcp}` is substituted for a plugin loaded by the 2.1.329 CLI (the plugins reference documents it for
MCP `env`, and `claude plugin validate` checks it from 2.1.281); the server also reads `CLAUDE_PLUGIN_OPTION_MCP`, so it does not depend on that substitution alone.

## Verified against a live client

The observations below were made on 2026-11-22 with an off-by-default package of four tools and no bundling. They were not repeated for the bundled
`.mcp.json`, the tools or the `mcp` option (unverified); `claude plugin details` lists one MCP server for the plugin.

Claude Code 2.1.329 (the native CLI), in an isolated config (`CLAUDE_CONFIG_DIR` and `HOME` set to a temporary directory), 2026-11-22:

- Default plugin install (`claude plugin marketplace add <checkout>`, `claude plugin install plangraph@plangraph-marketplace`,
  `claude plugin details plangraph`): `MCP servers (0)`, always-on cost `~630 tok`, the same before and after this change.
- Opt-in: `claude mcp add plangraph -- <script>` in a scratch git repository, then `claude mcp list` and `claude mcp get plangraph`:
  `✔ Connected`. A tee wrapper logged the exchange: Claude Code first sent `server/discover` (protocol 2026-07-28), got -32601, fell back
  to `initialize` with `protocolVersion` 2025-11-25, which was echoed, then sent `notifications/initialized` and `tools/list` and got the
  three tools. `test/mcp.test.ts` replays that exact sequence.
- The `.mcp.json` snippet above, placed in a scratch repository: `claude mcp list` and `claude mcp get plangraph` read it as a project-scope
  stdio server, `⏸ Pending approval` (approval is interactive and was not given there).
- `claude --help` lists `--mcp-config` and `--strict-mcp-config` as described above.

Then, in a logged-in Claude Code 2.1.329 session with the server opted in (an owner-run session, not part of the automated tests):

- Claude Code DEFERS the MCP tool definitions and loads them on demand: the model's first step was a `ToolSearch` select of the three
  `plangraph` tools, and only then did it call them. The definitions are not in the context up front.
- A model made the tool calls: a 5-turn session made 3 correct calls and cost $0.046 in total (as reported by Claude Code).

Still not verified: how many tokens the deferred entry (the tool names listed for `ToolSearch`) costs before the first use; how Claude
Code shows the tool text to the model, byte for byte; whether deferral happens in every configuration (other Claude Code versions,
settings that turn tool search off, sessions with few tools); a comparison of that session against the same questions through the CLI;
and any other MCP client.

## Token cost (measured, with limits)

`node test/bench-mcp.ts` (2026-11-28; approval tool rows 2026-12-16; the rows of `deployments` and `changes` 2026-12-28). The plan is the token benchmark's synthetic one (test/bench-tokens.ts: 1400 tickets). Of its questions, the ones that `ticket` answers are measured against the CLI; `try` has no benchmark question, so one dry run is listed for size only.

<!-- MCP-BENCH:START -->
Tokenizer: est tok = ceil(chars/4) x 1 (test/token-calibration.json, unverified). Bytes are exact.

| up-front item | bytes | est tok |
|---|--:|--:|
| tool definitions (JSON of the 10 tools) | 3816 | 954 |
| - try | 498 | 125 |
| - ticket | 368 | 92 |
| - graph | 467 | 117 |
| - status | 453 | 114 |
| - flow | 299 | 75 |
| - check | 256 | 64 |
| - forecast | 266 | 67 |
| - deployments | 369 | 93 |
| - changes | 467 | 117 |
| - impact | 362 | 91 |
| tools/list reply line | 3860 | 965 |
| initialize reply line | 667 | 167 |
| approval tool definitions (JSON of the 5 tools, listed when PLANGRAPH_CONSENT_TOOLS=on) | 2556 | 639 |
| - trust_site | 496 | 124 |
| - connect_site | 663 | 166 |
| - approve_alias | 503 | 126 |
| - init_workspace | 461 | 116 |
| - apply_hardening | 427 | 107 |

| # | call | cli bytes | mcp text bytes | same text | reply line bytes | wrapper bytes | cli est tok | reply est tok |
|--:|---|--:|--:|:-:|--:|--:|--:|--:|
| 1 | ticket {"key":"T-700"} | 1858 | 1858 | yes | 2060 | 202 | 464 | 514 |
| 15 | ticket {"key":"T-1200"} | 1458 | 1458 | yes | 1644 | 186 | 364 | 410 |
| 21 | ticket {"key":"T-20"} | 2069 | 2069 | yes | 2284 | 215 | 518 | 571 |
| 22 | ticket {"key":"T-99999"} | 15 | 15 | yes | 152 | 137 | 4 | 38 |
| try (no bench question) | try {"key":"T-700","sprint":3} | 508 | 508 | yes | 643 | 135 | 127 | 161 |
| | total | 5908 | | | 6783 | 875 | | |
<!-- MCP-BENCH:END -->

The `tools/list` reply stays under the 4,000-character bound (`test/mcp-tools.test.ts`, `test/bench-mcp.ts`). The bound was 2,700 for seven tools; `deployments` and `changes` cost 369 and 467 bytes, and the bound went to 4,000 when `impact` was added (363 bytes).

Reading it:

- Up front: about 965 est tok of tool definitions (ten tools with output schemas; the `tools/list` reply line of the table) per session on a client that loads them eagerly, against 0 for the CLI (whose cost is
  the card and the skill descriptions, paid either way). Claude Code 2.1.329
  was seen to defer them (above): it pays a short entry until the model selects the tools with `ToolSearch`, then the definitions of
  the selected tools. The size of that entry is not measured here; the table is the eager-client cost.
- Per call: the answer text is the same bytes as the CLI. How much of the JSON-RPC envelope a client shows to the model is client-specific and not measured.
- Not measured: success rate, turns, or total session tokens with a real model. That is what the owner-run evals decide.
