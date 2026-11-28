# Design: Conversation Loop

<!-- This design describes the current implementation approach. Updated through delta reconciliation. -->

**Feature Spec**: [../feature-specs/conversation-loop.md](../feature-specs/conversation-loop.md)
**Status**: Current

## Purpose

Explain how the coordinator orchestrates the conversation lifecycle around the **daily trunk** — a single append-only pi session per local day — and why the inbox, the trunk pointer/index, the close pipeline, mid-exchange steering, delivery gating, pending-input capture, and rollback replay are shaped the way they are.

## Problem Context

pi's model is one in-process `AgentSession` per conversation. The daily-trunk model ([ADR-014](../architecture/ADR-014-session-source-of-truth.md)) makes that session the source of truth for the whole day: topic shifts are `branch_summary` entries on one append-only tree, and all conversational state lives on the file as pi custom entries. The coordinator owns everything pi deliberately does not (see `docs/reference/pi-sdk-notes.md`): the daily trunk's identity and recovery, boundary-driven collapse, the close pipeline, mid-exchange steering, idle gating, channel delivery, and the DLT-181 surfaces (pending-input capture, decision-header forwarding, rollback replay) — while exposing only the extension hooks defined in [DES-001](../design/DES-001-unified-extension-api.md).

**Constraints:**

- pi's `session.prompt()` resolves only when a full run finishes; a session handles one prompt at a time
- The pi header is not extensible and `sessionsDir` mixes trunk, fork, side-run, and shadow-fork sessions, so trunk discovery needs an explicit `app_state` pointer (directory scanning is unreliable)
- Crash-safe close relies on on-file completion markers plus the `app_state` `unclosed` index (there is no sessions table to carry a processing-state column)
- Channels stay thin: they consume `AsyncIterable<AgentEvent>` and never see pi types; `editMessageText` replaces the full message text, so a turn-scoped header must be recomposed by the renderer on every edit

**Interactions:**

- [Boundary detection](boundary-detection.md) plugs in as inbound middleware and drives branch collapse, checkpoints, and rollback
- [Agent integration](agent-integration.md) supplies session construction (`AgentManager.open`) and event adaptation (`streamPrompt`)
- [Core shell](../feature-specs/core-shell.md) wires startup order, shutdown, the nightly-close cron, and config defaults (`scheduler.nightlyCloseHour`, `[coordinator] pendingInputTtlMs`)
- Extensions reach the loop only through the `app.sessions` / `app.channels` / `app.inbound` / `app.agent` services ([DES-002](../design/DES-002-extension-authoring.md))

## Design Overview

`Coordinator` (`src/coordinator.ts`) is a single serial loop for _new_ exchanges. `submit()` is the entry point: a **pending-input intercept** runs first (bare arg-command → prompt, or capture the next message as an argument), then `/queue `/`/new ` prefix-stripping, then — for a non-command message arriving while an exchange is in flight — steering into the live run via `session.steer()`; slash commands never steer (they are queued so they reach the inbound middleware), else enqueue. `handle()` runs the full exchange: `ensureTrunk()` → inbound middleware chain → (if not `handled`) `streamPrompt` consumed by `channel.respond({ header })` → exchange processors. The header is turn-scoped: read fresh from the exchange's metadata, never carried across turns. Trunk close (nightly cron, explicit close, lazy stale-day, startup recovery) funnels through `closeTrunkSession()`, which first collapses the live branch as a topic branch (when it has an assistant turn) so the extraction pipeline picks it up — reusing the shared core collapse primitive `collapseLiveTopicBranch` (see [boundary-detection](boundary-detection.md)) — then disposes the session, records when the close ran, runs the phased marker-guarded post-processing pipeline, and retires the trunk from `unclosed` only on a clean close. The nightly cron runs at most one close pipeline per local day: it skips when a close already ran on today's local date (see the once-a-night close decision below), so a trunk opened after an early close stays live until the next night. A collapse failure aborts the close (the trunk stays unclosed for retry, since a retired trunk's un-collapsed live branch would never be extracted) and records no close; the empty-branch guard makes the collapse idempotent across retries. Shutdown deliberately leaves the trunk open — it persists across restarts and is closed by the nightly cron or next-startup recovery (see the Shutdown drain decision below), not during teardown.

```
submit() ─ pending-input intercept (bare arg-command → prompt; pending arg → capture)
         ─ mid-exchange & not a slash command & not system? ─→ session.steer(prompt)
         └ else → [inbox] → handle():
  ensureTrunk (open/create today's, lazy stale-day close) → middleware (may collapse/checkpoint/rollback; may set handled → short-circuit) ─┐
                                                                  ▼
  channel.respond(streamPrompt(session, prompt), header)  → exchange processors → re-evaluate the delivery queue
```

`Coordinator.replay(text, header)` (DLT-181) is the rollback seam: it `unshift`s a synthetic system-origin message to the front of the inbox and wakes the loop, bypassing `submit()` entirely so the replayed turn skips pending-input, prefix-stripping, steering, and re-classification.

## Components

### Implementation Structure

| Component                                         | Responsibility                                                                                                                                                                                                                                                                                                                                               | Key Decisions                                                                                                                                                                                                                                  |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/coordinator.ts`                              | Inbox loop; mid-exchange steering (`submit`→`session.steer`); slash commands opt out (queued to the middleware; `/queue`/`/new` additionally strip + tag); `abortExchange`; pending-input intercept (R17); middleware chain; trunk lifecycle (ensure/nightly/stale/recover); close pipeline driver; the delivery priority queue; status emission; `replay()` | Serial _new_ exchanges, but mid-exchange non-command input steers the live run; promise-based wake; one `ActiveTrunk` (session + pointer); pending-input state is in-memory and ephemeral; replay routes around `submit()` via inbox `unshift` |
| `src/sessions/trunk.ts`                           | Trunk identity and on-file state: `TrunkState` (the `app_state` pointer + `unclosed` index + the advisory last-close record), `openOrCreateTrunk`, `BoomerangState`, branch-record enumeration, markers                                                                                                                                                      | Pointer + `unclosed` enforce the write-ordering invariant; same-day reopen re-seats the leaf onto the current base; boomerang-state is latest-wins and append-only                                                                             |
| `src/channels/types.ts`                           | `Channel`, `Exchange`, `Delivery` contracts                                                                                                                                                                                                                                                                                                                  | `respond()` consumes the stream to completion, so channel rendering paces the exchange; optional `header` carries the turn-scoped decision descriptor; `DELIVERY_TIERS` const map (per-tier timing in `delivery-queue.ts`)                     |
| `src/domain/message.ts`                           | `InboundMessage`, `DecisionHeader`, `decisionHeaderFrom`                                                                                                                                                                                                                                                                                                     | SDK-free domain types crossing the channel boundary; the header descriptor rides message metadata                                                                                                                                              |
| `src/extensions/host.ts`, `src/extensions/api.ts` | Map `app.sessions` / `app.channels` / `app.inbound` services onto coordinator methods                                                                                                                                                                                                                                                                        | `SessionsApi.replay`/`activeTrunkSession`/`onOpen`; `TrunkInbound` snapshot handed to middleware                                                                                                                                               |
| `src/app.ts`                                      | Wiring: recovers stale trunks after bootstrap, selects and starts the channel, registers the nightly-close cron, wires process-exit causes to `ShutdownController`, runs the loop                                                                                                                                                                            | Nightly close at `scheduler.nightlyCloseHour`                                                                                                                                                                                                  |
| `src/shutdown.ts`                                 | `ShutdownController`: routes `SIGINT`/`SIGTERM`/`uncaughtException`/`unhandledRejection` through one idempotent graceful drain                                                                                                                                                                                                                               | First trigger aborts (the loop's `finally` drains the held queue to the channel; the trunk is left open — no post-processing runs during teardown); a second trigger force-exits immediately                                                   |

## Key Decisions

### Daily trunk: one append-only session per local day

**Choice**: One persistent pi session per local calendar day (the "trunk"), identified by an `app_state` pointer `{ sessionFile, day, openedAt }` rather than a DB row; topic shifts are `branch_summary` entries on that tree; conversational state rides the file as custom entries. The `sessions` table and registry are removed ([ADR-014](../architecture/ADR-014-session-source-of-truth.md)).
**Why**: A single source of truth removes DB↔file dual-write drift; the trunk model's collapse/branch/lookup map directly onto SDK primitives. The pointer (not directory scanning) is the discovery mechanism because `sessionsDir` mixes trunk, fork, side-run, and shadow-fork sessions.
**Alternatives Considered**: A per-topic `sessions` table (the removed model — dual source of truth); directory-scan discovery (unreliable).
**Consequences**: Pro — state reloads natively from the file; no live-row migration. Con — discovery needs the pointer; crash-safe close needs on-file markers + the `unclosed` index.

### Write-ordering invariant for crash-safe close

**Choice**: A trunk is added to the `unclosed` recovery index **before** it becomes `active`, and removed from `unclosed` **only after** every completion marker is present.
**Why**: If the process crashes between creating a trunk and recording it, recovery would never learn about it; adding to `unclosed` first means a crash can never orphan a live trunk. Retiring only on a clean close means a partial failure (e.g. a memory-extraction step that threw) keeps the trunk indexed so the next startup re-runs the close, with the markers skipping work that already completed.
**Consequences**: Pro — no trunk is ever lost from recovery; the close pipeline is idempotent at step granularity. Con — a failing step blocks retirement until recovery re-runs it.

### Close-in-flight hold: serialize the concurrent nightly close with the run loop

**Choice**: `closeTrunk()` runs its close (the `closeTrunkSession` pipeline plus the trailing active-pointer clear) under an in-memory `closeInFlight` promise, set synchronously as the close starts and cleared when it settles; `ensureTrunk()` awaits that promise before any trunk work. The hold lives in `closeTrunk` only — not `closeTrunkSession` (which the lazy backstop `closeStaleActivePointer` calls directly from within `ensureTrunk`, so advertising there would make `ensureTrunk` await its own close and deadlock) and not `recoverStaleTrunks` (startup-only, before the run loop). A rejecting close is caught and logged in `ensureTrunk`, which then falls through to the lazy backstop to retry it idempotently.
**Why**: The nightly cron fires `closeTrunkIfDue()` fire-and-forget, so the close runs concurrently with the serial run loop. A message arriving during the (long) close would otherwise reach `ensureTrunk`, find the active pointer still pointing at the closing trunk (not yet cleared), and start a SECOND close pipeline on the same session file — duplicating branch extraction, then letting the late-finishing close's unconditional `clearActive()` wipe the newer trunk's pointer. Awaiting the whole close (including the pointer clear) guarantees the stale pointer is already gone when `ensureTrunk` resumes, so the lazy backstop no-ops and today's trunk opens cleanly.
**Consequences**: Pro — exactly one close pipeline runs per trunk even under concurrent message arrival; the close's pointer clear is never observed against a newer trunk; held messages drain in arrival order against the new trunk (the serial inbox needs no extra coordination). Con — a message arriving mid-close waits for the full close to settle (no worse than the lazy-backstop close, which already blocks a message for the pipeline duration); the hold is in-memory, so a crash drops it (recovery never observes an in-flight close — R5). The `clearActive()` after a close is unconditional by design: the hold is what makes it safe, so no pointer-identity check is added (it would be always-true dead code).

### Once-a-night close: the nightly cron yields to an earlier close

**Choice**: `closeTrunkSession` records the instant a trunk closed — one advisory key in the `app_state` trunk namespace, beside the pointer and the `unclosed` index — as the first statement of its success branch, past the live-branch collapse and before post-processing. `closeTrunkIfDue` adds a third guard after the idle one: when the recorded instant falls on today's local date (in the scheduler timezone) the tick logs why at `info` ([DES-004](../design/DES-004-logging-conventions.md)) and returns, leaving the trunk, its pointer, and the delivery gate exactly as they are. The trunk opened after an early close therefore stays live until the next night's tick, which extracts it.
**Why**: A trunk can close before the nightly hour without the cron — startup recovery after a restart (an overnight upgrade), the lazy stale-day backstop, an explicit `app.sessions.close()` — and the next message opens a new trunk for the same day. The unguarded cron then closes that trunk hours after it opened: a second memory and skill-evolution pass and a second "Trunk closed" message in one night, over a trunk with little conversation. The rule is keyed on the local date the close _ran_, not on the closed trunk's day label, because a stale trunk closed after midnight still carries yesterday's label. The record is written inside the success branch because the collapse primitive reports failure by returning `null` and the session is disposed either way: a close that leaves the trunk in `unclosed` for retry is not a close, while a post-processing failure after that point is one — that pipeline did run, and recovery owns the retry either way.
**Alternatives Considered**: Keying on the live trunk's age (skip a trunk opened today) also avoids the duplicate, but holds a trunk first opened at 01:26 on a quiet day for another 24 hours where the cron closes it that same night. A rolling 24-hour window, or "no close since the previous cron tick", skips the tick after downtime recovery — a 09:00 recovery is 19 hours before the next 04:00 tick — and leaves a trunk with a full day of conversation open for a second day. A marker on the closed trunk's session file (the [DES-008](../design/DES-008-marker-computed-effective-state.md) idiom) needs a retired-file index or a session-store scan, because a retired trunk is unindexed — the state the rule needs is not observable from the workspace, which is where an explicit record is the sanctioned exception ([DES-006](../design/DES-006-state-based-migration-detection.md), Exceptions). An in-memory record is dropped by a second restart before the cron, which is the scenario itself.
**Consequences**: Pro — the nightly cron runs at most one close pipeline per local day, whichever path ran the first close, and nothing is deferred indefinitely: the next night's tick is still due. A trunk that lives an extra day keeps the `day` label it was opened with, so its memories still file under that day — the same as any trunk that lives past midnight. Con — the unit is the local date, so a close that runs after that date's tick (downtime recovery at 09:00, a restart late in the evening) does not suppress the next day's tick: a trunk opened shortly before midnight after such a close is closed at 04:00 a few hours later. The record is advisory — losing it re-enables one redundant nightly close, so it carries no write-ordering invariant — and is not derivable from the session file, which is why it lives in `app_state` ([ADR-014](../architecture/ADR-014-session-source-of-truth.md)). A record that cannot be read as a date is treated as none, with a warning: the nightly close then runs and replaces it. The rule never reads `nightlyCloseHour`, so changing the hour needs no migration.

### Same-day reopen re-seats the leaf onto the current base

**Choice**: When reopening a same-day trunk, `openOrCreateTrunk` re-seats the leaf onto the boomerang snapshot's `currentTopicBaseId` (or the latest `branch_summary` as a fallback).
**Why**: pi's `SessionManager.open` sets the leaf to the last file entry, not the active branch tip — so after a restart the next turn would otherwise extend a stale collapsed branch. Re-seating onto the current base keeps the live conversation on the current branch.
**Consequences**: Pro — a restart mid-conversation resumes on the right branch. Con — depends on the append-only `branch(id)` re-seat being stable (tracked in `pi-sdk-notes.md`). The base sits on the summary chain, which descends from the session's system message, and the re-seat brings the agent's in-memory transcript onto it, so the first request after a reopen carries the prompt sections and tools from the path and writes no new declaration (see [agent-integration](./agent-integration.md)).

### Serial new exchanges with mid-exchange steering

**Choice**: New exchanges are handled one at a time from the inbox, but a non-command message arriving _while an exchange is in flight_ is routed straight into the live run via pi's `session.steer()` rather than queued. `submit()` makes the call: if `exchanging` with an active trunk and a non-system, non-slash-command message, it steers. Slash commands (`/checkpoint`, `/back`, `/rollback`, `/skill`, etc.) never steer — they queue so they reach the inbound middleware and run in order; `/queue ` (stripped, tagged `queued`) and `/new ` (stripped, tagged `forceNew`) additionally carry their tag. A separate `abortExchange()` aborts the run for an explicit stop.
**Why**: A single-user assistant benefits from redirecting a long run ("actually, focus on X") without waiting. The escape hatches keep the model coherent: slash commands queue and run through the middleware (a command must be executed, never fed to the live run as literal text — `/rollback` sent right after `/stop` aborts the run lands in the brief window before the exchange unwinds and must still reach its handler), `/queue` forces a "wait your turn" exchange, `/new` waits and starts a clean branch, and system-origin injections (delivery digests, replays) are never treated as steering.
**Alternatives Considered**: Strictly serial, no steering (a quick redirect is invisible until the run settles); concurrent exchanges (no use case for a single-user assistant); steering slash commands and re-detecting them in the live run (commands belong to the middleware, and steering bypasses it).
**Consequences**: Pro — mid-run redirects reach the agent immediately, while commands sent mid-exchange still execute once the run unwinds; a steered message the run never consumes is rescued to the next exchange rather than dropped. Con — steered input bypasses inbound middleware and context gathering. `steer()` resolves at injection time and never rejects on an ended run (the real `Agent.steer()` just enqueues synchronously), so a post-`await` check on `exchanging` cannot detect an orphan — only a run-end queue diff can. `submit()` therefore records each steered message, and `handle()`'s finally reconciles them against the session's pending-steering queue (`getSteeringMessages()`): any still pending (the orphans) are re-enqueued as their own next exchange (like `/queue`) and pi's steering queue is cleared (`agent.clearSteeringQueue()`) so a normal `prompt()` — which does not skip its initial steering drain — doesn't re-inject the orphan into that next run. A `steer()` rejection (the message never reached the run) is rescued directly in the catch.

### Pending-input interception at the top of `submit()`, in-memory and ephemeral

**Choice**: A per-chat transient `Map<chatKey, { command, promptedAt, timer }>` checked at the very top of `submit()` — before prefix-stripping and steering — so a captured argument is never mis-parsed as a command or steered into a live run. A bare arg-taking command (`/new`/`/queue`/`/skill`) renders a hardcoded non-LLM prompt as its own dedicated message via the immediate `deliver()` path (R14, command UI); the next non-command message is captured and re-dispatched as `<command> <argument>`. Any slash command cancels pending and is processed normally; a short TTL (`pendingInputTtlMs`, enforced by a clearing `setTimeout` plus a stale-check) or a restart clears it.
**Why**: `submit()` strips prefixes and steers before middleware runs, so the intercept must precede both. Pending state is deliberately ephemeral — a stale prompt across restart would wrongly capture an unrelated message — so it stays in memory. The prompt is an interactive ask, not a reclaimable preparation lead-in or a transient progress line, so it goes through `deliver({ immediate: true })` rather than `status()`: `status()` appends to an in-progress streaming renderer once one materializes (burying the prompt as an italic transient with no push) or becomes a lead-in the next response overwrites, whereas an immediate `deliver()` lands — and stays — as its own message. `deliver` is a required `Channel` member, so the mechanism (which lives in the coordinator, which already owns the channel-agnostic `/new`/`/queue` prefix-stripping) gives any channel parity for free; the channel only renders the prompt.
**Alternatives Considered**: The first inbound middleware (too late — `submit()` strips and steers first); persisting pending state (R17 mandates transience; risks capturing an unrelated post-restart message).
**Consequences**: Pro — channel-agnostic; correct capture ordering. Con — a restart drops a pending prompt (intended); the TTL must stay short.

### Turn-scoped decision header, forwarded from metadata

**Choice**: A middleware sets `message.metadata.decisionHeader = { label, note, rollbackable }`; `handle()` forwards `decisionHeaderFrom(metadata)` to `channel.respond({ header })`, read fresh each exchange and never carried across turns. Manual commands ack directly (they set `handled` and never reach `respond`) so their label rides the ack text; the forwarded header serves decisions that still stream — automatic boundary decisions and rollback replay. The channel renders it per [DES-009](../design/DES-009-turn-scoped-anchored-header.md); the coordinator only produces and forwards the descriptor.
**Why**: Branching decisions should be visible at the moment they happen, and the streaming renderer edits one message in place (so the header must survive recomposition — see [telegram](./telegram.md)), but a header should not linger as a persistent banner. Reading it from per-exchange metadata keeps it turn-scoped by construction.
**Alternatives Considered**: A separate header message (lingers, breaks the single-message stream); carrying the last header across turns (R8 wants turn-scoped surfacing, not a banner).
**Consequences**: Pro — one descriptor feeds both the header and (for auto decisions) `/rollback` eligibility; channels decide how to render it. Con — the renderer owns header composition (contained in the channel).

### Rollback replay routes around `submit()` via inbox `unshift`

**Choice**: `replay(text, header)` builds a synthetic `InboundMessage { origin: "system", boundary: "skip", decisionHeader }`, `unshift`s it to the front of the inbox, and wakes the loop — never calling `submit()`.
**Why**: A replayed triggering message must run verbatim: no pending-input capture, no `/queue`/`/new` prefix-stripping, no mid-exchange steering, and no re-classification (the corrected framing is already applied — `boundary: "skip"` keeps the boundary middleware's classifier from re-running). Front-of-inbox makes it the next serial turn once the rollback command's own (handled) exchange unwinds. `origin: "system"` means it is never itself steered.
**Alternatives Considered**: Routing replay through `submit()` (would re-strip, re-steer, re-capture, and re-classify); running replay inline (would re-enter the exchange loop non-reentrantly).
**Consequences**: Pro — the replayed turn is a clean, non-reentrant fresh turn carrying the rollback header. Con — replay is a power tool that bypasses the usual intake guards (only the rollback flow uses it).

### Tiered priority queue, delivered as an agent turn

**Choice**: Every background delivery is queued and surfaced as an agent turn — there is no direct-to-user path except the `immediate` command-ack escape hatch and the shutdown drain. The timing logic is a pure module (`src/channels/delivery-queue.ts`): a three-tier table (Urgent 30s/120s, Normal 120s/900s, Low 300s/never-force), a `compareQueued` comparator, and `evaluate(now, lastExchangeAt, items)`. The coordinator holds `QueuedItem[]`, stamps `lastExchangeAt` in `handle()`'s `finally`, and runs everything through one idempotent decision point, `scheduleDelivery()`: it clears the single shared unref'd timer, returns early while `shuttingDown`/`exchanging`/empty/before a trunk is live, then either `flushQueue()` (drain) or arms the timer for `wakeAt`. `flushQueue()` builds one digest and `submit()`s it as a system-origin message.
**Why**: The observable requirement is "queue background output, order by importance, deliver as a turn at a pause, never steer, never hold forever, never wake-spin." A single timer + a pure `evaluate` keeps the decision in one method where the coordinator already knows `exchanging`/`lastExchangeAt`/`trunkLive`.
**Consequences**: Pro — one pure, unit-tested decision and one idempotent timer; producers only choose a tier. Con — urgent no longer interrupts (it waits for the next idle); a held delivery with no live trunk must wake the loop to open the trunk first.

### Shutdown drain: flag, hooks, then awaited channel digest

**Choice**: The loop's `finally` sets `shuttingDown = true`, runs every `onShutdown` hook (error-isolated), then `drainQueueToChannel()`. The live trunk is deliberately left open: closing it here runs the memory pipeline during teardown, which races a restarting process that reopens a fresh trunk (the old run is killed mid-pipeline) and redundantly re-pipelines a same-day restart — so the trunk is closed only by the nightly `closeTrunkIfDue` cron, or recovered idempotently at next startup (ADR-014's `unclosed` index + on-file markers make a trunk left open safe; a clean exit behaves like a crash, which recovery already handles). With an active trunk the loop announces `Wrapping up the conversation…` then `Done` around the drain (no close pipeline runs, so there are no per-processor lines between them). `drainQueueToChannel` clears the timer, sorts the remaining queue with `compareQueued`, and renders it as one `buildDigest` straight through `channel.deliver()`.
**Why**: The inbox loop has exited by the `finally`, so a queued item can no longer become an agent turn — rendering the digest straight to the channel is the only way it reaches the user. Holding hook output behind the flag and letting the single awaited drain emit one ordered digest keeps one exit path the process waits on.
**Consequences**: Pro — notices queued or pushed at shutdown reach the user as one digest. Con — the shutdown digest is a plain channel render, not an agent turn.

### Crash drain: route uncaught errors through the same abort path

**Choice**: A `ShutdownController` (`src/shutdown.ts`) routes `SIGINT`, `SIGTERM`, `uncaughtException`, and `unhandledRejection` through one idempotent trigger. The first call aborts the `AbortController` the loop drains on; a crash cause additionally arms an unref'd force-exit timer. A second trigger force-exits immediately and clears the timer. `app.ts` sets `process.exitCode = 1` once a crash drain completes so the loop empties and pino flushes.
**Why**: Routing crashes through the same abort path drains the held queue to the channel (so notices queued or pushed at shutdown reach the user as one digest rather than dying with the process) and lets the loop empty and pino flush before exit. The day's memory is deferred to next-startup recovery — idempotent via the per-step on-file markers (ADR-014) — rather than raced during teardown, which is exactly the restart race that drove leaving the trunk open at shutdown. Without routing, an unhandled rejection exits before the drain, cutting off the queue drain and the final log flush.
**Alternatives Considered**: Minimal cleanup + immediate exit — cuts off the held-queue drain (notices queued at shutdown die with the process) and the final log flush; recovery still backstops the day's memory either way.
**Consequences**: Pro — a crash mid-conversation still drains held notices to the channel and flushes logs before exit, instead of dying abruptly; recovery backstops the day's memory (the trunk is left open and closed idempotently at next startup, so a force-exit cutting the drain short loses neither data nor the queue). Con — on the unstable `uncaughtException` path the pino flush is best-effort.

## System Behavior

### Scenario: User redirects a long run mid-exchange

**Given**: The agent is generating a response in the active trunk
**When**: The user submits "actually, focus on the second file" (a non-command message)
**Then**: `submit()` sees `exchanging` with an active non-system trunk and calls `session.steer(prompt)` — the input joins the running generation without starting a new exchange; a slash command submitted mid-exchange instead queues and waits for the next exchange (it never steers).

### Scenario: A slash command after /stop still reaches its handler

**Given**: The agent is generating a response and the user sends `/stop`, which aborts the run
**When**: The user immediately sends `/rollback` (during the window after the run aborts but before the exchange unwinds and `exchanging` clears)
**Then**: `submit()` sees the `/` prefix, does **not** steer it into the aborting run, and queues it; once the aborted exchange unwinds, `/rollback` runs through the inbound middleware and the boundary handler reverses the decision — rather than being fed to the agent as literal text.

### Scenario: Restart mid-conversation resumes the current branch

**Given**: An active same-day trunk whose live branch was extended after a collapse
**When**: The process restarts and the next exchange runs `ensureTrunk`
**Then**: The trunk reopens and the leaf is re-seated onto the current base, so the conversation continues on the current branch rather than extending a stale collapsed branch.

### Scenario: Bare `/new` prompts, then collapses on the argument

**Given**: The user sends a bare `/new`
**When**: `submit()` runs the pending-input intercept
**Then**: A non-LLM prompt ("What's the first message for the new topic?") is delivered as its own dedicated message via an immediate `deliver()` and a pending state is set; the next message is captured as the argument and re-dispatched as `/new <arg>`, which force-collapses via the boundary. A different slash command cancels the pending state; the TTL or a restart clears it.

### Scenario: Rollback replays the triggering message

**Given**: `/rollback` has rewound the tree and applied the opposite transition
**When**: the boundary calls `replay(text, header)`
**Then**: A synthetic system-origin message is enqueued at the front of the inbox, bypassing `submit()`, and runs as the next serial turn — re-answering the triggering message under the corrected framing, with the rollback header on its response.

### Scenario: Nightly close, then recovery after downtime

**Given**: A trunk left open when the nightly cron was skipped (downtime)
**When**: The next startup runs `recoverStaleTrunks`
**Then**: The trunk is run through the close pipeline and retired, attributed to its own day (derived from its session header, not the recovery day); the per-step markers skip any work a prior partial close already completed.

### Scenario: A trunk closes before the nightly hour

**Given**: The trunk for yesterday is still open when the process restarts at 01:10 (an overnight upgrade)
**When**: Startup recovery closes it, a message at 01:26 opens a new trunk, and the nightly cron fires at 04:00
**Then**: The tick is skipped and logs why; the new trunk stays open and the next message continues on it. The next night's 04:00 tick closes it and extracts its branches. A second restart in between changes nothing — the close record is persisted.

### Scenario: Background delivery during a conversation

**Given**: An extension calls `app.channels.deliver({ text, tier: "normal" })` while the agent is generating
**When**: The exchange completes and the Normal idle window elapses — or its max-hold expires first — and a trunk is live
**Then**: The queued item, with any others, is injected as one system-origin digest turn the agent surfaces; it never steers the in-flight exchange.

### Scenario: Uncaught error drains before exit

**Given**: An active trunk, and an unhandled rejection fires
**When**: `ShutdownController` catches the rejection
**Then**: The loop's `finally` drains the held queue to the channel and flushes logs through the same path as a graceful signal (the trunk is left open — no post-processing runs during teardown; the day's memory is deferred to next-startup recovery), then the process exits non-zero so a supervisor restarts it.

## Notes

- `status(text)` both emits a `status` event on the app event bus and calls the active channel's optional `status()`; **while a lifecycle trunk-close runs** (nightly `closeTrunkIfDue` or stale-trunk recovery — no following exchange to reclaim a lead-in) it reroutes to the channel's `lifecycleStatus()` (one persistent message per close, updated per phase), and **while shutting down** there is no streaming renderer, so it reroutes to the channel's `shutdownStatus()`.
- The shutdown sequence announces itself: with an active trunk, the loop's `finally` awaits `emitShutdownStatus("Wrapping up the conversation…")`, then awaits `emitShutdownStatus("Done")`. The trunk is left open between the two (no close pipeline runs during teardown, so there are no per-processor progress lines in the shutdown message); it reopens on the next process start.
- The exchange's `try/finally` guarantees `exchanging` resets, `lastExchangeAt` stamps, held deliveries flush, and the queue re-evaluates even when `respond()` throws.
- A nightly/`closeTrunkIfDue` or stale-trunk-recovery close surfaces per-processor status on a dedicated persistent `lifecycleStatus` message (no following exchange to reclaim a lead-in), ending at "Trunk closed" (or "Trunk close failed"); the lazy stale-day backstop and explicit closes (`/new`, topic-shift, resume) still surface on the reclaimable lead-in (an exchange follows). Recovery runs before the channel attaches, so its lifecycle lines are buffered and flushed in order at attach time. Shutdown does not close the trunk, so it surfaces none.
