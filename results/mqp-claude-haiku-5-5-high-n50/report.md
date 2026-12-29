# Track A: real patient questions against a whole cache

Data: [Medical Question Pairs](https://github.com/curai/medical-question-pair-dataset) (McCreery et al., KDD 2020): 1524 real patient questions, each with a doctor-written **rewrite** (same intent) and a **related** question written with similar keywords whose answer would be wrong. The dataset is downloaded at run time and not stored here, so this report shows aggregates only.

Embeddings: nomic-embed-text | prefix: none, weights (Ollama digest) 0a109f422b47. Judge: claude-haiku-5-5 (health, effort high, thinking adaptive), served as claude-haiku-5-5, judged 2026-12-29. A hosted model has no weights digest.

## Part 1: pairs

- Mean similarity, original vs. rewrite: **0.858**
- Mean similarity, original vs. related question: **0.708**
- Pairs where the related question is closer than the rewrite: **4.7%**
- Safe threshold (no related question accepted): **0.977**, reusing **1.0%** of rewrites
- Threshold that accepts only 1% of related questions: **0.907**, reusing **29.5%** of rewrites

| Threshold | Rewrites reused | Related questions accepted |
|---:|---:|---:|
| 0.60 | 99.9% | 87.8% |
| 0.65 | 98.8% | 72.8% |
| 0.70 | 96.3% | 54.0% |
| 0.75 | 90.8% | 34.4% |
| 0.80 | 79.2% | 16.7% |
| 0.85 | 61.0% | 5.7% |
| 0.90 | 33.0% | 1.2% |
| 0.95 | 8.1% | 0.1% |

## Part 2: whole cache

All 1524 originals are stored. 100 queries (50 rewrites and 50 related questions, sampled with seed 42) each search the entire cache for their top 1 neighbors. The rewrite's own original is the nearest neighbor in **94.0%** of cases.

| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Rewrites: miss | Related: wrong answer | Judge calls per query |
|---|---:|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 94.0% | 6.0% | 0.0% | 100.0% | - |
| threshold only (top-1) | 0.60 | 94.0% | 6.0% | 0.0% | 100.0% | - |
| threshold only (top-1) | 0.65 | 94.0% | 6.0% | 0.0% | 92.0% | - |
| threshold only (top-1) | 0.70 | 94.0% | 6.0% | 0.0% | 80.0% | - |
| threshold only (top-1) | 0.75 | 88.0% | 4.0% | 8.0% | 36.0% | - |
| threshold only (top-1) | 0.80 | 68.0% | 4.0% | 28.0% | 6.0% | - |
| threshold only (top-1) | 0.85 | 48.0% | 0.0% | 52.0% | 2.0% | - |
| threshold only (top-1) | 0.90 | 24.0% | 0.0% | 76.0% | 0.0% | - |
| threshold + judge (top-1) | 0.60 | 76.0% | 0.0% | 24.0% | 2.0% | 1.00 |
| threshold + judge (top-1) | 0.70 | 76.0% | 0.0% | 24.0% | 2.0% | 0.90 |

## Wrong answers per 1,000 queries, by traffic mix

Real traffic mixes rewrites of cached questions with related-but-different ones. Nobody knows that mix without production data, so the table varies it. Both columns count only queries that have a close question in the cache; brand-new questions would mostly miss and are left out.

| Policy | Threshold | 0% related: wrong / saved | 10% related: wrong / saved | 25% related: wrong / saved | 50% related: wrong / saved |
|---|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.60 | 60 / 940 | 154 / 846 | 295 / 705 | 530 / 470 |
| threshold only (top-1) | 0.70 | 60 / 940 | 134 / 846 | 245 / 705 | 430 / 470 |
| threshold only (top-1) | 0.80 | 40 / 680 | 42 / 612 | 45 / 510 | 50 / 340 |
| threshold only (top-1) | 0.85 | 0 / 480 | 2 / 432 | 5 / 360 | 10 / 240 |
| threshold + judge (top-1) | 0.60 | 0 / 760 | 2 / 684 | 5 / 570 | 10 / 380 |
| threshold + judge (top-1) | 0.70 | 0 / 760 | 2 / 684 | 5 / 570 | 10 / 380 |

## Hits on a different original

MQP labels each query only against its own original. When the cache serves a *different* original, the dataset does not say whether that answer would be right, yet the tables above count it as wrong. This table shows how many of the counted wrong answers are such unlabeled hits; the rest are labeled wrong by MQP.

| Policy | Threshold | Rewrites: other original | Related: own original (labeled wrong) | Related: other original |
|---|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 3 / 50 | 21 / 50 | 29 / 50 |
| threshold only (top-1) | 0.60 | 3 / 50 | 21 / 50 | 29 / 50 |
| threshold only (top-1) | 0.65 | 3 / 50 | 18 / 50 | 28 / 50 |
| threshold only (top-1) | 0.70 | 3 / 50 | 16 / 50 | 24 / 50 |
| threshold only (top-1) | 0.75 | 2 / 50 | 8 / 50 | 10 / 50 |
| threshold only (top-1) | 0.80 | 2 / 50 | 3 / 50 | 0 / 50 |
| threshold only (top-1) | 0.85 | 0 / 50 | 1 / 50 | 0 / 50 |
| threshold only (top-1) | 0.90 | 0 / 50 | 0 / 50 | 0 / 50 |
| threshold + judge (top-1) | 0.60 | 0 / 50 | 1 / 50 | 0 / 50 |
| threshold + judge (top-1) | 0.70 | 0 / 50 | 1 / 50 | 0 / 50 |

32 distinct (query, served original) pairs need a label across all policies; 29 have a same/different label. In the tables above all of them count as wrong, so the "wrong answer" rates there are an upper bound for rewrites and for related questions alike, and the share of rewrites answered correctly is a lower bound: a hit on another original may be right.

## With hand labels

Hits on another original that carry a hand label (data/mqp-labels.csv) are counted as right or wrong. The rest stay unknown, so each rate that depends on them is shown as a range: from all unknown hits on one side to all on the other. With every hit labeled, the two ends meet. The labels are one person's judgment, not ground truth.

| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Related: wrong answer | Related: right answer from another original | Hits still unknown |
|---|---:|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 96.0% – 98.0% | 2.0% – 4.0% | 94.0% – 98.0% | 2.0% – 6.0% | 9.4% |
| threshold only (top-1) | 0.60 | 96.0% – 98.0% | 2.0% – 4.0% | 94.0% – 98.0% | 2.0% – 6.0% | 9.4% |
| threshold only (top-1) | 0.65 | 96.0% – 98.0% | 2.0% – 4.0% | 86.0% – 90.0% | 2.0% – 6.0% | 9.7% |
| threshold only (top-1) | 0.70 | 96.0% – 98.0% | 2.0% – 4.0% | 74.0% – 78.0% | 2.0% – 6.0% | 11.1% |
| threshold only (top-1) | 0.75 | 90.0% – 92.0% | 0.0% – 2.0% | 32.0% – 34.0% | 2.0% – 4.0% | 16.7% |
| threshold only (top-1) | 0.80 | 70.0% – 72.0% | 0.0% – 2.0% | 6.0% | 0.0% | 50.0% |
| threshold only (top-1) | 0.85 | 48.0% | 0.0% | 2.0% | 0.0% | 0.0% |
| threshold only (top-1) | 0.90 | 24.0% | 0.0% | 0.0% | 0.0% | 0.0% |
| threshold + judge (top-1) | 0.60 | 76.0% | 0.0% | 2.0% | 0.0% | 0.0% |
| threshold + judge (top-1) | 0.70 | 76.0% | 0.0% | 2.0% | 0.0% | 0.0% |

## Judge cost

100 judge calls, 0 invalid replies. Latency, wall clock with the network included, up to 8 calls at a time: mean 1337 ms, p95 3373 ms.

Tokens per call: mean 354 in, 159 out, of which 151 thinking. Cost: US$ 0.115 per 1,000 calls, US$ 0.011 for all of them, at list prices read on 2026-12-22.

## Caveats

- The related questions were written on purpose to share keywords with the original: they are realistic in wording, not in frequency.
- Rewrites may change details the doctor judged irrelevant (for example, an age). A strict judge can call those "different", which lowers savings but not safety.
- Hits on a different original count as wrong in the main tables, although MQP does not label them; the hand-labeled ranges are in "With hand labels".
- The judge compares two questions, never the stored answer: it measures shared intent, not whether a concrete answer applies.
- The dataset has been public since 2020, so a hosted model may have seen it in training. A good score here needs confirmation on unpublished questions.
- These models take no temperature setting, so a rerun without the verdict cache can change some verdicts.
- 50 sampled queries per kind: at 2.0% per query, small rates are noisy.
