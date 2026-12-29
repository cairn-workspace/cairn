import { afterEach, describe, expect, test } from "nsh/test";
import { getLocale, setLocale } from "../src/i18n";
import { dismissToast, toastState, toastTone } from "../src/lib/toast";
import { accountLogin, importDetectedAccounts, importingAccounts } from "../src/store/app-store/machines";
import { bootstrapData, hostConfig, sessionBridge } from "../src/store/app-store/state";

type PollResponse =
  | { state: "completed"; accountId?: string; identity?: string }
  | { state: "failed"; error?: string }
  | { state: "cancelled" }
  | { state: "open-url"; url?: string };

const originalFetch = globalThis.fetch;
const originalRefresh = sessionBridge.refreshBootstrapQuiet;
const originalLocale = getLocale();

function setupImportHarness(pollsByVendor: Record<string, PollResponse>) {
  let loginSeq = 0;
  const vendorByLoginId = new Map<string, string>();
  let refreshCount = 0;

  hostConfig.set({ id: "h1", url: "http://127.0.0.1:8785", token: "tok-test", name: "Local", source: "manual" });
  bootstrapData.set({
    teamId: "team-demo",
    user: { id: "u1", name: "Alex" },
    projects: [],
    todos: [],
    machines: [{ id: "m1", name: "Mac Studio", kind: "local", online: true, capabilities: { accounts: {} } }],
    chiefThreads: [],
    skills: [],
  });
  accountLogin.set(null);
  dismissToast();

  sessionBridge.refreshBootstrapQuiet = async () => {
    refreshCount += 1;
  };

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const startMatch = /\/machines\/([^/]+)\/accounts\/([^/]+)\/login$/.exec(url);
    if (startMatch) {
      const vendor = decodeURIComponent(startMatch[2]!);
      const loginId = `login-${++loginSeq}`;
      vendorByLoginId.set(loginId, vendor);
      return new Response(JSON.stringify({ loginId }), { status: 202, headers: { "content-type": "application/json" } });
    }
    const pollMatch = /\/machines\/([^/]+)\/accounts\/logins\/([^/?]+)$/.exec(url);
    if (pollMatch) {
      const loginId = decodeURIComponent(pollMatch[2]!);
      const vendor = vendorByLoginId.get(loginId) ?? "";
      const body = pollsByVendor[vendor] ?? { state: "failed", error: "unexpected vendor" };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof globalThis.fetch;

  return { getRefreshCount: () => refreshCount };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionBridge.refreshBootstrapQuiet = originalRefresh;
  setLocale(originalLocale);
  accountLogin.set(null);
  importingAccounts.set(false);
  dismissToast();
  hostConfig.set(null);
  bootstrapData.set(null);
});

describe("importDetectedAccounts 3-state toast and result contract", () => {
  test("emits explicit tone ok for full import success in en-US and zh-CN", async () => {
    const harness = setupImportHarness({
      claude: { state: "completed", accountId: "a1", identity: "a@example.com" },
      codex: { state: "completed", accountId: "a2", identity: "b@example.com" },
    });

    setLocale("en-US");
    const enResult = await importDetectedAccounts(
      [
        { hostId: "m1", hostName: "Mac Studio", vendor: "claude" },
        { hostId: "m1", hostName: "Mac Studio", vendor: "codex" },
      ],
      "settings",
    );

    expect(enResult).toEqual({ imported: ["claude", "codex"], interactive: false, failed: 0, lastError: "" });
    expect(toastState()?.tone).toBe("ok");
    expect(toastTone(toastState()!)).toBe("ok");
    expect(toastState()?.message).toContain("Imported 2");
    expect(harness.getRefreshCount()).toBe(1);

    setLocale("zh-CN");
    const zhResult = await importDetectedAccounts([{ hostId: "m1", hostName: "Mac Studio", vendor: "claude" }], "settings");
    expect(zhResult.failed).toBe(0);
    expect(zhResult.lastError).toBe("");
    expect(toastState()?.tone).toBe("ok");
  });

  test("still emits explicit ok toast for imported accounts when a later vendor requires interactive login", async () => {
    setupImportHarness({
      claude: { state: "completed", accountId: "a1" },
      codex: { state: "open-url" },
    });

    setLocale("en-US");
    const result = await importDetectedAccounts(
      [
        { hostId: "m1", hostName: "Mac Studio", vendor: "claude" },
        { hostId: "m1", hostName: "Mac Studio", vendor: "codex" },
      ],
      "settings",
    );

    expect(result).toEqual({ imported: ["claude"], interactive: true, failed: 0, lastError: "" });
    expect(toastState()?.tone).toBe("ok");
    expect(toastState()?.message).toContain("Imported 1");
  });

  test("emits explicit warn toast and returns failed + lastError on partial import failure", async () => {
    setupImportHarness({
      claude: { state: "completed", accountId: "a1" },
      codex: { state: "failed", error: "Token expired" },
    });

    setLocale("en-US");
    const result = await importDetectedAccounts(
      [
        { hostId: "m1", hostName: "Mac Studio", vendor: "claude" },
        { hostId: "m1", hostName: "Mac Studio", vendor: "codex" },
      ],
      "settings",
    );

    expect(result).toEqual({ imported: ["claude"], interactive: false, failed: 1, lastError: "Token expired" });
    expect(toastState()?.tone).toBe("warn");
  });

  test("emits explicit error toast and returns failed + lastError when all imports fail", async () => {
    setupImportHarness({ claude: { state: "failed", error: "Runner unreachable" } });

    setLocale("en-US");
    const result = await importDetectedAccounts([{ hostId: "m1", hostName: "Mac Studio", vendor: "claude" }], "settings");

    expect(result).toEqual({ imported: [], interactive: false, failed: 1, lastError: "Runner unreachable" });
    expect(toastState()?.tone).toBe("error");
  });
});
