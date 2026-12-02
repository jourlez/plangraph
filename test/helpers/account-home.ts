// Importing this module makes the "account home" of lib/fetch/trust.ts configRoot the HOME a test passes in its env, so a test that runs a
// command as if inside Claude Code (CLAUDECODE=1) uses a temporary `<HOME>/.config/plangraph` and never the real one. A side effect on
// purpose: a test file imports it once, and a child process loads it with `node --import <this file>`. In process only (setAccountHome).
import { setAccountHome } from '../../lib/fetch/trust.ts';

setAccountHome((env) => env.HOME ?? null);
