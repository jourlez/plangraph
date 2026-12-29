// Exhaustive small-scope check, full bounds ((f) can start today == ready oracle). Run with `npm run assure` (ASSURE_LEVEL=quick runs the reduced bounds).
// What it proves and what it does NOT cover: see the header of ./ready.assure.ts.
import test from 'node:test';
import { level } from './enum.ts';
import { FULL, assureReady, assureReadyBulk } from './ready.assure.ts';
import { pinned } from './slices.ts';

test('(f) can start today == ready oracle (exhaustive within the stated bounds)', { timeout: 15 * 60 * 1000 }, async (t) => {
  const counts = pinned(level(), await assureReady(level()), FULL.single);
  t.diagnostic(`${level()} ${JSON.stringify(counts)}`);
});

test('(f) bulk ready (--person/--sprint) == bulk oracle (exhaustive within the stated bounds)', { timeout: 15 * 60 * 1000 }, async (t) => {
  const counts = pinned(level(), await assureReadyBulk(level()), FULL.bulk);
  t.diagnostic(`${level()} ${JSON.stringify(counts)}`);
});
