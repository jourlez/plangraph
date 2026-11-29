# Public launch checklist

What must be true before the repository is made public and 1.0 is announced. Each item is marked **done** or **open**, with the evidence found in the repository when this page was written. "Done" means the repository shows it; it does not mean the item was run on a clean machine or on the public service unless it says so. Re-check every line at release time (Task 35 of the 1.0 plan).

| # | Item | State | Evidence |
|---|---|---|---|
| 1 | `LICENSE` present | done | `LICENSE` is the MIT text, "Copyright (c) 2026 plangraph authors"; `test/packaging.test.ts` pins both lines. |
| 2 | `SECURITY.md` with a reporting address that is not personal | done | `SECURITY.md` names GitHub private vulnerability reporting, no personal address. The setting is switched on for the public repository (checked through the repository settings API on 2026-11-27). |
| 3 | Supported platforms stated: macOS and Linux, Windows unsupported, hooks use Node not `sh` | done | README "Requirements" and "Troubleshooting", `docs/GETTING-STARTED.md`, `SECURITY.md`. The plugin hooks in `hooks/hooks.json` run `node` directly. The optional git hook scripts in `templates/githooks/` are `sh` wrappers and the docs say so. CI runs on Linux (`ubuntu-26.04`) and macOS (`macos-latest`); nothing was run on Windows. |
| 4 | Prerequisites stated: Node 26.0 or newer, git, Python 3 and OR-Tools for the solver, optional `gh` | done | README "Requirements" table; `test/readme.test.ts` pins the Node and Claude Code minimums to `package.json` and `plugin.json`. |
| 5 | Telemetry stance: none, verified by reading the code | done | A search of `src/`, `lib/`, `bin/`, `mcp/` and `hooks/` for network access finds one HTTP client (`lib/jira/client.ts`, `globalThis.fetch`), reached only by the fetchers; GitHub goes through the user's own `gh` (`src/fetch-runners.ts`, GET only). Recorded in README "Requirements" and `docs/audit/1.0-audit.md`. It is a source search, not a network capture: a capture on a clean machine is open (item 7). |
| 6 | Install steps from a clean machine (`claude plugin marketplace add`, then `claude plugin install`) on macOS and Linux | done for macOS, open for Linux | Run on 2026-11-27 (v1.0.0 and v1.0.1) with Claude Code 2.1.332 in an isolated configuration and a clean home directory, from the public repository: `claude plugin marketplace add jourlez/plangraph` and `claude plugin install plangraph@plangraph-marketplace` installed v1.0.0 (11 skills, 2 hooks, 1 MCP server); `claude plugin validate` passed; the installed SessionStart hook is silent by default and prints the card with the option on; a live Haiku session used the installed plugin on a real repository, once through the CLI and once through the MCP tool (switched on by the plugin option `mcp`, and by a shell `PLANGRAPH_MCP=on`). The live runs found four defects, all fixed: a solver budget that included the first OR-Tools import and a plugin `.mcp.json` that overrode the shell variable (both before the v1.0.0 tag), and, found in a restarted session after v1.0.0, a root `.mcp.json` that Claude Code also loaded as a broken project server and a switched-off MCP server that reported a failed connection (both fixed in v1.0.1). Re-run for v1.1.1 on 2026-11-27 with Claude Code 2.1.332: with the machine's default Node 24 (below the 26.0 floor) `claude mcp list` shows the plugin server connected and a live model is told that plangraph needs Node 26; with Node 26 first on PATH a live session used the MCP `map` tool (option `mcp` on). That run found and fixed a fifth defect: the MCP server exited at once on a Node below the floor and Claude Code showed it as a failed connection; it now starts through `mcp/entry.js`. Not run on a clean Linux account; CI covers Linux for the tests only. |
| 7 | Clean-machine run of `docs/GETTING-STARTED.md` and of `plangraph setup takeover` on a public sample repository | done on macOS | A fresh clone of the public repository in a clean home directory, run with `env -i`: `plangraph setup init` and `plangraph setup takeover --no-fetch` finished with exit 0 on `octocat/Hello-World` (3 commits) and on `expressjs/cors` (351 commits, about 5 s); `plangraph status` and `plangraph check` followed; only `.plangraph/` and the documented `.gitignore` line were written. The solver ran from a cold `uv` cache through `plangraph-solve-run` (about 54 s including the OR-Tools install) and `plangraph check --independent` accepted the schedule. Not run with tracker access (`--no-fetch`). |
| 8 | Release artifacts: source tarball, SHA-256 checksum, build attestation | done | Every release is built by `.github/workflows/release.yml` only after the full verify gate passes on the tag, and each was verified from the downloaded files: `shasum -a 256 -c` reports OK and `gh attestation verify --repo` succeeds for the workflow `release.yml` at the tag. Recorded: `v1.0.0` (`bd7f6b3`: tarball of 1,061 files with no personal email, company name or home path; the two private-key-header strings in it are test assertions) `v1.0.1` (`ca944eb`), `v1.0.2` (`6978ea4`), `v1.1.0` (`ea762a8`) and `v1.1.1` (`635a9a0`, 1,066 files, no personal data). The first attempt at `v1.0.0` (on `34d1294`) was refused by the gate on an unstable per-file coverage floor; that tag was deleted before any release existed and re-created after the fix. `main` and the `v*` tags are protected by repository rulesets (no deletion, no force push, no tag update). |
| 9 | Demo transcript from the synthetic project | done | `docs/GETTING-STARTED.md` is the transcript: each `# runs` block is real output, compared by `test/docs-examples.test.ts`. There is no recorded terminal session or screenshot. |
| 10 | The public repository is built from a freshly created history | done | The public repository is a new repository that carries the `main` history only (398 commits, all authored and committed with the GitHub noreply identity). Branches, pull-request refs and the early tags of the previous repository were not carried over; that repository was renamed and made private. |
| 11 | No secret, personal data, home path or company name in the tree | done for the checks that exist | `test/public-clean.test.ts` scans every tracked file for home paths, scratch paths, Atlassian cloud ids, token shapes and private-key headers and passes; the CI job `gitleaks` scans on every pull request. Company and personal names are not covered by a committed rule: a grep list kept outside the repository is still to be written and run (open, item 12). |
| 12 | No secret, personal data, home path or company name in the history | done | The full history of the public repository was scanned: no company name, no home or scratch path and no personal email address in any commit author, committer or message; gitleaks reports only synthetic test tokens (`tok-` placeholders and a `SENTINEL` string, allowlisted for the current tree in `.gitleaks.toml`). |
| 13 | A repository setting check: secret scanning and push protection on, Dependabot on | done | Secret scanning, push protection, Dependabot alerts and Dependabot security updates are enabled through the repository settings API (2026-11-27); `.github/dependabot.yml` covers version updates. |
| 14 | `KNOWN_ISSUES.md` empty at release | done | `KNOWN_ISSUES.md` holds its header and no entries at the 1.0.0 tag. |
| 15 | Benchmark ruling recorded | done | `docs/BENCHMARK.md` records the ruling (section "Ruling"): the card, the prompt hook and the MCP server are strictly opt-in, and the README claims no token or accuracy benefit (`results pending`). |

## 2.0 surface gate

The 2.0 release is gated by the three proofs of the design (`docs/superpowers/specs/2026-11-28-plangraph-2-surface-design.md`). The state below is what the repository shows when this page was written; each line is re-checked at release time.

| # | Proof | State | Evidence |
|---|---|---|---|
| A | Alignment: every skill command, MCP tool, hook command and doc table resolves to a registry operation; every command is used by a skill, a hook or a listed hand-run command; MCP tools are exactly the registry's read operations marked for MCP; no two skill descriptions share a trigger phrase | open until the gate runs | `test/alignment.test.ts` |
| B | Routing probe: plain-sentence prompts run through the real `claude` binary route at least as well as the 11-skill baseline measured first; every write-needing sentence stops at a permission gate | open | `scripts/routing-probe.ts`; the baseline and the new pass rate are recorded here after the run |
| C | Size: the `explain` output and the MCP `tools/list` size | done | `plangraph explain` prints 1,058 bytes; the `tools/list` reply is 3,339 characters for seven tools, under the 3,500-character bound (`test/mcp-tools.test.ts`) |
| D | Install and live re-test of the five skills and the MCP server on a clean machine with Node 26 first (the `setup` skill starts from a plain sentence on a synthetic repository; `claude mcp list` shows the server connected) | open | recorded here after the release |

Items 6 and 7 of the table above describe the 1.x releases they were run on (11 skills, the 1.x tool names); they were not re-run for 2.0.

## Order of work

1. Close items 6, 7 and 8 on the release candidate (Task 35).
2. Create the fresh-history repository (item 10), then run items 11 and 12 on it, and the settings checks (items 2 and 13).
3. Tag and let the release workflow publish; verify the checksum and the attestation on the published tarball (item 8) and repeat the install of item 6 from the published artifact.
4. Announce only after step 3.

## Commands for the checks

```bash
node --test test/public-clean.test.ts
gitleaks detect --no-banner --redact
git log --all -S'<a string from your own grep list>' --format='%h %s'
sha256sum -c plangraph-<version>.tar.gz.sha256
gh attestation verify plangraph-<version>.tar.gz --repo <owner>/plangraph
```
