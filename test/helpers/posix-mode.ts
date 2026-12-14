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
