import { expect, test } from "nsh/test";
import type { ContextBreakdownResponse } from "../../../../packages/shared/src/protocol/context-breakdown";
import { enUS } from "../../src/i18n/en-US";
import { zhCN } from "../../src/i18n/zh-CN";
import {
  categorySwatchClass,
  formatContextPct,
  formatContextTokens,
  localizeCategoryName,
  partitionBreakdown,
} from "../../src/lib/context-breakdown";

const zhT = (k: keyof typeof zhCN, params?: Record<string, string | number>) => {
  let text: string = zhCN[k];
  if (!params) return text;
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
};
const enT = (k: keyof typeof enUS, params?: Record<string, string | number>) => {
  let text: string = enUS[k];
  if (!params) return text;
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
};

test("formatContextTokens formats zh-CN in 10k units and en-US in K/M", () => {
  expect(formatContextTokens(0, "zh-CN", zhT)).toBe("0");
  expect(formatContextTokens(1_027, "zh-CN", zhT)).toBe("1,027");
  expect(formatContextTokens(9_870, "zh-CN", zhT)).toBe("9,870");
  expect(formatContextTokens(21_000, "zh-CN", zhT)).toBe(zhT("ui.context.tokensWan", { value: "2.1" }));
  expect(formatContextTokens(671_000, "zh-CN", zhT)).toBe(zhT("ui.context.tokensWan", { value: "67.1" }));
  expect(formatContextTokens(1_000_000, "zh-CN", zhT)).toBe(zhT("ui.context.tokensWan", { value: "100" }));

  expect(formatContextTokens(21_000, "en-US", enT)).toBe("21K");
  expect(formatContextTokens(671_000, "en-US", enT)).toBe("671K");
  expect(formatContextTokens(1_000_000, "en-US", enT)).toBe("1M");
});

test("formatContextPct handles normal, tiny, and empty windows", () => {
  expect(formatContextPct(671_000, 1_000_000)).toBe("67.1%");
  expect(formatContextPct(1_027, 1_000_000)).toBe("0.1%");
  expect(formatContextPct(100, 1_000_000)).toBe("<0.1%");
  expect(formatContextPct(0, 1_000_000)).toBe("0%");
  expect(formatContextPct(100, 0)).toBe("0%");
});

test("categorySwatchClass returns only tokens.json classes with zero raw hex", () => {
  const classes = [
    categorySwatchClass("messages", "used"),
    categorySwatchClass("mcp_tools", "used"),
    categorySwatchClass("system_tools", "used"),
    categorySwatchClass("delta_since_update", "used"),
    categorySwatchClass("system_prompt", "used"),
    categorySwatchClass("autocompact_buffer", "reserved"),
    categorySwatchClass("free_space", "free"),
  ];
  for (const cls of classes) {
    expect(cls.startsWith("bg-")).toBe(true);
    expect(cls.includes("#")).toBe(false);
  }
});

test("partitionBreakdown splits bar segments, primary rows, deferred rows, and disclosure groups", () => {
  const sample: ContextBreakdownResponse = {
    source: "runtime",
    tokens: 790_000,
    contextWindow: 1_000_000,
    compactAt: 967_000,
    deltaTokens: 46_000,
    categories: [
      { key: "messages", name: "Messages", tokens: 671_000, kind: "used" },
      {
        key: "mcp_tools",
        name: "MCP tools",
        tokens: 21_000,
        kind: "used",
        items: [{ name: "cairn_status", tokens: 4_200 }],
      },
      { key: "system_tools", name: "System tools", tokens: 19_000, kind: "used" },
      { key: "delta_since_update", name: "New since last update", tokens: 46_000, kind: "used" },
      { key: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "reserved" },
      { key: "free_space", name: "Free space", tokens: 177_000, kind: "free" },
      {
        key: "mcp_tools_deferred",
        name: "MCP tools (deferred)",
        tokens: 251_000,
        kind: "deferred",
        items: [{ name: "github_search", tokens: 1_800 }],
      },
    ],
    sessionInjections: [
      { name: "Team Memory (MEMORY.md)", tokens: 1_027, tag: "memory", preview: "Concise replies" },
    ],
    turnInjections: [
      {
        turnIndex: 3,
        at: 1_700_000_000_000,
        trigger: "user",
        totalTokens: 1_240,
        injectedTokens: 820,
        userTokens: 420,
        parts: [
          { kind: "memory_tail", label: "Memory delta", tokens: 820, chars: 1200, preview: "[Memory updated]" },
          { kind: "user_input", label: "User input", tokens: 420, chars: 120, preview: "Check context popover" },
        ],
      },
    ],
  };

  const part = partitionBreakdown(sample, zhT);
  expect(part.barSegments.map((s) => s.key)).toEqual([
    "messages",
    "mcp_tools",
    "system_tools",
    "delta_since_update",
  ]);
  expect(part.primaryRows.map((r) => r.key)).toEqual([
    "messages",
    "mcp_tools",
    "system_tools",
    "delta_since_update",
    "autocompact_buffer",
    "free_space",
  ]);
  expect(part.deferredRows.map((r) => r.key)).toEqual(["mcp_tools_deferred"]);
  expect(part.disclosureGroups.map((g) => g.id)).toEqual([
    "turn_injections",
    "session_injections",
    "cat-mcp_tools",
    "cat-mcp_tools_deferred",
  ]);
  expect(localizeCategoryName("mcp_tools_deferred", "MCP tools (deferred)", zhT)).toBe("MCP 工具 (延迟加载)");
  expect(localizeCategoryName("mcp_tools_deferred", "MCP tools (deferred)", enT)).toBe("MCP tools (deferred)");
});
