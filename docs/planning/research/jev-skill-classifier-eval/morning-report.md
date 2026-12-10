# Jev (TypeSafe) vs tachikoma's GLM classifiers — accuracy comparison

Scope: accuracy only, for (A) proactive skill selection and (B) the topic/boundary decision. Nothing was integrated, nothing under /root/tachikoma was edited, no issues or PRs. Supporting data: /tmp/jev-eval/ (records.jsonl, predictions.jsonl, cost.jsonl, .env, scripts, label files).

## Verdict first

**Similar.** Neither classifier is more accurate than the other on the population either one actually serves.

- Skills, deciding number: population-weighted **F1 0.740 (GLM) vs 0.700 (Jev's best config, Choice top-1, N=4)** on an unstratified random sample of 513 genuine turns. Unweighted it is 0.726 vs 0.722; paired bootstrap of the difference: **−0.011, 95% CI [−0.048, +0.025]** — no detectable difference.
- The one real gap is by session type: on **main-session turns Jev is better (F1 0.694 vs 0.555, CI of the difference [+0.079, +0.170])**; on background-task turns the baseline is ahead.
- Boundary, deciding number: against my hand labels, exact agreement **0.705 (GLM, 165/234) vs 0.692 (Jev, 162/234)** — a 3-case gap. **n is too small to conclude anything** beyond "not detectably different".

Cost is not a reason to switch or to stay: Jev would cost about **$0.25–$0.29/month at November's genuine volume (1,418 user turns)** for skill selection, plus $0.18 for boundary.

## Premise corrections found while reading the sources

1. **The classifier tier is not glm-5.3-flash today.** `.tachikoma/config.toml:17` sets `classifier = "zai/glm-5.4:low"` since commit 15f1304cb (2026-11-24). It was glm-5.3-flash from 2026-08-28 (61b7f4fa7) to 11-23. So the "baseline" in this report is a mix: flash for most of the data, glm-5.4:low for the last two weeks.
2. **"11,889 turns" counts assistant messages, not classifier calls.** November reconciles exactly (11,888 deduped assistant messages), but `suggest.js` runs once per _user_ turn: November had **2,226 deduped user turns**, of which **1,418 are genuine** (998 in main sessions) — the other 808 are memory/skill-evolution fork prompts that `isForking()` skips. Cost is given on all bases.
3. `convertToLlm` (`core/messages.js`) maps custom messages, branch summaries and previously injected skill bodies into the classifier's conversation as user text. The GLM classifier therefore sees far more boilerplate than the 16 "messages" suggests; Jev was given an abbreviated form (see method).

## 1. Dataset

**Sessions** (filenames ≥ 2026-10-01): 2,964 files, 309 MB.

|                               | raw     | deduped on top-level `id` (first wins) | inflation             |
| ----------------------------- | ------- | -------------------------------------- | --------------------- |
| lines                         | 260,554 | 108,483 entries                        | 152,071 skipped (58%) |
| user messages                 | 14,315  | 5,169                                  | 2.77×                 |
| assistant messages            | 84,575  | 27,685                                 | 3.06×                 |
| skill-content custom messages | —       | 2,335                                  | —                     |

History for every record was rebuilt by walking `parentId` from the turn, never by reading a file linearly. Unresolved parents: 0.

**Turn strata** (5,169 user entries; 32 negatives had no assistant reply; fork prompts "We just finished the conversation above…" removed because the classifier never runs on them):

| stratum                                            | all   | non-fork (evaluated) |
| -------------------------------------------------- | ----- | -------------------- |
| injection turns (a skill-content message followed) | 2,335 | 2,310                |
| miss turns (no injection, skill used)              | 440   | 334                  |
| negative turns (neither)                           | 2,394 | 577                  |
| fork prompts                                       | 1,916 | —                    |

**Skill records scored: 1,250** (600 stratified + 650 purely random), 961 after fork exclusion.

- Stratified set (448 kept): 300 injection turns capped per skill (1–16 each so all 24 skills with history appear), 150 miss, 150 negative.
- Random set (513 kept): 400 injection / 77 miss / 36 negative, drawn unstratified; this is the unbiased population estimate. 347 are main-session turns.
- Most "negative" turns were fork prompts (1,810 of 2,387), which is why only 36 negatives remain in the random set — the false-positive rate rests on a small cell.

**Catalog drift (flagged).** Catalog = 29 entries (27 from /root/tachikoma/skills + 2 builtins: skill-authoring, workflow-authoring; `notes` exists on disk but is not invocable). Names that were injected or used since October but are not in today's catalog: **`listen` (188 injections / 127 uses — the pre-elevenreader skill), `notes` (32), `context7` (3)**. 135 injection turns injected only drift skills and are unscorable; they were excluded. A further effect: `media-processing` was injected 44 times but "used" (by my proxy) 25, because its tools (zai_vision_*) are extension tools the proxy does not attribute.

**Truth proxies.** `truth_used` = skill directory path in a tool call (`skills/<name>/`), `start_workflow.skill_name`, or `delegate_to_agent` agent prefix, within the next 5 assistant turns. Caveat that materially affects the comparison: routines workflows touch `skills/calendar/` and `skills/reminders/`, so of 43 turns labelled `calendar` all but 2 also carry `routines`; a single-pick classifier is penalized for that.

**Boundary ground truth.**

- Logs: 76 raw lines with component "boundary", **71 unique** (5 duplicated by log rotation): 32 "branch collapsed", 27 "topic shifted", 12 "tangent summarized to checkpoint". They cover only **2026-12-02 02:59Z to 2026-12-09 04:20Z**; there are no logs at all between 06-14 and 12-02. No line records the decision itself ("topic-shift classification" is debug-level) and no line marks a set-checkpoint start.
- Transcripts: since Oct 1, 46 auto shifts, 16 summarize-to-checkpoint returns, 245 tangent starts (set-checkpoint). 204 session-opening "root" summaries were initially mistaken for shifts and removed. Structural classification agreed with the logs on **38/38** collapse events. Three shifts inside the log window have no matching log line.
- Evaluation set: 272 cases (log window: 31 shift, 30 set-checkpoint, 12 summarize, 60 continue; earlier weeks: 15, 60, 4, 60). After removing 37 fork prompts and 1 unreadable case: **234 hand-labelled**.
- Truth is **my label**, read from the candidate message plus the last user/assistant messages, with an "acceptable set" for genuinely borderline cases (S vs K after a finished topic). I knew the baseline's decision while labelling — a bias I cannot remove; and "continue" truth is weak (it is "no later shift happened").

**Five sample records** (truncated; full text in records.jsonl).

1. `x0198` · 2026-10-19 · main · injection. Conversation: RSS digest relayed, buttons sent. Latest: "Replied to: … Not even close — you have 7 of 29 posts tracked … queue any of these?" baseline_selected = [reading-list] (also injected `listen`, dropped as drift), truth_used = [reading-list].
2. `x0075` · 2026-11-30 · background task · injection. No prior conversation. Latest: "<task> You are running the daily cycle of the reading-hook skill…" baseline = [reading-hook], truth = [reading-hook].
3. `s0370` · 2026-12-05 · main · miss. Prior: "Parking on Mercado Pago: 10,000 ARS … Confirm?" Latest: "The user tapped the option `confirm`". baseline = [], truth = [wallet].
4. `x0563` · 2026-11-07 · main · negative. Prior: AGENTS.md edits about sensor notifications. Latest: "regarding the pi durable note, I have started doing some experiments… can you summarize it for me?" baseline = [], truth = [].
5. `b0026` · 2026-12-02 · log-grounded · boundary. Prior: pizza expense logged, course login still awaited. Candidate: "Replied to: … Do you know which key the sheet is in? … 318693" (the login code). Baseline decision = shift (logged "branch collapsed"); my label = continue.

## 2. Skills accuracy

Random set, n = 513 (non-fork). "pop-w" reweights the three strata to population (2,310 / 334 / 577). "main" = main-session turns only (n = 347). P/R/F1 are micro over skill sets; exact = predicted set equals truth set.

| row                           | P     | R     | F1        | exact-set | inject rate | pop-w F1  | main F1   | latency p50/p95 (ms) | avg input tokens | $/1k calls   | $/mo @11,889 | $/mo @1,600 |
| ----------------------------- | ----- | ----- | --------- | --------- | ----------- | --------- | --------- | -------------------- | ---------------- | ------------ | ------------ | ----------- |
| Baseline GLM                  | 0.716 | 0.736 | **0.726** | 0.554     | 78%         | **0.740** | 0.555     | not measured         | not measured     | not measured | —            | —           |
| Jev Choice top-1, N=4         | 0.748 | 0.698 | **0.722** | 0.604     | 86%         | 0.700     | **0.694** | 92 / 135             | 4,131            | 0.1735       | 2.07         | 0.28        |
| Jev Choice top-1, N=8         | 0.730 | 0.698 | 0.714     | 0.589     | 88%         | 0.688     | 0.680     | 94 / 152             | 4,402            | 0.1849       | 2.20         | 0.30        |
| Jev Choice top-1, N=16        | 0.731 | 0.700 | 0.715     | 0.587     | 88%         | 0.688     | 0.679     | 96 / 138             | 4,863            | 0.2042       | 2.43         | 0.33        |
| Jev per-skill Noul ≥0.5, N=4  | 0.607 | 0.740 | 0.667     | 0.464     | 81%         | 0.647     | 0.586     | 95 / 144             | 5,871            | 0.2466       | 2.93         | 0.39        |
| Jev per-skill Noul ≥0.5, N=8  | 0.611 | 0.767 | 0.680     | 0.478     | 82%         | 0.659     | 0.610     | 98 / 145             | 6,142            | 0.2580       | 3.07         | 0.41        |
| Jev per-skill Noul ≥0.5, N=16 | 0.616 | 0.770 | 0.684     | 0.491     | 83%         | 0.660     | 0.617     | 101 / 156            | 6,603            | 0.2773       | 3.30         | 0.44        |
| Jev per-skill Noul ≥0.7, N=16 | 0.730 | 0.704 | 0.717     | 0.567     | 72%         | 0.711     | 0.638     | 101 / 156            | 6,603            | 0.2773       | 3.30         | 0.44        |

Cost at the true call basis (one call per genuine user turn, November = 1,418; main only = 998): Choice N=4 **$0.25 / $0.17** per month, N=16 **$0.29 / $0.20**. About 250 of every request's tokens are fixed overhead (a 100-token request bills 351). Total spend for this whole evaluation: **$1.79 over 7,772 calls**.

On the stratified set (rare skills over-represented, n = 448) the order flips: baseline F1 0.573 vs Jev 0.622–0.636. That set is not population-representative and I do not treat it as the deciding number.

**Context length:** more history does not help Jev. N=4 is its best F1 (0.722) and N=16 its worst (0.715); precision falls 0.748 → 0.731 as N grows while recall is flat. Tokens grow 18% for nothing.

**Probability-threshold sweep** (random set; baseline P 0.716 / R 0.736 / F1 0.726):

| variant           | t=0.2       | 0.3         | 0.4         | 0.5         | 0.6         | 0.7         | 0.8         |
| ----------------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- | ----------- |
| Choice N=4 P/R/F1 | .64/.73/.68 | .70/.72/.71 | .74/.69/.71 | .76/.65/.70 | .79/.63/.70 | .80/.60/.69 | .83/.57/.68 |
| Choice N=16       | .64/.76/.69 | .70/.73/.71 | .72/.70/.71 | .74/.66/.70 | .77/.63/.70 | .79/.62/.69 | .82/.58/.68 |
| Noul N=4          | .35/.87/.50 | .47/.82/.60 | .56/.80/.66 | .61/.74/.67 | .68/.72/.70 | .73/.68/.70 | .78/.58/.66 |
| Noul N=16         | .35/.88/.50 | .46/.84/.60 | .55/.81/.65 | .62/.77/.68 | .66/.73/.69 | .73/.70/.72 | .77/.61/.68 |

Where it crosses the baseline: **precision** — Choice from t ≥ 0.4, Noul only at t ≥ 0.7. **Recall** — Choice never; Noul only at t ≤ 0.5. **F1 — never on either variant.** Jev's best point is top-1 at N=4 (0.722, −0.004) or Noul t=0.7 at N=16 (0.717, −0.009), i.e. inside the noise band. There is no operating point at which Jev is clearly more accurate, and none at which it is clearly less.

**What each side gets wrong** (all 961 scored records):

| skill            | truth | GLM hit | Jev N16 hit | GLM selected | Jev selected |
| ---------------- | ----- | ------- | ----------- | ------------ | ------------ |
| wallet           | 156   | 100     | 112         | 132          | 137          |
| routines         | 155   | 96      | 145         | 130          | 174          |
| reading-list     | 127   | 91      | 72          | 109          | 90           |
| rss              | 98    | 80      | 91          | 97           | 117          |
| backup           | 53    | 47      | 49          | 48           | 51           |
| reminders        | 50    | 25      | 2           | 36           | 10           |
| calendar         | 43    | 18      | 0           | 20           | 0            |
| watch-later      | 39    | 36      | 24          | 39           | 26           |
| media-processing | 25    | 2       | 2           | 44           | 14           |

- GLM injects `media-processing` on nearly every receipt (44 picks, 25 uses) and pairs it with `wallet`; Jev picks `wallet` alone. Both score 2 on media-processing because the proxy never sees it being "used".
- Jev effectively never selects `calendar` (0/43) or `reminders` (2/50), and over-selects `routines` (174 vs 155) — but 41 of the 43 calendar labels are routines turns, so this is largely the label artifact described above.
- On miss turns (baseline empty by construction) Jev top-1 recovers a correct skill on 119–124 of 196; on negatives it injects on 31–36 of 65 (false-injection rate roughly 50%, small cell).
- Background-task prompts that name their skill ("Read references/sync-pages.md (relative to /root/tachikoma/skills/reading-list/)…") are where Jev loses most: it chose `katachi` (0.41) over `reading-list` (0.21) on `x0072`.

## 3. Boundary accuracy

Jev got the `classifier.js` prompt verbatim (checkpoint variant matching each case) with the same 16-message history; Choice over the three decisions valid for that state. Latency p50/p95 = 77 / 123 ms; avg 3,015 input tokens; **$0.127 per 1k calls** ($1.51 @11,889; $0.18 @1,418).

Hand-labelled n = 234 (log window 120, earlier weeks 114). Rows = my label, columns = decision. `cont` continue, `setck` set-checkpoint, `summ` summarize-to-checkpoint.

**Baseline GLM vs truth (all 234)**

| truth \ GLM    | cont | setck | shift | summ | n   |
| -------------- | ---- | ----- | ----- | ---- | --- |
| continue       | 81   | 1     | 5     | 4    | 91  |
| set-checkpoint | 0    | 34    | 1     | 0    | 35  |
| shift          | 1    | 55    | 40    | 1    | 97  |
| summarize      | 1    | 0     | 0     | 10   | 11  |

Exact 165/234 = **0.705**; within acceptable set 188/234 = 0.803.

**Jev vs truth (all 234)**

| truth \ Jev    | cont | setck | shift | summ | n   |
| -------------- | ---- | ----- | ----- | ---- | --- |
| continue       | 70   | 2     | 16    | 3    | 91  |
| set-checkpoint | 11   | 19    | 5     | 0    | 35  |
| shift          | 6    | 19    | 72    | 0    | 97  |
| summarize      | 5    | 0     | 5     | 1    | 11  |

Exact 162/234 = **0.692**; within acceptable set 181/234 = 0.774.

| subset                       | n   | GLM exact | Jev exact | GLM acceptable | Jev acceptable |
| ---------------------------- | --- | --------- | --------- | -------------- | -------------- |
| all                          | 234 | 0.705     | 0.692     | 0.803          | 0.774          |
| log-grounded window          | 120 | 0.767     | 0.708     | 0.858          | 0.775          |
| earlier weeks (no logs)      | 114 | 0.640     | 0.675     | 0.746          | 0.772          |
| turns GLM left on "continue" | 83  | 0.976     | 0.819     | 1.000          | 0.855          |
| non-continue decisions       | 151 | 0.556     | 0.623     | 0.695          | 0.728          |

**Is n too small to conclude? Yes.** The overall gap is 3 cases out of 234. Two cells drive everything and each has 9–14 examples: Jev recognizes summarize-to-checkpoint in **1 of 11** cases (it says continue 5, shift 5), and calls "shift" where the topic was open and the prompt asks for set-checkpoint. GLM's dominant error is the mirror image: it says set-checkpoint where the previous topic had finished and the prompt asks for shift (55 of 97). The "continue" row is partly circular for GLM (those turns were sampled because nothing later happened). One-sided disagreements: 71, of which GLM right 39, Jev right 32; both wrong 14.

Under the task's outcome-defined truth (an executed shift _is_ truth) GLM scores 100% by construction and Jev agrees with the executed outcome on 25/31 shifts, 12/30 set-checkpoints and 2/12 summarizes in the log window — that number only measures agreement, not accuracy, which is why I labelled by hand.

## 4. Disagreements — 10 concrete cases

**Skills**

1. `s0370` "The user tapped the option `confirm`" after "Parking on Mercado Pago: 10,000 ARS … Confirm?" — GLM: nothing. Jev: wallet (0.94). Truth: wallet. **Jev right.** GLM's miss turns are full of confirm-taps inside an expense flow.
2. `x0005` "add as food from fiwind" + receipt — GLM: media-processing + wallet. Jev: media-processing (0.43), wallet 0.21. Truth: wallet. **GLM right**; Jev split its mass across the two skills the prompt allows and lost the one that mattered.
3. `s0091` a budgetbakers SSO link, after "the Wallet web session expired… Can you forward me the login link" — GLM: wallet. Jev: browser (0.92). Truth: wallet. **GLM right**; Jev read the literal credential and not the task.
4. `s0176` "quick capture for the meeting next week…" — GLM: reminders. Jev: presentation-builder (0.50), reminders 0.16. Truth: reminders. **GLM right**; "meeting" pulled Jev toward talks.
5. `s0207` "go ahead" after a reading-list decay-rule audit — GLM: skill-authoring. Jev: reading-list (0.61). Truth: reading-list. **Jev right.**
6. `x0072` background task "<task> Read references/sync-pages.md (relative to /root/tachikoma/skills/reading-list/)…" — GLM: reading-list. Jev: katachi (0.41) over reading-list (0.21). Truth: reading-list. **GLM right**; the clearest systematic Jev failure (code-ish prompts → katachi).
7. `s0588` "can we apply the upgrade" — GLM: nothing. Jev: tachikoma-upgrade (1.00). Truth by proxy: [] (the upgrade ran through the `upgrade_self` extension tool, no skill file read). **Proxy says GLM right; my read is Jev right** — the skill is exactly for this. Counted against Jev in every table above.
8. `s0238` "hmm there's one with two heads tho" after sending generated spirit-companion images — GLM: media-generation. Jev: media-processing (0.76). Truth: media-generation. **GLM right.**

**Boundary**

9. `b0026` user replies to the course-workflow message with the login code ("… And the course login is still waiting on that code. 318693") while an expense was just logged — GLM: shift (branch collapsed). Jev: shift (0.60). My label: continue. **Both wrong** — same failure, 3 more like it (b0021, b0049, b0056): reply-to quotes of an open thread get treated as new topics.
10. `b0027` "done with the video" after a music-practice tangent — GLM: summarize-to-checkpoint. Jev: continue (0.69). My label: summarize-to-checkpoint. **GLM right.** Jev's 1/11 on this class is its single biggest boundary weakness.
11. `b0043` "can you check the articles in eleven reader I archived recently and run the mark as read workflow" with a yoga-logging tangent active — GLM: summarize-to-checkpoint. Jev: shift (0.93). My label: shift (a new task, not a return). **Jev right.**
12. `b0069` evening check-in notification right after "Logged: −159,11 USD at CEGA Zoo…" — GLM: set-checkpoint. Jev: shift (0.95). My label: shift (topic finished), GLM's reading defensible only if the expense thread is still open. **Jev right by the prompt's letter**; this is the most common disagreement type (GLM K vs Jev S on scheduled notifications, 30+ cases), and in practice the two decisions behave nearly the same for a one-shot notification.

## 5. Verdict

**Similar, on both tasks.**

- Skills: population-weighted F1 **0.740 vs 0.700** (GLM vs Jev's best), unweighted 0.726 vs 0.722, difference CI [−0.048, +0.025]. Jev trades recall (−0.07 weighted) for precision (+0.03) and better exact sets (0.604 vs 0.554). No threshold on either Jev variant reaches the baseline's F1. It is meaningfully better on main-session turns (+0.13 F1) and worse on background-task prompts.
- Boundary: **0.705 vs 0.692** exact against hand labels, n = 234, difference of 3 cases. Too small to conclude; what can be said is that the two models fail differently (GLM: K-instead-of-S after a finished topic; Jev: misses returns to the main line, S-instead-of-K on notifications).
- Not a cost decision: ~$0.43/month at November's genuine volume for both classifiers combined, versus a GLM tier whose marginal cost is $0 on the current plan (glm-5.4 cost fields are 0 in models-store; flash list price is $0.15/M input).

**Could not be measured**

- Baseline latency and token usage (the side-run's usage is not logged anywhere).
- True usefulness of an injection: truth is "was used", which injection itself causes; GLM's precision is inflated by that, Jev's is not.
- `media-processing`, `web-search`, `browser` use: their tools are extension tools, so the proxy undercounts them for both models.
- Whether `calendar`/`reminders` are genuinely needed alongside `routines`: the labels cannot tell.
- Jev with the full main-session system prompt and tool schemas (the shadow fork has them; Jev got conversation + prompt only).
- Forced decisions (first turn of a branch, `/new`, Telegram reply references) — no classifier runs, so none are in the set.
- Rate limits and behaviour under sustained load; one alias only (`jev-latest` = jev-1.14.0 for every call).

## Method notes

- Parsing: all 2,964 files streamed once in filename order; entries keyed by top-level `id`, first occurrence kept; `parentId` resolved to indices; turn spans followed child links until the next user message (max 5 assistant turns). Scripts: parse1.py, pass2.py, pass2b.py, extra.py.
- Conversation rendering mirrors pi's `serializeConversation` (`[User]:`, `[Assistant]:`, `[Assistant tool calls]:`, `[Tool result]:`), with caps: user 4,000 chars, assistant text 1,500, tool-call args 700 each, tool results 500. Custom messages become one-line `[System note (type)]`; earlier skill-content becomes "[System note: skill instructions were loaded earlier for: …]" instead of the full body GLM would see. Branch summaries become a one-line marker (their text was not retained).
- Jev requests: `state` = `{conversation: last N rendered messages, latest_user_message}`; Choice with `criteria` = {none + 29 skill descriptions}, instructions adapted from `suggest.js`'s SYSTEM text; plus a second request with 29 Noul questions (one per skill, same state) for multi-select — Noul instead of Score because Score is an ordered rubric, not a binary. Boundary: `state` = `{conversation (16), instructions: buildClassifierPrompt verbatim}`, Choice criteria = one-line definitions of the three valid decisions. All 7,772 calls returned HTTP 200; no retries were needed; no request was rejected.
- Metrics: micro P/R/F1 over skill sets restricted to today's catalog; population weights 2,310/334/577; bootstrap 2,000 paired resamples.
- One process-id bookkeeping directory was created by the harness under `.tachikoma/processes/` when I launched the detached runner; `git status` in the workspace is clean. The API key is in `/tmp/jev-eval/.env` only: it had leaked into my parsed session data (this task's own prompt is in today's transcript) and was redacted from every other file before this report.
