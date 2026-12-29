/**
 * Track A: real patient questions (Medical Question Pairs) against a whole cache.
 *
 * Part 1, pairs: can any threshold separate doctor-written rewrites from related-but-different
 * questions written with similar keywords?
 *
 * Part 2, whole cache: every original question is stored in the cache. Queries are the rewrites
 * (should hit their own original) and the related questions (should miss). Each query retrieves
 * its top-k neighbors from the entire cache, so a wrong neighbor can win, as in production.
 */
import { shortDigest } from './ollama-models.ts';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { OllamaEmbedder } from './embed.ts';
import { ClaudeJudge, CostLimitReached, EFFORTS, type Effort, PRICES_READ_ON, type Thinking, costUsd, isClaudeModel } from './claude-judge.ts';
import { type Verdict, OllamaJudge } from './judge.ts';
import { cosineSimilarity, percentile } from './metrics.ts';
import { MQP_URL, loadMqp, seededShuffle } from './mqp.ts';
import { type LabelRow, labelsForRun, pairHash, parseLabelFile } from './labels.ts';
import { runInOrder } from './pool.ts';
import { PROMPTS } from './prompts.ts';
import {
  type Bound,
  type CacheCounts,
  type CacheQuery,
  type HitLabel,
  type LabeledRates,
  type LegacyRates,
  type OrderPair,
  countOrderFlips,
  hitKey,
  labelOtherHits,
  labeledRates,
  legacyRates,
  simulateCache,
} from './whole-cache.ts';

const { values } = parseArgs({
  options: {
    data: { type: 'string', default: MQP_URL },
    sample: { type: 'string', default: '150' },
    seed: { type: 'string', default: '42' },
    k: { type: 'string', default: '3' },
    thresholds: { type: 'string', default: '0.55,0.6,0.65,0.7,0.75,0.8,0.85,0.9' },
    'judge-thresholds': { type: 'string', default: '0.6,0.7' },
    // An Ollama model, or a Claude model ("claude-...", needs ANTHROPIC_API_KEY and costs money).
    judge: { type: 'string', default: 'qwen2.5:3b' },
    prompt: { type: 'string', default: 'health' },
    // "ab": the judge sees the new question first, as a real cache would ask. "ab,ba": also with
    // the cached question first, to measure order symmetry and a policy that needs both to agree.
    orders: { type: 'string', default: 'ab,ba' },
    'max-judge-calls': { type: 'string', default: '2000' },
    // Claude judges only. Checked before every request; calls already started finish, so a run
    // ends over --max-cost by at most the calls in flight (--concurrency).
    effort: { type: 'string', default: 'low' },
    thinking: { type: 'string', default: 'adaptive' },
    concurrency: { type: 'string', default: '8' },
    'max-cost': { type: 'string', default: '5' },
    // Stop judging after this many minutes and report on the queries finished so far.
    'time-budget': { type: 'string', default: '35' },
    'embed-model': { type: 'string', default: 'nomic-embed-text' },
    // Split a run in two: --embed-only fills the embedding cache and prints the digest of the weights;
    // --embed-digest then reads that cache without an Ollama server.
    'embed-only': { type: 'boolean', default: false },
    'embed-digest': { type: 'string' },
    prefix: { type: 'string', default: 'none' },
    host: { type: 'string', default: process.env.OLLAMA_HOST ?? 'http://localhost:11434' },
    out: { type: 'string', default: 'results' },
    // Folder under --out for this run's report, so runs with different judges do not overwrite each other.
    'report-dir': { type: 'string', default: 'mqp' },
    // Hand labels for hits on other originals (ids and hashes only; see src/labels.ts).
    labels: { type: 'string', default: 'data/mqp-labels.csv' },
  },
});

function positiveInteger(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a positive integer, got "${value}"`);
  return n;
}
function thresholdList(name: string, value: string): number[] {
  const parsed = value.split(',').map((s) => s.trim()).filter((s) => s !== '');
  const numbers = parsed.map(Number);
  const bad = parsed.filter((_, i) => !Number.isFinite(numbers[i]) || numbers[i] < -1 || numbers[i] > 1);
  if (bad.length > 0 || numbers.length === 0) {
    throw new Error(`--${name} must be a comma-separated list of numbers in [-1, 1], got "${value}"`);
  }
  return [...new Set(numbers)].sort((a, b) => a - b);
}
const sampleSize = positiveInteger('sample', values.sample!);
const k = positiveInteger('k', values.k!);
const seed = Number(values.seed);
if (!Number.isInteger(seed)) throw new Error(`--seed must be an integer, got "${values.seed}"`);
const thresholds = thresholdList('thresholds', values.thresholds!);
const judgeThresholds = thresholdList('judge-thresholds', values['judge-thresholds']!);
if (values.orders !== 'ab' && values.orders !== 'ab,ba') throw new Error(`--orders must be "ab" or "ab,ba", got "${values.orders}"`);
const bothOrders = values.orders === 'ab,ba';
if (!PROMPTS[values.prompt!]) throw new Error(`Unknown prompt "${values.prompt}"`);
// The report folder is joined to --out and, in CI, passed to `git add`: one folder name, no path.
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(values['report-dir']!)) {
  throw new Error(`--report-dir must be a single folder name (letters, digits, ".", "_", "-"), got "${values['report-dir']}"`);
}

if (!EFFORTS.includes(values.effort as Effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}, got "${values.effort}"`);
if (values.thinking !== 'adaptive' && values.thinking !== 'disabled') {
  throw new Error(`--thinking must be "adaptive" or "disabled", got "${values.thinking}"`);
}
const maxCostUsd = Number(values['max-cost']);
if (!(maxCostUsd > 0) || !Number.isFinite(maxCostUsd)) throw new Error(`--max-cost must be a positive number, got "${values['max-cost']}"`);
// Ollama serves one request at a time here, so its latency numbers stay free of queueing.
const concurrency = isClaudeModel(values.judge!) ? positiveInteger('concurrency', values.concurrency!) : 1;

const judgeOptions = {
  model: values.judge!,
  promptName: values.prompt!,
  systemPrompt: PROMPTS[values.prompt!],
  cachePath: join(values.out!, '.judge-cache.json'),
};
// Built before the slow part, so a bad option or a missing key fails right away.
const claudeJudge =
  isClaudeModel(values.judge!) && !values['embed-only']
    ? new ClaudeJudge({
        ...judgeOptions,
        effort: values.effort as Effort,
        thinking: values.thinking as Thinking,
        apiKey: process.env.ANTHROPIC_API_KEY ?? '',
        maxCostUsd,
      })
    : undefined;

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
const num = (v: number) => v.toFixed(3);

// ---------- Data and embeddings ----------
const items = await loadMqp(values.data!);
console.log(`Loaded ${items.length} MQP questions with one rewrite and one related question each.`);

const labelsExist = await access(values.labels!).then(() => true, () => false);
const labelRows: LabelRow[] = labelsExist ? parseLabelFile(await readFile(values.labels!, 'utf8')) : [];
console.log(`Hand labels: ${labelRows.length} in ${values.labels}${labelsExist ? '' : ' (file not found)'}.`);

const embedder = new OllamaEmbedder({
  model: values['embed-model']!,
  prefix: values.prefix === 'none' ? '' : values.prefix!,
  host: values.host!,
  cachePath: join(values.out!, '.embeddings-cache.json'),
  digest: values['embed-digest'],
});
const originals = await embedder.embed(items.map((i) => i.original));
const positives = await embedder.embed(items.map((i) => i.positive));
const negatives = await embedder.embed(items.map((i) => i.negative));
if (values['embed-only']) {
  console.log(`Embedding digest: ${embedder.digest}`);
  process.exit(0);
}

// ---------- Part 1: pairs ----------
const posSims = items.map((_, i) => cosineSimilarity(originals[i], positives[i]));
const negSims = items.map((_, i) => cosineSimilarity(originals[i], negatives[i]));
const share = (xs: number[], t: number) => xs.filter((x) => x >= t).length / xs.length;
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

const pairSweep: { threshold: number; reused: number; falseHits: number }[] = [];
for (let i = 50; i <= 99; i++) {
  const t = i / 100;
  pairSweep.push({ threshold: t, reused: share(posSims, t), falseHits: share(negSims, t) });
}
const worstNegative = Math.max(...negSims);
const safe = Math.ceil((worstNegative + 1e-9) * 1000) / 1000;
const onePercent = percentile(negSims, 99);
// Share of pairs where the related question is closer to the original than the rewrite is.
const inverted = items.filter((_, i) => negSims[i] >= posSims[i]).length / items.length;

// ---------- Part 2: whole cache ----------
interface Query extends CacheQuery {
  text: string;
}

const sampled = seededShuffle(items.map((i) => i.id), seed).slice(0, sampleSize);
const queries: Query[] = [];
for (const id of sampled) {
  for (const kind of ['rewrite', 'related'] as const) {
    const vector = kind === 'rewrite' ? positives[id] : negatives[id];
    const top = originals
      .map((cached, cachedId) => ({ id: cachedId, similarity: cosineSimilarity(vector, cached) }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, k);
    queries.push({ itemId: id, kind, text: kind === 'rewrite' ? items[id].positive : items[id].negative, top });
  }
}

const lowestJudgeThreshold = judgeThresholds[0];
const plannedCalls = queries.reduce(
  (sum, q) => sum + q.top.filter((c) => c.similarity >= lowestJudgeThreshold).length,
  0,
);
console.log(
  `Cache: ${items.length} stored questions. Queries: ${queries.length}. ` +
    `Judge calls needed at most: ${plannedCalls * (bothOrders ? 2 : 1)} (top-${k}, threshold ${lowestJudgeThreshold}` +
    `${bothOrders ? ', both orders' : ''}).`,
);
if (plannedCalls * (bothOrders ? 2 : 1) > Number(values['max-judge-calls'])) {
  throw new Error(`Would need ${plannedCalls * (bothOrders ? 2 : 1)} judge calls; limit is ${values['max-judge-calls']}. Lower --sample.`);
}

const ollamaJudge = claudeJudge ? undefined : new OllamaJudge({ ...judgeOptions, host: values.host! });
const judge = claudeJudge ?? ollamaJudge!;
const verdicts = new Map<string, Verdict>();
/** The same candidates with the cached question first; empty unless --orders is "ab,ba". */
const reversed = new Map<string, Verdict>();
const budgetMs = Number(values['time-budget']) * 60_000;
const judgingStarted = Date.now();
let stopReason = '';
// Queries come in (rewrite, related) pairs. The time budget stops between pairs; the cost limit can
// also stop inside one, and that pair is then left out, so the sample stays balanced.
const shouldStop = () => {
  if (stopReason) return true;
  if (Date.now() - judgingStarted > budgetMs) stopReason = 'time';
  else if (claudeJudge && claudeJudge.spentUsd >= maxCostUsd) stopReason = 'cost';
  return stopReason !== '';
};
let finishedPairs = 0;
let donePairs: number;
try {
  donePairs = await runInOrder(queries.length / 2, concurrency, shouldStop, async (pair) => {
    try {
      for (const q of [queries[2 * pair], queries[2 * pair + 1]]) {
        for (const c of q.top.filter((c) => c.similarity >= lowestJudgeThreshold)) {
          // The new question first, the cached one second, as a real cache would ask.
          verdicts.set(`${q.kind}:${q.itemId}:${c.id}`, await judge.judge(q.text, items[c.id].original));
          if (bothOrders) reversed.set(`${q.kind}:${q.itemId}:${c.id}`, await judge.judge(items[c.id].original, q.text));
        }
      }
    } catch (error) {
      if (!(error instanceof CostLimitReached)) throw error;
      // The pair is left unfinished and out of the report; its paid verdicts stay in the cache.
      stopReason ||= 'cost';
      return false;
    }
    if (++finishedPairs % 25 === 0) console.log(`  judged queries: ${finishedPairs * 2}/${queries.length}`);
  });
} finally {
  // Paid verdicts reach the disk even when a later call fails.
  await claudeJudge?.flush();
}
const done = donePairs * 2;
if (done < queries.length) console.log(`  ${stopReason} budget reached after ${done} queries; reporting on those.`);
if (claudeJudge) console.log(`Spent in this run: US$ ${claudeJudge.spentUsd.toFixed(4)}.`);
// Verdicts are cached on disk, so a later run resumes where this one stopped.
const usedQueries = queries.slice(0, done);
const usedPairs = usedQueries.length / 2;
if (usedPairs === 0) throw new Error('No queries were judged within the budget.');

interface Outcome extends LegacyRates {
  policy: string;
  threshold: number;
  counts: CacheCounts;
  otherHits: ReturnType<typeof simulateCache>['otherHits'];
}

const verdictIn = (map: Map<string, Verdict>) => (q: CacheQuery, candidateId: number): boolean => {
  const verdict = map.get(`${q.kind}:${q.itemId}:${candidateId}`);
  if (!verdict) throw new Error(`No judge verdict for ${q.kind} ${q.itemId} vs. cached ${candidateId}`);
  return verdict.same;
};
const verdictOf = verdictIn(verdicts);
const reversedOf = verdictIn(reversed);
// Both orders must say "same".
const bothOrdersOf = (q: CacheQuery, candidateId: number): boolean => verdictOf(q, candidateId) && reversedOf(q, candidateId);

// Hits on an original other than the query's own, across all policies: the set MQP leaves unlabeled.
const unlabeled = new Map<string, { kind: string; itemId: number; servedId: number; similarity: number; policies: string[] }>();

type JudgeMode = 'none' | 'ab' | 'both';

function simulate(policy: string, threshold: number, mode: JudgeMode, depth: number): Outcome {
  const judgeFn = mode === 'none' ? undefined : mode === 'ab' ? verdictOf : bothOrdersOf;
  const { counts, otherHits } = simulateCache(usedQueries, { threshold, depth, judge: judgeFn });
  // A both-orders check asks the judge twice about every candidate.
  if (mode === 'both') counts.judgeCalls *= 2;
  for (const h of otherHits) {
    const key = `${h.kind}:${h.itemId}:${h.servedId}`;
    const entry = unlabeled.get(key) ?? { ...h, policies: [] };
    entry.policies.push(`${policy} @ ${threshold.toFixed(2)}`);
    unlabeled.set(key, entry);
  }
  return { policy, threshold, counts, otherHits, ...legacyRates(counts) };
}

const outcomes: Outcome[] = thresholds.map((t) => simulate('threshold only (top-1)', t, 'none', 1));
for (const t of judgeThresholds) {
  outcomes.push(simulate(`threshold + judge (top-1)`, t, 'ab', 1));
  if (k > 1) outcomes.push(simulate(`threshold + judge (top-${k})`, t, 'ab', k));
  if (bothOrders) {
    outcomes.push(simulate(`threshold + judge (top-1), both orders`, t, 'both', 1));
    if (k > 1) outcomes.push(simulate(`threshold + judge (top-${k}), both orders`, t, 'both', k));
  }
}

// Apply hand labels to the hits this run produced. A label whose questions changed is an error.
const queryText = (kind: string, itemId: number) => (kind === 'rewrite' ? items[itemId].positive : items[itemId].negative);
const runHashes = new Map(
  [...unlabeled.values()].map((h) => [hitKey(h.kind as 'rewrite' | 'related', h.itemId, h.servedId), pairHash(queryText(h.kind, h.itemId), items[h.servedId].original)]),
);
const labels: Map<string, HitLabel> = labelsForRun(labelRows, runHashes);
const labeled: (LabeledRates & { policy: string; threshold: number })[] = outcomes.map((o) => ({
  policy: o.policy,
  threshold: o.threshold,
  ...labeledRates(o.counts, labelOtherHits(o.otherHits, labels)),
}));
const labeledPairs = [...labels.values()].filter((l) => l !== 'unknown').length;

const allVerdicts = [...verdicts.values(), ...reversed.values()];
const latencies = allVerdicts.map((v) => v.latencyMs);
const invalid = allVerdicts.filter((v) => !v.valid).length;
const rank1Correct = usedQueries.filter((q) => q.kind === 'rewrite' && q.top[0].id === q.itemId).length / usedPairs;

// ---------- Report ----------
const lines: string[] = [];
lines.push('# Track A: real patient questions against a whole cache', '');
lines.push(
  'Data: [Medical Question Pairs](https://github.com/curai/medical-question-pair-dataset) (McCreery et al., KDD 2020): ' +
    `${items.length} real patient questions, each with a doctor-written **rewrite** (same intent) and a **related** question ` +
    'written with similar keywords whose answer would be wrong. The dataset is downloaded at run time and not stored here, ' +
    'so this report shows aggregates only.',
  '',
);
if (ollamaJudge) {
  lines.push(
    `Embeddings: ${embedder.name}. Judge: ${judge.name}. ` +
      `Weights (Ollama digests): ${shortDigest(embedder.digest ?? '')}, ${shortDigest(ollamaJudge.digest ?? '')}.`,
    '',
  );
} else {
  const served = [...new Set(allVerdicts.map((v) => v.servedModel))].sort().join(', ');
  const days = allVerdicts.map((v) => v.judgedOn ?? '').sort();
  lines.push(
    `Embeddings: ${embedder.name}, weights (Ollama digest) ${shortDigest(embedder.digest ?? '')}. Judge: ${judge.name}, ` +
      `served as ${served}, judged ${[...new Set([days[0], days.at(-1)])].join(' to ')}. A hosted model has no weights digest.`,
    '',
  );
}

lines.push('## Part 1: pairs', '');
lines.push(`- Mean similarity, original vs. rewrite: **${num(mean(posSims))}**`);
lines.push(`- Mean similarity, original vs. related question: **${num(mean(negSims))}**`);
lines.push(`- Pairs where the related question is closer than the rewrite: **${pct(inverted)}**`);
lines.push(
  `- Safe threshold (no related question accepted): **${safe > 1 ? 'none' : safe}**, reusing **${pct(share(posSims, safe))}** of rewrites`,
);
lines.push(
  `- Threshold that accepts only 1% of related questions: **${num(onePercent)}**, reusing **${pct(share(posSims, onePercent))}** of rewrites`,
  '',
);
lines.push('| Threshold | Rewrites reused | Related questions accepted |', '|---:|---:|---:|');
for (const r of pairSweep.filter((r) => [0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9, 0.95].some((t) => Math.abs(t - r.threshold) < 1e-9))) {
  lines.push(`| ${r.threshold.toFixed(2)} | ${pct(r.reused)} | ${pct(r.falseHits)} |`);
}
lines.push('');

lines.push('## Part 2: whole cache', '');
lines.push(
  `All ${items.length} originals are stored. ${usedQueries.length} queries (${usedPairs} rewrites and ${usedPairs} related ` +
    `questions, sampled with seed ${seed}) each search the entire cache for their top ${k} neighbors. ` +
    `The rewrite's own original is the nearest neighbor in **${pct(rank1Correct)}** of cases.`,
  '',
);
lines.push(
  '| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Rewrites: miss | Related: wrong answer | Judge calls per query |',
  '|---|---:|---:|---:|---:|---:|---:|',
);
for (const o of outcomes) {
  lines.push(
    `| ${o.policy} | ${o.threshold.toFixed(2)} | ${pct(o.rewriteCorrect)} | ${pct(o.rewriteWrong)} | ${pct(o.rewriteMiss)} | ${pct(o.relatedWrong)} | ${o.policy.startsWith('threshold only') ? '-' : o.judgeCallsPerQuery.toFixed(2)} |`,
  );
}
lines.push('');

lines.push('## Wrong answers per 1,000 queries, by traffic mix', '');
lines.push(
  'Real traffic mixes rewrites of cached questions with related-but-different ones. Nobody knows that mix without production ' +
    'data, so the table varies it. Both columns count only queries that have a close question in the cache; brand-new ' +
    'questions would mostly miss and are left out.',
  '',
);
const mixes = [0, 0.1, 0.25, 0.5];
lines.push(
  `| Policy | Threshold | ${mixes.map((m) => `${Math.round(m * 100)}% related: wrong / saved`).join(' | ')} |`,
  `|---|---:|${mixes.map(() => '---:').join('|')}|`,
);
for (const o of outcomes.filter((o) => [0.6, 0.7, 0.8, 0.85].some((t) => Math.abs(t - o.threshold) < 1e-9))) {
  const cells = mixes.map((m) => {
    const wrong = 1000 * ((1 - m) * o.rewriteWrong + m * o.relatedWrong);
    const saved = 1000 * (1 - m) * o.rewriteCorrect;
    return `${Math.round(wrong)} / ${Math.round(saved)}`;
  });
  lines.push(`| ${o.policy} | ${o.threshold.toFixed(2)} | ${cells.join(' | ')} |`);
}
lines.push('');

lines.push('## Hits on a different original', '');
lines.push(
  'MQP labels each query only against its own original. When the cache serves a *different* original, the dataset does ' +
    'not say whether that answer would be right, yet the tables above count it as wrong. This table shows how many ' +
    'of the counted wrong answers are such unlabeled hits; the rest are labeled wrong by MQP.',
  '',
);
lines.push(
  '| Policy | Threshold | Rewrites: other original | Related: own original (labeled wrong) | Related: other original |',
  '|---|---:|---:|---:|---:|',
);
for (const o of outcomes) {
  const c = o.counts;
  lines.push(`| ${o.policy} | ${o.threshold.toFixed(2)} | ${c.rewriteOther} / ${c.rewrites} | ${c.relatedOwn} / ${c.related} | ${c.relatedOther} / ${c.related} |`);
}
lines.push(
  '',
  `${unlabeled.size} distinct (query, served original) pairs need a label across all policies; ${labeledPairs} have a ` +
    'same/different label. In the tables above all of them count as wrong, so the "wrong answer" rates there are an ' +
    'upper bound for rewrites and for related questions alike, and the share of rewrites answered correctly is a lower ' +
    'bound: a hit on another original may be right.',
  '',
);

lines.push('## With hand labels', '');
lines.push(
  `Hits on another original that carry a hand label (${values.labels}) are counted as right or wrong. The rest stay ` +
    'unknown, so each rate that depends on them is shown as a range: from all unknown hits on one side to all on the ' +
    'other. With every hit labeled, the two ends meet. The labels are one person\'s judgment, not ground truth.',
  '',
);
const range = (b: Bound) => (Math.abs(b.high - b.low) < 1e-12 ? pct(b.low) : `${pct(b.low)} – ${pct(b.high)}`);
lines.push(
  '| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Related: wrong answer | Related: right answer from another original | Hits still unknown |',
  '|---|---:|---:|---:|---:|---:|---:|',
);
for (const r of labeled) {
  lines.push(
    `| ${r.policy} | ${r.threshold.toFixed(2)} | ${range(r.rewriteCorrect)} | ${range(r.rewriteWrong)} | ${range(r.relatedWrong)} | ${range(r.relatedCorrect)} | ${pct(r.unknownShare)} |`,
  );
}
lines.push('');

if (bothOrders) {
  const pairs: OrderPair[] = [];
  for (const q of usedQueries) {
    for (const c of q.top.filter((c) => c.similarity >= lowestJudgeThreshold)) {
      pairs.push({ kind: q.kind, own: c.id === q.itemId, ab: verdictOf(q, c.id), ba: reversedOf(q, c.id) });
    }
  }
  const flips = countOrderFlips(pairs);
  lines.push('## Order symmetry', '');
  lines.push(
    'Every candidate the judge saw was judged twice: the new question first, as a cache would ask, and the cached ' +
      'question first. "Same only first" means the second order said different, so requiring both orders removes ' +
      'that acceptance.',
    '',
  );
  lines.push('| Query | Candidate | Judged | Orders disagree | Same only first | Same only second |', '|---|---|---:|---:|---:|---:|');
  for (const [key, label] of [
    ['rewrite-own', ['rewrite', 'own original']],
    ['rewrite-other', ['rewrite', 'other original']],
    ['related-own', ['related', 'own original']],
    ['related-other', ['related', 'other original']],
  ] as const) {
    const f = flips[key];
    lines.push(`| ${label[0]} | ${label[1]} | ${f.judged} | ${f.flipped} | ${f.sameOnlyFirst} | ${f.sameOnlySecond} |`);
  }
  lines.push('');
}

lines.push('## Judge cost', '');
lines.push(
  `${allVerdicts.length} judge calls, ${invalid} invalid replies. ` +
    `${claudeJudge ? `Latency, wall clock with the network included, up to ${concurrency} calls at a time` : 'Latency on this runner'}: ` +
    `mean ${Math.round(mean(latencies))} ms, p95 ${Math.round(percentile(latencies, 95))} ms.`,
  '',
);
if (claudeJudge) {
  const usages = allVerdicts.map((v) => v.usage!);
  const meanCost = mean(usages.map((u) => costUsd(values.judge!, u)));
  lines.push(
    `Tokens per call: mean ${Math.round(mean(usages.map((u) => u.inputTokens)))} in, ` +
      `${Math.round(mean(usages.map((u) => u.outputTokens)))} out, of which ${Math.round(mean(usages.map((u) => u.thinkingTokens)))} thinking. ` +
      `Cost: US$ ${(meanCost * 1000).toFixed(3)} per 1,000 calls, US$ ${(meanCost * usages.length).toFixed(3)} for all of them, ` +
      `at list prices read on ${PRICES_READ_ON}.`,
    '',
  );
}

lines.push('## Caveats', '');
lines.push('- The related questions were written on purpose to share keywords with the original: they are realistic in wording, not in frequency.');
lines.push('- Rewrites may change details the doctor judged irrelevant (for example, an age). A strict judge can call those "different", which lowers savings but not safety.');
lines.push('- Hits on a different original count as wrong in the main tables, although MQP does not label them; the hand-labeled ranges are in "With hand labels".');
lines.push('- The judge compares two questions, never the stored answer: it measures shared intent, not whether a concrete answer applies.');
if (claudeJudge) {
  lines.push('- The dataset has been public since 2020, so a hosted model may have seen it in training. A good score here needs confirmation on unpublished questions.');
  lines.push('- These models take no temperature setting, so a rerun without the verdict cache can change some verdicts.');
}
lines.push(`- ${usedPairs} sampled queries per kind: at ${pct(1 / usedPairs)} per query, small rates are noisy.`);
if (usedPairs < sampleSize) {
  lines.push(`- The ${stopReason} budget stopped judging after ${usedPairs} of the ${sampleSize} planned pairs; rerunning the workflow resumes from the cached verdicts.`);
}
lines.push('');

const outDir = join(values.out!, values['report-dir']!);
await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'report.md'), lines.join('\n'));
await writeFile(
  join(outDir, 'pair-sweep.csv'),
  ['threshold,rewrites_reused,related_accepted', ...pairSweep.map((r) => `${r.threshold.toFixed(2)},${r.reused.toFixed(4)},${r.falseHits.toFixed(4)}`)].join('\n') + '\n',
);
await writeFile(
  join(outDir, 'cache-sim.csv'),
  [
    'policy,threshold,rewrite_correct,rewrite_wrong,rewrite_miss,related_wrong,judge_calls_per_query',
    ...outcomes.map((o) =>
      [`"${o.policy}"`, o.threshold.toFixed(2), o.rewriteCorrect, o.rewriteWrong, o.rewriteMiss, o.relatedWrong, o.judgeCallsPerQuery]
        .map((v) => (typeof v === 'number' ? v.toFixed(4) : v))
        .join(','),
    ),
  ].join('\n') + '\n',
);
await writeFile(
  join(outDir, 'cache-sim-labeled.csv'),
  [
    'policy,threshold,rewrite_correct_low,rewrite_correct_high,rewrite_wrong_low,rewrite_wrong_high,related_wrong_low,related_wrong_high,related_correct_low,related_correct_high,unknown_share',
    ...labeled.map((r) =>
      [
        `"${r.policy}"`,
        r.threshold.toFixed(2),
        ...[r.rewriteCorrect, r.rewriteWrong, r.relatedWrong, r.relatedCorrect].flatMap((b) => [b.low, b.high]).map((v) => v.toFixed(4)),
        r.unknownShare.toFixed(4),
      ].join(','),
    ),
  ].join('\n') + '\n',
);
// Question texts come from MQP, which has no license, so this file stays out of git (see .gitignore).
const annotationPath = join(values.out!, '.annotation', `${values['report-dir']}-unlabeled-hits.csv`);
const quote = (text: string) => `"${text.replace(/"/g, '""')}"`;
await mkdir(join(values.out!, '.annotation'), { recursive: true });
await writeFile(
  annotationPath,
  [
    'kind,item_id,served_id,similarity,query,served_original,policies,label',
    ...[...unlabeled.values()].map((h) =>
      [
        h.kind,
        h.itemId,
        h.servedId,
        h.similarity.toFixed(4),
        quote(h.kind === 'rewrite' ? items[h.itemId].positive : items[h.itemId].negative),
        quote(items[h.servedId].original),
        quote(h.policies.join('; ')),
        // To fill by hand: same / different / unknown. Labels already in the labels file are filled in.
        labels.get(hitKey(h.kind as 'rewrite' | 'related', h.itemId, h.servedId)) ?? '',
      ].join(','),
    ),
  ].join('\n') + '\n',
);
console.log(lines.join('\n'));
console.log(`Files written to ${outDir}/`);
console.log(`Unlabeled hits for annotation (not committed): ${annotationPath}`);
