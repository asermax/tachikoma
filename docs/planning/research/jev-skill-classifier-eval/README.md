# Jev vs GLM classifier evaluation (2026-12-08 / 2026-12-09)

Evidence for DLT-187 (configurable classifier models with fallbacks). Two offline evaluations of TypeSafe's Jev (`typesafe/jev-latest`, a pi-ai `classifier`-type model) against the GLM chat model Tachikoma uses today (`zai/glm-5.4:low`) for proactive skill selection and the boundary topic-shift decision. Nothing was integrated; the reports were written by an evaluation run against stored session transcripts.

| File                  | What it is                                                                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `morning-report.md`   | First pass (Dec 8): accuracy only, skill selection and boundary decision, on stored transcripts.                                                                                                  |
| `follow-up-report.md` | Second pass (Dec 9): error clustering, corrected labels, 11 prompt/catalog/process variants, boundary variants, GLM latency replay, thresholds, decision and recommended changes. **Start here.** |
| `boundary_prompts.md` | The boundary prompt variants (B1 behavioural label definitions and worked cases) referenced by the follow-up report.                                                                              |
| `catalog_v2.json`     | The rewritten skill-description catalog tested as variant V2.                                                                                                                                     |

Paths under `/tmp/jev-eval/` and `/tmp/jev-eval-2/` in the reports (raw predictions, scripts, labels) were scratch and are not preserved.

## Headline numbers (513-turn sample, corrected labels)

| Classifier                  | F1          | Exact set   | Latency p50 / p95   |
| --------------------------- | ----------- | ----------- | ------------------- |
| GLM as logged               | 0.730       | 0.594       | n/a                 |
| GLM `glm-5.4:low`, replayed | 0.763       | 0.605       | 1,586 ms / 2,609 ms |
| Jev, plain                  | 0.714       | 0.610       | ~90 ms              |
| Jev + task-path rule        | 0.776–0.780 | 0.652–0.661 | 92 ms / 135 ms      |

Boundary decision: Jev 0.735 vs GLM 0.705 exact, not conclusive; Jev misses a return to the main line 9 of 11 times.

## What the reports recommend

1. Task-path rule in the skill-selection pass: skills named in harness task prompts (`skills/<name>/`, `Skill: x`) are added to the selection, and a `katachi`/`deps`/`zenki`/`system-environment` pick not among them is dropped. +0.06 F1, +0.05 exact, works for GLM too.
2. Skill selection on Jev with the plain config: a single Choice over `none` + catalog, last 4 messages of conversation, top-1. No rule text, few-shots, gate Noul, turn-type step or per-skill Nouls (all measured at about zero or negative).
3. Boundary detection stays on GLM for now.
4. Side finding: `SideRunner.complete` drops the tier's thinking level (untested effect on latency).
