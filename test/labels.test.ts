import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LABEL_FILE_HEADER,
  formatLabelFile,
  labelsForRun,
  labelsFromAnnotation,
  mergeLabels,
  pairHash,
  parseLabelFile,
} from '../src/labels.ts';
import { hitKey } from '../src/whole-cache.ts';

// Invented questions: no dataset text in tests.
const annotationHeader = 'kind,item_id,served_id,similarity,query,served_original,policies,label';
const annotation = [
  annotationHeader,
  'rewrite,3,8,0.8100,"Can I run with a sore knee?","Is running bad for my knees?","threshold only (top-1) @ 0.80",Same',
  'related,4,2,0.7700,"Does coffee, in the morning, raise blood pressure?","Can tea raise blood pressure?","x",different',
  'rewrite,5,1,0.7000,"How long does a cold last?","When is a cold contagious?","x",',
  'related,6,9,0.6900,"Is it safe to fly while pregnant?","Can I fly after surgery?","x",unknown',
].join('\n');

test('labelsFromAnnotation: reads labels, skips empty ones, hashes the two questions', () => {
  const rows = labelsFromAnnotation(annotation);
  assert.deepEqual(rows, [
    { kind: 'rewrite', itemId: 3, servedId: 8, pairHash: pairHash('Can I run with a sore knee?', 'Is running bad for my knees?'), label: 'same' },
    { kind: 'related', itemId: 4, servedId: 2, pairHash: pairHash('Does coffee, in the morning, raise blood pressure?', 'Can tea raise blood pressure?'), label: 'different' },
    { kind: 'related', itemId: 6, servedId: 9, pairHash: pairHash('Is it safe to fly while pregnant?', 'Can I fly after surgery?'), label: 'unknown' },
  ]);
});

test('labelsFromAnnotation: a typo in a label is an error, not a silent unknown', () => {
  const bad = `${annotationHeader}\nrewrite,3,8,0.81,"a","b","x",sme`;
  assert.throws(() => labelsFromAnnotation(bad), /row 2: label must be one of/);
});

test('pairHash: depends on both questions and their order', () => {
  assert.equal(pairHash('a', 'b'), pairHash('a', 'b'));
  assert.notEqual(pairHash('a', 'b'), pairHash('b', 'a'));
  assert.match(pairHash('a', 'b'), /^[0-9a-f]{16}$/);
});

test('label file: format and parse round-trip, sorted, with no question text', () => {
  const rows = labelsFromAnnotation(annotation);
  const text = formatLabelFile(rows);
  assert.equal(text.split('\n')[0], LABEL_FILE_HEADER);
  assert.ok(!text.includes('knee') && !text.includes('coffee'));
  assert.deepEqual(parseLabelFile(text), [rows[1], rows[2], rows[0]]); // related before rewrite, then by id
});

test('label file: rejects duplicates, bad hashes and a wrong header', () => {
  const row = `rewrite,1,2,${'a'.repeat(16)},same`;
  assert.throws(() => parseLabelFile(`${LABEL_FILE_HEADER}\n${row}\n${row}\n`), /duplicate/);
  assert.throws(() => parseLabelFile(`${LABEL_FILE_HEADER}\nrewrite,1,2,xyz,same\n`), /pair_hash/);
  assert.throws(() => parseLabelFile(`kind,item_id,label\n`), /header/);
});

test('mergeLabels: adds, replaces a changed label, and refuses a changed pair', () => {
  const h = 'b'.repeat(16);
  const existing = [{ kind: 'rewrite' as const, itemId: 1, servedId: 2, pairHash: h, label: 'unknown' as const }];
  const merged = mergeLabels(existing, [
    { kind: 'rewrite', itemId: 1, servedId: 2, pairHash: h, label: 'same' },
    { kind: 'related', itemId: 3, servedId: 4, pairHash: h, label: 'different' },
  ]);
  assert.deepEqual([merged.added, merged.changed, merged.unchanged], [1, 1, 0]);
  assert.equal(merged.rows.find((r) => r.itemId === 1)!.label, 'same');
  assert.throws(
    () => mergeLabels(existing, [{ kind: 'rewrite', itemId: 1, servedId: 2, pairHash: 'c'.repeat(16), label: 'same' }]),
    /changed/,
  );
});

test('labelsForRun: applies matching labels, ignores pairs not in the run, refuses changed pairs', () => {
  const h = pairHash('q', 's');
  const rows = [
    { kind: 'rewrite' as const, itemId: 1, servedId: 2, pairHash: h, label: 'same' as const },
    { kind: 'related' as const, itemId: 7, servedId: 8, pairHash: h, label: 'different' as const },
  ];
  const hashes = new Map([[hitKey('rewrite', 1, 2), h]]);
  assert.deepEqual([...labelsForRun(rows, hashes)], [[hitKey('rewrite', 1, 2), 'same']]);
  assert.throws(() => labelsForRun(rows, new Map([[hitKey('rewrite', 1, 2), pairHash('q', 'other')]])), /changed/);
});
