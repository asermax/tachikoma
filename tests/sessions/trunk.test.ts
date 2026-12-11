import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BranchSummaryDetails } from "../../src/agent/session-tree.ts";
import type { KeyValueState } from "../../src/db/state.ts";
import {
  BOOMERANG_STATE,
  BRANCH_SUMMARY,
  clearCheckpoint,
  clearLastAutoDecision,
  effectiveKind,
  getAllBranchRecords,
  getBranchRecords,
  isBranchAnalyzed,
  isBranchExtracted,
  isStepDone,
  localDay,
  markBranchAnalyzed,
  markBranchExtracted,
  markReversed,
  markStepDone,
  nextBranchId,
  nextTangentId,
  openOrCreateTrunk,
  readBoomerangState,
  recordLastAutoDecision,
  setCheckpoint,
  setCurrentTopicBase,
  TRUNK_HANDOFF,
  TrunkState,
  writeBoomerangState,
} from "../../src/sessions/trunk.ts";

const h = vi.hoisted(() => ({ existsSync: vi.fn(() => true) }));

vi.mock("node:fs", () => ({
  existsSync: (...args: unknown[]) => h.existsSync(...args),
}));

// A KeyValueState-shaped fake backed by a plain map; values are stored by reference, matching the
// real store's JSON round-trip closely enough for these tests.
const makeState = (): KeyValueState => {
  const store = new Map<string, unknown>();

  return {
    get: <T>(key: string): T | null => (store.has(key) ? (store.get(key) as T) : null),
    set: <T>(key: string, value: T): void => {
      store.set(key, value);
    },
    delete: (key: string): void => {
      store.delete(key);
    },
  } as unknown as KeyValueState;
};

let entryCounter = 0;

const messageEntry = (): SessionEntry => {
  entryCounter += 1;
  return {
    type: "message",
    id: `m-${entryCounter}`,
    parentId: null,
    timestamp: "2026-06-15T00:00:00.000Z",
    message: { role: "user", content: [] },
  } as unknown as SessionEntry;
};

const branchSummaryEntry = (
  id: string,
  details: BranchSummaryDetails,
  parentId: string | null = null,
): SessionEntry =>
  ({
    type: "branch_summary",
    id,
    parentId,
    timestamp: "2026-06-15T00:00:00.000Z",
    fromId: details.baseId ?? "root",
    summary: "summary",
    details,
    fromHook: true,
  }) as unknown as SessionEntry;

/** A `branch_summary` for a collapsed topic whose own turns end at `leafId`. */
const topicSummary = (
  id: string,
  leafId: string,
  baseId: string | null = null,
  parentId: string | null = null,
): SessionEntry =>
  branchSummaryEntry(
    id,
    {
      customType: BRANCH_SUMMARY,
      branchId: "topic-x",
      kind: "topic",
      originalLeafId: leafId,
      baseId,
    },
    parentId,
  );

/** A `branch_summary` for a folded tangent whose own turns end at `leafId`. */
const tangentSummary = (
  id: string,
  leafId: string,
  baseId: string,
  parentId: string | null = null,
): SessionEntry =>
  branchSummaryEntry(
    id,
    {
      customType: BRANCH_SUMMARY,
      branchId: "tangent-x",
      kind: "tangent",
      originalLeafId: leafId,
      baseId,
    },
    parentId,
  );

/** `entries` as one branch: each entry is a child of the one before it, as pi appends them. */
const asBranch = (entries: SessionEntry[]): SessionEntry[] =>
  entries.map((entry, index) => ({ ...entry, parentId: entries[index - 1]?.id ?? null }));

// A fake AgentSession whose sessionManager exposes an append-only entries list linked by `parentId`,
// getEntry, a getBranch() that walks those links, getLeafId, and a branch() that records the re-seated
// leaf. `appendCustomMessageEntry` lands a hidden message the way pi does (a child of the leaf, which
// then advances). No LLM/prompt is ever involved.
const makeSession = (sessionFile: string | undefined, initial: SessionEntry[] = []) => {
  const entries = [...initial];
  let leafId: string | null = entries.length > 0 ? entries[entries.length - 1].id : null;
  let customCounter = 0;
  const byId = (id: string | null | undefined): SessionEntry | undefined =>
    id == null ? undefined : entries.find((entry) => entry.id === id);

  const appendCustom = (customType: string, data: unknown): string => {
    customCounter += 1;
    const id = `c-${customCounter}`;
    entries.push({
      type: "custom",
      id,
      parentId: leafId,
      timestamp: "2026-06-15T00:00:00.000Z",
      customType,
      data,
    } as unknown as SessionEntry);
    leafId = id;
    return id;
  };

  const appendCustomMessage = (customType: string, content: string): string => {
    customCounter += 1;
    const id = `m-${customCounter}`;
    entries.push({
      type: "custom_message",
      id,
      parentId: leafId,
      timestamp: "2026-06-15T00:00:00.000Z",
      customType,
      content,
      display: false,
    } as unknown as SessionEntry);
    leafId = id;
    return id;
  };

  return {
    sessionFile,
    refreshContext: vi.fn(),
    sessionManager: {
      getEntries: () => [...entries],
      getEntry: (id: string) => byId(id),
      getLeafId: () => leafId,
      getBranch: (fromId?: string) => {
        const path: SessionEntry[] = [];
        for (
          let entry = byId(fromId === undefined ? leafId : fromId);
          entry;
          entry = byId(entry.parentId)
        ) {
          path.push(entry);
        }
        return path.reverse();
      },
      branch: vi.fn((id: string) => {
        leafId = id;
      }),
      appendCustomEntry: appendCustom,
      appendCustomMessageEntry: vi.fn(appendCustomMessage),
      branchFromId: () => leafId,
    },
    _entries: entries,
    _leaf: () => leafId,
  } as unknown as AgentSession & { _leaf: () => string | null };
};

/** Append a boomerang snapshot with arbitrary (partial) data, simulating an older file shape. */
const appendRawBoomerang = (session: AgentSession, data: unknown): void => {
  session.sessionManager.appendCustomEntry(BOOMERANG_STATE, data);
};

beforeEach(() => {
  entryCounter = 0;
  h.existsSync.mockReset();
  h.existsSync.mockReturnValue(true);
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("TrunkState pointer + unclosed index", () => {
  it("round-trips the active pointer and clears it", () => {
    const trunk = new TrunkState(makeState());

    expect(trunk.getActive()).toBeNull();

    const pointer = { sessionFile: "/s/a.jsonl", day: "2026-06-15", openedAt: "t" };
    trunk.setActive(pointer);
    expect(trunk.getActive()).toEqual(pointer);

    trunk.clearActive();
    expect(trunk.getActive()).toBeNull();
  });

  it("adds and removes unclosed files without duplicates", () => {
    const trunk = new TrunkState(makeState());

    expect(trunk.listUnclosed()).toEqual([]);

    trunk.addUnclosed("/s/a.jsonl");
    trunk.addUnclosed("/s/a.jsonl");
    trunk.addUnclosed("/s/b.jsonl");
    expect(trunk.listUnclosed()).toEqual(["/s/a.jsonl", "/s/b.jsonl"]);

    trunk.removeUnclosed("/s/a.jsonl");
    expect(trunk.listUnclosed()).toEqual(["/s/b.jsonl"]);
  });

  it("promoteToActive adds to unclosed BEFORE setting active (write-ordering invariant)", () => {
    const order: string[] = [];
    const state = {
      get: () => null,
      set: (key: string) => {
        order.push(key);
      },
      delete: () => {},
    } as unknown as KeyValueState;
    const trunk = new TrunkState(state);

    trunk.promoteToActive({ sessionFile: "/s/a.jsonl", day: "2026-06-15", openedAt: "t" });

    expect(order).toEqual(["unclosed", "active"]);
  });

  it("retireTrunk removes from unclosed only, leaving active untouched", () => {
    const trunk = new TrunkState(makeState());
    trunk.promoteToActive({ sessionFile: "/s/a.jsonl", day: "2026-06-15", openedAt: "t" });

    trunk.retireTrunk("/s/a.jsonl");

    expect(trunk.listUnclosed()).toEqual([]);
    expect(trunk.getActive()).not.toBeNull();
  });

  it("records the last close on its own key, apart from the pointer and the unclosed index", () => {
    const trunk = new TrunkState(makeState());

    // No trunk has closed yet.
    expect(trunk.getLastCloseAt()).toBeNull();

    trunk.recordClose("2026-06-15T04:00:00.000Z");
    expect(trunk.getLastCloseAt()).toBe("2026-06-15T04:00:00.000Z");

    // Only the most recent close matters to the nightly trigger: a later close replaces the record.
    trunk.recordClose("2026-06-16T04:00:00.000Z");
    expect(trunk.getLastCloseAt()).toBe("2026-06-16T04:00:00.000Z");

    // The record is bookkeeping, not trunk identity: writing it touches neither the pointer nor
    // the index.
    expect(trunk.getActive()).toBeNull();
    expect(trunk.listUnclosed()).toEqual([]);
  });
});

describe("TrunkState restart + handoff records", () => {
  it("records a restart, replacing an earlier one, and clears it", () => {
    const trunk = new TrunkState(makeState());

    // No self-initiated restart left a trunk live.
    expect(trunk.getRestart()).toBeNull();

    trunk.recordRestart({ sessionFile: "/s/a.jsonl", requestedAt: "2026-06-15T01:53:40.000Z" });
    expect(trunk.getRestart()).toEqual({
      sessionFile: "/s/a.jsonl",
      requestedAt: "2026-06-15T01:53:40.000Z",
    });

    // Only the latest restart matters to the next boot.
    const latest = { sessionFile: "/s/b.jsonl", requestedAt: "2026-06-15T09:59:00.000Z" };
    trunk.recordRestart(latest);
    expect(trunk.getRestart()).toEqual(latest);

    trunk.clearRestart();
    expect(trunk.getRestart()).toBeNull();

    // Bookkeeping beside the pointer and the index: neither record touches them.
    expect(trunk.getActive()).toBeNull();
    expect(trunk.listUnclosed()).toEqual([]);
  });

  it("records a handoff once — taking it clears it", () => {
    const trunk = new TrunkState(makeState());
    expect(trunk.takeHandoff()).toBeNull();

    const brief = {
      day: "2026-06-14",
      restartRequestedAt: "2026-06-15T01:53:40.000Z",
      text: "One read-only check remains.",
    };
    trunk.recordHandoff(brief);

    // A brief is delivered once: the first take returns it and clears the record.
    expect(trunk.takeHandoff()).toEqual(brief);
    expect(trunk.takeHandoff()).toBeNull();
  });
});

describe("localDay", () => {
  it("computes the day in the injected timezone", () => {
    // 2026-06-15T23:30:00Z is still the 15th in UTC but already the 16th in Tokyo (+09:00).
    const instant = () => new Date("2026-06-15T23:30:00.000Z");

    expect(localDay(instant, "UTC")).toBe("2026-06-15");
    expect(localDay(instant, "Asia/Tokyo")).toBe("2026-06-16");
  });

  it("rolls back a day for a negative-offset timezone near midnight", () => {
    // 2026-06-16T02:00:00Z is the 16th in UTC but still the 15th in New York (-04:00 in June).
    const instant = () => new Date("2026-06-16T02:00:00.000Z");

    expect(localDay(instant, "UTC")).toBe("2026-06-16");
    expect(localDay(instant, "America/New_York")).toBe("2026-06-15");
  });
});

describe("openOrCreateTrunk", () => {
  /** Reopen `session`'s file as today's trunk, the way `ensureTrunk` does after a restart. */
  const reopen = async (session: AgentSession): Promise<void> => {
    const trunk = new TrunkState(makeState());
    trunk.promoteToActive({ sessionFile: "/s/today.jsonl", day: "2026-06-15", openedAt: "t" });
    const open = vi.fn().mockResolvedValue(session);

    const result = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date(), timezone: "UTC" },
      "2026-06-15",
    );

    // Today's file is opened again; no fresh trunk is created.
    expect(open).toHaveBeenCalledWith({ sessionFile: "/s/today.jsonl" });
    expect(result.isNew).toBe(false);
  };

  it("creates a fresh trunk and promotes it (invariant order) when no pointer exists", async () => {
    const order: string[] = [];
    const state = {
      get: () => null,
      set: (key: string) => {
        order.push(key);
      },
      delete: () => {},
    } as unknown as KeyValueState;
    const trunk = new TrunkState(state);

    const session = makeSession("/s/new.jsonl");
    const open = vi.fn().mockResolvedValue(session);

    const result = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date("2026-06-15T12:00:00Z"), timezone: "UTC" },
      "2026-06-15",
    );

    expect(open).toHaveBeenCalledWith({});
    expect(result.isNew).toBe(true);
    expect(result.sessionFile).toBe("/s/new.jsonl");
    expect(order).toEqual(["unclosed", "active"]);
  });

  it("creates fresh when the pointer's day is stale", async () => {
    const trunk = new TrunkState(makeState());
    trunk.promoteToActive({ sessionFile: "/s/old.jsonl", day: "2026-06-14", openedAt: "t" });

    const session = makeSession("/s/new.jsonl");
    const open = vi.fn().mockResolvedValue(session);

    const result = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date(), timezone: "UTC" },
      "2026-06-15",
    );

    expect(open).toHaveBeenCalledWith({});
    expect(result.isNew).toBe(true);
  });

  it("creates a fresh trunk for an earlier-day trunk a restart left live", async () => {
    // The restart record is recovery's input, never a reason to reopen the trunk: the trunk opened
    // after a self-initiated restart is a fresh one.
    const trunk = new TrunkState(makeState());
    trunk.promoteToActive({ sessionFile: "/s/old.jsonl", day: "2026-06-14", openedAt: "t" });
    trunk.recordRestart({ sessionFile: "/s/old.jsonl", requestedAt: "2026-06-15T01:53:40.000Z" });

    const session = makeSession("/s/new.jsonl");
    const open = vi.fn().mockResolvedValue(session);

    const result = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date(), timezone: "UTC" },
      "2026-06-15",
    );

    expect(open).toHaveBeenCalledWith({});
    expect(result.isNew).toBe(true);
    expect(result.sessionFile).toBe("/s/new.jsonl");
  });

  it("opens a fresh trunk with the handoff on record, and the next fresh trunk without one", async () => {
    const trunk = new TrunkState(makeState());
    trunk.recordHandoff({
      day: "2026-06-14",
      restartRequestedAt: "2026-06-15T04:00:00.000Z",
      text: "One read-only check remains.",
    });
    const first = makeSession("/s/first.jsonl");
    const second = makeSession("/s/second.jsonl");
    const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const log = { info: vi.fn(), warn: vi.fn() };
    const deps = { agent: { open }, trunk, now: () => new Date(), timezone: "UTC", log };

    const opened = await openOrCreateTrunk(deps, "2026-06-15");

    // The brief opens the trunk as one hidden entry: the block names the closed trunk's day and the
    // restart, then carries the brief; the append ends with pi's re-sync.
    expect(opened.isNew).toBe(true);
    const appendMessage = first.sessionManager.appendCustomMessageEntry as unknown as ReturnType<
      typeof vi.fn
    >;
    expect(appendMessage).toHaveBeenCalledTimes(1);
    const [customType, content, display] = appendMessage.mock.calls[0] as [string, string, boolean];
    expect(customType).toBe(TRUNK_HANDOFF);
    expect(display).toBe(false);
    expect(content).toMatch(
      /^<trunk-handoff day="2026-06-14" restarted-at="2026-06-15 04:00 UTC">\nTachikoma restarted in the middle of the work below[^\n]*Continue it from here[^\n]*\n\nOne read-only check remains\.\n<\/trunk-handoff>$/,
    );
    expect(first.refreshContext).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { day: "2026-06-14", chars: "One read-only check remains.".length },
      "trunk handoff attached",
    );

    // Delivered once: the record is taken, so the next fresh trunk opens without one.
    trunk.clearActive();
    await openOrCreateTrunk(deps, "2026-06-15");
    expect(second.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("opens a fresh trunk with no handoff on record, and a reopen appends nothing", async () => {
    const trunk = new TrunkState(makeState());
    const session = makeSession("/s/today.jsonl");
    const open = vi.fn().mockResolvedValue(session);
    const deps = { agent: { open }, trunk, now: () => new Date(), timezone: "UTC" };

    await openOrCreateTrunk(deps, "2026-06-15");
    expect(session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();

    // A reopened trunk is not the trunk the restart opened: even with a brief on record, a same-day
    // reopen appends nothing and leaves the record for the next fresh trunk.
    const brief = {
      day: "2026-06-14",
      restartRequestedAt: "2026-06-15T04:00:00.000Z",
      text: "One read-only check remains.",
    };
    trunk.recordHandoff(brief);

    const reopened = await openOrCreateTrunk(deps, "2026-06-15");
    expect(reopened.isNew).toBe(false);
    expect(session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
    expect(trunk.takeHandoff()).toEqual(brief);
  });

  it("a failing handoff append is logged, the record is taken and the trunk still opens", async () => {
    const trunk = new TrunkState(makeState());
    trunk.recordHandoff({
      day: "2026-06-14",
      restartRequestedAt: "2026-06-15T04:00:00.000Z",
      text: "One read-only check remains.",
    });
    const session = makeSession("/s/new.jsonl");
    session.sessionManager.appendCustomMessageEntry = vi.fn(() => {
      throw new Error("disk full");
    });
    const open = vi.fn().mockResolvedValue(session);
    const log = { info: vi.fn(), warn: vi.fn() };

    const opened = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date(), timezone: "UTC", log },
      "2026-06-15",
    );

    // The trunk opens regardless; the brief is gone for good, and the failure is visible.
    expect(opened.isNew).toBe(true);
    expect(trunk.getActive()?.sessionFile).toBe("/s/new.jsonl");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]?.[1]).toBe(
      "trunk handoff could not be attached — the trunk opens without one",
    );
    expect(trunk.takeHandoff()).toBeNull();
    expect(session.refreshContext).not.toHaveBeenCalled();
  });

  it("same-day reopen keeps the leaf where the live branch left off", async () => {
    const first = messageEntry();
    const summary = topicSummary("sum-1", first.id, null);
    const asked = messageEntry();
    const answered = messageEntry();
    // pi's open seats the leaf on the last file entry: the live topic's tip.
    const session = makeSession("/s/today.jsonl", asBranch([first, summary, asked, answered]));

    await reopen(session);

    expect(session._leaf()).toBe(answered.id);
    // The leaf did not move, so nothing re-seated it or re-synced the transcript.
    expect(session.sessionManager.branch).not.toHaveBeenCalled();
    expect(session.refreshContext).not.toHaveBeenCalled();
  });

  it("keeps the leaf on a shift's bookkeeping when the restart came before any turn", async () => {
    const first = messageEntry();
    const summary = topicSummary("sum-1", first.id, null);
    const session = makeSession("/s/today.jsonl", asBranch([first, summary]));
    setCurrentTopicBase(session, "sum-1");
    const bookkeeping = session._leaf();

    await reopen(session);

    expect(session._leaf()).toBe(bookkeeping);
    expect(session.sessionManager.branch).not.toHaveBeenCalled();
    expect(session.refreshContext).not.toHaveBeenCalled();
  });

  it("a trunk with no collapsed topic keeps the leaf where it is", async () => {
    const first = messageEntry();
    const second = messageEntry();
    const session = makeSession("/s/today.jsonl", asBranch([first, second]));

    await reopen(session);

    expect(session._leaf()).toBe(second.id);
    expect(session.sessionManager.branch).not.toHaveBeenCalled();
    expect(session.refreshContext).not.toHaveBeenCalled();
  });

  it("re-seats onto the current base when the last file entry sits on a branch the live branch does not continue", async () => {
    const first = messageEntry();
    const summary = topicSummary("sum-1", first.id, null);
    const asked = messageEntry();
    const stray = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      ...asBranch([first, summary, asked]),
      // Written on the collapsed topic's tip after the live topic had moved on.
      { ...stray, parentId: first.id },
    ]);

    await reopen(session);

    expect(session._leaf()).toBe("sum-1");
    expect(session.refreshContext).toHaveBeenCalledTimes(1);
  });

  it("prefers the boomerang snapshot's base over the latest summary", async () => {
    const first = messageEntry();
    const second = messageEntry();
    const session = makeSession(
      "/s/today.jsonl",
      asBranch([
        first,
        topicSummary("sum-1", first.id, null),
        second,
        topicSummary("sum-2", second.id, "sum-1"),
      ]),
    );
    setCurrentTopicBase(session, "sum-1");
    // A write on topic one's tip, beside the live branch, is the last entry in the file.
    session.sessionManager.branch(first.id);
    session.sessionManager.appendCustomEntry("probe-stray", {});

    await reopen(session);

    expect(session._leaf()).toBe("sum-1");
  });

  it("falls back to the latest summary when no base is recorded", async () => {
    const first = messageEntry();
    const second = messageEntry();
    const stray = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      ...asBranch([
        first,
        topicSummary("sum-1", first.id, null),
        second,
        topicSummary("sum-2", second.id, "sum-1"),
      ]),
      // Written on topic one's tip after the live topic had moved on.
      { ...stray, parentId: first.id },
    ]);

    await reopen(session);

    expect(session._leaf()).toBe("sum-2");
  });

  it("counts a folded tangent as the base when no topic base is recorded", async () => {
    const main = messageEntry();
    const tangent = messageEntry();
    const resumed = messageEntry();
    const stray = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      main,
      { ...tangent, parentId: main.id },
      tangentSummary("tan-1", tangent.id, main.id, main.id),
      { ...resumed, parentId: "tan-1" },
      // Written on the parked tangent's tip after /back had resumed the main line.
      { ...stray, parentId: tangent.id },
    ]);

    await reopen(session);

    expect(session._leaf()).toBe("tan-1");
  });

  it("does not continue a topic that /rollback reversed", async () => {
    const first = messageEntry();
    const answered = messageEntry();
    const triggering = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      ...asBranch([first, answered]),
      topicSummary("sum-1", answered.id, null),
      { ...triggering, parentId: "sum-1" },
    ]);
    // /rollback rewound to the tip before the shift and parked the topic as a side conversation. The
    // shift it reversed was the day's first, so no base sits below the restored branch.
    session.sessionManager.branch(answered.id);
    markReversed(session, "sum-1");
    setCurrentTopicBase(session, null);
    const restoredTip = session._leaf();
    vi.mocked(session.sessionManager.branch).mockClear();

    await reopen(session);

    expect(session._leaf()).toBe(restoredTip);
    expect(session.sessionManager.branch).not.toHaveBeenCalled();
  });

  it("creates fresh when the pointer day matches but the file is gone", async () => {
    h.existsSync.mockReturnValue(false);

    const trunk = new TrunkState(makeState());
    trunk.promoteToActive({ sessionFile: "/s/today.jsonl", day: "2026-06-15", openedAt: "t" });

    const session = makeSession("/s/new.jsonl");
    const open = vi.fn().mockResolvedValue(session);

    const result = await openOrCreateTrunk(
      { agent: { open }, trunk, now: () => new Date(), timezone: "UTC" },
      "2026-06-15",
    );

    expect(open).toHaveBeenCalledWith({});
    expect(result.isNew).toBe(true);
  });
});

describe("getBranchRecords", () => {
  const buildThreeBranchTrunk = () => {
    const leaf1 = messageEntry();
    const leaf2 = messageEntry();
    const leaf3 = messageEntry();

    const entries = [
      leaf1,
      branchSummaryEntry("sum-1", {
        customType: BRANCH_SUMMARY,
        branchId: "topic-1",
        originalLeafId: leaf1.id,
        baseId: null,
        lastExchange: "ex-1",
      }),
      leaf2,
      branchSummaryEntry("sum-2", {
        customType: BRANCH_SUMMARY,
        branchId: "topic-2",
        originalLeafId: leaf2.id,
        baseId: "sum-1",
        lastExchange: "ex-2",
      }),
      leaf3,
      branchSummaryEntry("sum-3", {
        customType: BRANCH_SUMMARY,
        branchId: "topic-3",
        originalLeafId: leaf3.id,
        baseId: "sum-2",
        lastExchange: "ex-3",
      }),
    ];

    return makeSession("/s/today.jsonl", entries);
  };

  it("derives deterministic topic-N ids stable across two rebuilds", async () => {
    const session = buildThreeBranchTrunk();

    const first = getBranchRecords(session);
    const second = getBranchRecords(session);

    expect(first.map((record) => record.branchId)).toEqual(["topic-1", "topic-2", "topic-3"]);
    expect(second).toEqual(first);
    expect(first[1]).toMatchObject({
      branchId: "topic-2",
      summaryEntryId: "sum-2",
      baseId: "sum-1",
      lastExchange: "ex-2",
    });
  });

  it("drops a record whose referenced ids do not resolve", () => {
    const session = makeSession("/s/today.jsonl", [
      branchSummaryEntry("sum-1", {
        customType: BRANCH_SUMMARY,
        branchId: "topic-1",
        originalLeafId: "missing-leaf",
        baseId: null,
      }),
    ]);

    expect(getBranchRecords(session)).toEqual([]);
  });
});

describe("boomerang state", () => {
  it("returns the latest snapshot on the path", () => {
    const session = makeSession("/s/today.jsonl");

    expect(readBoomerangState(session)).toBeNull();

    writeBoomerangState(session, {
      currentTopicBaseId: "a",
      lastDecision: "continue",
      relatedBranchId: null,
      checkpointId: null,
      lastAutoDecision: null,
    });
    writeBoomerangState(session, {
      currentTopicBaseId: "b",
      lastDecision: "shift",
      relatedBranchId: "topic-1",
      checkpointId: null,
      lastAutoDecision: null,
    });

    expect(readBoomerangState(session)).toEqual({
      currentTopicBaseId: "b",
      lastDecision: "shift",
      relatedBranchId: "topic-1",
      checkpointId: null,
      lastAutoDecision: null,
    });
  });

  it("normalizes a pre-delta snapshot lacking checkpoint/lastAutoDecision (backward-compat)", () => {
    // A snapshot written before DLT-181 carries only the original three fields.
    const session = makeSession("/s/today.jsonl");
    appendRawBoomerang(session, {
      currentTopicBaseId: "sum-1",
      lastDecision: "shift",
      relatedBranchId: null,
    });

    expect(readBoomerangState(session)).toEqual({
      currentTopicBaseId: "sum-1",
      lastDecision: "shift",
      relatedBranchId: null,
      checkpointId: null,
      lastAutoDecision: null,
    });
  });
});

describe("completion markers", () => {
  it("tracks per-branch extraction markers independently", () => {
    const session = makeSession("/s/today.jsonl");

    expect(isBranchExtracted(session, "topic-1")).toBe(false);

    markBranchExtracted(session, "topic-1");

    expect(isBranchExtracted(session, "topic-1")).toBe(true);
    expect(isBranchExtracted(session, "topic-2")).toBe(false);
  });

  it("tracks per-step markers independently of branch markers", () => {
    const session = makeSession("/s/today.jsonl");

    expect(isStepDone(session, "consolidate")).toBe(false);

    markStepDone(session, "consolidate");
    markBranchExtracted(session, "consolidate");

    expect(isStepDone(session, "consolidate")).toBe(true);
    expect(isStepDone(session, "prune")).toBe(false);
    // a branch marker named like a step must not satisfy the step query
    expect(isStepDone(session, "topic-9")).toBe(false);
  });

  it("round-trips skill-evolution analyzed markers keyed by summaryEntryId (DLT-080)", () => {
    const session = makeSession("/s/today.jsonl");

    expect(isBranchAnalyzed(session, "sum-1")).toBe(false);

    markBranchAnalyzed(session, "sum-1");

    expect(isBranchAnalyzed(session, "sum-1")).toBe(true);
    expect(isBranchAnalyzed(session, "sum-2")).toBe(false);
  });

  it("isolates analyzed markers from extracted and step markers (cross-kind)", () => {
    const session = makeSession("/s/today.jsonl");

    // An `extracted` marker carrying the same string must not satisfy the analyzed query…
    markBranchExtracted(session, "sum-1");
    expect(isBranchAnalyzed(session, "sum-1")).toBe(false);

    // …and vice versa, even when the strings look like the other kind's key.
    markBranchAnalyzed(session, "topic-1");
    markBranchAnalyzed(session, "memory-prune");

    expect(isBranchExtracted(session, "topic-1")).toBe(false);
    expect(isStepDone(session, "memory-prune")).toBe(false);
  });
});

describe("branch kind discriminator (DLT-181)", () => {
  it("getBranchRecords excludes tangents and reversed summaries, keeping topic-N clean (KD3/KD6)", () => {
    const leaf1 = messageEntry();
    const tangentLeaf = messageEntry();
    const leaf2 = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      leaf1,
      topicSummary("sum-1", leaf1.id),
      tangentLeaf,
      tangentSummary("tan-1", tangentLeaf.id, "sum-1"),
      leaf2,
      topicSummary("sum-2", leaf2.id, "sum-1"),
    ]);

    // Only the two topics are enumerated; the tangent is parked away (KD3/KD7).
    expect(getBranchRecords(session).map((record) => record.summaryEntryId)).toEqual([
      "sum-1",
      "sum-2",
    ]);
    // nextBranchId counts only topics, so a tangent in the middle does not perturb topic-N.
    expect(nextBranchId(getBranchRecords(session))).toBe("topic-3");
  });

  it("getAllBranchRecords returns every summary including tangents (internal callers)", () => {
    const leaf1 = messageEntry();
    const tangentLeaf = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      leaf1,
      topicSummary("sum-1", leaf1.id),
      tangentLeaf,
      tangentSummary("tan-1", tangentLeaf.id, "sum-1"),
    ]);

    expect(getAllBranchRecords(session).map((record) => record.summaryEntryId)).toEqual([
      "sum-1",
      "tan-1",
    ]);
  });

  it("nextTangentId advances on its own sequence, independent of topic-N", () => {
    const leaf1 = messageEntry();
    const t1 = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      leaf1,
      topicSummary("sum-1", leaf1.id),
      t1,
      tangentSummary("tan-1", t1.id, "sum-1"),
    ]);

    expect(nextTangentId(session)).toBe("tangent-2");
  });

  it("effectiveKind reports reversed for a markered summary, tangent for tangents, topic otherwise", () => {
    const leaf1 = messageEntry();
    const tangentLeaf = messageEntry();
    const reversedLeaf = messageEntry();
    const session = makeSession("/s/today.jsonl", [
      leaf1,
      topicSummary("sum-1", leaf1.id),
      tangentLeaf,
      tangentSummary("tan-1", tangentLeaf.id, "sum-1"),
      reversedLeaf,
      topicSummary("sum-2", reversedLeaf.id, "sum-1"),
    ]);

    expect(effectiveKind(session, "sum-1", "topic")).toBe("topic");
    expect(effectiveKind(session, "tan-1", "tangent")).toBe("tangent");

    markReversed(session, "sum-2");
    expect(effectiveKind(session, "sum-2", "topic")).toBe("reversed");
    // A reversed summary drops out of the topic enumeration too (KD6).
    expect(getBranchRecords(session).map((record) => record.summaryEntryId)).toEqual(["sum-1"]);
  });
});

describe("checkpoint + decision-log lifecycle (DLT-181)", () => {
  it("setCheckpoint records the tip and overrides a prior checkpoint (R2)", () => {
    const session = makeSession("/s/today.jsonl");

    setCheckpoint(session, "leaf-1");
    expect(readBoomerangState(session)?.checkpointId).toBe("leaf-1");

    setCheckpoint(session, "leaf-2");
    expect(readBoomerangState(session)?.checkpointId).toBe("leaf-2");
  });

  it("clearCheckpoint nulls the checkpoint, preserving the rest of the snapshot", () => {
    const session = makeSession("/s/today.jsonl");
    setCheckpoint(session, "leaf-1");
    recordLastAutoDecision(session, "new", "leaf-0");

    clearCheckpoint(session);

    const state = readBoomerangState(session);
    expect(state?.checkpointId).toBeNull();
    expect(state?.lastAutoDecision).toEqual({ kind: "new", preDecisionLeafId: "leaf-0" });
  });

  it("recordLastAutoDecision/clearLastAutoDecision round-trip", () => {
    const session = makeSession("/s/today.jsonl");

    recordLastAutoDecision(session, "set-checkpoint", "leaf-0");
    expect(readBoomerangState(session)?.lastAutoDecision).toEqual({
      kind: "set-checkpoint",
      preDecisionLeafId: "leaf-0",
    });

    clearLastAutoDecision(session);
    expect(readBoomerangState(session)?.lastAutoDecision).toBeNull();
  });
});
