# Jev vs the GLM skill classifier — what to change, and does it get us to parity and faster?

**Date:** 2026-12-09 (follow-up to the morning eval). **Scope:** accuracy and speed only; nothing under `/root/tachikoma` was edited. Artifacts: `/tmp/jev-eval-2/` (`report.md`, `report.pdf`, `variants/` with every prompt used, `labels_corrected.json`, `predictions2.jsonl`, `predictions2_boundary.jsonl`, `glm_replay.jsonl`, scripts). Jev spend in this run: **$1.96** (≈13,000 calls). All API responses HTTP 200.

## Verdict

1. **Yes, with one process change and zero prompt changes.** Jev's existing prompt + catalog (the N=4 Choice top-1 from the morning) plus a **deterministic rule that copies the skills named in a `<task>` prompt (`skills/<name>/…`, `Skill: <name>`) into the selection** reaches **pop-weighted F1 0.776 / exact set 0.652** on the 513-turn random sample against corrected labels (0.764 / 0.641 against the old proxy). That is above the stored GLM baseline (**0.730 / 0.594 corrected; 0.740 / 0.554 old**) and statistically indistinguishable from the **current** classifier replayed today (glm-5.4:low: **0.763 / 0.605**; paired bootstrap of the difference: F1 −0.013…+0.038, exact **+0.013…+0.072**, i.e. Jev is significantly better on exact sets, no detectable difference on F1).
2. **Faster: yes, by ~19×.** GLM p50 **1,586 ms**, p95 **2,609 ms** (measured today through the same call path as `SideRunner.classify`). Jev p50 **92 ms**, p95 **135 ms**.
3. The gap the morning report saw was **not** a prompting problem. Of Jev's 200 errors on the random set, 46 are "Jev picked one right skill but the truth has two" on scheduled-task prompts that name several skills, and 14 are task prompts read as `katachi`; both are fixed by the task-path rule. The 11 prompt/catalog/process variants I tested (rules, rewritten catalog, gate Noul, turn-kind hint, few-shot, ambiguous-cluster Nouls, two-step) move F1 by at most ±0.02 and none beats the plain baseline plus the rule.
4. **Boundary: Jev with behavioural label definitions (B1) scores 0.735 exact vs GLM 0.705** (172 vs 165 of 234; bootstrap of the difference −0.051…+0.111 — not conclusive). It fixes GLM's dominant error (set-checkpoint where the topic finished: 55 → 19) but still misses summarize-to-checkpoint (2/11) and is weaker on set-checkpoint (22/35 vs 34/35). Treat as "as good, not better", at 93 ms vs a GLM side-run of the same ~1.6 s class.

## 1. Error analysis (no API cost): where Jev's F1 goes

Jev N=4 Choice top-1, corrected labels, random set n=513 (200 errors). "F1 pts" = pop-weighted F1 gained if that cluster alone were predicted perfectly. Priority order: proxy → background → reminders/routines/calendar → confirm-tap → false-inject → defensible → other.

| cluster                               | random n | F1 pts     | exact pts | GLM F1 on same turns | all 961 n | what it is                                                                                                                                                                                              |
| ------------------------------------- | -------- | ---------- | --------- | -------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| a. background multi-label shortfall   | 46       | **+0.073** | +0.082    | 0.876                | 60        | Task prompt names 2–3 skills (`rss`+`media-processing`, `routines`+`reading-list`+`watch-later`, `wallet`+`backup`); Jev returns one                                                                    |
| c. reminders/routines/calendar        | 37       | **+0.060** | +0.069    | 0.536                | 83        | Truth is `{calendar, reminders, routines}` on routine-sensor notifications; both classifiers return `routines` only. Includes 7 turns where truth is `[]` and both picked `routines` (unused injection) |
| g. wrong skill (main session)         | 28       | +0.037     | +0.051    | 0.163                | 60        | e.g. receipt → `media-processing` instead of `wallet` (x0005); "done with the third video" → `watch-later` instead of `study-planning` (x0021)                                                          |
| a. background wrong pick              | 14       | +0.026     | +0.025    | 0.929                | 24        | `sync-pages.md` tasks → `katachi` (x0063, x0072, x0091 …) or nothing (x0163)                                                                                                                            |
| d. false injection on negatives       | 13       | +0.022     | +0.051    | 0.000                | 28        | `katachi` on system-prompt talk (x0516), `rss` on notifications (x0616…). Jev injects on 13/36 negatives; GLM on 0/36 (by construction: negatives were sampled where GLM injected nothing)              |
| g. same skill as GLM, unused          | 25       | +0.019     | +0.045    | 0.000                | 47        | Both picked `wallet` on a confirm tap that led nowhere (x0001). Proxy artifact, not a Jev error                                                                                                         |
| g. Jev abstains                       | 12       | +0.016     | +0.022    | 0.762                | 36        | "yup" after a reading-list audit → `[]` (x0222); quiz answers → `[]` (x0020)                                                                                                                            |
| b. confirm-tap / short reply          | 13       | +0.014     | +0.024    | 0.250                | 31        | 👍 inside a wallet flow → `[]` (x0068, x0403); "didn't work, let's restore" → `backup` (x0119, defensible)                                                                                              |
| f. defensible adjacent pick           | 4        | +0.010     | +0.007    | 0.333                | 9         | reading-hook ↔ reading-list, elevenreader ↔ reading-list                                                                                                                                                |
| e. proxy wrong (extension-tool skill) | 5        | +0.008     | +0.009    | 0.600                | 18        | Now credited (see §2); Jev lost these before the fix only partly                                                                                                                                        |
| g. multi-label, main session          | 3        | +0.004     | +0.005    | 0.500                | 12        |                                                                                                                                                                                                         |

Reading: the two largest clusters (a + c, 83 of 200 errors, 0.13 F1 points) are **structural** — a single-pick decision against a multi-label truth that the GLM classifier itself produces by injecting several skills which then all get "used". The `katachi` misread the morning report flagged is real but small (14 + ~8 turns). Confirm-taps are a small cluster for Jev (13; Jev is actually _better_ than GLM there: F1 0.80 vs 0.63 on the 33 tap turns).

By turn shape (random set): scheduled-task prompts n=166, Jev 0.762 vs GLM 0.937; notifications n=256, 0.750 vs 0.848; taps n=33, **0.800 vs 0.630**; short replies n=33, 0.750 vs 0.500.

**Boundary.** Jev verbatim: summarize-to-checkpoint 1/11 (5 continue, 5 shift); set-checkpoint → continue 11/35, → shift 5/35; continue → shift 16/91. GLM: shift → set-checkpoint 55/97 (its dominant error), summarize 10/11, set-checkpoint 34/35. The two fail in mirror image.

## 2. Corrected ground truth

I walked the 5 assistant turns after each of the 5,169 user turns and credited extension-tool skills when their tools were called: `upgrade_self`/`restart_self` → tachikoma-upgrade; `firecrawl_*`, `zai_web_*` → web-search; `mcp__send-file__send_file` → share-markdown; `zai_vision_*` → media-processing; `agent-browser …` in bash → browser. Credit is given **only when no other catalog skill was used in the span** (RSS fetch-digest calls firecrawl incidentally; the study-planning quiz drives agent-browser itself), which keeps the fix to cases where the extension skill was the plausible driver. Result: 133 turns gain a label (browser 88, web-search 32, tachikoma-upgrade 13); 18 negatives become misses (population 2,310 / 334 / 577 → 2,310 / 352 / 559). In the scored sample 44 records change (browser 22, web-search 13, tachikoma-upgrade 9). `zai_vision_*` never appears in the transcripts, so media-processing stays invisible (0/21 hits for every classifier).

| random 513                                  | old proxy pop-w F1 / exact | corrected pop-w F1 / exact |
| ------------------------------------------- | -------------------------- | -------------------------- |
| GLM stored (flash to Nov 23, 5.4:low since) | 0.740 / 0.620              | 0.730 / 0.594              |
| GLM glm-5.4:low replay (today)              | 0.742 / 0.591              | 0.763 / 0.605              |
| Jev V0 (N=4 top-1)                          | 0.700 / 0.601              | 0.714 / 0.610              |
| Jev V0 + task-path rule                     | **0.764 / 0.641**          | **0.776 / 0.652**          |

The correction moves both by about the same amount and does not change any ordering. Note the stored-GLM exact number is inflated by the correction's own mechanism (GLM injected `browser`, the agent then used agent-browser): the "GLM caused its own truth" caveat still applies on injection turns, to GLM's benefit, and I did not try to remove it. The segment table below is the honest view: on turns GLM skipped (misses, n=77) and on negatives the comparison is uncontaminated.

## 3. Variants tested (each changes one thing; random 513, corrected labels, N=4 history unless stated)

"gate" = the `none` option removed from the Choice and replaced by a companion Noul "would any skill clearly help?"; selection = Choice pick if Noul ≥ t. "paths" = task-path rule add-on. Thresholds tuned on the random set; the stratified set (448) is the out-of-sample check.

| variant                     | change                                                     | F1        | exact     | pop-w F1  | pop-w exact | main F1 | bg F1 | p50/p95 ms      | tokens/call | $/1k     |
| --------------------------- | ---------------------------------------------------------- | --------- | --------- | --------- | ----------- | ------- | ----- | --------------- | ----------- | -------- |
| GLM stored                  | —                                                          | 0.732     | 0.563     | 0.730     | 0.594       | 0.569   | 0.937 | n/a             | n/a         | 0 (flat) |
| GLM glm-5.4:low replay      | —                                                          | 0.776     | 0.608     | 0.763     | 0.605       | 0.677   | 0.924 | **1586 / 2609** | 1,434 in    | 0 (flat) |
| **V0 baseline**             | morning config                                             | 0.726     | 0.610     | 0.714     | 0.610       | 0.702   | 0.762 | 92 / 135        | 4,131       | 0.174    |
| V1 prompt rules             | + harness/paths/short-reply rules                          | 0.726     | 0.596     | 0.708     | 0.585       | 0.688   | 0.782 | 85 / 138        | 4,430       | 0.186    |
| V2 catalog v2               | rewritten descriptions, original prompt                    | 0.731     | 0.622     | 0.716     | 0.617       | 0.670   | 0.817 | 84 / 135        | 3,421       | 0.144    |
| V3 rules + catalog          | both                                                       | 0.730     | 0.608     | 0.710     | 0.589       | 0.675   | 0.810 | 85 / 131        | 3,720       | 0.156    |
| V2 + gate (t=.5)            | gate on original prompt                                    | 0.656     | 0.540     | 0.643     | 0.544       | 0.579   | 0.746 | 87 / 136        | 4,179       | 0.176    |
| V3 + gate (t=.25, best t)   | gate on V3                                                 | 0.759     | 0.608     | 0.737     | 0.588       | 0.637   | 0.803 | 84 / 138        | 3,758       | 0.158    |
| V4 turn-kind field          | + harness-computed `turn_kind` in state                    | 0.749     | 0.610     | 0.729     | 0.596       | 0.552   | 0.801 | 96 / 160        | 3,815       | 0.160    |
| V5 few-shot                 | + 10 examples from the disagreements                       | 0.754     | 0.602     | 0.731     | 0.583       | 0.561   | 0.799 | 95 / 158        | 4,079       | 0.171    |
| V5 ambiguous-cluster Nouls  | top-4 ∩ {reminders, routines, calendar, …} with Noul ≥ 0.8 | 0.755     | 0.583     | 0.732     | 0.561       | 0.603   | 0.869 | 94 / 152        | 5,118       | 0.215    |
| V6 two-step                 | turn type Choice, then skill Choice                        | 0.756     | 0.604     | 0.731     | 0.572       | 0.545   | 0.803 | **158 / 226**   | 4,448       | 0.187    |
| H-N0                        | best prompt, no history                                    | 0.697     | 0.571     | 0.687     | 0.582       | 0.447   | 0.805 | 81 / 128        | 3,542       | 0.149    |
| H-N8                        | best prompt, 8 messages                                    | 0.752     | 0.595     | 0.723     | 0.555       | 0.549   | 0.803 | 85 / 133        | 4,086       | 0.172    |
| **V0 + task-path rule**     | **no prompt change, code only**                            | **0.791** | **0.661** | **0.776** | **0.652**   | 0.702   | 0.903 | 92 / 135        | 4,131       | 0.174    |
| V2 catalog + task-path rule | catalog v2 + code                                          | 0.785     | 0.667     | 0.768     | 0.654       | 0.670   | 0.930 | 84 / 135        | 3,421       | 0.144    |
| V3 + task-path rule         | rules + catalog + code                                     | 0.783     | 0.657     | 0.761     | 0.634       | 0.675   | 0.924 | 85 / 131        | 3,720       | 0.156    |

Out-of-sample (stratified 448, corrected): GLM stored 0.650 / 0.510; V0 0.631 / 0.528; **V0 + paths 0.686 / 0.533**; V2 + paths 0.683 / 0.560; V3 gate + paths 0.642 / 0.500. The rule's ordering holds.

Paired bootstrap (pop-weighted, random set, corrected): V0+paths − GLM stored: F1 **+0.014…+0.078**, exact **+0.014…+0.104**. V0+paths − GLM replay (n=508): F1 −0.013…+0.038, exact **+0.013…+0.072**. V0 − GLM replay: F1 −0.082…−0.017 (the plain baseline is below the current GLM). Old proxy, V0+paths − GLM stored: F1 −0.007…+0.056, exact −0.041…+0.074.

What each lever did:

- **Task-path rule (process, code only): +0.06 F1, +0.04 exact over V0**, the largest single effect. It fires on 157 of 513 random turns (the scheduled prompts); on 152 the named skills are a subset of the truth, on 5 it adds one wrong skill. It adds the right skill next to the `katachi` misread and closes the multi-label shortfall on task prompts (background errors 65 → 39, background F1 0.762 → 0.903). Refinement: on a task turn whose named skills are known, also drop a `katachi`/`deps`/`zenki`/`system-environment` pick that is not among them → 0.780 / 0.661 pop-w (bg F1 0.914), +0.004 over the plain rule.
- **Catalog v2 (descriptions): +0.055 F1 on task prompts (0.762 → 0.817), +0.012 exact overall; −0.03 on main-session turns.** The "do not use for …" lines make Jev drop `katachi`/`deps` on task text, but the shorter, sharper trigger lists lose a few wallet/reading-list cases. Tokens −17% (descriptions are shorter). Net ≈ 0; keep only if the task-path rule is not adopted.
- **Prompt rules: 0.** Jev is a gut-check decision model; a 300-word rule block changes nothing (F1 0.726 → 0.726) and costs +7% tokens.
- **Few-shot examples in the instructions: 0** (+0.008, inside noise), +1.5 ms.
- **Gate Noul: does not reduce false injections (14/36 negatives still injected at t=0.5) and costs recall on misses** (0.79 → 0.75 at t=0.25, 0.68 at t=0.5). Best t=0.25 only gets back to baseline; no net gain. The TypeSafe docs' advice to replace `none` with a companion Noul does not pay here.
- **Turn-kind field / two-step: 0.** Telling Jev the turn type explicitly (regex-computed) or asking it first in a separate call does not improve the pick; two-step doubles latency (158 ms) for nothing.
- **Ambiguous-cluster Nouls: +0.12 F1 on task prompts (multi-label syncs), −0.10 exact overall** — they add `calendar`/`reminders` where truth is `routines` alone as often as they fix `{calendar, reminders, routines}`.
- **History: N=0 is clearly worse (0.687 pop-w; main-session F1 collapses 0.70 → 0.45), N=4 ≈ N=8.** Keep 4; N=8 costs +16% tokens for −0.01.
- **Thresholds on the baseline's `none` probabilities** (morning sweep) and on the gate: no operating point beats V0+paths.

Single-label view: on the 443 random turns whose truth has ≤1 skill, V0 scores F1 0.773 / exact 0.707 vs GLM replay 0.767 / 0.648 — Jev was never behind on the decision itself; the whole deficit was multi-label structure (70 turns with 2–3 true skills, 51 of them scheduled prompts).

## 4. Baseline latency (measured, not estimated)

Replayed all 513 random prompts through the exact call path of `SideRunner.classify`: `completeSimple(model, {systemPrompt, messages}, {apiKey, maxTokens: 256, temperature: 0})` with the model resolved by `ModelTiers.resolve("classifier")` from `.tachikoma/config.toml` (`zai/glm-5.4:low`), same system text, 16-message conversation, catalog, and the JSON-schema instruction. No session opened, nothing persisted. Script: `glm_replay.mjs`.

- **GLM p50 1,586 ms, p95 2,609 ms, mean 1,695 ms, min 1,038, max 3,946** (n=562 calls including 49 fork prompts; pool of 3 parallel requests; the live harness runs one at a time).
- Jev V0: **p50 92 ms, p95 135 ms**; best variants 84–96 ms; two-step 158 ms. **Ratio ≈ 17–19× on p50.**
- Caveats: (a) the plan endpoint returned 379 empty `error` responses (0 tokens) when I first ran 6 requests in parallel and 5 in the final run — rate limiting is the likely cause but I did not verify it; (b) the replay is one afternoon on one endpoint; (c) the side-run code drops the tier's `:low` thinking level (`resolve()` returns `thinkingLevel`, `complete()` never passes it to `completeSimple`), so both the live classifier and this replay run at the provider's default reasoning — reasoning tokens p50 were 7, so this is not where the 1.6 s goes, but it is worth knowing (side finding, not fixed).
- Accuracy of that replay is the "GLM glm-5.4:low replay" row above: today's classifier is better than the stored mix (0.763 vs 0.730 pop-w F1), mainly on misses (0.84 vs 0.00 — GLM now injects where the stored runs did not) and main-session turns (0.68 vs 0.57).

## 5. Decision

**Does the best Jev variant reach F1 ≥ 0.740 and exact ≥ 0.554 on corrected labels, with latency below GLM's p50?** Yes: V0 + task-path rule = **0.776 / 0.652 corrected (0.764 / 0.641 old proxy)** at **92 ms** vs 1,586 ms. Against the _current_ classifier (glm-5.4:low replay, 0.763 / 0.605) it is **not worse** (F1 CI −0.013…+0.038) and **better on exact sets** (+0.013…+0.072). The plain Jev config without the rule does **not** reach it (0.714 / 0.610).

What the prompt cannot fix, and the rule does: scheduled-task prompts (32% of all turns) are written by the harness and name their skills in text; asking a decision model to re-derive that from a path is the wrong tool. What remains after the rule (174 errors, 131 shared with GLM): reminders/routines/calendar multi-label truth (34), task prompts whose second skill is implicit (`rss` → `media-processing`, 39 with GLM also wrong on most), false injections on negatives (13, vs GLM 0 by construction), and ~12 abstentions on short replies. A hybrid "Jev for main-session turns (0.702 vs GLM 0.677), GLM for background turns" would gain nothing over Jev + rule (0.903 vs 0.924 on task prompts) and would keep the 1.6 s latency on a third of turns.

Boundary: adopt B1 if boundary latency matters (0.735 vs 0.705, not conclusive); otherwise leave GLM there — its one systematic error (set-checkpoint after a finished topic) is a prompt-fixable issue on the GLM side too, and Jev still misses 9 of 11 returns to the main line.

## 6. Changes

### A. Prompt / process changes — no skill edits

1. **Task-path rule in `suggest.js` (process, code):** when `event.prompt` starts with `<task>` (or contains `Skill: <name>` / `skills/<name>/`), add every catalog skill named by those patterns to the classifier's selection before routing to injection/reminder, and drop a `katachi`/`deps`/`zenki`/`system-environment` pick that is not among them. Measured: +0.06 F1, +0.05 exact (0.714 → 0.780 pop-w F1, 0.610 → 0.661 exact), free. Applies to GLM as well as Jev.
2. **Switch the skill-selection side-run to Jev** with the morning config unchanged: Choice over `none` + catalog, `state = {conversation: last 4 rendered messages, latest_user_message}`, N=4, top-1. Keep the 30 s deadline; p95 is 135 ms. Cost ≈ $0.17 per 1k calls ($0.25/month at November volume).
3. **Do not** add rule text, few-shot examples, a gate Noul, a turn-type step, or per-skill Nouls to the Jev request — all measured at ≈0 or negative.
4. Boundary (optional): swap the `classifier.js` prompt for the B1 behavioural definitions (`variants/boundary_prompts.md`) — works for GLM too; the four worked cases are the disagreement types. For Jev, criteria = the four one-line definitions already used in the morning run.
5. Fix the dropped `:low` thinking level in `SideRunner.complete` if latency on the GLM side matters (pass `reasoning`/thinking level through) — side finding, untested.

### B. Skill description edits — would go through a skill-evolution proposal

Only worth it together with (A1) as a tie-breaker; measured net ≈ 0 overall, +0.055 F1 on task prompts, −0.17 tokens. Full set in `catalog_v2.py` / `variants/skills_prompts.json`; the overlapping ones:

- **reminders:** "Use for Google Tasks / to-dos: add, list, mark done, organize reminders that are NOT tied to a routine activity. Triggers: \"remind me to\", \"add a task\", \"quick capture\", \"to-do\", task list. Do not use for routine/activity tracking, check-ins or weekly plans (routines), nor for calendar events (calendar). If routines is also relevant, routines is the one to load."
- **routines:** "Use for activity routines: evening check-ins, weekly planning, dashboard, marking activities done/skipped, rescheduling, morning preview, logging spontaneous activities, and the daily sync/background tasks that touch routines. Triggers: \"check-in\", \"weekly plan\", \"did the workout\", \"mark as done\", dashboard, routine names (reading, workout, yoga, music). A notification from a routines sensor or a button tap inside a check-in also belongs here. Do not use for one-off reminders (reminders)."
- **calendar:** "Use when Agustin asks about his calendar or schedule directly: events on a date, appointments, free time, creating/moving a calendar event. Triggers: \"do I have anything on...\", \"what's on my calendar\", \"move it to 7pm\", \"create an event\". Do not use for routine/activity check-ins and weekly plans (routines) — routines calls calendar itself when needed."
- **katachi:** "Use when working with katachi-enabled projects (seemux, tachikoma, zenki) ON THEIR SPECS/DELTAS: delta management, spec-driven development, project analysis, katachi workflow questions. Triggers: \"add a delta\", \"katachi\", \"spec\", \"delta\". Do not use just because the message contains file paths, a skill reference path, a <task> block, or instructions to read a file — those are harness text, not katachi work; pick the skill the task is actually about."
- **reading-hook:** "…Do not use for reading-list CRUD (saving, listing, marking read) — that is reading-list." **reading-list:** "…Do not use for RSS feed management (rss) or for the reading-hook strategy (reading-hook)." (full text in `catalog_v2.py`)
- **media-processing / media-generation / watch-later:** each gets "Use when … / Do not use to …" lines; media-processing ends "When a receipt is sent to log an expense, pick wallet (plus media-processing only if the receipt text must be read first)."
- **wallet:** adds "…and any confirmation tap inside an expense entry flow. Triggers: … receipt attachments, BudgetBakers SSO/login link. Do not use for reading the receipt only (media-processing)."
- **study-planning:** adds "driving a course quiz in the browser one question at a time (including each answer tap) … quiz option taps like `q3-C`."
- **browser / web-search:** browser gains "quiz/lesson driving, a login or SSO URL pasted as the message. Do not use for plain web research (web-search)"; web-search gains "research background tasks, firecrawl-style scraping. Do not use when the URL is just an article to save (reading-list) or needs a login (browser)."

### C. What prompting cannot fix

1. **Multi-label truth caused by the classifier itself.** 14% of turns have 2–3 "true" skills because GLM injected 2–3 and all were touched. A single-pick Jev cannot match it; a multi-pick Jev (per-skill Nouls) was measured worse. Only the harness-caused part (task prompts) is fixable, by the rule in A1.
2. **Proxy blindness to extension tools.** `zai_vision_*` never appears, so media-processing is "unused" 21/21 for every classifier; browser/web-search/upgrade are now credited, but GLM still gets causality credit for injecting them.
3. **Negatives are defined by GLM's own abstentions.** Any Jev injection there counts as false even when defensible (13 cases, ~0.02 F1). Unfixable without hand labels.
4. **Returns to the main line (summarize-to-checkpoint).** Jev gets 2/11 even with the rule and worked examples; GLM gets 10/11. The signal ("the side task is over in a few words") needs the OPEN/FINISH judgment the prompt already asks for and Jev does not perform.
5. **Latency of the GLM side-run itself** (~1.6 s p50 on the plan endpoint) is a property of the provider, not the prompt; the dropped thinking level is the only lever visible in code and it is not where the time goes (7 reasoning tokens).

## Method

- Data, sample, truth proxy, population weights and bootstrap as in `/tmp/jev-eval/report.md`; labels corrected per §2 (`common.py: build_corrected`). Clusters in `analysis.py`, results `analysis.out`.
- Jev: `POST /v1/systemone`, `jev-latest` = jev-1.14.0 for every call; Choice with 29 criteria (+ `none` unless gated), state `{conversation[-N:], latest_user_message[, turn_kind]}`; companion Noul gate; 8 per-skill Nouls in one request for the ambiguous variant; two-step = two sequential requests. 12 skill variants × 961 records, 4 boundary variants × 234 cases. Runner `run_jev2.py`, `run_boundary.py`; prompts verbatim in `variants/` (`skills_<variant>.md`, `skills_prompts.json`, `boundary_prompts.md`, `boundary_preq.json`).
- Boundary few-shot cases (b0026, b0027, b0043, b0069 and the Monday-piano reply) are drawn from the evaluation set; excluding them B1 still scores 168/230 vs GLM 164/230.
- GLM replay: `glm_replay.mjs`, 513 random prompts (+49 fork prompts), pool of 3.
- Spend: $1.96 Jev this run (morning run $1.79); GLM on the flat plan.
