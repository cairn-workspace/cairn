import { describe, expect, test } from "nsh/test";
import { designSrcdoc } from "../../../../packages/shared/src/ui-tokens/srcdoc-html";
import { buildCommentBridgeScript } from "../../../../packages/shared/src/ui-tokens/vendor-open-design/comment-bridge";
import {
  attachmentSource,
  getCachedAttachmentSource,
  prefetchAttachmentSource,
} from "../../src/api/cairn-client";
import type { HostConfig } from "../../src/api/types";
import { ANNOTATE_LAYER } from "../../src/lib/annotate-page";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { settingsLayoutMetrics } from "../../src/lib/window-layout";
import { INTERACTION_CURSOR, MEDIA_HOVER_CLASS } from "../../src/ui/surface-tokens";
import { open } from "../open-app";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
  todos: [],
  machines: [],
};

describe("A1 cursor tokens and bounded LRU attachmentSource cache", () => {
  test("surface-tokens exports INTERACTION_CURSOR and approved MEDIA_HOVER_CLASS", () => {
    expect(INTERACTION_CURSOR).toEqual({
      nativeChrome: "default",
      media: "pointer",
      link: "pointer",
      resizeCol: "col-resize",
    });
    expect(MEDIA_HOVER_CLASS).toContain("hover:bg-foreground/[0.055]");
  });

  test("attachmentSource caches responses with bounded 24-entry LRU eviction and prefetchAttachmentSource warms cache", async () => {
    const origFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = (async (input: string | URL) => {
      fetchCount += 1;
      const url = String(input);
      if (url.includes("fail-att")) {
        return new Response("not found", { status: 404 });
      }
      const bytes = new TextEncoder().encode(`payload:${url}`);
      return new Response(bytes, {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch;

    const host: HostConfig = {
      id: "host-lru",
      name: "LRU Test",
      source: "manual",
      url: "https://lru-cache.cairn.test",
      token: "tok-lru",
    };
    try {
      const first = await attachmentSource(host, "att-0", "image/png");
      expect(first.startsWith("data:image/png;base64,")).toBe(true);
      expect(fetchCount).toBe(1);

      expect(getCachedAttachmentSource("att-0", host, "image/png")).toBe(first);
      expect(getCachedAttachmentSource("att-0")).toBe(first);

      const second = await attachmentSource(host, "att-0", "image/png");
      expect(second).toBe(first);
      expect(fetchCount).toBe(1);

      const prefetched = await prefetchAttachmentSource(host, { attachmentId: "att-1", mime: "image/png" });
      expect(prefetched?.startsWith("data:image/png;base64,")).toBe(true);
      expect(getCachedAttachmentSource("att-1", host, "image/png")).toBe(prefetched);

      const failed = await prefetchAttachmentSource(host, { attachmentId: "fail-att", mime: "image/png" });
      expect(failed).toBeNull();

      for (let i = 2; i < 24; i += 1) {
        await attachmentSource(host, `att-${i}`, "image/png");
      }
      // Touch att-0 so att-1 becomes the least-recently-used entry.
      expect(getCachedAttachmentSource("att-0", host, "image/png")).toBe(first);

      await attachmentSource(host, "att-24", "image/png");
      expect(getCachedAttachmentSource("att-0", host, "image/png")).toBe(first);
      expect(getCachedAttachmentSource("att-1", host, "image/png")).toBeNull();
      expect(getCachedAttachmentSource("att-24", host, "image/png")).not.toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe("A4 small viewport preview coalescing and overflowX restore", () => {
  test("ANNOTATE_LAYER short-circuits locate when idle and coalesces burst events into one rAF", () => {
    expect(ANNOTATE_LAYER).toContain("var locatePending = false;");
    expect(ANNOTATE_LAYER).toContain("if (!st.on && st.pins.length === 0) return;");
    expect(ANNOTATE_LAYER).toContain("if (locatePending) return;");
    expect(ANNOTATE_LAYER).toContain("locatePending = true;");
    expect(ANNOTATE_LAYER).toContain("window.addEventListener('resize', locate)");
    expect(ANNOTATE_LAYER).toContain("window.visualViewport.addEventListener('resize', locate)");
    expect(ANNOTATE_LAYER).toContain("window.visualViewport.addEventListener('scroll', locate)");
    expect(ANNOTATE_LAYER).toContain("if (d.type === 'od:preview-scroll') locate();");
  });

  test("comment-bridge coalesces burst scroll and resize events into one od:preview-scroll per rAF", () => {
    const bridge = buildCommentBridgeScript();
    expect(bridge).toContain("var scrollPending = false;");
    expect(bridge).toContain("function schedulePostScroll()");
    expect(bridge).toContain("document.addEventListener('scroll', schedulePostScroll, true);");
    expect(bridge).toContain("window.addEventListener('resize', schedulePostScroll);");
  });

  test("srcdoc-html containment records and restores overflowX above 720px and coalesces resize/MutationObserver scans", () => {
    const html = designSrcdoc("<html><body><div>wide</div></body></html>");
    expect(html).toContain("var savedBodyOverflowX = null;");
    expect(html).toContain("var savedRootOverflowX = null;");
    expect(html).toContain("else if (window.innerWidth > 720)");
    expect(html).toContain("document.body.style.overflowX = savedBodyOverflowX;");
    expect(html).toContain("root.style.overflowX = savedRootOverflowX;");
    expect(html).toContain("var scanPending = false;");
    expect(html).toContain("function scheduleScan()");
    expect(html).toContain("window.addEventListener('resize', scheduleScan, { passive: true });");
    expect(html).toContain("new MutationObserver(scheduleScan)");
  });

  test("OutputPreview stage handles narrow/zoomed viewport transitions without layout thrashing", async () => {
    const app = await open("../../App.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1120,
      height: 760,
      storage: {
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      },
      network: {
        "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
        "GET *api/conversations/*": {
          status: 200,
          body: {
            messages: [
              {
                id: "m1",
                conversationId: "coord-1",
                role: "assistant",
                content: "Here is the preview: ![preview.html](attachment:att-html-1)",
                attachments: [
                  {
                    id: "att-html-1",
                    key: "att-html-1",
                    fileName: "preview.html",
                    mimeType: "text/html",
                    sizeBytes: 128,
                  },
                ],
                createdAt: new Date().toISOString(),
              },
            ],
          },
        },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
        "GET *api/attachments/att-html-1*": {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<!doctype html><html><body style='overflow-x:hidden'><div style='width:900px'>Wide Page</div></body></html>",
        },
        "GET *api/teams/team-demo/artifact-notes*": { status: 200, body: { notes: [] } },
      },
    });

    await app.waitFor("workspace-root");
    await app.setViewport(680, 520);
    await app.setViewport(1120, 760);
    const root = app.layout("workspace-root")!;
    expect(root.width).toBeGreaterThanOrEqual(1100);
  });
});

describe("A5 Settings adaptive centering and window-local zoom shortcuts", () => {
  test("settingsLayoutMetrics includes self-center across wide, medium, and compact widths", () => {
    for (const width of [1440, 960, 700, 520, 0]) {
      const metrics = settingsLayoutMetrics(width);
      expect(metrics.contentPaddingClass).toContain("max-w-[1600px]");
      expect(metrics.contentPaddingClass).toContain("w-full");
      expect(metrics.contentPaddingClass).toContain("self-center");
    }
  });

  test("SettingsWindow centers header & content at wide width and handles zoom shortcuts cleanly", async () => {
    const app = await open("../../App.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1280,
      height: 820,
      storage: {
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      },
      network: {
        "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
        "GET *api/conversations/*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      },
    });

    await app.waitFor("workspace-root");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-window");
    await app.waitFor("settings-topbar-content");
    await app.waitFor("settings-page");

    const beforeZoomSurface = app.layout("settings-zoom-surface")!;
    const topbar = app.layout("settings-topbar-content")!;
    const settingsPage = app.layout("settings-page")!;
    expect(topbar.width).toBeLessThanOrEqual(1600.5);
    expect(topbar.x).toBeGreaterThanOrEqual(settingsPage.x - 1);
    expect(topbar.x + topbar.width).toBeLessThanOrEqual(settingsPage.x + settingsPage.width + 1);

    await app.keyboard.press("mod+=");
    await app.waitUntil(() => {
      const next = app.layout("settings-zoom-surface");
      return Boolean(next && next.width < beforeZoomSurface.width);
    });
    const zoomedInSurface = app.layout("settings-zoom-surface")!;
    expect(zoomedInSurface.width).toBeLessThan(beforeZoomSurface.width);

    await app.keyboard.press("mod+-");
    await app.waitUntil(() => {
      const next = app.layout("settings-zoom-surface");
      return Boolean(next && Math.abs(next.width - beforeZoomSurface.width) <= 2);
    });

    await app.keyboard.press("mod+shift+=");
    await app.waitUntil(() => {
      const next = app.layout("settings-zoom-surface");
      return Boolean(next && next.width < beforeZoomSurface.width);
    });

    await app.keyboard.press("mod+0");
    await app.waitUntil(() => {
      const next = app.layout("settings-zoom-surface");
      return Boolean(next && Math.abs(next.width - beforeZoomSurface.width) <= 2);
    });
  });
});
