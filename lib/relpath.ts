// A path relative to a base, spelled with `/` on every platform. Used wherever a repository-relative path is printed, stored or compared with text
// (git, the plan files and the test expectations all spell paths with `/`); comparisons that confine a path to a root keep the native separator.
import path from 'node:path';

export const relPosix = (from: string, to: string): string => path.relative(from, to).split(path.sep).join('/');
