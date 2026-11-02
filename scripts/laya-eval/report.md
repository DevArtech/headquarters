# Laya evaluation report

Generated 2026-11-01T04:37:57.265Z by `node scripts/laya-eval.mjs`. Cases: `scripts/laya-eval/cases.jsonl` (built from `data/hq.json` by `build-cases.mjs`).

Method: each family is asked with up to three question designs (variants). The variant with the best mean accuracy on the **tuning split** (about two thirds of the cases) is chosen; all headline numbers below are on the **held-out split** (case-id hash mod 3 = 0), which played no part in choosing the variant or the thresholds. Confidence is Laya's `answer_confidence` (probability of the chosen answer; for yes/no questions, max(p, 1-p)). Thresholds are the lowest confidence at which precision on the tuning split is at least 95% with at least 5 answers above it, then checked on the held-out split. Small samples: read every percentage with its n.

Phrasing iterations (at most three):

- 1. A terse / B detailed criteria / C = B on the `english` model, full state. Tuning accuracy: intent A 60.6% B 54.5% C 56.1%; triage route/action A 33/67% B 23/47%; linking relation/linked A 56/67% B 44/59%. Laya truncated 14/40 triage and 34/39 linking states, and concurrency 4 queued requests on the Spark (server p50 ~380 ms).
- 2. States trimmed (report to 600 chars, tasks to title + heads), calls one at a time, C = terse on the `typed-decisions` model. Tuning: intent A 60.6% B 54.5% C 72.7%; triage route/action A 23/53% B 23/30% C 37/47%; linking A 52/63% B 41/56% C 56/56%. No truncation; p50 60–95 ms.
- 3. (final, below) B = the detailed phrasing on `typed-decisions`. No further tuning after this round.

## intent

99 cases (68 real, 31 synthetic); 33 held out.

### Variants (tuning-split accuracy per question; the best is chosen)

| variant | design | model | intent tune acc | intent held-out acc | failed calls | truncated (max state tokens / dropped) |
|---|---|---|---|---|---|---|
| A | terse labels | auto (multilingual, english) | 60.6% | 69.7% | 0 | 0 (40 / 0) |
| B | context + examples, typed-decisions model | typed-decisions (typed-decisions) | 48.5% | 45.5% | 0 | 0 (40 / 0) |
| C ✓ | terse labels, typed-decisions model | typed-decisions (typed-decisions) | 72.7% | 78.8% | 0 | 0 (40 / 0) |

### Chosen variant C: latency

Client wall time p50 60.15 ms, p95 62.79 ms; server `latency_ms` p50 52.40 ms, p95 55.10 ms (all 99 calls, concurrency 1).

### intent / intent

Held-out accuracy **78.8%** (n=33); all cases 74.7% (n=99); real cases only 72.1%. Held-out ECE **0.228** (all cases 0.121; using Laya's `confidence` field instead: 0.408).

Per class (held-out):

| class | support | predicted | precision | recall |
|---|---|---|---|---|
| fleet_status | 3 | 5 | 60.0% | 100.0% |
| speed_change | 2 | 3 | 66.7% | 100.0% |
| voice_change | 1 | 2 | 50.0% | 100.0% |
| brain_switch | 3 | 5 | 40.0% | 66.7% |
| stop_speech | 3 | 3 | 100.0% | 100.0% |
| other | 21 | 15 | 100.0% | 71.4% |

Confusion matrix, all cases (rows = truth, columns = Laya):

| truth \ pred | fleet_status | speed_change | voice_change | brain_switch | stop_speech | other | (none) |
|---|---|---|---|---|---|---|---|
| fleet_status | 12 | 0 | 0 | 0 | 0 | 0 | 0 |
| speed_change | 0 | 7 | 0 | 0 | 0 | 0 | 0 |
| voice_change | 0 | 1 | 7 | 0 | 0 | 0 | 0 |
| brain_switch | 0 | 0 | 1 | 7 | 0 | 0 | 0 |
| stop_speech | 0 | 0 | 1 | 0 | 6 | 0 | 0 |
| other | 5 | 2 | 1 | 11 | 3 | 35 | 0 |

Reliability bins, all cases:

| confidence | n | mean confidence | accuracy |
|---|---|---|---|
| 0.2–0.3 | 1 | 0.30 | 0.0% |
| 0.3–0.4 | 9 | 0.37 | 44.4% |
| 0.4–0.5 | 24 | 0.45 | 66.7% |
| 0.5–0.6 | 6 | 0.56 | 66.7% |
| 0.6–0.7 | 18 | 0.65 | 88.9% |
| 0.7–0.8 | 19 | 0.75 | 78.9% |
| 0.8–0.9 | 13 | 0.84 | 84.6% |
| 0.9–1.0 | 9 | 0.93 | 88.9% |

Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):

| answers | threshold | tuning precision | held-out precision | auto-handle share |
|---|---|---|---|---|
| any | 0.910 | 100.0% (n=6, Wilson low 61.0%) | 100.0% (n=1) | 3.0% held-out, 7.1% all |
| predicted fleet_status | none reachable | | | |
| predicted speed_change | none reachable | | | |
| predicted voice_change | 0.786 | 100.0% (n=6, Wilson low 61.0%) | n/a (n=0) | 0.0% held-out, 6.1% all |
| predicted brain_switch | none reachable | | | |
| predicted stop_speech | none reachable | | | |
| predicted other | 0.334 | 100.0% (n=20, Wilson low 83.9%) | 100.0% (n=15) | 45.5% held-out, 35.4% all |
| predicted command (not other) | 0.910 | 100.0% (n=6, Wilson low 61.0%) | 100.0% (n=1) | 3.0% held-out, 7.1% all |

## triage

40 cases (22 real, 18 synthetic); 10 held out.

### Variants (tuning-split accuracy per question; the best is chosen)

| variant | design | model | route tune acc | action tune acc | route held-out acc | action held-out acc | failed calls | truncated (max state tokens / dropped) |
|---|---|---|---|---|---|---|---|---|
| A | terse, report trimmed to 600 chars | auto (english) | 23.3% | 53.3% | 40.0% | 60.0% | 0 | 0 (199 / 0) |
| B | explicit rules (blocked / unverified / failed), trimmed, typed-decisions model | typed-decisions (typed-decisions) | 46.7% | 33.3% | 70.0% | 50.0% | 0 | 0 (199 / 0) |
| C ✓ | terse, trimmed, typed-decisions model | typed-decisions (typed-decisions) | 36.7% | 46.7% | 40.0% | 60.0% | 0 | 0 (199 / 0) |

### Chosen variant C: latency

Client wall time p50 68.34 ms, p95 86.59 ms; server `latency_ms` p50 59.80 ms, p95 77.70 ms (all 40 calls, concurrency 1).

### triage / route

Held-out accuracy **40.0%** (n=10); all cases 37.5% (n=40); real cases only 36.4%. Held-out ECE **0.047** (all cases 0.089; using Laya's `confidence` field instead: 0.364).

Per class (held-out):

| class | support | predicted | precision | recall |
|---|---|---|---|---|
| speak_now | 4 | 1 | 100.0% | 25.0% |
| inbox_only | 4 | 5 | 40.0% | 50.0% |
| needs_decision | 2 | 4 | 25.0% | 50.0% |

Confusion matrix, all cases (rows = truth, columns = Laya):

| truth \ pred | speak_now | inbox_only | needs_decision | (none) |
|---|---|---|---|---|
| speak_now | 5 | 5 | 11 | 0 |
| inbox_only | 5 | 3 | 2 | 0 |
| needs_decision | 1 | 1 | 7 | 0 |

Reliability bins, all cases:

| confidence | n | mean confidence | accuracy |
|---|---|---|---|
| 0.3–0.4 | 19 | 0.38 | 26.3% |
| 0.4–0.5 | 15 | 0.44 | 46.7% |
| 0.5–0.6 | 5 | 0.54 | 60.0% |
| 0.6–0.7 | 1 | 0.69 | 0.0% |

Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):

| answers | threshold | tuning precision | held-out precision | auto-handle share |
|---|---|---|---|---|
| any | none reachable | | | |
| predicted speak_now | none reachable | | | |
| predicted inbox_only | none reachable | | | |
| predicted needs_decision | none reachable | | | |

### triage / action

Held-out accuracy **60.0%** (n=10); all cases 50.0% (n=40); real cases only 36.4%. Held-out ECE **0.205** (all cases 0.246; using Laya's `confidence` field instead: 0.205).

Per class (held-out):

| class | support | predicted | precision | recall |
|---|---|---|---|---|
| yes | 5 | 3 | 66.7% | 40.0% |
| no | 5 | 7 | 57.1% | 80.0% |

Confusion matrix, all cases (rows = truth, columns = Laya):

| truth \ pred | yes | no | (none) |
|---|---|---|---|
| yes | 6 | 19 | 0 |
| no | 1 | 14 | 0 |

Reliability bins, all cases:

| confidence | n | mean confidence | accuracy |
|---|---|---|---|
| 0.5–0.6 | 10 | 0.53 | 30.0% |
| 0.6–0.7 | 13 | 0.65 | 38.5% |
| 0.7–0.8 | 9 | 0.75 | 44.4% |
| 0.8–0.9 | 8 | 0.83 | 100.0% |

Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):

| answers | threshold | tuning precision | held-out precision | auto-handle share |
|---|---|---|---|---|
| any | 0.792 | 100.0% (n=6, Wilson low 61.0%) | 100.0% (n=3) | 30.0% held-out, 22.5% all |
| predicted yes | none reachable | | | |
| predicted no | 0.792 | 100.0% (n=6, Wilson low 61.0%) | 100.0% (n=3) | 30.0% held-out, 22.5% all |

## linking

39 cases (35 real, 4 synthetic); 12 held out.

### Variants (tuning-split accuracy per question; the best is chosen)

| variant | design | model | relation tune acc | linked tune acc | relation held-out acc | linked held-out acc | failed calls | truncated (max state tokens / dropped) |
|---|---|---|---|---|---|---|---|---|
| A ✓ | terse, trimmed state | auto (english) | 51.9% | 63.0% | 41.7% | 50.0% | 0 | 0 (281 / 0) |
| B | parent definition, siblings excluded, trimmed, typed-decisions model | typed-decisions (typed-decisions) | 51.9% | 44.4% | 41.7% | 50.0% | 0 | 0 (281 / 0) |
| C | terse, trimmed, typed-decisions model | typed-decisions (typed-decisions) | 55.6% | 55.6% | 33.3% | 58.3% | 0 | 0 (281 / 0) |

### Chosen variant A: latency

Client wall time p50 92.74 ms, p95 378.93 ms; server `latency_ms` p50 84.80 ms, p95 91.20 ms (all 39 calls, concurrency 1).

### linking / relation

Held-out accuracy **41.7%** (n=12); all cases 48.7% (n=39); real cases only 45.7%. Held-out ECE **0.111** (all cases 0.114; using Laya's `confidence` field instead: 0.364).

Per class (held-out):

| class | support | predicted | precision | recall |
|---|---|---|---|---|
| retry | 0 | 3 | 0.0% | n/a |
| follow_up | 5 | 5 | 40.0% | 40.0% |
| none | 7 | 4 | 75.0% | 42.9% |

Confusion matrix, all cases (rows = truth, columns = Laya):

| truth \ pred | retry | follow_up | none | (none) |
|---|---|---|---|---|
| retry | 3 | 0 | 0 | 0 |
| follow_up | 6 | 7 | 3 | 0 |
| none | 3 | 8 | 9 | 0 |

Reliability bins, all cases:

| confidence | n | mean confidence | accuracy |
|---|---|---|---|
| 0.3–0.4 | 9 | 0.39 | 22.2% |
| 0.4–0.5 | 23 | 0.44 | 52.2% |
| 0.5–0.6 | 4 | 0.54 | 50.0% |
| 0.6–0.7 | 2 | 0.64 | 100.0% |
| 0.7–0.8 | 1 | 0.77 | 100.0% |

Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):

| answers | threshold | tuning precision | held-out precision | auto-handle share |
|---|---|---|---|---|
| any | none reachable | | | |
| predicted retry | none reachable | | | |
| predicted follow_up | none reachable | | | |
| predicted none | 0.441 | 100.0% (n=6, Wilson low 61.0%) | 66.7% (n=3) | 25.0% held-out, 23.1% all |

### linking / linked

Held-out accuracy **50.0%** (n=12); all cases 59.0% (n=39); real cases only 57.1%. Held-out ECE **0.420** (all cases 0.219; using Laya's `confidence` field instead: 0.420).

Per class (held-out):

| class | support | predicted | precision | recall |
|---|---|---|---|---|
| yes | 5 | 9 | 44.4% | 80.0% |
| no | 7 | 3 | 66.7% | 28.6% |

Confusion matrix, all cases (rows = truth, columns = Laya):

| truth \ pred | yes | no | (none) |
|---|---|---|---|
| yes | 15 | 4 | 0 |
| no | 12 | 8 | 0 |

Reliability bins, all cases:

| confidence | n | mean confidence | accuracy |
|---|---|---|---|
| 0.5–0.6 | 9 | 0.54 | 55.6% |
| 0.6–0.7 | 11 | 0.66 | 81.8% |
| 0.7–0.8 | 8 | 0.74 | 37.5% |
| 0.8–0.9 | 6 | 0.86 | 50.0% |
| 0.9–1.0 | 5 | 0.92 | 60.0% |

Thresholds for ≥95% precision (auto-handle share = share of all cases answered at or above the threshold):

| answers | threshold | tuning precision | held-out precision | auto-handle share |
|---|---|---|---|---|
| any | none reachable | | | |
| predicted yes | none reachable | | | |
| predicted no | 0.574 | 100.0% (n=6, Wilson low 61.0%) | 100.0% (n=1) | 8.3% held-out, 17.9% all |

### Heuristic baseline (HQ's retryOf / followUpOf rules, pairwise)

The same pairs scored by a copy of `taskTerms`/`termSimilarity` (packages/protocol) and the retry/follow-up rules in `apps/hq/src/tasks.ts`. Pairwise only: HQ also picks the single strongest candidate and skips failed tasks already retried, so this slightly flatters precision loss and recall alike. The topic bonus uses the saved topic, which a child usually inherits from its parent, so the 'with topic' row leaks the answer; 'without topic' is the fair one.

| scorer | split | relation acc | linked acc | linked precision | linked recall |
|---|---|---|---|---|---|
| heuristic without topic | held-out | 66.7% | 66.7% | 55.6% | 100.0% |
| heuristic with topic | held-out | 66.7% | 66.7% | 55.6% | 100.0% |
| Laya variant A | held-out | 41.7% | 50.0% | 44.4% | 80.0% |
| heuristic without topic | all | 71.8% | 71.8% | 63.3% | 100.0% |
| heuristic with topic | all | 71.8% | 71.8% | 63.3% | 100.0% |
| Laya variant A | all | 48.7% | 59.0% | 55.6% | 78.9% |

## Summary

| family | cases (real/synth) | question | held-out acc | held-out ECE | threshold (any answer) | auto-handle share | latency p50 / p95 (wall) |
|---|---|---|---|---|---|---|---|
| intent | 99 (68/31) | intent | 78.8% (n=33) | 0.228 | 0.910 | 7.1% | 60.15 / 62.79 ms |
| triage | 40 (22/18) | route | 40.0% (n=10) | 0.047 | none reachable | 0.0% | 68.34 / 86.59 ms |
| triage | 40 (22/18) | action | 60.0% (n=10) | 0.205 | 0.792 | 22.5% | 68.34 / 86.59 ms |
| linking | 39 (35/4) | relation | 41.7% (n=12) | 0.111 | none reachable | 0.0% | 92.74 / 378.93 ms |
| linking | 39 (35/4) | linked | 50.0% (n=12) | 0.420 | none reachable | 0.0% | 92.74 / 378.93 ms |

