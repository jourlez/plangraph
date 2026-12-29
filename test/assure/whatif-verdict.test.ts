// Exhaustive small-scope check, full bounds ((c) whatif verdicts == move-rule oracle). Run with `npm run assure` (ASSURE_LEVEL=quick runs the reduced bounds).
// What it proves and what it does NOT cover: see the header of ./whatif.assure.ts.
import test from 'node:test';
import { level } from './enum.ts';
import { FULL } from './whatif.assure.ts';
import { pinned, sliced } from './slices.ts';

test('(c) whatif verdicts == move-rule oracle (exhaustive within the stated bounds)', { timeout: 15 * 60 * 1000 }, async (t) => {
  const counts = pinned(level(), await sliced<typeof FULL.verdict>('./whatif.assure.ts', 'assureWhatif', level(), [['verdict']]), FULL.verdict);
  t.diagnostic(`${level()} ${JSON.stringify(counts)}`);
});
