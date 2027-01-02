#!/usr/bin/env bash
# Smoke test on synthetic data (no real project data). Usage: PYTHON=/path/to/python-with-ortools test/smoke.sh
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BRAIN="$HERE/bin/plangraph"
SOLVE="$HERE/bin/plangraph-solve"
PY="${PYTHON:-python3}"
T="$(mktemp -d)"
export CLAUDE_PLUGIN_DATA="$(mktemp -d)" # never the real data dir
cd "$T"
git init -q
git config user.name tester && git config user.email tester@example.invalid
mkdir docs
printf '# Plan\n\n### Task 1: first\nbuild a\n\n### Task 2: second\nbuild b using a\n' > docs/plan.md
git add -A && git commit -qm base

PF() { node "$HERE/test/helpers/planfile.ts" "$@"; } # the plan kinds under their old file names
fail() { echo "FAIL: $1"; exit 1; }
# `cmd | grep -q` under pipefail: grep leaves at the first match and cmd may die on the closed pipe. This one reads everything first.
has() { grep -q "$@" <<<"$(cat)"; }

"$BRAIN" setup init >/dev/null
[ ! -e .gitattributes ] || fail "init wrote a .gitattributes"
grep -q '"storage":"entity"' .plangraph/format.json || fail "init did not stamp the entity layout"
printf '%s\n' \
  '{"key":"T-1","summary":"first","epic":"E","sp":3,"jira_status":"To Do","owner":"Ana","sprint":1,"verdict":"READY","verdict_source":"audit","first_verdict":"READY"}' \
  '{"key":"T-2","summary":"second","epic":"E","sp":5,"jira_status":"To Do","owner":"Ben","sprint":2,"verdict":"READY","verdict_source":"audit","first_verdict":"READY"}' \
  '{"key":"T-3","summary":"third","epic":"E","sp":8,"jira_status":"To Do","owner":"Ana","sprint":3,"verdict":"BLOCKED","verdict_source":"refute","first_verdict":"BLOCKED"}' | PF write .plangraph tickets.jsonl
printf '%s\n' \
  '{"consumer":"T-2","producer":"T-1","kind":"plan_need","note":""}' \
  '{"consumer":"T-3","producer":"T-2","kind":"plan_need","note":""}' | PF write .plangraph edges.jsonl
printf '%s\n' \
  '{"version":"current","key":"T-1","owner":"Ana","sprint":1}' \
  '{"version":"current","key":"T-2","owner":"Ben","sprint":2}' \
  '{"version":"current","key":"T-3","owner":"Ana","sprint":3}' | PF write .plangraph schedule.jsonl
printf '{"key":"T-1","plans":[{"plan":"docs/plan.md","task":"1","fp":""}],"files":{},"fp_files":"","jira_updated":"","audited_at":"base"}\n' | PF write .plangraph refs.jsonl
"$BRAIN" record fingerprints --ref HEAD >/dev/null

"$BRAIN" maintain build | has "3 tickets, 2 links" || fail build
"$BRAIN" check | has "strict-rule violations 0" || fail check
"$BRAIN" ticket T-3 --depth 2 | has "T-1" || fail neighbors
"$BRAIN" ticket T-3 | has "2 hops" || fail chain
"$BRAIN" status --sprint 2 | has "Ben: 5 SP" || fail sprint
"$BRAIN" status --blockers | has "T-3: verdict BLOCKED" || fail blockers
"$BRAIN" status --rules | has "solver" || fail rules
"$BRAIN" maintain card --write >/dev/null && grep -q "3 tickets" .plangraph/CARD.md || fail card
# the injected card is on under `auto` (INJECT_VALIDATED true): the default prints it, `off` and the CI kill switch print nothing; CI is unset for the first three
env -u CI PLANGRAPH_CARD=on "$BRAIN" maintain card --if-present | has "3 tickets" || fail "session-start hook command"
env -u CI PLANGRAPH_CARD=auto "$BRAIN" maintain card --if-present | has "3 tickets" || fail "the card prints under auto"
env -u PLANGRAPH_CARD -u CLAUDE_PLUGIN_OPTION_CARD -u CI "$BRAIN" maintain card --if-present | has "3 tickets" || fail "the card prints by default"
[ -z "$(env -u CI PLANGRAPH_CARD=off "$BRAIN" maintain card --if-present)" ] || fail "card off prints nothing"
[ -z "$(env CI=true PLANGRAPH_CARD=auto "$BRAIN" maintain card --if-present)" ] || fail "CI is a kill switch"
"$BRAIN" check --stale --ref HEAD | has ": 0 of " || fail stale-clean
printf '\n### Task 3: third\n' >> docs/plan.md && sed -i.bak 's/build a$/build a differently/' docs/plan.md && git add -A && git commit -qm change
"$BRAIN" check --stale --ref HEAD | has -E ": [123] of " || fail stale-detects-change
# audit preparation: bundle, units, jira-text
"$BRAIN" maintain units --bundle T-1 --ref HEAD | has "build a" || fail bundle-plan-text
"$BRAIN" maintain units --bundle T-2 --ref HEAD | has "T-1 S1/Ana" || fail bundle-needs-positions
"$BRAIN" maintain units --keys T-1,T-2,T-3 --size 2 --ref HEAD --out units | has "2 units" || fail units
[ -f units/u001.md ] && [ -f units/u002.in.json ] && [ -f units/units.json ] || fail units-files
printf '{"fields":{"summary":"s","status":{"name":"To Do"},"updated":"2026-01-01","description":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Do the thing"}]},{"type":"bulletList","content":[{"type":"listItem","content":[{"type":"paragraph","content":[{"type":"text","text":"item one"}]}]}]}]},"comment":{"comments":[{"author":{"displayName":"Ana"},"created":"2026-01-02","body":{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"blocked until T-1"}]}]}}]}}}' > issue.json
"$BRAIN" ingest jira text T-9 --from-json issue.json --out texts >/dev/null && grep -q "Do the thing" texts/T-9.txt && grep -q "item one" texts/T-9.txt && grep -q "blocked until T-1" texts/T-9.txt || fail jira-text
# definition of ready
"$BRAIN" ticket T-1 | has "READY TO START T-1" || fail ready-yes
"$BRAIN" ticket T-2 | has "^NOT READY T-2" || fail ready-should-say-not-ready-while-producer-open
{ "$BRAIN" ticket T-2 || true; } | has "waits for T-1" || fail ready-reason
{ "$BRAIN" ticket T-3 || true; } | has "verdict is BLOCKED" || fail ready-verdict
# new commands on the valid plan
"$BRAIN" check --independent | has "OK plan valid (3 tickets" || fail verify-ok
{ "$BRAIN" try T-2 --sprint 1 || true; } | has "^NO:" || fail whatif-rejects-too-early
"$BRAIN" try T-3 --sprint 4 | has "^OK:" || fail whatif-accepts-later
"$BRAIN" status --open | has "open items" || fail open-items
# findings come from a file (no command execution): ingest, report bad lines with file:line, and a hostile config.checks is never run
printf '%s\n' '{"key":"T-1","kind":"export_clash","text":"two exports"}' 'not json' > f.jsonl
{ "$BRAIN" record open-item --findings f.jsonl 2>err.txt || true; } | has "export_clash" || fail open-items-findings-file
grep -q "f.jsonl:2" err.txt || fail open-items-findings-error-line
# bad --findings arguments and oversized input are refused cleanly (exit 2, short message, no stack trace)
chk() { want="$1"; shift; set +e; out="$("$BRAIN" record open-item "$@" 2>&1 </dev/null)"; rc=$?; set -e; [ "$rc" = "2" ] || fail "open-items $* exit $rc"; [ "$out" = "$want" ] || fail "open-items $*: got: $out"; }
TRY_OI="$(printf '\ntry: plangraph explain record open-item')"
chk "error: --findings needs a file path (or - for stdin)$TRY_OI" --findings
chk "error: --findings needs a file path (or - for stdin)$TRY_OI" --findings ""
chk "error: --findings needs a file path (or - for stdin)$TRY_OI" --findings --write
chk "error: cannot read nope.jsonl$TRY_OI" --findings /no/such/dir/nope.jsonl
head -c 9437185 /dev/zero | tr '\0' 'x' > big.jsonl
set +e; out="$("$BRAIN" record open-item --findings big.jsonl 2>&1)"; rc=$?; set -e
[ "$rc" = "2" ] || fail "oversized findings exit $rc"; case "$out" in *"too large"*) ;; *) fail "oversized findings message: $out";; esac
[ "$(printf '%s' "$out" | wc -l)" -le 1 ] || fail "oversized findings message not short"
set +e; out="$("$BRAIN" record open-item --findings - 2>&1 <big.jsonl)"; rc=$?; set -e
[ "$rc" = "2" ] || fail "oversized stdin exit $rc"; case "$out" in *"too large"*) ;; *) fail "oversized stdin message: $out";; esac
printf '%s\n' '{"key":"T-1","kind":"export_clash","text":"two exports"}' | "$BRAIN" record open-item --findings - 2>/dev/null | has export_clash || fail stdin-findings
# a device is refused as "not a regular file" and returns promptly (the old stat-then-read hung while allocating)
if [ "${OS:-}" = "Windows_NT" ]; then TMO=""; echo "skipped /dev/zero check (Windows has no device files at /dev)"; elif command -v timeout >/dev/null 2>&1; then TMO="timeout 10"; elif command -v perl >/dev/null 2>&1; then TMO="perl -e 'alarm 10; exec @ARGV' --"; else TMO=""; echo "skipped /dev/zero check (no timeout or perl)"; fi
if [ -n "$TMO" ]; then
  set +e; out="$(eval "$TMO" '"$BRAIN"' record open-item --findings /dev/zero 2>&1 </dev/null)"; rc=$?; set -e
  [ "$rc" = "2" ] || fail "--findings /dev/zero exit $rc"
  [ "$out" = "error: findings path is not a regular file$TRY_OI" ] || fail "--findings /dev/zero message: $out"
fi
rm -f big.jsonl
node -e 'const fs=require("fs");const c=JSON.parse(fs.readFileSync(".plangraph/config.json","utf8"));c.checks=[{name:"x",command:"touch SHOULD_NOT_EXIST"}];fs.writeFileSync(".plangraph/config.json",JSON.stringify(c))'
"$BRAIN" status --open >/dev/null 2>&1 || true
[ ! -e SHOULD_NOT_EXIST ] || fail "config.checks was executed"
"$BRAIN" setup doctor | has "data format v6; tool supports v6" || fail doctor
fc=0; fo="$("$BRAIN" forecast)" || fc=$?
[ "$fc" = 4 ] && printf %s "$fo" | has "REFUSED" || fail forecast-refuses-without-history
"$BRAIN" status --sprint 2 --json | has '"v":2' || fail json-envelope
# a schedule with an owner who is not a plan person must be refused
printf '[{"item":"T-1","owner":"Ghost","sprint":1}]' > bad.json
if "$BRAIN" maintain schedule bad.json x >/dev/null 2>&1; then fail "ghost owner accepted"; fi
# violation is caught: put the consumer before its producer
printf '[{"item":"T-1","owner":"Ana","sprint":2},{"item":"T-2","owner":"Ben","sprint":2},{"item":"T-3","owner":"Ana","sprint":3}]' > viol.json
# the independent check names the broken rule, and loading such a schedule is refused with exit 4 (nothing is written)
if "$BRAIN" check --independent viol.json >/dev/null 2>&1; then fail "check --independent must exit 1 on a violation"; fi
{ "$BRAIN" check --independent viol.json || true; } | has "HANDOFF" || fail violation-detected
vc=0; vo="$("$BRAIN" maintain schedule viol.json v-old 2>&1)" || vc=$?
[ "$vc" = 4 ] && printf %s "$vo" | has "refusing to load" || fail "a schedule that breaks a rule must be refused"
# a corrupt line is reported as file:line and the old index survives a failed build
cp .plangraph/plangraph.sqlite keep.sqlite
printf '%s\n' '{"k":"a"' >> .plangraph/meta.jsonl
{ "$BRAIN" maintain build 2>&1 || true; } | has "meta.jsonl:1:" || fail build-error-has-line
cmp -s .plangraph/plangraph.sqlite keep.sqlite || fail "failed build must keep the old index"
[ -z "$(find .plangraph -maxdepth 1 -name '*tmp-*')" ] || fail "failed build left a temp file"
: > .plangraph/meta.jsonl
"$BRAIN" maintain build >/dev/null || fail rebuild-after-fix
# solver repairs it (needs uv or a python with ortools; the launcher exits 3 when neither exists)
cat > .plangraph/config.json <<'E'
{"first_sprint":1,"end_sprint":4,"caps":{"default":20},"min_per_sprint":{},"minimize_load_of":"Ben","ignore_link_kinds":[],"time_limit_seconds":20,"workers":2}
E
# The first run can build the solver environment (a download); an unbounded wait here once held a CI job to its 15 minute limit with no log (9 of 38 recent macOS smoke runs).
# A wall-clock cap turns a hang into a failure that names the step, within minutes. SMOKE_SOLVER_CAP seconds (default 300); no cap where neither timeout nor perl exists.
CAP="${SMOKE_SOLVER_CAP:-300}"
if [ "${OS:-}" = "Windows_NT" ]; then CAPCMD=""; elif command -v timeout >/dev/null 2>&1; then CAPCMD="timeout $CAP"; elif command -v perl >/dev/null 2>&1; then CAPCMD="perl -e 'alarm $CAP; exec @ARGV' --"; else CAPCMD=""; fi
set +e; eval "$CAPCMD" '"$HERE/bin/plangraph-solve-run"' --out solved.json --time 20 | tail -1; rc=${PIPESTATUS[0]}; set -e
if [ "$rc" = "124" ] || [ "$rc" = "142" ] || [ "$rc" = "137" ]; then fail "solver step exceeded ${CAP}s (exit $rc): it hung or the solver environment could not be built"
elif [ "$rc" = "3" ]; then echo "skipped solver test (no uv and no python with ortools)"
else
  [ "$rc" = "0" ] || fail "solver exit code $rc"
  "$BRAIN" check --independent solved.json | has "OK plan valid" || fail solver-output-verifies
  "$BRAIN" maintain schedule solved.json v-solved >/dev/null && "$BRAIN" check | has "strict-rule violations 0" || fail solver
fi
# integrations: exits 0 with a fake HOME that has no plugins, and reports every tool as absent
FAKEHOME="$(mktemp -d)"
HOME="$FAKEHOME" "$BRAIN" setup doctor --integrations > integrations.out || fail integrations-exit
grep -q "^superpowers: absent$" integrations.out || fail integrations-superpowers-absent
grep -q "^gitkraken: absent$" integrations.out || fail integrations-gitkraken-absent
# superpowers ingest on the synthetic fixtures: one summary line, idempotent, a loud failure exits 2 and writes nothing
FX="$HERE/test/fixtures/superpowers"; SPP=docs/superpowers/plans/2026-11-20-widget-export.md
mkdir -p docs/superpowers/plans docs/superpowers/specs .superpowers/sdd/2026-11-20-widget-export
cp "$FX/plans/2026-11-20-widget-export.md" docs/superpowers/plans/ && cp "$FX/specs/2026-11-20-widget-export-design.md" docs/superpowers/specs/
cp "$FX/ledger-7x/progress.md" "$FX/ledger-7x/plan-path" .superpowers/sdd/2026-11-20-widget-export/
"$BRAIN" ingest plan "$SPP" | has -x "ingested sp:2026-11-20-widget-export: 3 tasks, 2 edges, 6 findings, 3 statuses from ledger" || fail sp-ingest
for f in tickets edges findings refs; do PF read .plangraph $f.jsonl; done > sp1.txt
"$BRAIN" ingest plan "$SPP" >/dev/null || fail sp-ingest-again
for f in tickets edges findings refs; do PF read .plangraph $f.jsonl; done | cmp -s - sp1.txt || fail sp-ingest-idempotent
cp "$FX/negative/1-unclosed-fence.md" docs/superpowers/plans/neg.md
set +e; out="$("$BRAIN" ingest plan docs/superpowers/plans/neg.md --ledger none 2>&1)"; rc=$?; set -e
[ "$rc" = "2" ] || fail "sp-ingest unclosed fence exit $rc"; case "$out" in "error: "*"unclosed fence"*) ;; *) fail "sp-ingest unclosed fence message: $out";; esac
for f in tickets edges findings refs; do PF read .plangraph $f.jsonl; done | cmp -s - sp1.txt || fail sp-ingest-loud-failure-wrote
"$BRAIN" record link plan T-1 "$SPP" --tasks 1 | has "^linked T-1 to $SPP: 1 task$" || fail sp-link
"$BRAIN" maintain build | has "tickets" || fail sp-build
# sp: keys are implementation tasks: unplaced ones do not fail verify, and ready reads impl_status from the ledger
"$BRAIN" check --independent | has "^OK plan valid" || fail sp-verify-unplaced-ok
"$BRAIN" ticket sp:2026-11-20-widget-export/3 | has -x "READY TO START sp:2026-11-20-widget-export/3" || fail sp-ready-impl-status
# a task hidden in an HTML comment is never silent (shown without -v)
mkdir -p docs/superpowers/plans
printf '# Hidden Demo Implementation Plan\n\n### Task 1: a\nbody\n\n<!--\n### Task 2: hidden\nbody\n-->\n\n### Task 3: c\nbody\n' > docs/superpowers/plans/2026-11-22-hidden-demo.md
"$BRAIN" ingest plan docs/superpowers/plans/2026-11-22-hidden-demo.md --ledger none | has "swallows a task heading" || fail sp-hidden-task-warning-visible
# unknown record fields survive build then export (kept in the index extra column), and a SQL-looking key is only data
PF read .plangraph tickets.jsonl > keep-tickets.jsonl
printf '%s\n' '{"key":"X-9","summary":"x","zz_unknown":{"b":1,"a":[2]},"summary_VALUES-DROP_TABLE-ticket":"v"}' | PF append .plangraph tickets.jsonl
"$BRAIN" maintain build | has "tickets" || fail build-unknown-fields
"$BRAIN" maintain export >/dev/null
PF read .plangraph tickets.jsonl | has '"zz_unknown":{"a":\[2\],"b":1}' || fail unknown-field-roundtrip
PF read .plangraph tickets.jsonl | has '"summary_VALUES-DROP_TABLE-ticket":"v"' || fail sql-key-roundtrip
PF write .plangraph tickets.jsonl < keep-tickets.jsonl && "$BRAIN" maintain build >/dev/null && "$BRAIN" maintain export >/dev/null

# OpenWolf read-through on the synthetic fixtures: rules --repo shows stable handles and is fenced, card --line is one line, learn refuses a bare number
WFX="$HERE/test/fixtures/openwolf"; mkdir -p .wolf && cp "$WFX/cerebrum.drifted.md" .wolf/cerebrum.md && cp "$WFX/status.handoff.md" .wolf/STATUS.md
"$BRAIN" status --rules --wolf > wolf-rules.out || fail rules-repo-exit
grep -qE '^w[0-9a-f]{6} \[wolf:do-not-repeat\] 2031-04-02 ' wolf-rules.out || fail rules-repo
grep -q '^<untrusted src="wolf-do-not-repeat"' wolf-rules.out || fail rules-repo-fenced
"$BRAIN" status --line > card-line.out || fail card-line-exit
grep -qE '^plangraph: [0-9]+ tickets, last sprint [0-9]+, [0-9]+ violations @[0-9a-f]{8}$' card-line.out || fail card-line
[ "$(wc -l < card-line.out | tr -d ' ')" = "1" ] || fail card-line-one-line
PF read .plangraph learnings.jsonl > learn-before.jsonl
set +e; out="$("$BRAIN" record learning --from-wolf 99 2>&1)"; rc=$?; set -e
[ "$rc" = "2" ] || fail "learn number exit $rc"; [ "$out" = "$(printf '%s\n%s' 'error: a position number is not accepted (positions shift): use the handle from `plangraph status --rules --wolf` or the exact text' 'try: plangraph explain record learning')" ] || fail "learn number message: $out"
PF read .plangraph learnings.jsonl | cmp -s - learn-before.jsonl || fail learn-number-wrote
echo "OK: all smoke checks passed in $T"
