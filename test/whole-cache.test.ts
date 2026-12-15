import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  type CacheCounts,
  type CacheQuery,
  type HitLabel,
  type ServedHit,
  countOrderFlips,
  hitKey,
  labelOtherHits,
  labeledRates,
  legacyRates,
  simulateCache,
} from '../src/whole-cache.ts';

const q = (kind: CacheQuery['kind'], itemId: number, ...top: [number, number][]): CacheQuery => ({
  kind,
  itemId,
  top: top.map(([id, similarity]) => ({ id, similarity })),
});

const judgeFrom = (accepted: string[]) => (query: CacheQuery, id: number) =>
  accepted.includes(`${query.kind}:${query.itemId}:${id}`);

function assertInvariants(c: CacheCounts) {
  assert.equal(c.rewriteOwn + c.rewriteOther + c.rewriteMiss, c.rewrites);
  assert.equal(c.relatedOwn + c.relatedOther + c.relatedMiss, c.related);
}

test('threshold only: own original, other original and miss are counted apart', () => {
  const queries = [
    q('rewrite', 1, [1, 0.9], [2, 0.8]), // own original
    q('rewrite', 2, [5, 0.85], [2, 0.84]), // another original wins
    q('rewrite', 3, [3, 0.7]), // below threshold
    q('related', 1, [1, 0.88]), // own original: labeled wrong
    q('related', 2, [7, 0.81]), // another original: unlabeled
    q('related', 3, [3, 0.5]), // miss
  ];
  const { counts, otherHits } = simulateCache(queries, { threshold: 0.8, depth: 1 });
  assert.deepEqual(counts, {
    rewrites: 3, related: 3,
    rewriteOwn: 1, rewriteOther: 1, rewriteMiss: 1,
    relatedOwn: 1, relatedOther: 1, relatedMiss: 1,
    judgeCalls: 0,
  });
  assert.deepEqual(otherHits, [
    { kind: 'rewrite', itemId: 2, servedId: 5, similarity: 0.85 },
    { kind: 'related', itemId: 2, servedId: 7, similarity: 0.81 },
  ]);
  assertInvariants(counts);
});

test('threshold is inclusive: similarity equal to the threshold is a hit', () => {
  const { counts } = simulateCache([q('rewrite', 1, [1, 0.8]), q('related', 1, [1, 0.7999999])], {
    threshold: 0.8,
    depth: 1,
  });
  assert.equal(counts.rewriteOwn, 1);
  assert.equal(counts.relatedMiss, 1);
});

test('judge top-k: a rejection is followed by acceptance of the next neighbor', () => {
  const queries = [q('rewrite', 1, [4, 0.9], [1, 0.85], [6, 0.8]), q('related', 1, [1, 0.9])];
  const { counts, otherHits } = simulateCache(queries, { threshold: 0.6, depth: 3, judge: judgeFrom(['rewrite:1:1']) });
  assert.equal(counts.rewriteOwn, 1); // neighbor 4 rejected, own original accepted
  assert.equal(counts.relatedMiss, 1);
  assert.equal(counts.judgeCalls, 3); // 2 for the rewrite, 1 for the related query
  assert.deepEqual(otherHits, []);
});

test('judge top-k: can accept another original after rejecting the own one', () => {
  const queries = [q('rewrite', 1, [1, 0.9], [3, 0.88]), q('related', 1, [8, 0.7])];
  const { counts, otherHits } = simulateCache(queries, {
    threshold: 0.6,
    depth: 2,
    judge: judgeFrom(['rewrite:1:3']),
  });
  assert.equal(counts.rewriteOther, 1);
  assert.deepEqual(otherHits, [{ kind: 'rewrite', itemId: 1, servedId: 3, similarity: 0.88 }]);
});

test('judge: neighbors below the threshold are never sent to the judge', () => {
  const calls: number[] = [];
  const queries = [q('rewrite', 1, [2, 0.65], [1, 0.55]), q('related', 1, [3, 0.4])];
  simulateCache(queries, { threshold: 0.6, depth: 3, judge: (_, id) => (calls.push(id), false) });
  assert.deepEqual(calls, [2]);
});

test('depth limits the neighbors considered', () => {
  const queries = [q('rewrite', 1, [2, 0.9], [1, 0.85]), q('related', 1, [1, 0.5])];
  const top1 = simulateCache(queries, { threshold: 0.6, depth: 1, judge: judgeFrom(['rewrite:1:1']) }).counts;
  const top2 = simulateCache(queries, { threshold: 0.6, depth: 2, judge: judgeFrom(['rewrite:1:1']) }).counts;
  assert.equal(top1.rewriteMiss, 1);
  assert.equal(top2.rewriteOwn, 1);
});

test('rejects invalid policies and unsorted neighbors', () => {
  const queries = [q('rewrite', 1, [1, 0.9])];
  for (const threshold of [Number.NaN, 1.5, -2]) {
    assert.throws(() => simulateCache(queries, { threshold, depth: 1 }), /Threshold/);
  }
  for (const depth of [0, 1.5, -1]) {
    assert.throws(() => simulateCache(queries, { threshold: 0.5, depth }), /Depth/);
  }
  assert.throws(
    () => simulateCache([q('rewrite', 1, [1, 0.5], [2, 0.9])], { threshold: 0.5, depth: 2 }),
    /not sorted/,
  );
});

test('legacy rates: other-original hits count as wrong, as in published reports', () => {
  const counts: CacheCounts = {
    rewrites: 4, related: 4,
    rewriteOwn: 2, rewriteOther: 1, rewriteMiss: 1,
    relatedOwn: 1, relatedOther: 1, relatedMiss: 2,
    judgeCalls: 6,
  };
  assert.deepEqual(legacyRates(counts), {
    rewriteCorrect: 0.5,
    rewriteWrong: 0.25,
    rewriteMiss: 0.25,
    relatedWrong: 0.5,
    judgeCallsPerQuery: 0.75,
  });
  assert.throws(() => legacyRates({ ...counts, rewrites: 0 }));
});

test('invariants hold on random inputs', () => {
  let state = 7;
  const random = () => ((state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const queries: CacheQuery[] = [];
  for (let item = 0; item < 200; item++) {
    for (const kind of ['rewrite', 'related'] as const) {
      const top = Array.from({ length: 3 }, () => ({ id: Math.floor(random() * 20), similarity: random() }))
        .sort((a, b) => b.similarity - a.similarity);
      queries.push({ kind, itemId: item % 20, top });
    }
  }
  for (const depth of [1, 2, 3]) {
    for (const threshold of [0, 0.3, 0.6, 0.9]) {
      const { counts, otherHits } = simulateCache(queries, { threshold, depth, judge: () => random() < 0.5 });
      assertInvariants(counts);
      assert.equal(otherHits.length, counts.rewriteOther + counts.relatedOther);
      assert.ok(counts.judgeCalls <= queries.length * depth);
    }
  }
});

const hit = (kind: ServedHit['kind'], itemId: number, servedId: number): ServedHit => ({ kind, itemId, servedId, similarity: 0.9 });

test('labelOtherHits: splits by label, and a missing label counts as unknown', () => {
  const hits = [hit('rewrite', 1, 9), hit('rewrite', 2, 8), hit('rewrite', 3, 7), hit('related', 4, 6), hit('related', 5, 6)];
  const labels = new Map<string, HitLabel>([
    [hitKey('rewrite', 1, 9), 'same'],
    [hitKey('rewrite', 2, 8), 'different'],
    // rewrite 3 -> 7 has no label
    [hitKey('related', 4, 6), 'unknown'],
    [hitKey('related', 5, 6), 'same'],
    [hitKey('rewrite', 99, 1), 'different'], // not a hit of this policy: ignored
  ]);
  assert.deepEqual(labelOtherHits(hits, labels), {
    rewriteSame: 1, rewriteDifferent: 1, rewriteUnknown: 1,
    relatedSame: 1, relatedDifferent: 0, relatedUnknown: 1,
  });
});

test('labeled rates: worked example with labeled and unknown hits', () => {
  // 10 rewrites: 5 own, 3 other (1 same, 1 different, 1 unknown), 2 miss.
  // 10 related: 2 own, 4 other (1 same, 2 different, 1 unknown), 4 miss.
  const counts: CacheCounts = {
    rewrites: 10, related: 10,
    rewriteOwn: 5, rewriteOther: 3, rewriteMiss: 2,
    relatedOwn: 2, relatedOther: 4, relatedMiss: 4,
    judgeCalls: 0,
  };
  const split = {
    rewriteSame: 1, rewriteDifferent: 1, rewriteUnknown: 1,
    relatedSame: 1, relatedDifferent: 2, relatedUnknown: 1,
  };
  assert.deepEqual(labeledRates(counts, split), {
    rewriteCorrect: { low: 6 / 10, high: 7 / 10 }, // own 5 + same 1, plus the unknown one at most
    rewriteWrong: { low: 1 / 10, high: 2 / 10 }, // different 1, plus the unknown one at most
    rewriteMiss: 2 / 10,
    relatedWrong: { low: 4 / 10, high: 5 / 10 }, // own 2 (MQP label) + different 2, plus the unknown one
    relatedCorrect: { low: 1 / 10, high: 2 / 10 }, // same 1, plus the unknown one
    unknownShare: 2 / 7, // 2 unknown of 7 hits on other originals
  });
});

test('labeled rates: with no labels the high ends equal the legacy rates', () => {
  const counts: CacheCounts = {
    rewrites: 4, related: 4,
    rewriteOwn: 2, rewriteOther: 1, rewriteMiss: 1,
    relatedOwn: 1, relatedOther: 1, relatedMiss: 2,
    judgeCalls: 0,
  };
  const split = {
    rewriteSame: 0, rewriteDifferent: 0, rewriteUnknown: 1,
    relatedSame: 0, relatedDifferent: 0, relatedUnknown: 1,
  };
  const rates = labeledRates(counts, split);
  const legacy = legacyRates(counts);
  assert.equal(rates.rewriteWrong.high, legacy.rewriteWrong);
  assert.equal(rates.relatedWrong.high, legacy.relatedWrong);
  assert.equal(rates.rewriteCorrect.low, legacy.rewriteCorrect);
  assert.equal(rates.rewriteWrong.low, 0);
  assert.equal(rates.unknownShare, 1);
});

test('labeled rates: refuses a split that does not match the counts', () => {
  const counts: CacheCounts = {
    rewrites: 2, related: 2,
    rewriteOwn: 1, rewriteOther: 1, rewriteMiss: 0,
    relatedOwn: 0, relatedOther: 0, relatedMiss: 2,
    judgeCalls: 0,
  };
  const split = {
    rewriteSame: 0, rewriteDifferent: 0, rewriteUnknown: 0, // drops the rewrite's other hit
    relatedSame: 0, relatedDifferent: 0, relatedUnknown: 0,
  };
  assert.throws(() => labeledRates(counts, split), /do not match/);
});

test('labeled rates: invariants hold for every split of random simulations', () => {
  let state = 11;
  const random = () => ((state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const queries: CacheQuery[] = [];
  for (let item = 0; item < 100; item++) {
    for (const kind of ['rewrite', 'related'] as const) {
      const top = Array.from({ length: 2 }, () => ({ id: Math.floor(random() * 10), similarity: random() }))
        .sort((a, b) => b.similarity - a.similarity);
      queries.push({ kind, itemId: item % 10, top });
    }
  }
  const choices: (HitLabel | undefined)[] = ['same', 'different', 'unknown', undefined];
  for (const threshold of [0.2, 0.5, 0.8]) {
    const { counts, otherHits } = simulateCache(queries, { threshold, depth: 1 });
    const labels = new Map<string, HitLabel>();
    for (const h of otherHits) {
      const choice = choices[Math.floor(random() * choices.length)];
      if (choice) labels.set(hitKey(h.kind, h.itemId, h.servedId), choice);
    }
    const r = labeledRates(counts, labelOtherHits(otherHits, labels));
    // Every rewrite is right, wrong or missed: at the low end of "right" the unknowns sit in "wrong".
    assert.ok(Math.abs(r.rewriteCorrect.low + r.rewriteWrong.high + r.rewriteMiss - 1) < 1e-12);
    assert.ok(Math.abs(r.rewriteCorrect.high + r.rewriteWrong.low + r.rewriteMiss - 1) < 1e-12);
    for (const b of [r.rewriteCorrect, r.rewriteWrong, r.relatedWrong, r.relatedCorrect]) {
      assert.ok(b.low <= b.high && b.low >= 0 && b.high <= 1);
    }
  }
});

test('countOrderFlips: counts disagreements by kind, candidate and direction', () => {
  const pairs = [
    { kind: 'rewrite' as const, own: true, ab: true, ba: true }, // agree
    { kind: 'rewrite' as const, own: true, ab: true, ba: false }, // same only first
    { kind: 'rewrite' as const, own: false, ab: false, ba: true }, // same only second
    { kind: 'related' as const, own: true, ab: true, ba: false }, // same only first
    { kind: 'related' as const, own: true, ab: false, ba: false }, // agree
    { kind: 'related' as const, own: false, ab: true, ba: false }, // same only first
  ];
  assert.deepEqual(countOrderFlips(pairs), {
    'rewrite-own': { judged: 2, flipped: 1, sameOnlyFirst: 1, sameOnlySecond: 0 },
    'rewrite-other': { judged: 1, flipped: 1, sameOnlyFirst: 0, sameOnlySecond: 1 },
    'related-own': { judged: 2, flipped: 1, sameOnlyFirst: 1, sameOnlySecond: 0 },
    'related-other': { judged: 1, flipped: 1, sameOnlyFirst: 1, sameOnlySecond: 0 },
  });
});

test('both orders: a candidate rejected in one order falls through to the next one', () => {
  // A query whose top candidate passes only in the first order, and whose second passes in both.
  const queries: CacheQuery[] = [
    { kind: 'related', itemId: 0, top: [{ id: 5, similarity: 0.9 }, { id: 0, similarity: 0.8 }] },
  ];
  const ab = (_q: CacheQuery, id: number) => id === 5 || id === 0;
  const ba = (_q: CacheQuery, id: number) => id === 0;
  const one = simulateCache(queries, { threshold: 0.6, depth: 2, judge: ab }).counts;
  const both = simulateCache(queries, { threshold: 0.6, depth: 2, judge: (q, id) => ab(q, id) && ba(q, id) }).counts;
  // One order serves the other original (5); both orders reject it and fall through to the own original.
  assert.equal(one.relatedOther, 1);
  assert.equal(both.relatedOther, 0);
  assert.equal(both.relatedOwn, 1);
});
