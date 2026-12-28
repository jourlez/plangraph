# First-release checklist

What must be true before the repository is made public and the first release is announced. Each item is marked **done** or **open**. "Done" means the repository itself proves it (a file, a workflow or a test that passes); anything that needs a clean machine, the public service or the repository settings is **open** until it has been run and recorded here at release time.

| # | Item | State | Evidence |
|---|---|---|---|
| 1 | `LICENSE` present | done | `LICENSE` is the MIT text, "Copyright (c) 2026 plangraph authors"; `test/packaging.test.ts` pins both lines. |
| 2 | `SECURITY.md` with a reporting address that is not personal | open | `SECURITY.md` names GitHub private vulnerability reporting and no personal address (done). The repository setting that switches private reporting on is open: check it in the public repository's settings. |
| 3 | Supported platforms stated: macOS, Linux and Windows (with Git for Windows), hooks use Node not `sh` | done | README "Requirements" and "Troubleshooting", `docs/GETTING-STARTED.md`, `SECURITY.md`. The plugin hooks in `hooks/hooks.json` run `node` directly. The optional git hook scripts in `templates/githooks/` are `sh` wrappers and the docs say so. CI runs on Linux (`ubuntu-26.04`) and macOS (`macos-latest`); nothing is run on Windows. |
| 4 | Prerequisites stated: Node 26.0 or newer, git, Python 3 and OR-Tools for the solver, optional `gh` | done | README "Requirements" table; `test/readme.test.ts` pins the Node and Claude Code minimums to `package.json` and `plugin.json`. |
| 5 | Telemetry stance: none, verified by reading the code | done as a source search | A search of `src/`, `lib/`, `bin/`, `mcp/` and `hooks/` for network access finds two HTTP clients (`lib/jira/client.ts` and `lib/fetch/az.ts`, both `globalThis.fetch`), reached only by the fetchers; GitHub goes through the user's own `gh` (`src/fetch-runners.ts`, GET only); the Azure client takes its token from the user's own `az` and is bound to one trusted target by a proof (`docs/AZURE.md`). Recorded in README "Requirements". A network capture on a clean machine is open (item 6). |
| 6 | Install from a clean machine (`claude plugin marketplace add`, then `claude plugin install`) on macOS and Linux | open | The CI job `static` has a step that installs the plugin from the checkout and runs a first command with the installed plugin on Linux (`.github/workflows/ci.yml`). A hand run on a clean macOS account and a clean Linux account, with `claude plugin validate`, is open. |
| 7 | Clean-machine run of `docs/GETTING-STARTED.md` and of `plangraph setup takeover` on a public sample repository | open | Open: run both from a fresh clone in a clean home directory with `env -i` and record the commands and exit codes. |
| 8 | Release artifacts: source tarball, SHA-256 checksum, build attestation | open | `.github/workflows/release.yml` builds the tarball from a version tag on `main`, only after the full verify gate passes on the tag, publishes `plangraph-<version>.tar.gz` and its `.sha256`, and attests it with `actions/attest` (done). Open: tag the first release, then verify the checksum and `gh attestation verify` on the published files, and protect `main` and the `v*` tags with repository rulesets. |
| 9 | Demo transcript from the synthetic project | done | `docs/GETTING-STARTED.md` is the transcript: each `# runs` block is real output, compared by `test/docs-examples.test.ts`. There is no recorded terminal session or screenshot. |
| 10 | The public repository's history is free of secrets, personal data, home paths and company names | open | Open: scan the full history of the repository that will be made public (`gitleaks detect`, and `git log --all -S` with a grep list kept outside the repository). |
| 11 | No secret, personal data, home path or company name in the tree | done for the checks that exist | `test/public-clean.test.ts` scans every tracked file for home paths, scratch paths, Atlassian cloud ids, token shapes and private-key headers; the CI job `secrets` scans on every pull request (`.gitleaks.toml` allowlists only the synthetic test tokens). Company and personal names are not covered by a committed rule: a grep list kept outside the repository is still to be written and run. |
| 12 | A repository setting check: secret scanning and push protection on, Dependabot on | open | `.github/dependabot.yml` covers version updates (done). Secret scanning, push protection and Dependabot alerts are repository settings: check them in the public repository. |
| 13 | `KNOWN_ISSUES.md` empty at release | done | `test/known-issues.test.ts` requires `KNOWN_ISSUES.md` to list no entry at a release version. |
| 14 | Benchmark ruling recorded | done | `docs/BENCHMARK.md` records the ruling (section "Ruling"): the card, the prompt hook and the MCP server are strictly opt-in, and the README claims no token or accuracy benefit (`results pending`). |

## Surface gate

The release is gated by the three proofs of the design (`docs/DESIGN.md`) and a live install check. Each line is re-checked at release time.

| # | Proof | State | Evidence |
|---|---|---|---|
| A | Alignment: every skill command, MCP tool, hook command and doc table resolves to a registry operation; every command is used by a skill, a hook or a listed hand-run command; MCP tools are exactly the registry's read operations marked for MCP; no two skill descriptions share a trigger phrase | done | `test/alignment.test.ts` |
| B | Routing probe: plain-sentence prompts run through the real `claude` binary start the right skill, and every write-needing sentence stops at a permission gate | open | `scripts/routing-probe.ts` runs the sentence set against the real `claude` binary; the result for the release candidate is to be recorded here. |
| C | Size: the `explain` output and the MCP `tools/list` size | done | `plangraph explain` prints 1,661 bytes (checked against the measured size by `test/alignment.test.ts`); the `tools/list` reply is 3,497 characters for nine tools, under the 3,500-character bound (`test/mcp-tools.test.ts`; 2,659 under 2,700 for the first seven). |
| D | Install and live test of the five skills and the MCP server on a clean machine with Node 26 first (the `setup` skill starts from a plain sentence on a synthetic repository; `claude mcp list` shows the server connected) | open | Open: run on a clean macOS account and a clean Linux account. |

## Order of work

1. Close items 6, 7, 10 and the proofs B and D on the release candidate.
2. Run items 11 and 12 on the repository that will be made public, and the settings checks (items 2 and 12).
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

## Opt-in checks

Candidates only. The owner has not decided which of these are opt-in by design; until that is decided, none counts as an accepted skip in the release run. Each entry gives the test, the input it needs and how to run it.

| Test | Input | How |
|---|---|---|
| `test/solver.test.ts`: "the uv run fallback never executes a committed .venv/bin/python (uv 0.4.30 leg)" and "... the interpreter a committed .python-version names (uv 0.4.30 leg)" | `PLANGRAPH_TEST_UV_0430`, the path of a uv 0.4.30 binary | Install or download uv 0.4.30 (for example `uv tool install uv==0.4.30`), then `PLANGRAPH_TEST_UV_0430=<path to that binary> node --test test/solver.test.ts`. The test checks that the binary reports `uv 0.4.30`. |
| `test/openwolf-readthrough.test.ts`: "real-file smoke: a drifted real cerebrum.md and STATUS.md parse without throwing" | `OPENWOLF_REAL_DIR`, a real `.wolf` directory holding `cerebrum.md` | `OPENWOLF_REAL_DIR=<path to .wolf> node --test test/openwolf-readthrough.test.ts`. Needs a real directory from the owner. |

Other skips seen in the sandbox run that these two do not cover (read from the run log, not decided here): the timing and large-input tests behind `CI_SLOW=1` (twelve tests: `test/impact-timing.test.ts`, `test/blockers-one-timing.test.ts`, `test/graph-mem-perf-timing.test.ts`, `test/hardening-perf-timing.test.ts`, `test/history-git-timing.test.ts` and the 20,000-ticket test of `test/takeover.test.ts`. They run in the slow group: every test file that reads `process.env.CI_SLOW`, found by content (`node scripts/ci-tests.ts slow`), run alone and serially with `CI_SLOW=1` and no coverage by `npm run test:slow`, which `npm run validate` runs after `npm run test:coverage`, and by its own step of the CI slow job. The parallel runs (`npm test`, `test:coverage`, the unit job) never set `CI_SLOW`, so these tests skip there by design; `test/ci-tests.test.ts` pins this), two `ps`-based SIGKILL tests that need `ps` allowed, one test that needs a file system accepting non-UTF-8 names, and `test/superpowers-ingest.test.ts` "real 6.1.1 pair", which needs the real plan and ledger files.
