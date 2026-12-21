// spec coverage: a decision made on an older id of an edited statement stops being a suspect link once the same target is judged again for the current id.
import test from 'node:test';
import assert from 'node:assert/strict';
import { coverage } from '../lib/spec/coverage.ts';
import type { CovReq, CovTicket } from '../lib/spec/coverage.ts';
import type { SpecDecision } from '../lib/spec/store.ts';

const req = (id: string, fp: string): CovReq => ({ id, module: 'smod:m', stage: '', line: 1, strength: 'mandatory', fp, text: id });
const dec = (over: Partial<SpecDecision>): SpecDecision => ({ req: 'NEW', ticket: 'P1', decision: 'accepted', covers: 'full', by: 'u', at: '2027-01-01', why: '', kind: 'requirement', ...over } as SpecDecision);
const run = (decisions: SpecDecision[]) => coverage({
  reqs: [req('NEW', 'f2')], links: [], decisions, tickets: new Map<string, CovTicket>(), pending: new Set(),
  targets: new Map([['P1', { fp: 't1', tickets: ['sp:a/1'] }], ['P2', { fp: 't2', tickets: ['sp:a/2'] }]]),
}, new Map([['OLD', 'NEW']]))[0];

test('an older decision stays suspect until the same target is accepted or rejected for the current id', () => {
  const old = dec({ req: 'OLD', ticket: 'P1', fp: 'f1', tfp: 't1' });
  assert.equal(run([old])?.suspect, true);
  assert.equal(run([old, dec({ req: 'NEW', ticket: 'P1', fp: 'f2', tfp: 't1' })])?.suspect, false, 'judged again');
  assert.equal(run([old, dec({ req: 'NEW', ticket: 'P1', decision: 'rejected' })])?.suspect, false, 'rejected for the current id counts as judged');
});
