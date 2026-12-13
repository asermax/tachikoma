import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_CONFIG_TEMPLATE } from "../src/config/default-template.ts";
import { defaultConfigPath, loadConfig } from "../src/config/load.ts";
import { ConfigError, parseWithSchema } from "../src/config/parse.ts";
import { ConfigSchema, DEFAULT_GENERATING_STATUSES } from "../src/config/schema.ts";
import { resolveTimezone } from "../src/config/timezone.ts";

/** Write a config file into a fresh temp directory and return its path. */
const writeConfig = async (toml: string): Promise<string> => {
  const path = join(await mkdtemp(join(tmpdir(), "tachi-config-")), "config.toml");
  await writeFile(path, toml, "utf8");
  return path;
};

describe("config loading", () => {
  it("generates a commented default file on first run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");

    const { config, created } = await loadConfig(path);

    expect(created).toBe(true);
    expect(config.agent.main).toBeUndefined();
    expect(config.channels.default).toBe("telegram");
    await expect(readFile(path, "utf8")).resolves.toContain("[workspace]");
  });

  it("applies defaults for sections missing from the file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, '[agent]\nmain = "anthropic/claude-fable-5"\n', "utf8");

    const { config, created } = await loadConfig(path);

    expect(created).toBe(false);
    expect(config.agent.main).toBe("anthropic/claude-fable-5");
    expect(config.agent.processor).toBeUndefined();
    expect(config.channels.default).toBe("telegram");
  });

  it("rejects malformed TOML with a ConfigError carrying the line and column", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, "[sessions]\nresumeWindowSeconds = \n", "utf8");

    await expect(loadConfig(path)).rejects.toThrow(ConfigError);
    await expect(loadConfig(path)).rejects.toThrow(/line \d+, column \d+/);
  });

  it("parses and validates the default template cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");

    await expect(loadConfig(path)).resolves.toMatchObject({ created: true });
  });

  it("keeps the default template in sync with the schema defaults", async () => {
    const fromTemplate = parseWithSchema(
      ConfigSchema,
      parseToml(DEFAULT_CONFIG_TEMPLATE),
      "template",
    );
    const pureDefaults = parseWithSchema(ConfigSchema, {}, "defaults");

    expect(fromTemplate).toEqual(pureDefaults);
  });

  it("rejects invalid values with a readable error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, '[logging]\nretentionDays = "soon"\n', "utf8");

    await expect(loadConfig(path)).rejects.toThrow(ConfigError);
  });

  it("accepts a valid IANA scheduler timezone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, '[scheduler]\ntimezone = "America/Argentina/Buenos_Aires"\n', "utf8");

    const { config } = await loadConfig(path);

    expect(config.scheduler.timezone).toBe("America/Argentina/Buenos_Aires");
  });

  it("defaults the nightly trunk-close hour to 04:00", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");

    const { config } = await loadConfig(path);

    expect(config.scheduler.nightlyCloseHour).toBe(4);
  });

  it("honours a configured nightly trunk-close hour", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, "[scheduler]\nnightlyCloseHour = 2\n", "utf8");

    const { config } = await loadConfig(path);

    expect(config.scheduler.nightlyCloseHour).toBe(2);
    expect(`0 ${config.scheduler.nightlyCloseHour} * * *`).toBe("0 2 * * *");
  });

  it("rejects an invalid scheduler timezone with a clear error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path, '[scheduler]\ntimezone = "Mars/Olympus_Mons"\n', "utf8");

    await expect(loadConfig(path)).rejects.toThrow(/not a valid IANA timezone/);
  });

  it("defaults an unset scheduler timezone to the detected system timezone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    const path = join(dir, "config.toml");

    const { config } = await loadConfig(path);

    expect(config.scheduler.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("keeps each job's list in the written order and leaves the other jobs unset", async () => {
    const { config } = await loadConfig(
      await writeConfig(
        '[classification]\nskillSelection = ["typesafe/jev-latest", "zai/glm-5.4:low"]\nrelatedBranch = ["anthropic/claude-haiku-4-5", "zai/glm-5.4"]\n',
      ),
    );

    expect(config.classification).toEqual({
      skillSelection: ["typesafe/jev-latest", "zai/glm-5.4:low"],
      relatedBranch: ["anthropic/claude-haiku-4-5", "zai/glm-5.4"],
    });
  });

  it("loads a single reference as a one-entry list", async () => {
    const { config } = await loadConfig(
      await writeConfig('[classification]\ntopicShift = "zai/glm-5.4:low"\n'),
    );

    expect(config.classification.topicShift).toEqual(["zai/glm-5.4:low"]);
  });

  it("keeps an empty list empty", async () => {
    const { config } = await loadConfig(
      await writeConfig("[classification]\nskillSelection = []\n"),
    );

    expect(config.classification.skillSelection).toEqual([]);
  });

  it("rejects a table for a job key with a ConfigError naming the field", async () => {
    const path = await writeConfig(
      '[classification]\nskillSelection = { model = "zai/glm-5.4" }\n',
    );

    await expect(loadConfig(path)).rejects.toThrow(ConfigError);
    await expect(loadConfig(path)).rejects.toThrow(/\/classification\/skillSelection/);
  });

  it("rejects a nested list for a job key with a ConfigError naming the field", async () => {
    const path = await writeConfig('[classification]\nskillSelection = [["zai/glm-5.4"]]\n');

    await expect(loadConfig(path)).rejects.toThrow(ConfigError);
    await expect(loadConfig(path)).rejects.toThrow(/\/classification\/skillSelection/);
  });

  it("documents [classification] and its three keys in the default file, one as a single reference", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "tachi-config-")), "config.toml");

    await loadConfig(path);

    const text = await readFile(path, "utf8");
    const example = (key: string): string | undefined =>
      text.match(new RegExp(`^# ${key} = (.+)$`, "m"))?.[1];

    expect(text).toMatch(/^\[classification\]$/m);
    expect(example("skillSelection")).toMatch(/^\[/);
    // A single reference, not a list: the shorthand the section comment documents.
    expect(example("topicShift")).toMatch(/^"/);
    expect(example("relatedBranch")).toMatch(/^\[/);
  });

  it("defaults coordinator.generatingStatuses to the built-in list and documents it in the template", async () => {
    const path = join(await mkdtemp(join(tmpdir(), "tachi-config-")), "config.toml");

    const { config } = await loadConfig(path);

    expect(config.coordinator.generatingStatuses).toEqual([...DEFAULT_GENERATING_STATUSES]);
    expect(config.coordinator.generatingStatuses[0]).toBe("Generating response…");

    const text = await readFile(path, "utf8");
    expect(text).toMatch(/^# generatingStatuses = \[/m);
  });

  it("loads custom coordinator.generatingStatuses lists, single strings, and empty arrays", async () => {
    const listConfig = await loadConfig(
      await writeConfig('[coordinator]\ngeneratingStatuses = ["Pondering…", "Cooking…"]\n'),
    );
    expect(listConfig.config.coordinator.generatingStatuses).toEqual(["Pondering…", "Cooking…"]);

    const singleConfig = await loadConfig(
      await writeConfig('[coordinator]\ngeneratingStatuses = "Thinking hard…"\n'),
    );
    expect(singleConfig.config.coordinator.generatingStatuses).toEqual(["Thinking hard…"]);

    const emptyConfig = await loadConfig(
      await writeConfig("[coordinator]\ngeneratingStatuses = []\n"),
    );
    expect(emptyConfig.config.coordinator.generatingStatuses).toEqual([]);
  });

  it("rejects invalid coordinator.generatingStatuses types with a ConfigError naming the field", async () => {
    const tablePath = await writeConfig(
      '[coordinator]\ngeneratingStatuses = { label = "Thinking…" }\n',
    );
    await expect(loadConfig(tablePath)).rejects.toThrow(ConfigError);
    await expect(loadConfig(tablePath)).rejects.toThrow(/\/coordinator\/generatingStatuses/);

    const nestedPath = await writeConfig('[coordinator]\ngeneratingStatuses = [["Thinking…"]]\n');
    await expect(loadConfig(nestedPath)).rejects.toThrow(ConfigError);
    await expect(loadConfig(nestedPath)).rejects.toThrow(/\/coordinator\/generatingStatuses/);
  });

  it("re-throws read errors that are not ENOENT", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));

    await expect(loadConfig(dir)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("uses the default config path when none is provided", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tachi-config-"));
    vi.stubEnv("XDG_CONFIG_HOME", dir);

    try {
      const { path, created } = await loadConfig();

      expect(created).toBe(true);
      expect(path).toBe(join(dir, "tachikoma", "config.toml"));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("defaultConfigPath", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("honors XDG_CONFIG_HOME when set", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/xdg/conf");

    expect(defaultConfigPath()).toBe(join("/xdg/conf", "tachikoma", "config.toml"));
  });

  it("falls back to ~/.config when XDG_CONFIG_HOME is unset", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    const { homedir } = await import("node:os");

    expect(defaultConfigPath()).toBe(join(homedir(), ".config", "tachikoma", "config.toml"));
  });
});

describe("parseWithSchema", () => {
  it("renders root-level validation errors with a '/' instance path", () => {
    try {
      parseWithSchema(ConfigSchema, "not-an-object", "label");
      expect.unreachable("expected a ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).message).toContain("/:");
    }
  });
});

describe("resolveTimezone", () => {
  let dateTimeFormatSpy: ReturnType<typeof vi.spyOn> | undefined;

  beforeEach(() => {
    dateTimeFormatSpy = undefined;
  });

  afterEach(() => {
    dateTimeFormatSpy?.mockRestore();
  });

  it("re-throws non-RangeError failures from Intl.DateTimeFormat", () => {
    dateTimeFormatSpy = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(() => {
      throw new TypeError("boom");
    });

    expect(() => resolveTimezone("America/New_York", "label")).toThrow(TypeError);
  });
});
