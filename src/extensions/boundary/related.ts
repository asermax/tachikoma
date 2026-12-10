import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { type JobShapes, jobFailureBindings } from "../../agent/classifier-jobs.ts";
import { choiceTable } from "../../agent/classifier-questions.ts";
import { appendInContextEntry, getEntry } from "../../agent/session-tree.ts";
import type { SideRunner } from "../../agent/side-run.ts";
import type { Logger } from "../../log.ts";
import type { BranchRecord } from "../../sessions/trunk.ts";

/**
 * Related-branch matcher + pointer injection. After a collapse, an LLM matcher compares
 * the new message against prior branch summaries (no vector DB); on a match a single pointer is
 * injected as hidden in-context content — the summary is already on the trunk, so the pointer adds
 * only its last exchange and a hint to use `ask_branch` for more. Branches are never merged. The
 * matcher fails soft to null so a failure simply injects nothing.
 *
 * The matcher is the `relatedBranch` classification job: its model list is walked in order until an
 * entry answers. A chat entry gets the prompt below; a classifier-type entry gets one choice
 * question over `no-match` plus the most recent branches.
 */

export const RELATED_BRANCH_CUSTOM_TYPE = "tachikoma-related-branch";

// Exported so tests can check the classify schema without running a matcher.
export const BranchMatchSchema = Type.Object({
  branchId: Type.Union([Type.String(), Type.Null()]),
  reason: Type.String(),
});

type BranchMatch = Static<typeof BranchMatchSchema>;

export interface RelatedDeps {
  /** The side runner as the matcher uses it: `runJob` walks the job's model list, a chat entry answers through `classify` and a classifier-type entry through `choose`. */
  side: Pick<SideRunner, "runJob" | "classify" | "choose">;
  log: Logger;
}

export interface FindRelatedArgs {
  session: AgentSession;
  branchRecords: BranchRecord[];
  message: string;
}

const summaryTextOf = (session: AgentSession, record: BranchRecord): string => {
  const entry = getEntry(session, record.summaryEntryId);

  return entry != null && entry.type === "branch_summary" ? entry.summary : "";
};

const MATCH_SYSTEM = [
  "A new user message has started a fresh topic branch from the daily trunk.",
  "Decide whether it clearly continues one of the previous branch summaries below.",
  "Return a match only when the new message is clearly about the same topic, project, goal, or",
  "unresolved thread. Return null for ambiguous messages or genuinely new topics.",
  "Never invent a branch id; only pick one from the listed branches.",
].join("\n");

// The same judgment for a classifier-type entry, which is told what it is deciding as state and
// asked to pick an option: the branches are the question's criteria, and "no match" is one of them.
const MATCH_INSTRUCTIONS = [
  "A new user message has started a fresh topic branch from the daily trunk.",
  "Decide whether it clearly continues one of the previous branches described in the options.",
  "Return a match only when the new message is clearly about the same topic, project, goal, or unresolved thread.",
  "Choose `no-match` for ambiguous messages or genuinely new topics.",
].join("\n");

const MATCH_QUESTION =
  "Choose the previous branch the candidate message clearly continues, or no-match.";

const NO_MATCH_DESCRIPTION =
  "The new message is a genuinely new topic, or it is too ambiguous to tell which earlier branch it continues";

/**
 * The classifier question's bounds. Branch summaries are uncapped prose and a trunk holds as many
 * branches as the day produced, while the request has a budget: an option carries the opening of
 * its summary, which states the topic a match needs, and only the most recent branches are offered.
 */
const SUMMARY_CHARS = 500;
const MAX_BRANCHES = 50;

/**
 * The opening of a summary, at most {@link SUMMARY_CHARS} characters. A cut that would split a
 * surrogate pair in two moves past the whole character, as the classifier questions' own bounds do.
 */
const summaryOpening = (summary: string): string => {
  const kept = summary.slice(0, SUMMARY_CHARS);
  return /[\ud800-\udbff]$/u.test(kept) ? kept.slice(0, -1) : kept;
};

const renderRecords = (session: AgentSession, records: BranchRecord[]): string =>
  records
    .map((record) => [`Branch id: ${record.branchId}`, summaryTextOf(session, record)].join("\n"))
    .join("\n\n---\n\n");

export const findRelatedBranch = async (
  deps: RelatedDeps,
  args: FindRelatedArgs,
): Promise<BranchRecord | null> => {
  if (args.branchRecords.length === 0) return null;

  try {
    const shapes: JobShapes<BranchMatch["branchId"]> = {
      // A chat entry keeps the prompt and the call the matcher has always made.
      chat: async (entry, context) => {
        const result: BranchMatch = await deps.side.classify({
          schema: BranchMatchSchema,
          system: MATCH_SYSTEM,
          user: [
            "<candidate_user_message>",
            args.message,
            "</candidate_user_message>",
            "",
            "<previous_branch_summaries>",
            renderRecords(args.session, args.branchRecords),
            "</previous_branch_summaries>",
          ].join("\n"),
          entry,
          retry: context.isLast,
        });

        deps.log.debug(
          { matchedBranchId: result.branchId, reason: result.reason },
          "related-branch match",
        );

        return result.branchId;
      },

      // A classifier-type entry answers one choice question: `no-match`, then the most recent
      // branches, each keyed by its id and described by the opening of its summary. Records are
      // listed oldest first, so the most recent are the last ones.
      classifier: async (entry, context) => {
        const table = choiceTable(
          "no-match",
          NO_MATCH_DESCRIPTION,
          args.branchRecords.slice(-MAX_BRANCHES).map((record) => ({
            name: record.branchId,
            description: summaryOpening(summaryTextOf(args.session, record)),
          })),
        );

        const answer = await deps.side.choose(
          entry,
          {
            state: { instructions: MATCH_INSTRUCTIONS, candidate_user_message: args.message },
            question: { instructions: MATCH_QUESTION, criteria: table.criteria },
          },
          context,
        );

        // The "no-match" option and a key that was never offered both mean no branch. Either is a
        // result: no other entry of the list is tried for it.
        const matched = table.pick(answer.choice);

        // A classifier answer carries no reason, so the pick's probability and the answer's
        // confidence are logged where the chat shape logs its reason.
        deps.log.debug(
          {
            matchedBranchId: matched,
            probability: answer.probabilities[answer.choice],
            confidence: answer.confidence,
          },
          "related-branch match",
        );

        return matched;
      },
    };

    // The job runs under no Tachikoma deadline: the matcher has none, and gains none.
    const branchId = await deps.side.runJob("relatedBranch", shapes);

    if (branchId == null) return null;

    return args.branchRecords.find((record) => record.branchId === branchId) ?? null;
  } catch (error) {
    deps.log.error(
      { err: error, ...jobFailureBindings(error) },
      "related-branch match failed — injecting no pointer",
    );
    return null;
  }
};

const buildPointer = (record: BranchRecord, summaryText: string): string =>
  [
    `This new branch may continue previous branch ${record.branchId}.`,
    "Its summary is already on the trunk; do not repeat it unless needed.",
    "Last exchange from that prior branch:",
    "",
    record.lastExchange ?? "(no last exchange captured)",
    "",
    `If you need details from ${record.branchId} that are not in the visible context, call ask_branch`,
    `with branchId "${record.branchId}" and a focused question.`,
    summaryText !== "" ? `\nBranch summary:\n${summaryText}` : "",
  ].join("\n");

export const injectRelatedBranchContext = (
  session: AgentSession,
  record: BranchRecord,
  log: Logger,
): void => {
  appendInContextEntry(
    session,
    RELATED_BRANCH_CUSTOM_TYPE,
    buildPointer(record, summaryTextOf(session, record)),
    { branchId: record.branchId },
  );

  log.debug({ branchId: record.branchId }, "injected related-branch pointer");
};
