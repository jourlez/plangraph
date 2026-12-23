// POSIX permission bits do not exist on Windows (access is an ACL, and a file made in the user's temp directory is already private to the user).
// assertMode checks the bits where they exist and, on Windows, only that the path exists, so the rest of the test still runs there.
import assert from 'node:assert/strict';
import fs from 'node:fs';

export const IS_WINDOWS = process.platform === 'win32';

export function assertMode(file: string, expected: number, message?: string): void {
  const st = fs.statSync(file);
  if (IS_WINDOWS) return;
  assert.equal(st.mode & 0o777, expected, message);
}

// A PATH shim is a `#!/bin/sh` script that stands in for git, op, claude and so on. Windows runs a program by extension and execFile cannot start a .cmd file,
// so a shim test would exercise the shim and not plangraph. These tests run on every POSIX runner; Windows skips them with this reason.
export const NO_SHIMS: string | false = IS_WINDOWS ? 'PATH shims are POSIX sh scripts: execFile cannot run a Windows shim' : false;

// Mode bits, uid ownership, chmod-denied reads and file names with control characters are POSIX file semantics. A test that needs one of them skips on Windows with this reason;
// the product code behind it has its own Windows rule (an ACL is not readable from Node), covered by the tests that do run there.
export const NO_POSIX: string | false = IS_WINDOWS ? 'relies on POSIX file semantics (mode bits, uid ownership, chmod-denied access or control characters in names)' : false;

// The mutation harness and the live-eval runners are maintainer tools: CI runs them on Linux. Their tests skip on Windows with this reason.
export const MAINTAINER_TOOL: string | false = IS_WINDOWS ? 'a maintainer tool (mutation and eval harness) that CI runs on Linux' : false;

/** a large-input test of platform-independent logic: minutes on a Windows runner, and Linux and macOS prove it */
export const LARGE_INPUT: string | false = IS_WINDOWS ? 'a large-input test of platform-independent logic: Linux and macOS prove it' : false;
