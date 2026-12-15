/**
 * Whole-cache simulation for Track A, kept free of I/O so it can be tested directly.
 *
 * MQP labels only three relations per item: original vs. its rewrite (same), and original vs.
 * its related question (different). When a query is served a *different* original, the dataset
 * says nothing about whether that answer would be right. Those hits are counted separately as
 * "other original" instead of being silently folded into right or wrong.
 */

export type QueryKind = 'rewrite' | 'related';

export interface Neighbor {
  id: number;
  similarity: number;
}

export interface CacheQuery {
  /** The MQP item the query was written from: its own original has this id. */
  itemId: number;
  kind: QueryKind;
  /** Nearest cached originals, sorted by similarity, highest first. */
  top: Neighbor[];
}

export interface CachePolicy {
  threshold: number;
  /** How many neighbors to consider, best first (1 = top-1). */
  depth: number;
  /** Omit for threshold-only. Otherwise returns the judge's verdict for (query, cached original). */
  judge?: (query: CacheQuery, candidateId: number) => boolean;
}

export interface CacheCounts {
  rewrites: number;
  related: number;
  /** Rewrite served its own original: labeled correct by MQP. */
  rewriteOwn: number;
  /** Rewrite served another original: not labeled by MQP. */
  rewriteOther: number;
  rewriteMiss: number;
  /** Related question served its own original: labeled wrong by MQP. */
  relatedOwn: number;
  /** Related question served another original: not labeled by MQP. */
  relatedOther: number;
  relatedMiss: number;
  judgeCalls: number;
}

export interface ServedHit {
  kind: QueryKind;
  itemId: number;
  servedId: number;
  similarity: number;
}

export interface SimulationResult {
  counts: CacheCounts;
  /** Every hit on an original other than the query's own: the set that needs labels. */
  otherHits: ServedHit[];
}

export function simulateCache(queries: CacheQuery[], policy: CachePolicy): SimulationResult {
  const { threshold, depth, judge } = policy;
  if (!Number.isFinite(threshold) || threshold < -1 || threshold > 1) {
    throw new Error(`Threshold must be a number in [-1, 1], got ${threshold}`);
  }
  if (!Number.isInteger(depth) || depth < 1) throw new Error(`Depth must be a positive integer, got ${depth}`);

  const counts: CacheCounts = {
    rewrites: 0,
    related: 0,
    rewriteOwn: 0,
    rewriteOther: 0,
    rewriteMiss: 0,
    relatedOwn: 0,
    relatedOther: 0,
    relatedMiss: 0,
    judgeCalls: 0,
  };
  const otherHits: ServedHit[] = [];

  for (const q of queries) {
    for (let i = 1; i < q.top.length; i++) {
      if (q.top[i].similarity > q.top[i - 1].similarity) {
        throw new Error(`Neighbors of ${q.kind} ${q.itemId} are not sorted by similarity`);
      }
    }

    let served: Neighbor | null = null;
    for (const c of q.top.slice(0, depth)) {
      if (c.similarity < threshold) break; // Sorted: nothing further down passes either.
      if (!judge) {
        served = c;
        break;
      }
      counts.judgeCalls++;
      if (judge(q, c.id)) {
        served = c;
        break;
      }
    }

    const own = served !== null && served.id === q.itemId;
    if (q.kind === 'rewrite') {
      counts.rewrites++;
      if (served === null) counts.rewriteMiss++;
      else if (own) counts.rewriteOwn++;
      else counts.rewriteOther++;
    } else {
      counts.related++;
      if (served === null) counts.relatedMiss++;
      else if (own) counts.relatedOwn++;
      else counts.relatedOther++;
    }
    if (served !== null && !own) {
      otherHits.push({ kind: q.kind, itemId: q.itemId, servedId: served.id, similarity: served.similarity });
    }
  }

  return { counts, otherHits };
}

export interface LegacyRates {
  rewriteCorrect: number;
  rewriteWrong: number;
  rewriteMiss: number;
  relatedWrong: number;
  judgeCallsPerQuery: number;
}

/**
 * The rates published before unlabeled hits were split out: every hit on another original counts
 * as wrong. Kept so earlier reports stay comparable; read them as an upper bound on wrong answers.
 */
export function legacyRates(c: CacheCounts): LegacyRates {
  if (c.rewrites === 0 || c.related === 0) throw new Error('Need at least one rewrite and one related query');
  const queries = c.rewrites + c.related;
  return {
    rewriteCorrect: c.rewriteOwn / c.rewrites,
    rewriteWrong: c.rewriteOther / c.rewrites,
    rewriteMiss: c.rewriteMiss / c.rewrites,
    relatedWrong: (c.relatedOwn + c.relatedOther) / c.related,
    judgeCallsPerQuery: c.judgeCalls / queries,
  };
}

/**
 * Hand label for a hit on another original. `same`: the served original asks the same thing as
 * the query, so its answer would be right. `different`: the answer would be wrong. `unknown`: the
 * annotator could not tell. A hit with no label counts as `unknown`.
 */
export type HitLabel = 'same' | 'different' | 'unknown';

export const HIT_LABELS: readonly HitLabel[] = ['same', 'different', 'unknown'];

export function hitKey(kind: QueryKind, itemId: number, servedId: number): string {
  return `${kind}:${itemId}:${servedId}`;
}

export interface LabeledOtherHits {
  rewriteSame: number;
  rewriteDifferent: number;
  rewriteUnknown: number;
  relatedSame: number;
  relatedDifferent: number;
  relatedUnknown: number;
}

/** Splits one policy's hits on other originals by hand label. Missing labels count as unknown. */
export function labelOtherHits(otherHits: ServedHit[], labels: ReadonlyMap<string, HitLabel>): LabeledOtherHits {
  const split: LabeledOtherHits = {
    rewriteSame: 0,
    rewriteDifferent: 0,
    rewriteUnknown: 0,
    relatedSame: 0,
    relatedDifferent: 0,
    relatedUnknown: 0,
  };
  for (const h of otherHits) {
    const label = labels.get(hitKey(h.kind, h.itemId, h.servedId)) ?? 'unknown';
    const suffix = label === 'same' ? 'Same' : label === 'different' ? 'Different' : 'Unknown';
    split[`${h.kind}${suffix}`]++;
  }
  return split;
}

/** The range a rate can take depending on how the unknown hits turn out. */
export interface Bound {
  low: number;
  high: number;
}

export interface LabeledRates {
  /** Rewrites served a right answer: own original, or another original labeled same. */
  rewriteCorrect: Bound;
  /** Rewrites served another original labeled different (low) or not labeled same (high). */
  rewriteWrong: Bound;
  rewriteMiss: number;
  /** Related questions served a wrong answer: own original (MQP label), plus other originals. */
  relatedWrong: Bound;
  /** Related questions served another original labeled same: a right answer MQP does not count. */
  relatedCorrect: Bound;
  /** Share of this policy's other-original hits that still have no same/different label. */
  unknownShare: number;
}

/**
 * Rates once hits on other originals carry hand labels. Each rate that depends on unknown hits is
 * a [low, high] range; with every hit labeled the two ends meet. With no labels at all, the high end
 * of each wrong-answer rate equals the legacy rate.
 */
export function labeledRates(c: CacheCounts, split: LabeledOtherHits): LabeledRates {
  if (c.rewrites === 0 || c.related === 0) throw new Error('Need at least one rewrite and one related query');
  const rewriteSplit = split.rewriteSame + split.rewriteDifferent + split.rewriteUnknown;
  const relatedSplit = split.relatedSame + split.relatedDifferent + split.relatedUnknown;
  if (rewriteSplit !== c.rewriteOther || relatedSplit !== c.relatedOther) {
    throw new Error(
      `Labeled hits (${rewriteSplit} rewrites, ${relatedSplit} related) do not match the counts ` +
        `(${c.rewriteOther}, ${c.relatedOther})`,
    );
  }
  const others = c.rewriteOther + c.relatedOther;
  return {
    rewriteCorrect: {
      low: (c.rewriteOwn + split.rewriteSame) / c.rewrites,
      high: (c.rewriteOwn + split.rewriteSame + split.rewriteUnknown) / c.rewrites,
    },
    rewriteWrong: {
      low: split.rewriteDifferent / c.rewrites,
      high: (split.rewriteDifferent + split.rewriteUnknown) / c.rewrites,
    },
    rewriteMiss: c.rewriteMiss / c.rewrites,
    relatedWrong: {
      low: (c.relatedOwn + split.relatedDifferent) / c.related,
      high: (c.relatedOwn + split.relatedDifferent + split.relatedUnknown) / c.related,
    },
    relatedCorrect: {
      low: split.relatedSame / c.related,
      high: (split.relatedSame + split.relatedUnknown) / c.related,
    },
    unknownShare: others === 0 ? 0 : (split.rewriteUnknown + split.relatedUnknown) / others,
  };
}

/** One candidate judged in both orders: the query first (ab) and the cached question first (ba). */
export interface OrderPair {
  kind: QueryKind;
  /** The candidate is the query's own original. */
  own: boolean;
  ab: boolean;
  ba: boolean;
}

export interface OrderFlips {
  judged: number;
  /** Candidates where the two orders disagree. */
  flipped: number;
  /** Disagreements where the query-first order said "same": requiring both orders removes that acceptance. */
  sameOnlyFirst: number;
  /** Disagreements where only the cached-question-first order said "same". */
  sameOnlySecond: number;
}

/** Counts order disagreements per query kind and per candidate type (own original or another one). */
export function countOrderFlips(pairs: OrderPair[]): Record<`${QueryKind}-${'own' | 'other'}`, OrderFlips> {
  const empty = (): OrderFlips => ({ judged: 0, flipped: 0, sameOnlyFirst: 0, sameOnlySecond: 0 });
  const out = { 'rewrite-own': empty(), 'rewrite-other': empty(), 'related-own': empty(), 'related-other': empty() };
  for (const p of pairs) {
    const bucket = out[`${p.kind}-${p.own ? 'own' : 'other'}`];
    bucket.judged++;
    if (p.ab !== p.ba) {
      bucket.flipped++;
      if (p.ab) bucket.sameOnlyFirst++;
      else bucket.sameOnlySecond++;
    }
  }
  return out;
}
