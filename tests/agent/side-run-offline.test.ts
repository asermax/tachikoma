import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClassifierJobEntry, JobAttemptContext } from "../../src/agent/classifier-jobs.ts";
import type { AgentManager } from "../../src/agent/manager.ts";
import { type ChoiceRequest, SideRunner } from "../../src/agent/side-run.ts";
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

/**
 * What a classifier entry's call puts on the wire, end to end: the real `SideRunner.choose` over
 * pi's real `ModelRegistry.classify`, on a classifier-type model from pi's built-in catalog. pi's
 * `classify` never rejects — a failure arrives as a result — so these cases show which failures
 * arrive, after how many requests, and with what message; the mocked suite in `side-run.test.ts`
 * shows how `choose` turns one into a thrown error.
 *
 * Nothing reaches a model or the network: `fetch` is a stub that answers each request from the
 * case's script, and the runtime reads a credential file of the test's own.
 */
describe("SideRunner.choose on the wire", () => {
  /** A classifier-type model from pi's built-in catalog: TypeSafe's Jev, on pi's System One API. */
  const JEV = { provider: "typesafe", id: "jev-latest" } as const;
  /** Where pi's adapter posts a classification. */
  const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
  /** A credential pi keeps in the runtime's own file, never passed by Tachikoma. */
  const KEY = "test-typesafe-key";
  /** A credential from the other source pi reads: the provider's environment variable. */
  const ENV_KEY = "test-typesafe-env-key";
  /** How pi names that variable (`envApiKeyAuth("TypeSafe API key", ["TYPESAFE_API_KEY"])`, pi-ai 1.8.0). */
  const KEY_VARIABLE = "TYPESAFE_API_KEY";

  /** The request a job's classifier entry would build, as `side-run.test.ts` does. */
  const REQUEST: ChoiceRequest = {
    state: { conversation: "[User]: When are we going?", latest_user_message: "Book a flight" },
    question: {
      instructions: "Decide which of the assistant's available skills is worth loading.",
      criteria: {
        none: "No skill is clearly relevant to the latest message",
        travel: "Books travel",
      },
    },
  };

  /** A System One reply that picks `choice`. */
  const picking = (choice: string) => ({
    id: "resp-test",
    usage: { input_tokens: 12, output_tokens: 3 },
    answers: {
      decision: {
        type: "choice",
        choice,
        probabilities: { none: 0.12, [choice]: 0.88 },
        confidence: 0.88,
      },
    },
  });

  const json = (status: number, body: unknown) => async (): Promise<Response> =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const failure = (status: number, body: string) => async (): Promise<Response> =>
    new Response(body, { status });

  /** The error `promise` rejects with; the case fails when it resolves instead. */
  const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error("expected the call to reject");
  };

  /** One request as the stub received it. */
  interface Sent {
    url: string;
    method: string | undefined;
    authorization: string | null;
    body: Record<string, unknown>;
  }

  let runtimeDir: string;
  let registry: ModelRegistry;
  let entry: ClassifierJobEntry;
  /** Each request the stubbed `fetch` received, in order. */
  let sent: Sent[];
  /** How the stub answers a request; a case scripts it, by request number. */
  let answer: (request: number) => Promise<Response>;

  /** Stand in for the global `fetch`: record the request, answer from the case's script. */
  const classifierFetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const [url, init] = args;
    if (String(url) !== ENDPOINT) throw new Error(`unexpected request to ${String(url)}`);

    sent.push({
      url: String(url),
      method: init?.method,
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });

    return answer(sent.length);
  };

  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "tachi-side-run-choose-offline-"));
    const authPath = join(runtimeDir, "auth.json");
    await writeFile(authPath, JSON.stringify({ typesafe: { type: "api_key", key: KEY } }));
    const modelRuntime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      refreshOnCreate: false,
    });
    registry = new ModelRegistry(modelRuntime);

    const model = registry.findOfType("classifier", JEV.provider, JEV.id);
    if (model == null) {
      throw new Error(`pi's built-in catalog has no classifier-type ${JEV.provider}/${JEV.id}`);
    }
    entry = { kind: "classifier", source: "list", ref: `${JEV.provider}/${JEV.id}`, model };
  });

  afterAll(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    sent = [];
    answer = json(200, picking("travel"));
    vi.stubGlobal("fetch", classifierFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** Run one choice question on the entry; `choose` reaches the manager for nothing but the registry. */
  const choose = (context: JobAttemptContext, over: ModelRegistry = registry): Promise<unknown> =>
    new SideRunner({ modelRegistry: over } as unknown as AgentManager, fakeLogger()).choose(
      entry,
      REQUEST,
      context,
    );

  it("a good answer comes back as one request, with the model, state and one choice question on the wire", async () => {
    const result = await choose({ isLast: false });

    expect(result).toEqual({
      choice: "travel",
      probabilities: { none: 0.12, travel: 0.88 },
      confidence: 0.88,
    });
    expect(sent).toEqual([
      {
        url: ENDPOINT,
        method: "POST",
        authorization: `Bearer ${KEY}`,
        body: {
          model: JEV.id,
          state: REQUEST.state,
          questions: { decision: { type: "choice", ...REQUEST.question } },
        },
      },
    ]);
  });

  it("the stored credential is sent as the bearer token", async () => {
    await choose({ isLast: false });

    // pi resolves the credential when the request is made, from the runtime's own file: the side
    // runner passed no key, and nothing of the kind is in Tachikoma's config.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.authorization).toBe(`Bearer ${KEY}`);
  });

  it("the provider's environment variable is sent as the bearer token", async () => {
    // The other place a credential comes from: the provider's own variable in the environment,
    // which is where Tachikoma's `[env]` section puts one at startup. A stored key wins over it, so
    // the runtime has no credential file, as a fresh install has none.
    vi.stubEnv(KEY_VARIABLE, ENV_KEY);
    const bareDir = await mkdtemp(join(tmpdir(), "tachi-side-run-choose-env-"));
    try {
      const bare = new ModelRegistry(
        await ModelRuntime.create({
          authPath: join(bareDir, "auth.json"),
          modelsPath: null,
          refreshOnCreate: false,
        }),
      );

      await choose({ isLast: false }, bare);
    } finally {
      await rm(bareDir, { recursive: true, force: true });
    }

    // pi read the variable when the request was made: the side runner passed no key, and nothing
    // of the kind is in Tachikoma's config.
    expect(sent).toHaveLength(1);
    expect(sent[0]?.authorization).toBe(`Bearer ${ENV_KEY}`);
  });

  it("a 401 is one request and an error result, not a rejection", async () => {
    answer = json(401, { error: "unauthorized" });

    const error = await rejectionOf(choose({ isLast: true }));

    // One request although this entry is the last and pi's retries are on: a 401 fails at once.
    expect(sent).toHaveLength(1);
    expect(error).toMatchObject({
      message: 'System One API error (401): {"error":"unauthorized"}',
    });

    // The fact behind the thrown error, on pi's own surface: `classify` resolves, with the failure
    // in the result.
    const result = await registry.classify(entry.model, {
      state: {},
      questions: {
        decision: { type: "choice", instructions: "Which?", criteria: { none: "None" } },
      },
    });
    expect(result.stopReason).toBe("error");
    expect(result.answers).toEqual({});
    expect(result.errorMessage).toBe((error as Error).message);
    expect(sent).toHaveLength(2);
  });

  it("a 500 makes one request for an entry that is not the last", async () => {
    answer = failure(500, "upstream exploded");

    const error = await rejectionOf(choose({ isLast: false }));

    // pi-ai's default on a 500 is two retries; the call caps them, so the hand-over to the next
    // entry waits for one request.
    expect(sent).toHaveLength(1);
    expect(error).toMatchObject({ message: "System One API error (500): upstream exploded" });
  });

  it("a 500 on the last entry makes three requests", async () => {
    answer = failure(500, "upstream exploded");

    const error = await rejectionOf(choose({ isLast: true }));

    // pi-ai's default at 1.8.0: two retries, about 0.5 s and 1 s of backoff apart. The last entry
    // keeps them, and Tachikoma adds no retry of its own around a classifier call.
    expect(sent).toHaveLength(3);
    expect(error).toMatchObject({ message: "System One API error (500): upstream exploded" });
  }, 15_000);

  it("a 200 without an answer fails the call", async () => {
    answer = json(200, { answers: {} });

    const error = await rejectionOf(choose({ isLast: true }));

    expect(sent).toHaveLength(1);
    expect(error).toMatchObject({
      message: "System One API did not return an answer for decision",
    });
  });

  it("a missing credential fails the call before any request", async () => {
    // pi would otherwise take the provider's key from the environment. The variable is removed for
    // this case, so the outcome is the same on a machine that holds one; the `afterEach` restores it.
    vi.stubEnv(KEY_VARIABLE, undefined);

    // A second runtime, whose credential file does not exist yet: pi finds nothing stored.
    const bareDir = await mkdtemp(join(tmpdir(), "tachi-side-run-choose-bare-"));
    try {
      const bare = new ModelRegistry(
        await ModelRuntime.create({
          authPath: join(bareDir, "auth.json"),
          modelsPath: null,
          refreshOnCreate: false,
        }),
      );

      const error = await rejectionOf(choose({ isLast: true }, bare));

      expect(sent).toHaveLength(0);
      expect(error).toMatchObject({ message: "Provider is not configured: typesafe" });
    } finally {
      await rm(bareDir, { recursive: true, force: true });
    }
  });
});
