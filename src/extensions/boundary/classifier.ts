import type { SessionEntry } from "@earendil-works/pi-coding-agent";

import { JobReplyError, type JobShapes, jobFailureBindings } from "../../agent/classifier-jobs.ts";
import { renderConversation } from "../../agent/classifier-questions.ts";
import type { ChoiceRequest, SideRunner } from "../../agent/side-run.ts";
import type { Logger } from "../../log.ts";
import type { AgentApi } from "../api.ts";

/**
 * Conversation-boundary classifier. On each idle user message it asks how the message should be
 * handled: continue the current topic, shift to a new one, or (DLT-181) park/return a short,
 * unrelated side task against a checkpoint.
 *
 * The decision is the `topicShift` classification job: its model list is walked in order until an
 * entry answers. A chat entry forks the live branch into a throwaway headless session and asks the
 * conversation itself; a classifier-type entry opens no session and answers one choice question
 * over the decisions valid for the current state. The live session is never mutated (R6). Detection
 * fails open (R11): once every entry has failed, the decision is `continue`, so a classifier failure
 * never blocks the message.
 */

export interface ShiftDeps {
  shadowFork: AgentApi["shadowFork"];
  /**
   * The side runner as the decision uses it: `runJob` walks the job's model list, and a
   * classifier-type entry answers through `choose`.
   */
  side: Pick<SideRunner, "runJob" | "choose">;
  /** The live system prompt a chat entry's fork inherits, so it classifies as the same assistant. */
  getSystemPrompt: () => string;
  log: Logger;
}

export interface ShiftInput {
  sessionFile: string;
  /**
   * Whether the current branch has at least one completed assistant turn since its base. The
   * empty-branch guard skips classification (and the fork) for a branch too small to summarize, so
   * two shifts in immediate succession cannot collapse an empty branch.
   */
  currentBranchHasAssistantTurn: boolean;
  message: string;
  /**
   * Whether a checkpoint is currently active (a side task is in flight). Neither call shape reads the
   * live trunk's state — a chat entry's fork is detached, a classifier entry gets only what is
   * written into its request — so the middleware injects this. It gates which checkpoint decision is
   * even valid: `set-checkpoint` only when none is active, `summarize-to-checkpoint` only when one
   * is (S3/KD8).
   */
  checkpointActive: boolean;
  /**
   * The live branch as the trunk session holds it: its entries and its leaf. A classifier-type
   * entry reads the last messages of the leaf's path — the conversation a fork's own file holds.
   */
  liveBranch: { entries: SessionEntry[]; leafId: string | null };
}

/**
 * The classifier's decision. `continue`/`shift` are the original topic-boundary results; the two
 * checkpoint results (DLT-181) drive the side-task auto-flow: `set-checkpoint` parks the main line
 * when a self-contained, unrelated side task begins (e.g. an expense logged mid-workflow, a quick
 * note/reminder capture), and `summarize-to-checkpoint` folds that side task back when the
 * conversation returns to the main line — explicitly (a "going back" reference or a clear topic
 * match), or implicitly when the side task is done and the next message does not continue it but
 * fits the main line (issue-419).
 */
export type ShiftDecision = "continue" | "shift" | "set-checkpoint" | "summarize-to-checkpoint";

// --- The prompt's parts. Both call shapes send the opening, the open-or-finished judgment and the
// --- posture; the decision definitions and the reply format are the chat prompt's alone. ---

const OPENING_LINES = [
  "I am deciding how this conversation should proceed with a new user message.",
  "Answer from the perspective of this current conversation and choose exactly one decision.",
];

/**
 * The model first judges whether the current topic is still open or has reached a natural finish
 * (issue-423): a finished topic has no main line to park and resume, so an unrelated message shifts
 * rather than checkpointing, and `set-checkpoint` is gated on an open topic. Both call shapes read
 * the conversation themselves, so — unlike `checkpointActive` — no finish-state signal is injected.
 */
const OPEN_OR_FINISHED_LINES = [
  "First, judge whether the current topic is still OPEN or has reached a natural FINISH. It is OPEN",
  "when there is active work in progress, an unresolved question, or a task only partway through. It",
  "has reached a natural FINISH when the last exchange wrapped the topic up — the work was completed,",
  "a question was fully answered, the user acknowledged or accepted the result, and no open thread is",
  "left to continue.",
];

const CONTINUE_DECISION_LINES = [
  '- "continue": the message is a follow-up, clarification, answer to me, correction, short reply,',
  "  reaction, or otherwise continues the current thread — even if the last exchange looked wrapped",
  "  up, a genuine follow-up reopens the topic. This is the default when uncertain.",
];

const SHIFT_DECISION_LINES = [
  '- "shift": the message starts a new topic that should become the main line and begin fresh.',
  "  Choose this in either of two cases: (a) the current topic has reached a natural FINISH and the",
  "  message is about something unrelated to it — regardless of how small or simple the new topic is,",
  "  because a finished topic leaves no main line to park; or (b) the current topic is still OPEN but",
  "  the message is a substantive new task or question that should become the main line, setting the",
  "  open topic aside.",
];

const SET_CHECKPOINT_DECISION_LINES = [
  '- "set-checkpoint": the message begins a self-contained side task that is distinct from and',
  "  unrelated to the current conversation — the user is interleaving something separate while the",
  "  main thread stays parked and resumes once the side task is done. Typical cases: capturing a",
  "  note or reminder, logging something (an expense, a transaction), a quick lookup or brief",
  "  self-contained question, or a background task or daily ceremony starting its own short",
  "  exchange. Choose this when the message clearly starts a separate task rather than following on",
  "  from the current one, regardless of how many turns the side task may take — but ONLY when the",
  "  current topic is still OPEN, so there is an active main line to park and resume. A checkpoint",
  "  parks an active main line to return to, so it never applies once the topic has reached a",
  '  natural FINISH: then choose "shift" instead, even for a small capture like logging an expense',
  '  or a quick reminder. Prefer "continue" for follow-ups, clarifications, or replies to the',
  '  current task. When unsure whether the message is a separate side task, prefer "continue".',
];

const SUMMARIZE_TO_CHECKPOINT_DECISION_LINES = [
  '- "summarize-to-checkpoint": a checkpoint is currently active (a side task is in flight). The',
  "  main line is the conversation that came before this side task. Choose this when the message",
  "  returns to that main line — either it explicitly references going back to or resuming what was",
  '  discussed before the side task (e.g. "going back to the report"), or its topic',
  "  clearly matches the main-line topic. It is ALSO a return — and the most common case — when the",
  "  message does NOT follow on from the side task's last turn (the side task looks done or set",
  "  aside) and would read naturally as the next step of the main-line conversation, even without",
  '  naming it; in that case lean toward "summarize-to-checkpoint" rather than leaving it on',
  '  "continue". This is a RETURN to an existing conversation, not a new topic, so do not choose',
  '  "shift" for it. Keep choosing "continue" for further side-task turns, and choose "shift" only',
  "  for a genuinely new topic that is neither the side task nor the main line. When genuinely",
  '  unsure whether the message returns to the main line, prefer "continue".',
];

const CONSERVATIVE_POSTURE_LINES = [
  "Be conservative about parking a side conversation: only choose a checkpoint decision when it is",
  'clearly the right call; when unsure, prefer "continue" (or "shift" for a clearly new topic).',
];

const JSON_REPLY_LINE =
  'Return exactly one JSON object and no other text: {"decision":"continue"|"shift"|"set-checkpoint"|"summarize-to-checkpoint","reason":"short reason"}.';

const candidateMessageLines = (message: string): string[] => [
  "<candidate_user_message>",
  message,
  "</candidate_user_message>",
];

/**
 * Build the chat entry's prompt. The checkpoint section is conditional on `checkpointActive` so only
 * the valid checkpoint decision for the current state is offered (the middleware gates defensively
 * too). Posture is deliberately conservative (KD8): a checkpoint decision is emitted only when it is
 * clearly the right call; ambiguity falls back to `continue` (or `shift` for a genuinely new topic).
 */
const buildClassifierPrompt = (message: string, checkpointActive: boolean): string =>
  [
    ...OPENING_LINES,
    "",
    ...OPEN_OR_FINISHED_LINES,
    "",
    "Decisions:",
    ...CONTINUE_DECISION_LINES,
    ...SHIFT_DECISION_LINES,
    ...(checkpointActive ? SUMMARIZE_TO_CHECKPOINT_DECISION_LINES : SET_CHECKPOINT_DECISION_LINES),
    "",
    ...CONSERVATIVE_POSTURE_LINES,
    JSON_REPLY_LINE,
    "",
    ...candidateMessageLines(message),
  ].join("\n");

// --- What a classifier-type entry is asked instead ---

/** What a classifier-type entry sees of the live branch: its last 16 messages. */
const CLASSIFIER_MESSAGES = 16;

/**
 * The evaluation's behavioural variant of the prompt (B1, verbatim): its judgment rule and five
 * worked cases. The decisions themselves travel as the question's criteria, so the text is not
 * repeated here.
 */
const BEHAVIOURAL_RULE_LINES = [
  `Decide from behaviour, not from surface wording. Worked cases:`,
  `1. Thread open: the assistant had asked for a course login code; the user replies with a "Replied to:" quote of that message and the code "318693" while an unrelated expense was just logged. -> continue (it answers the open thread; a quote of an open thread is not a new topic).`,
  `2. A checkpoint is active (a music-practice tangent) and the user says "done with the video" about the tangent. -> summarize-to-checkpoint (the side task is declared over; this is a return to the main line even though it names no main topic).`,
  `3. A checkpoint is active (a yoga-logging tangent) and the user says "can you check the articles in eleven reader I archived recently and run the mark as read workflow". -> shift (a substantive new task that is neither the side task nor the main line).`,
  `4. The previous thread is finished (an expense was just logged) and an evening check-in notification arrives. -> shift (the topic finished; there is no open main line to park). If instead the assistant had just asked a question that is still unanswered, the same notification would be set-checkpoint.`,
  `5. The assistant asked "drop all of Monday, or just the piano block?"; the user replies "Replied to: ... just the piano". -> continue.`,
];

/**
 * What each decision means, in one line — the question's criteria for a classifier-type entry. They
 * are condensed from the evaluation's behavioural decision paragraphs, and travel with its rule
 * and worked cases above rather than repeating them.
 */
const DECISION_CRITERIA: Record<ShiftDecision, string> = {
  continue:
    "The message is part of the thread the conversation is on now: a reply to the assistant's last question, an answer carrying a value it asked for, a quoted reply to its open thread, a reaction with a small follow-up, or a notification that belongs to the task in progress. The default when unsure.",
  shift:
    "The message makes a different topic the main line: the previous topic reached a natural finish and the message is about something else (even something small like an expense, a capture or a notification), or the previous topic is still open and the message is a substantive new task.",
  "set-checkpoint":
    "A side task starts while the main line is still open and will be returned to: the assistant was mid-task or waiting on an answer and the user interleaves something self-contained — a capture, an expense to log, a quick lookup, a short question, a notification handled in a few turns. Never after a natural finish (then shift).",
  "summarize-to-checkpoint":
    "A checkpoint is active (a side task is in flight) and the message returns to the main line that came before it: the user says the side task is over in a few words, follows up on something from before the side task, or the message does not follow from the side task's last turn and reads as the next step of the earlier conversation.",
};

/** The one question a classifier-type entry is asked. */
const CHOICE_INSTRUCTIONS = "Choose the decision that fits the candidate message.";

/**
 * The decisions a call offers, in the question's order: the two topic boundaries, then the one
 * checkpoint decision valid for the current state.
 */
const offeredDecisions = (checkpointActive: boolean): ShiftDecision[] => [
  "continue",
  "shift",
  checkpointActive ? "summarize-to-checkpoint" : "set-checkpoint",
];

/**
 * A classifier-type entry's request, built from the same inputs the fork reads: the candidate
 * message, the open-or-finished judgment, the evaluation's behavioural rule with its worked cases
 * and the conservative posture as the instructions, and the live branch's last messages as the
 * conversation. See DES-011: a conversation excerpt as an input is still the context-free shape —
 * a pi session takes chat models only, so a classifier model cannot be forked.
 */
const buildClassifierRequest = (input: ShiftInput): ChoiceRequest => ({
  state: {
    instructions: [
      ...OPENING_LINES,
      "",
      ...OPEN_OR_FINISHED_LINES,
      "",
      ...BEHAVIOURAL_RULE_LINES,
      "",
      ...CONSERVATIVE_POSTURE_LINES,
      "",
      ...candidateMessageLines(input.message),
    ].join("\n"),
    conversation: renderConversation(
      input.liveBranch.entries,
      input.liveBranch.leafId,
      CLASSIFIER_MESSAGES,
    ),
  },
  question: {
    instructions: CHOICE_INSTRUCTIONS,
    criteria: Object.fromEntries(
      offeredDecisions(input.checkpointActive).map((decision): [string, string] => [
        decision,
        DECISION_CRITERIA[decision],
      ]),
    ),
  },
});

const isDecision = (value: unknown): value is ShiftDecision =>
  value === "continue" ||
  value === "shift" ||
  value === "set-checkpoint" ||
  value === "summarize-to-checkpoint";

/**
 * The strict read of a chat entry's reply. The first `{` to the last `}` is the JSON, so prose
 * around it is ignored. What is strict is the failure: a reply that is blank, is not JSON or names
 * no recognized decision throws a {@link JobReplyError}, and the runner hands the call to the next
 * entry. Nothing is read as `continue` here; that decision comes only from the fail-open path, once
 * every entry has failed.
 */
const parseDecisionStrict = (text: string): ShiftDecision => {
  if (text.trim() === "") throw new JobReplyError("empty reply");

  // With no object to extract, the whole reply is left to the parser, which reports it.
  const json = text.match(/\{[\s\S]*\}/)?.[0] ?? text;

  let reply: unknown;
  try {
    reply = JSON.parse(json);
  } catch (error) {
    throw new JobReplyError(
      `unparseable reply: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const decision =
    typeof reply === "object" && reply != null
      ? (reply as { decision?: unknown }).decision
      : undefined;

  if (!isDecision(decision)) throw new JobReplyError("no recognized decision");

  return decision;
};

/**
 * One topic-shift decision for a message: the `topicShift` classification job over its model list.
 * A failed attempt — an errored fork turn, a classifier call that did not stop, a reply or an answer
 * naming no recognized decision — hands the call to the next entry; only when every entry has failed
 * is the decision `continue`, on one `error` line that names each of them.
 */
export const classifyShift = async (deps: ShiftDeps, input: ShiftInput): Promise<ShiftDecision> => {
  // The guard precedes the job: a branch too small to summarize calls no entry, of either type.
  if (!input.currentBranchHasAssistantTurn) {
    return "continue";
  }

  try {
    const shapes: JobShapes<ShiftDecision> = {
      // A chat entry keeps the fork and the prompt the decision has always used.
      chat: async (entry, context) => {
        const fork = await deps.shadowFork(input.sessionFile, {
          systemPrompt: deps.getSystemPrompt(),
          // A role entry opens the fork on its tier, which is what lets pi apply its session-restore
          // rule for the role; a list entry pins the model it was written as.
          ...(entry.source === "role" ? { tier: "classifier" } : { model: entry.ref }),
          // An entry that is not the last makes one request, so a failed turn hands over at once.
          ...(context.isLast ? {} : { autoRetry: false }),
        });

        try {
          return parseDecisionStrict(
            await fork.ask(buildClassifierPrompt(input.message, input.checkpointActive)),
          );
        } finally {
          await fork.dispose().catch((error) => {
            deps.log.warn({ err: error }, "shadow-fork dispose failed");
          });
        }
      },

      // A classifier-type entry opens no fork and answers one choice question.
      classifier: async (entry, context) => {
        const { choice } = await deps.side.choose(entry, buildClassifierRequest(input), context);

        // pi returns a key that was not offered as a normal answer, so the key is mapped here:
        // one of the offered decisions is the result, and anything else fails the attempt.
        const decision = offeredDecisions(input.checkpointActive).find((key) => key === choice);

        if (decision == null) throw new JobReplyError("no recognized decision");

        return decision;
      },
    };

    // The job runs under no Tachikoma deadline: the decision has none, and gains none.
    return await deps.side.runJob("topicShift", shapes);
  } catch (error) {
    // `failed` names every entry that failed once all of them have.
    deps.log.error(
      { err: error, ...jobFailureBindings(error) },
      "topic-shift classification failed — continuing current topic",
    );
    return "continue";
  }
};
