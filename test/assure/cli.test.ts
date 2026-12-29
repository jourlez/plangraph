// Exhaustive small-scope check, full bounds ((b) CLI check and verify agree). Run with `npm run assure` (ASSURE_LEVEL=quick runs the reduced bounds).
// What it proves and what it does NOT cover: see the header of ./cli.assure.ts.
import test from 'node:test';
import { level } from './enum.ts';
import { FULL, assureCli } from './cli.assure.ts';
import { pinned } from './slices.ts';

test('(b) CLI check and verify agree (exhaustive within the stated bounds)', { timeout: 15 * 60 * 1000 }, async (t) => {
  const counts = pinned(level(), await assureCli(level()), FULL);
  t.diagnostic(`${level()} ${JSON.stringify(counts)}`);
});
