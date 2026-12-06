// The shells these tests run a rewritten command in: bash always, zsh only where it is installed (the Ubuntu CI image has none; the macOS jobs run the zsh cases).
import { spawnSync } from 'node:child_process';

export const SHELLS: string[] = ['bash', 'zsh'].filter((sh) => !spawnSync(sh, ['-c', ':']).error);
