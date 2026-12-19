# What runs on its own

Install is the only setup. This page lists what plangraph does without a request, what it does not do, and how to stop each part. It never asks you to switch an option on. Sources: `docs/INTEGRATIONS.md` (hooks, refresh, CI), `docs/MCP.md` (the MCP server), `docs/BENCHMARK.md` (why injection stays dark until it is measured).

## Automatic, no user action

| What | When |
|---|---|
| A local graph is created in `<root>/.plangraph/` (plus one `plangraph-local` block in `.git/info/exclude`, so `git status` stays clean) | The first time a git repository with module signals is opened |
| The SessionStart card | Once per session, for every graph |
| Intent facts in the prompt | Only above the size rule |
| Refresh after git commands run by Claude | Asynchronous, fingerprint-driven |
| Fingerprint check | On every prompt; nothing runs when the fingerprint is unchanged |
| The subagent card | When a subagent starts |
| Rebuild of generated documents (`plangraph docs build --auto`) | After `plangraph ingest fetch`; only documents that exist, never a hand-edited region |

## Not automatic

- A tracker fetch stays explicit, or Claude does it through a connector you already have.
- The status line is not used (the VS Code extension does not render it).
- `FileChanged` is unverified in VS Code.
- Git hooks are optional (`plangraph setup githooks`, only when you ask for it).

## The injection rule

The card is injected once per session for every graph. Intent facts are injected only above the size rule (150 tickets, and 5 modules or one finished sprint). Both are on under `auto` (`INJECT_VALIDATED` in `lib/bootstrap/policy.ts`): the owner decided to ship them on. The benchmark of `docs/BENCHMARK.md` measured it twice. On a 30-ticket graph that a plain document reads in one call, every injection was useless or harmful, which is why the intent facts keep the size rule. On a real 1,518-ticket graph the injected prompt-hook facts gave the same accuracy with about 55 percent fewer input tokens than the baseline (one plan, one repeat, the card not included). Set the plugin option `card` or `prompt_hook` to `off`, or use any kill switch below, to turn the injection off.

## Kill switches

Any one of these stops the automatic parts:

- the plugin options `activation`, `auto_refresh`, `card`, `prompt_hook` set to `off`;
- the environment variable `PLANGRAPH_AUTO=off`;
- a file `~/.config/plangraph/auto` containing `off`;
- a file `<root>/.plangraph-off`;
- the environment variable `CI` being set.

`plangraph setup doctor` prints every `automation:` line: what is on, whether a kill switch is active and which one.

## Optional: a ticket key in every commit

An explicit key (`ECO-123`) in a commit message is the only reliable link from a ticket to code. `plangraph setup githooks --commit-msg` writes a `commit-msg` hook into `.githooks/` (enable it as the command prints). When the message names no key it prints one line saying which forms are accepted and how to add one, then follows `commit_key.mode`: `warn` (default, the commit goes on) or `block` (the commit stops). The hook reads `config.json` only: no network, no model. It does nothing when `plangraph` is not on the PATH, when `CI` is set, or on any error of its own; only the refusal of `block` stops a commit. An existing `.githooks/commit-msg` that differs from the template is kept, and `setup uninstall` removes only an unmodified one.

```json
{ "commit_key": { "pattern": "\\b(?:ECO|WEB)-[0-9]+\\b", "mode": "warn", "exempt": ["^WIP"], "min_share": 0.8 } }
```

- `pattern`: a regular expression (checked for safe backtracking). Default: the `project_keys` of `config.json` as `\b(?:ECO|WEB)-[0-9]+\b`, else `[A-Z][A-Z0-9]+-[0-9]+`.
- `exempt`: regular expressions tested on the subject, added to the built-in ones (merge, revert, `fixup!`/`squash!`/`amend!`, `chore(deps):` style).
- `min_share`: a number above 0 and up to 1, read only by the report below.

`plangraph check --commits [RANGE]` is read-only. It prints the share of non-exempt commits that name a key, the count per author and the first unkeyed subjects. The default is the last 200 commits of the current branch; give `main..HEAD` for a range. It exits 1 only when `min_share` is set and not met, so run it before and after turning the hook on.

## Undo the local graph

Delete the `.plangraph/` directory and the `plangraph-local` block of `.git/info/exclude`. Nothing else was written.

## Consent

Nothing that git tracks is ever written without a yes. The local graph lives in the git-excluded directory only. `plangraph setup init` adopts it into git after a yes.

## Optional: a periodic tracker fetch

For a graph that should follow its tracker while no session is open, schedule `plangraph ingest fetch` with the operating system's own job runner (launchd, cron or a systemd timer) in the repository root. This is the owner's choice; plangraph installs no job.
