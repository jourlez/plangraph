#!/usr/bin/env bash
# Run by the CI `floor` job once per Node major below the floor, in a checkout with nothing installed. The session hook must exit 0, write
# nothing and print only the one floor line; the bundled MCP server must answer the handshake with no tools and exit 0.
set -euo pipefail
node --version
out="$RUNNER_TEMP/hook.out"; err="$RUNNER_TEMP/hook.err"
# The hook runs src/entry.js: the extensionless launcher is refused on Node 18 and 20.0 to 20.9 before any code runs.
rc=0
node src/entry.js maintain card --if-present --refresh --fast >"$out" 2>"$err" || rc=$?
echo "exit $rc"; echo "--- stdout"; cat "$out"; echo "--- stderr"; cat "$err"
test "$rc" = 0
test ! -s "$err"
test "$(grep -c '' "$out")" = 1
grep -Eq '^plangraph: needs Node >= 26\.0, found v' "$out"
test -z "$(git status --porcelain)"
# The bundled MCP server starts in every session. A server that exits at once is shown as a failed connection, so it must answer.
rc=0
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' | node mcp/entry.js >"$out" 2>"$err" || rc=$?
echo "exit $rc"; echo "--- stdout"; cat "$out"; echo "--- stderr"; cat "$err"
test "$rc" = 0
test ! -s "$err"
test "$(grep -c '' "$out")" = 2
grep -Eq '"instructions":"plangraph needs Node >= 26\.0 \(found v' "$out"
grep -Fq '"tools":[]' "$out"
test -z "$(git status --porcelain)"
