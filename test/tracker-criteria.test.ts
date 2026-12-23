import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptanceSection, criteriaDoc } from '../lib/tracker-criteria.ts';

test('acceptanceSection: a heading, a bold line or a plain line starts it; the next heading or bold title ends it; none gives nothing', () => {
  assert.equal(acceptanceSection('## Acceptance criteria\n- a\n## Notes\n- b'), '- a');
  assert.equal(acceptanceSection('**Acceptance Criteria:**\n- a\n**Notes**\n- b'), '- a');
  assert.equal(acceptanceSection('Criterios de aceptación:\n- a'), '- a');
  assert.equal(acceptanceSection('no section here'), '');
});

test('criteriaDoc: bullets, checkboxes, numbers and continuations get ids; an item with its own id keeps it; no item gives no document', () => {
  const doc = criteriaDoc('PRJ-12', 'A  title\nhere', '- [ ] one\n  continued\n1. two\n☐ three\n* [x] CA7 four\nprose outside');
  assert.match(doc, /^# PRJ-12 A title here$/m);
  assert.match(doc, /^- PRJ-AC1201: one continued$/m);
  assert.match(doc, /^- PRJ-AC1202: two$/m);
  assert.match(doc, /^- PRJ-AC1203: three$/m);
  assert.match(doc, /^- CA7 four$/m);
  assert.equal(criteriaDoc('PRJ-1', 't', 'only prose'), '');
  assert.equal(criteriaDoc('P-3', 't', '- x').match(/PX-AC301/)?.[0], 'PX-AC301', 'a one-letter project is padded to the id grammar');
  assert.match(criteriaDoc('', 't', '- x'), /XX-AC1/);
});
