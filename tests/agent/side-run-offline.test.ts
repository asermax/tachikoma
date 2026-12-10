import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentManager } from "../../src/agent/manager.ts";
import { SideRunner } from "../../src/agent/side-run.ts";
import type { ThinkingLevel } from "../../src/config/schema.ts";
import { fakeLogger } from "../git/helpers.ts";

/**
 * What a side completion puts on the wire, end to end: the real `SideRunner.complete` over
 * pi-ai's real `completeSimple`, on a model from pi's built-in catalog. The mocked suite in
 * `side-run.test.ts` shows the thinking level leaving Tachikoma; this one shows how the provider
 * maps it. `zai/glm-5.4` lists low, high and max and no `off`: no level disables thinking, a
 * level enables it at an effort, and an explicit `off` reads as `low`.
 *
 * Nothing reaches a model or the network: `fetch` is a stub that answers one streamed reply,
 * and the model runtime reads no file of the operator's own.
 */

/** A model from pi's built-in catalog. The version is pinned, so the entry is stable. */
const MODEL = { provider: "zai", id: "glm-5.4" } as const;

/** A streamed chat completion in the OpenAI wire format: one text delta, then a clean stop. */
const STREAMED_REPLY = [
  'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":0,"model":"glm-5.4","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
  'data: {"id":"chatcmpl-test","object":"chat.completion.chunk","created":0,"model":"glm-5.4","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  "data: [DONE]",
  "",
].join("\n\n");

let runtimeDir: string;
let model: Model<Api>;

/** The JSON body of each request the stubbed `fetch` received. */
let bodies: Record<string, unknown>[];

/** Stand in for the global `fetch`: record each request body, answer one streamed reply. */
const recordingFetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
  const init = args[1];
  bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
  return new Response(STREAMED_REPLY, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

describe("SideRunner.complete on the wire", () => {
  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "tachi-side-run-offline-"));
    const modelRuntime = await ModelRuntime.create({
      // A path of our own keeps the runtime off the operator's `~/.pi/agent`; no credential is
      // stored, because the request carries the key the side runner passes.
      authPath: join(runtimeDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const resolved = new ModelRegistry(modelRuntime).find(MODEL.provider, MODEL.id);
    if (resolved == null) {
      throw new Error(`pi's built-in catalog has no ${MODEL.provider}/${MODEL.id}`);
    }
    model = resolved;
  });

  afterAll(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    bodies = [];
    vi.stubGlobal("fetch", recordingFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Run one side completion on the model and return the body the provider would have received. */
  const completeOn = async (level: {
    suffix?: ThinkingLevel;
    defaultThinkingLevel?: ThinkingLevel;
  }): Promise<Record<string, unknown>> => {
    const manager = {
      tiers: {
        resolve: () => ({
          model,
          fromPiDefaults: false,
          ...(level.suffix != null ? { thinkingLevel: level.suffix } : {}),
        }),
      },
      apiKeyFor: async () => "test-key",
      settingsManager: { getDefaultThinkingLevel: () => level.defaultThinkingLevel },
    } as unknown as AgentManager;

    await new SideRunner(manager, fakeLogger()).complete({
      user: "Classify this.",
      tier: "classifier",
    });

    expect(bodies).toHaveLength(1);
    const [body] = bodies;
    if (body == null) throw new Error("the stubbed fetch received no request");
    expect(body.model).toBe(MODEL.id);
    return body;
  };

  const expectThinking = (body: Record<string, unknown>, effort: "low" | "high"): void => {
    expect(body.thinking).toEqual({ type: "enabled", clear_thinking: false });
    expect(body.reasoning_effort).toBe(effort);
  };

  it("sends the tier's `:low` suffix as thinking enabled at low effort", async () => {
    const body = await completeOn({ suffix: "low" });

    expectThinking(body, "low");
  });

  it("sends no level when the reference has no suffix and pi has no default", async () => {
    const body = await completeOn({});

    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  it("sends pi's default thinking level when the reference has no suffix", async () => {
    const body = await completeOn({ defaultThinkingLevel: "high" });

    expectThinking(body, "high");
  });

  it("sends an explicit `off` as low on this model", async () => {
    // `off` is not an off switch: the model lists no `off` level, so pi-ai moves the level up to
    // the nearest one it lists. Only a reference with no level sends none.
    const body = await completeOn({ suffix: "off" });

    expectThinking(body, "low");
  });
});
