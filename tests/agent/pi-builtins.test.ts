import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import {
  canToolsAllowlistReachBuiltins,
  resolveDefaultToolModifiers,
  resolveSessionTools,
  selectPiBuiltinExtensions,
  shouldLoadPiBuiltins,
} from "../../src/agent/pi-builtins.ts";
import { fakeLogger } from "../git/helpers.ts";

describe("canToolsAllowlistReachBuiltins (AC7)", () => {
  it("returns true when tools is omitted or uses modifiers", () => {
    expect(canToolsAllowlistReachBuiltins(undefined)).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["+grep"])).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["-bash"])).toBe(true);
  });

  it("returns false for empty or built-in-only allowlists", () => {
    expect(canToolsAllowlistReachBuiltins([])).toBe(false);
    expect(canToolsAllowlistReachBuiltins(["read", "grep", "find", "ls", "edit", "write"])).toBe(
      false,
    );
    expect(canToolsAllowlistReachBuiltins(["bash", "powershell"])).toBe(false);
  });

  it("returns true when the allowlist names MCP, codemode, tool_search, wildcards, or custom tools", () => {
    expect(canToolsAllowlistReachBuiltins(["read", "codemode"])).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["read", "tool_search"])).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["read", "mcp__docs__*"])).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["*"])).toBe(true);
    expect(canToolsAllowlistReachBuiltins(["read", "custom_tool"])).toBe(true);
  });
});

describe("resolveDefaultToolModifiers (AC8)", () => {
  it("returns +codemode and +tool_search when settings.defaultTools is unset", () => {
    expect(resolveDefaultToolModifiers(undefined)).toEqual(["+codemode", "+tool_search"]);
  });

  it("preserves modifier-only settings while respecting explicit exclusions", () => {
    expect(resolveDefaultToolModifiers(["+grep"])).toEqual(["+codemode", "+tool_search"]);
    expect(resolveDefaultToolModifiers(["-codemode"])).toEqual(["+tool_search"]);
    expect(resolveDefaultToolModifiers(["-tool_search"])).toEqual(["+codemode"]);
    expect(resolveDefaultToolModifiers(["-codemode", "-tool_search"])).toEqual([]);
    // Re-enabling after an earlier exclusion honors the last entry.
    expect(resolveDefaultToolModifiers(["-codemode", "+codemode"])).toEqual([
      "+codemode",
      "+tool_search",
    ]);
  });

  it("returns no modifiers when the operator configured a plain replacement list or empty array", () => {
    expect(resolveDefaultToolModifiers(["read", "bash"])).toEqual([]);
    expect(resolveDefaultToolModifiers([])).toEqual([]);
  });

  it("tolerates malformed non-array or mixed-type defaultTools settings without throwing", () => {
    expect(resolveDefaultToolModifiers("read")).toEqual([]);
    expect(resolveDefaultToolModifiers(42)).toEqual([]);
    expect(resolveDefaultToolModifiers(null)).toEqual([]);
    expect(resolveDefaultToolModifiers({})).toEqual([]);
    expect(resolveDefaultToolModifiers(["-codemode", 5])).toEqual(["+tool_search"]);
    expect(resolveDefaultToolModifiers(["read", 5])).toEqual([]);
  });
});

describe("resolveSessionTools", () => {
  it("returns an explicit allowlist unchanged, whatever else is configured", () => {
    expect(resolveSessionTools({ tools: ["read", "edit"] }, ["-codemode"])).toEqual([
      "read",
      "edit",
    ]);
    expect(resolveSessionTools({ tools: [] }, undefined)).toEqual([]);
    expect(resolveSessionTools({ tools: ["+grep"] }, undefined)).toEqual(["+grep"]);
  });

  it("activates the default built-in tools where pi built-ins load and defaultTools allows", () => {
    expect(resolveSessionTools({}, undefined)).toEqual(["+codemode", "+tool_search"]);
    expect(resolveSessionTools({ bare: true, bindBackgroundFactories: true }, undefined)).toEqual([
      "+codemode",
      "+tool_search",
    ]);
    expect(resolveSessionTools({}, ["-codemode"])).toEqual(["+tool_search"]);
  });

  it("leaves the selection to pi where no built-in loads or defaultTools replaces it", () => {
    expect(resolveSessionTools({ bare: true }, undefined)).toBeUndefined();
    expect(resolveSessionTools({}, ["read", "bash"])).toBeUndefined();
    expect(resolveSessionTools({}, ["-codemode", "-tool_search"])).toBeUndefined();
  });
});

describe("shouldLoadPiBuiltins & selectPiBuiltinExtensions (AC2, AC7)", () => {
  const deps = { piDir: "/ws/.tachikoma/pi", log: fakeLogger() };
  /** The built-in descriptors among an `InlineExtension` list; inline factories are dropped. */
  const descriptors = (selected: InlineExtension[]) =>
    selected.filter(
      (ext): ext is Exclude<InlineExtension, ExtensionFactory> => typeof ext !== "function",
    );

  it("loads codemode, tool-search, and mcp as replaceable builtins for main, unrestricted forks, and background sessions", () => {
    for (const options of [
      {},
      { tools: ["read", "mcp__docs__*"] },
      { tools: ["read", "codemode"] },
      { bare: true, bindBackgroundFactories: true },
      { bindBackgroundFactories: true },
    ]) {
      expect(shouldLoadPiBuiltins(options)).toBe(true);
      const builtins = descriptors(selectPiBuiltinExtensions(options, deps));
      expect(builtins.map((ext) => ext.name)).toEqual(["codemode", "tool-search", "mcp"]);
      for (const ext of builtins) {
        expect(ext.builtin).toBe(true);
        expect(ext.replaceable).toBe(true);
      }
    }
  });

  it("skips pi built-ins for pure bare runs and built-in-only fork allowlists", () => {
    for (const options of [
      { bare: true },
      { bare: true, tools: [] },
      { bare: true, tools: ["read", "grep"] },
      { tools: [] },
      { tools: ["read", "grep", "find", "ls", "edit", "write"] },
    ]) {
      expect(shouldLoadPiBuiltins(options)).toBe(false);
      expect(selectPiBuiltinExtensions(options, deps)).toEqual([]);
    }
  });
});
