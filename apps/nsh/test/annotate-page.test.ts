import { expect, test } from "nsh/test";
import { ANNOTATE_LAYER, annotationEvent, annotationHandshakeMessage, hostRectForViewport } from "../src/lib/annotate-page";
import {
  INITIAL_ANNOTATION_SURFACE,
  isAnnotationSurfaceReady,
  reduceAnnotationSurface,
  type AnnotationSurfaceAction,
  type AnnotationSurfaceState,
} from "../src/lib/annotate-surface";
import { composerTextDoc, composerTextEnd } from "../src/lib/composer-doc";

const say = (message: Record<string, unknown>) => annotationEvent(JSON.stringify({ type: "cairn:annotate", ...message }));
const RECT = { x: 1, y: 2, width: 3, height: 4 };

test("only well-formed messages of the annotate layer count", () => {
  expect(say({ kind: "leave" })).toEqual({ kind: "leave" });
  expect(say({ kind: "open", id: "n1", rect: RECT })).toEqual({ kind: "open", id: "n1", rect: RECT });
  expect(say({ kind: "ready" })).toEqual({ kind: "ready" });
  expect(say({ kind: "ready", generation: 2 })).toEqual({ kind: "ready", generation: 2 });
  expect(say({ kind: "failed", reason: "SecurityError", generation: 2 })).toEqual({
    kind: "failed",
    reason: "SecurityError",
    generation: 2,
  });
  expect(say({ kind: "failed" })).toEqual({ kind: "failed", reason: "init" });
  expect(annotationEvent("not json")).toBe(null);
  expect(annotationEvent(JSON.stringify({ kind: "leave" }))).toBe(null);
  expect(say({ kind: "open", id: "n1", rect: { x: "1" } })).toBe(null);
  expect(say({ kind: "pick", id: "p", rect: RECT, anchor: { kind: "elsewhere" } })).toBe(null);
  expect(say({ kind: "crop", id: "p", dataUrl: "data:text/html,x" })).toBe(null);
  expect(JSON.parse(annotationHandshakeMessage(4))).toEqual({ type: "cairn:annotate", kind: "probe", generation: 4 });
});

test("words put into a box leave the caret behind them", () => {
  expect(composerTextEnd(composerTextDoc(""))).toBe(1);
  expect(composerTextEnd(composerTextDoc("smaller"))).toBe(8);
  expect(composerTextEnd(composerTextDoc("a\nbc"))).toBe(6);
});

test("annotation surface stays browsable but disables annotation on injection failure or timeout", () => {
  const loaded = reduceAnnotationSurface(INITIAL_ANNOTATION_SURFACE, { type: "page-load" });
  expect(loaded.pageLoaded).toBe(true);
  expect(loaded.status).toBe("pending");
  expect(isAnnotationSurfaceReady(loaded)).toBe(false);

  const timedOut = reduceAnnotationSurface(loaded, { type: "timeout", generation: loaded.generation });
  expect(timedOut.pageLoaded).toBe(true);
  expect(timedOut.status).toBe("degraded");
  expect(isAnnotationSurfaceReady(timedOut)).toBe(false);

  const lateReady = reduceAnnotationSurface(timedOut, { type: "layer-ready", generation: loaded.generation });
  expect(lateReady.status).toBe("degraded");
  expect(isAnnotationSurfaceReady(lateReady)).toBe(false);

  const ready = reduceAnnotationSurface(loaded, { type: "layer-ready", generation: loaded.generation });
  expect(ready.status).toBe("ready");
  expect(isAnnotationSurfaceReady(ready)).toBe(true);

  const failed = reduceAnnotationSurface(ready, { type: "layer-failed", generation: ready.generation });
  expect(failed.pageLoaded).toBe(true);
  expect(failed.status).toBe("degraded");
  expect(isAnnotationSurfaceReady(failed)).toBe(false);
});

test("source change increments generation and rejects stale handshakes across independent surfaces", () => {
  let seed = 7226;
  const nextInt = (max: number) => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed % max;
  };
  const surfaces: Record<string, AnnotationSurfaceState> = {
    s1: INITIAL_ANNOTATION_SURFACE,
    s2: INITIAL_ANNOTATION_SURFACE,
  };
  const inflight: Array<{ id: string; action: AnnotationSurfaceAction }> = [];
  for (let step = 0; step < 300; step++) {
    const id = nextInt(2) === 0 ? "s1" : "s2";
    const other = id === "s1" ? "s2" : "s1";
    const beforeOther = surfaces[other]!;
    const pick = nextInt(6);
    if (pick === 0) {
      surfaces[id] = reduceAnnotationSurface(surfaces[id]!, { type: "page-load" });
    } else if (pick === 1) {
      inflight.push({ id, action: { type: "layer-ready", generation: surfaces[id]!.generation } });
    } else if (pick === 2) {
      inflight.push({ id, action: { type: "layer-failed", generation: surfaces[id]!.generation } });
    } else if (pick === 3 && inflight.length > 0) {
      const idx = nextInt(inflight.length);
      const item = inflight.splice(idx, 1)[0]!;
      const sibling = item.id === "s1" ? "s2" : "s1";
      const siblingBefore = surfaces[sibling]!;
      surfaces[item.id] = reduceAnnotationSurface(surfaces[item.id]!, item.action);
      expect(surfaces[sibling]).toEqual(siblingBefore);
    } else if (pick === 4) {
      surfaces[id] = reduceAnnotationSurface(surfaces[id]!, { type: "timeout", generation: surfaces[id]!.generation });
    } else {
      surfaces[id] = reduceAnnotationSurface(surfaces[id]!, { type: "reset" });
    }
    if (pick !== 3) expect(surfaces[other]).toEqual(beforeOther);
    for (const st of Object.values(surfaces)) {
      expect(isAnnotationSurfaceReady(st)).toBe(st.status === "ready");
      if (st.status === "degraded") expect(isAnnotationSurfaceReady(st)).toBe(false);
    }
  }
});

test("ANNOTATE_LAYER embeds fail-closed init guard, handshake probes, and SPA route listeners", () => {
  expect(ANNOTATE_LAYER).toContain("window.__cairnAnnotateFailed");
  expect(ANNOTATE_LAYER).toContain("kind: 'failed'");
  expect(ANNOTATE_LAYER).toContain("d.kind === 'probe'");
  expect(ANNOTATE_LAYER).toContain("kind: 'ready'");
  expect(ANNOTATE_LAYER).toContain("window.addEventListener('popstate', locate)");
  expect(ANNOTATE_LAYER).toContain("window.addEventListener('hashchange', locate)");
});

test("ANNOTATE_LAYER aligns host-frame rects with visualViewport scale/offset and re-locates on visualViewport resize/scroll", () => {
  expect(ANNOTATE_LAYER).toContain("var vv = window.visualViewport");
  expect(ANNOTATE_LAYER).toContain("(r.x - ox) * s");
  expect(ANNOTATE_LAYER).toContain("(r.y - oy) * s");
  expect(ANNOTATE_LAYER).toContain("window.visualViewport.addEventListener('resize', locate)");
  expect(ANNOTATE_LAYER).toContain("window.visualViewport.addEventListener('scroll', locate)");
  expect(ANNOTATE_LAYER).toContain("14px 14px 14px 3px");
  expect(ANNOTATE_LAYER).toContain("backdrop-filter");
  expect(ANNOTATE_LAYER).toContain(".box.pinned");
  expect(ANNOTATE_LAYER).toContain("tag-role");
  expect(ANNOTATE_LAYER).toContain("tag-name");
  expect(ANNOTATE_LAYER).toContain("tip-head");
  expect(ANNOTATE_LAYER).toContain("tip-body");
  expect(ANNOTATE_LAYER).toContain("tip-foot");

  const raw = { x: 110, y: 80, width: 40, height: 20 };
  expect(hostRectForViewport(raw, null)).toEqual(raw);
  expect(hostRectForViewport(raw, { scale: 0, offsetLeft: 10, offsetTop: 10 })).toEqual({
    x: 100,
    y: 70,
    width: 40,
    height: 20,
  });
  expect(hostRectForViewport(raw, { scale: 2, offsetLeft: 50, offsetTop: 30 })).toEqual({
    x: 120,
    y: 100,
    width: 80,
    height: 40,
  });
  expect(hostRectForViewport(raw, { scale: 1.5, offsetLeft: 10, offsetTop: 20 })).toEqual({
    x: 150,
    y: 90,
    width: 60,
    height: 30,
  });
});
