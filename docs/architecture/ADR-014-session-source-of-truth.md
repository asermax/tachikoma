# ADR-014: Session file as the conversational source of truth

**Status**: Accepted
**Date**: 2026-06-15
**Supersedes**: ADR-001 (the "registry = source of truth" portion of its Decision)

## Context

[ADR-001](ADR-001-agent-sdk.md) chose the pi agent SDK and recorded that the SDK's `AgentSessionRuntime` is intentionally not used because "Tachikoma's source of truth is its own drizzle-backed session registry" — operational metadata (summary, `closedAt`/`lastResumedAt`, phased `postProcessingState`, channel↔message routing) "that the runtime's jsonl model has no place for," with one `AgentSession` per conversation swapped on topic boundary.

The **daily trunk session + collapsible topic branches** model replaces the topic-based session model. This changes what conversational state exists: topic shifts become `branch_summary` entries on a single daily session tree rather than separate session rows; there is no per-topic close/resume, no rolling summary, no idle-close, and no cross-session bridging. The registry's per-row operational metadata (summary, `lastExchange`, `closedAt`/`lastResumedAt`, `postProcessingState`, `error`) no longer describes the model. The pi SDK's session-tree primitives — `branchWithSummary`, append-only branches, `appendCustomEntry`/`appendCustomMessageEntry`, headless `createBranchedSession` forks, `getBranch` traversal — that ADR-001 declined to use are exactly what the trunk model needs (verified against the SDK source and a validated prototype during the trunk model's design).

## Decision

The **pi session file is the source of truth** for conversational state. Trunk/branch structure, the current topic base, branch records, and per-branch/per-step idempotency markers live as pi custom entries on the session file; injected context — the cross-branch pointer, and the handoff a restart leaves for the trunk opened next — uses `appendCustomMessageEntry`. The small amount of state the file cannot serve efficiently lives in the kept `app_state` key-value store (the active-trunk pointer `{ sessionFile, day, openedAt }`, an `unclosed` trunk index, and advisory bookkeeping beside them: the time of the last trunk close, which the nightly close reads to run at most once per local day, and the records that carry a self-initiated restart's handoff from the process that requested it to the trunk opened after it — the trunk the restart left live, and the brief that trunk's close writes, which is appended to the trunk opened after it as a hidden message entry) and in a slimmed, extension-owned `channel_messages` ledger (`messageId → { treeEntryId, branchId, label, inConversation }`). The ledger's `label`/`inConversation` columns are bounded channel-content metadata for identifying a referenced message in a quote — channel-only artifacts (tool-sent files, button prompts, deliveries) have no session-tree entry to describe them — and never a second conversational record: the session file remains the sole source of what was said.

Consequently:

- The `sessions` table (`src/db/core-schema.ts`) and `src/sessions/registry.ts` are **removed**.
- pi's session-tree primitives are **adopted** (this reverses ADR-001's "bypass the session tree" stance), while `AgentSessionRuntime` itself remains unused — the coordinator still drives the single-active invariant and constructs sessions through `AgentManager.open`.
- `app_state` (KV) is kept; `channel_messages` is kept but slimmed and joined to the retention sweep.

## Consequences

### Positive

- Single source of truth — no DB↔file dual-write drift; conversational state reloads natively from the file.
- The trunk model's collapse/branch/lookup mechanics map directly onto SDK primitives instead of being reconstructed in a registry.
- No migration of live session rows: the new state is created on the file going forward.

### Negative

- Trunk _discovery_ needs the `app_state` pointer (the pi header is not extensible and `sessionsDir` is shared with fork/side-run sessions, so directory scanning is unreliable).
- Crash-safe close/recovery relies on on-file completion markers plus the `app_state` `unclosed` index rather than a `postProcessingState` column. A trunk is retired from `unclosed` **only after a fully clean close** — if any post-processor fails it stays indexed and the next startup re-runs the close, with the on-file markers skipping the work that already completed (so a partial memory extraction is retried, never silently dropped).
- A recovered trunk's calendar **day** is its own: for an entry recovered from `unclosed` with no active pointer, the day is derived from the session header's creation instant (`sessionCreatedAt` → `localDay`), never defaulted to the recovery day — so a late or multi-day-stale close still attributes the conversation (and its date-stamped episodic memory) to the day it happened.
- The pre-1.0 pi session-tree surface is now load-bearing; it is tracked in `docs/reference/pi-sdk-notes.md` and re-verified on upgrade (the ADR-001 churn risk now extends to the tree primitives). In particular, `createBranchedSession` is destructive in place — branch-only forks (per-branch extraction, `ask_branch`, shadow-fork) run it on a `SessionManager` loaded fresh from disk, never on a live trunk session. Request context is scoped to the leaf path (pi 0.86.0): a summary with no summary above it hangs under the session's system message, so every path the trunk continues from carries the prompt sections and tool declarations; the seam keeps the agent's in-memory transcript on the leaf after every move; and an upgrade re-check covers how pi builds a request, not only the primitive signatures.

## Alternatives Considered

- **Keep the registry, reshape it per-trunk**: retains a DB↔file dual source of truth — the exact duplication this delta removes; rejected.
- **Directory-scan discovery instead of the `app_state` pointer**: unreliable because `sessionsDir` mixes trunk, fork, side-run, and shadow-fork sessions; rejected in favor of an explicit pointer.
