// lib/split-edges.ts: the dependencies of a split task, part by part, from the tracker's blocks links, else every part.
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitEdges, replacedEdges } from '../lib/split-edges.ts';

const parts = new Map([['sp:a/1', ['sp:a/1', 'sp:a/1.p2']]]);
const issues = new Map([['sp:a/1', 'E-1'], ['sp:a/1.p2', 'E-2'], ['sp:a/2', 'E-3']]);
const edge = { consumer: 'sp:a/2', producer: 'sp:a/1', kind: 'sp-plan', note: 'Task 1' };

test('a tracker blocks link narrows the need to the part that blocks', () => {
  const r = splitEdges([edge], parts, issues, new Set(['E-2>E-3']));
  assert.deepEqual(r.keep, []);
  assert.deepEqual(r.drop, [edge]);
  assert.deepEqual(r.add.map((e) => [e.consumer, e.producer, e.replaces]), [['sp:a/2', 'sp:a/1.p2', 'sp:a/2>sp:a/1']]);
  assert.deepEqual([...replacedEdges(r.add)], ['sp:a/2>sp:a/1']);
});

test('no link: the consumer needs every part, the document edge stays and nothing is replaced', () => {
  const r = splitEdges([edge], parts, issues, new Set());
  assert.deepEqual(r.keep, [edge]);
  assert.deepEqual(r.add.map((e) => [e.consumer, e.producer, e.replaces]), [['sp:a/2', 'sp:a/1.p2', undefined]]);
  assert.equal(replacedEdges(r.add).size, 0);
});

test('a split consumer: parts pair by the links; an edge that touches no split task is untouched', () => {
  const both = new Map([...parts, ['sp:a/2', ['sp:a/2', 'sp:a/2.p2']]]), iss = new Map([...issues, ['sp:a/2.p2', 'E-4']]);
  const other = { consumer: 'sp:a/9', producer: 'sp:a/8', kind: 'sp-plan' };
  const r = splitEdges([edge, other], both, iss, new Set(['E-1>E-3', 'E-2>E-4']));
  assert.deepEqual(r.add.map((e) => `${e.consumer}>${e.producer}`).sort(), ['sp:a/2.p2>sp:a/1.p2']);
  assert.deepEqual(r.keep.map((e) => e.consumer), ['sp:a/2', 'sp:a/9']);
});

test('a finished consumer gets no new edge to an unfinished part; the edge that stood is kept', () => {
  const r = splitEdges([edge], parts, issues, new Set(), new Set(['sp:a/2', 'sp:a/1']));
  assert.deepEqual(r.add, []);
  assert.deepEqual(r.keep, [edge]);
  assert.equal(splitEdges([edge], parts, issues, new Set(), new Set(['sp:a/2'])).add.length, 0, 'sp:a/1.p2 is open: the finished consumer was delivered without it');
});
