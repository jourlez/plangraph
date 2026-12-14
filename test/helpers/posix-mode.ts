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
