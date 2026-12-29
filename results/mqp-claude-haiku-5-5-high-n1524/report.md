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

All 1524 originals are stored. 3048 queries (1524 rewrites and 1524 related questions, sampled with seed 42) each search the entire cache for their top 1 neighbors. The rewrite's own original is the nearest neighbor in **95.5%** of cases.

| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Rewrites: miss | Related: wrong answer | Judge calls per query |
|---|---:|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 95.5% | 4.5% | 0.0% | 100.0% | - |
| threshold only (top-1) | 0.60 | 95.5% | 4.5% | 0.0% | 99.6% | - |
| threshold only (top-1) | 0.65 | 95.1% | 4.4% | 0.5% | 95.1% | - |
| threshold only (top-1) | 0.70 | 93.8% | 3.8% | 2.4% | 75.6% | - |
| threshold only (top-1) | 0.75 | 89.7% | 2.5% | 7.8% | 45.7% | - |
| threshold only (top-1) | 0.80 | 79.1% | 1.5% | 19.4% | 19.6% | - |
| threshold only (top-1) | 0.85 | 61.0% | 0.3% | 38.8% | 6.3% | - |
| threshold only (top-1) | 0.90 | 33.0% | 0.1% | 66.9% | 1.2% | - |
| threshold + judge (top-1) | 0.60 | 76.2% | 0.5% | 23.3% | 6.5% | 1.00 |
| threshold + judge (top-1) | 0.70 | 75.4% | 0.5% | 24.1% | 6.1% | 0.87 |

## Wrong answers per 1,000 queries, by traffic mix

Real traffic mixes rewrites of cached questions with related-but-different ones. Nobody knows that mix without production data, so the table varies it. Both columns count only queries that have a close question in the cache; brand-new questions would mostly miss and are left out.

| Policy | Threshold | 0% related: wrong / saved | 10% related: wrong / saved | 25% related: wrong / saved | 50% related: wrong / saved |
|---|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.60 | 45 / 955 | 140 / 859 | 283 / 716 | 521 / 477 |
| threshold only (top-1) | 0.70 | 38 / 938 | 110 / 844 | 218 / 703 | 397 / 469 |
| threshold only (top-1) | 0.80 | 15 / 791 | 33 / 712 | 60 / 593 | 105 / 395 |
| threshold only (top-1) | 0.85 | 3 / 610 | 9 / 549 | 18 / 457 | 33 / 305 |
| threshold + judge (top-1) | 0.60 | 5 / 762 | 11 / 686 | 20 / 571 | 35 / 381 |
| threshold + judge (top-1) | 0.70 | 5 / 754 | 11 / 679 | 19 / 565 | 33 / 377 |

## Hits on a different original

MQP labels each query only against its own original. When the cache serves a *different* original, the dataset does not say whether that answer would be right, yet the tables above count it as wrong. This table shows how many of the counted wrong answers are such unlabeled hits; the rest are labeled wrong by MQP.

| Policy | Threshold | Rewrites: other original | Related: own original (labeled wrong) | Related: other original |
|---|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 69 / 1524 | 823 / 1524 | 701 / 1524 |
| threshold only (top-1) | 0.60 | 69 / 1524 | 823 / 1524 | 695 / 1524 |
| threshold only (top-1) | 0.65 | 67 / 1524 | 802 / 1524 | 648 / 1524 |
| threshold only (top-1) | 0.70 | 58 / 1524 | 692 / 1524 | 460 / 1524 |
| threshold only (top-1) | 0.75 | 38 / 1524 | 496 / 1524 | 201 / 1524 |
| threshold only (top-1) | 0.80 | 23 / 1524 | 253 / 1524 | 45 / 1524 |
| threshold only (top-1) | 0.85 | 4 / 1524 | 87 / 1524 | 9 / 1524 |
| threshold only (top-1) | 0.90 | 1 / 1524 | 19 / 1524 | 0 / 1524 |
| threshold + judge (top-1) | 0.60 | 8 / 1524 | 66 / 1524 | 33 / 1524 |
| threshold + judge (top-1) | 0.70 | 8 / 1524 | 64 / 1524 | 29 / 1524 |

770 distinct (query, served original) pairs need a label across all policies; 71 have a same/different label. In the tables above all of them count as wrong, so the "wrong answer" rates there are an upper bound for rewrites and for related questions alike, and the share of rewrites answered correctly is a lower bound: a hit on another original may be right.

## With hand labels

Hits on another original that carry a hand label (data/mqp-labels.csv) are counted as right or wrong. The rest stay unknown, so each rate that depends on them is shown as a range: from all unknown hits on one side to all on the other. With every hit labeled, the two ends meet. The labels are one person's judgment, not ground truth.

| Policy | Threshold | Rewrites: right answer | Rewrites: wrong answer | Related: wrong answer | Related: right answer from another original | Hits still unknown |
|---|---:|---:|---:|---:|---:|---:|
| threshold only (top-1) | 0.55 | 95.6% – 99.9% | 0.1% – 4.4% | 58.2% – 99.8% | 0.2% – 41.8% | 90.8% |
| threshold only (top-1) | 0.60 | 95.6% – 99.9% | 0.1% – 4.4% | 58.2% – 99.4% | 0.2% – 41.4% | 90.7% |
| threshold only (top-1) | 0.65 | 95.3% – 99.4% | 0.1% – 4.3% | 56.6% – 94.9% | 0.2% – 38.6% | 90.6% |
| threshold only (top-1) | 0.70 | 93.9% – 97.4% | 0.1% – 3.7% | 48.3% – 75.4% | 0.2% – 27.3% | 90.2% |
| threshold only (top-1) | 0.75 | 89.8% – 92.2% | 0.0% – 2.4% | 33.5% – 45.5% | 0.2% – 12.3% | 92.1% |
| threshold only (top-1) | 0.80 | 79.1% – 80.6% | 0.0% – 1.4% | 16.7% – 19.6% | 0.0% – 2.8% | 95.6% |
| threshold only (top-1) | 0.85 | 61.0% – 61.2% | 0.0% – 0.3% | 5.7% – 6.3% | 0.0% – 0.6% | 100.0% |
| threshold only (top-1) | 0.90 | 33.0% – 33.1% | 0.0% – 0.1% | 1.2% | 0.0% | 100.0% |
| threshold + judge (top-1) | 0.60 | 76.2% – 76.7% | 0.0% – 0.5% | 4.4% – 6.4% | 0.1% – 2.1% | 92.7% |
| threshold + judge (top-1) | 0.70 | 75.5% – 75.9% | 0.0% – 0.5% | 4.3% – 6.0% | 0.1% – 1.8% | 91.9% |

## Judge cost

3042 judge calls, 0 invalid replies. Latency, wall clock with the network included, up to 8 calls at a time: mean 1264 ms, p95 3251 ms.

Tokens per call: mean 354 in, 173 out, of which 165 thinking. Cost: US$ 0.122 per 1,000 calls, US$ 0.371 for all of them, at list prices read on 2026-12-22.

## Caveats

- The related questions were written on purpose to share keywords with the original: they are realistic in wording, not in frequency.
- Rewrites may change details the doctor judged irrelevant (for example, an age). A strict judge can call those "different", which lowers savings but not safety.
- Hits on a different original count as wrong in the main tables, although MQP does not label them; the hand-labeled ranges are in "With hand labels".
- The judge compares two questions, never the stored answer: it measures shared intent, not whether a concrete answer applies.
- The dataset has been public since 2020, so a hosted model may have seen it in training. A good score here needs confirmation on unpublished questions.
- These models take no temperature setting, so a rerun without the verdict cache can change some verdicts.
- 1524 sampled queries per kind: at 0.1% per query, small rates are noisy.
