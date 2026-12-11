import type { Logger } from "../log.ts";
import type { HandoffRecord } from "../sessions/trunk.ts";
import { formatTimestamp } from "../util/dates.ts";
import type { SideRunner } from "./side-run.ts";

/**
 * The brief a trunk writes for the trunk opened after it when a self-initiated restart closes it
 * (see docs/feature-designs/conversation-loop.md). The close collapse summarizes the same turns for
 * extraction and leaves out what is still open (`SUMMARY_SYSTEM`); this asks for exactly that,
 * because the next trunk continues the work rather than filing it away.
 */
export const HANDOFF_SYSTEM = [
  "The conversation above was interrupted: the assistant's process restarted, and the work continues",
  "on a fresh session that cannot see these turns. Write the handoff the assistant needs there to pick",
  "up exactly where this left off:",
  "- Open threads: what was in progress and exactly where it stands",
  "- Decisions: what was decided, and the reason that matters for continuing",
  "- Pending actions: what the person asked for that is not done, and what to check first",
  "Plain prose or short bullets, at most 250 words, in the present tense, naming files, commands and",
  "values precisely. State only what the conversation supports; where nothing is left open, say so in",
  "one line.",
  "Output only the handoff, no preamble.",
].join("\n");

export interface TrunkHandoffDeps {
  side: Pick<SideRunner, "complete">;
  log: Logger;
}

export interface TrunkHandoffArgs {
  sessionFile: string;
  /** Local calendar day of the trunk the brief describes. */
  day: string;
  /** Rendered turns of the live topic being handed on. */
  turns: string;
  /** ISO instant the restart was requested. */
  restartRequestedAt: string;
}

/**
 * Generate the brief the trunk opened after a restart starts with, from the live topic's own turns.
 * Returns `null` on failure or a blank answer (both logged at `warn` per DES-004) and never throws,
 * so a missing brief leaves the close clean and the next trunk starts without one.
 */
export const generateTrunkHandoff = async (
  deps: TrunkHandoffDeps,
  args: TrunkHandoffArgs,
): Promise<HandoffRecord | null> => {
  try {
    const text = (
      await deps.side.complete({ tier: "processor", system: HANDOFF_SYSTEM, user: args.turns })
    ).trim();

    if (text === "") {
      deps.log.warn(
        { sessionFile: args.sessionFile, day: args.day },
        "trunk handoff came back blank — the next trunk starts without one",
      );
      return null;
    }

    return {
      day: args.day,
      restartRequestedAt: args.restartRequestedAt,
      text,
    };
  } catch (error) {
    deps.log.warn(
      { err: error, sessionFile: args.sessionFile, day: args.day },
      "trunk handoff failed — the next trunk starts without one",
    );
    return null;
  }
};

/**
 * The brief as the trunk opened after the restart sees it: a `<trunk-handoff>` block that says when
 * the restart happened and that the work is there to be continued. The restart instant is rendered in
 * the configured timezone; a value that is not a date is shown as recorded.
 */
export const renderTrunkHandoff = (
  handoff: HandoffRecord,
  timezone: string | undefined,
): string => {
  const requestedAt = new Date(handoff.restartRequestedAt);
  const restartedAt = Number.isNaN(requestedAt.getTime())
    ? handoff.restartRequestedAt
    : formatTimestamp(requestedAt, timezone);

  return [
    `<trunk-handoff day="${handoff.day}" restarted-at="${restartedAt}">`,
    "Tachikoma restarted in the middle of the work below, and this conversation starts on a new daily trunk that cannot see the earlier turns. This is where that work stood when the restart was requested. Continue it from here, re-checking anything the restart may have changed (configuration, servers, processes) before relying on it.",
    "",
    handoff.text,
    "</trunk-handoff>",
  ].join("\n");
};
