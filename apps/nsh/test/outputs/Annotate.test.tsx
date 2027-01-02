import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import type { StubRequest, StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { NETWORK, SIGNED_IN } from "../../feature-map/world";

const TOKEN = "![report.html](attachment:t/page-1.html)";
const HEADING = { kind: "element", selector: "body > h1", elementId: "", label: "h1", name: "", text: "Checkout", state: [] };
const ok = (body: unknown): StubResponse => ({ status: 200, body });

interface Note {
  id: string;
  n: number;
  body: string;
  token: string;
  scopeKey: string;
  fileName: string;
  anchor: unknown;
  sentAt: number | null;
}

const boot = async (over: Record<string, (request: StubRequest) => StubResponse> = {}, notes: Note[] = []) => {
  const saw = { notes, sent: [] as string[], removed: [] as string[] };
  const app = await open("../annotate-entry.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-merge" } }),
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ cacheKey: "https://cairn.test", hostUrl: "https://cairn.test", data: (NETWORK["GET *api/bootstrap"] as StubResponse).body }),
    },
    network: {
      ...NETWORK,
      "GET *api/oar/sessions/*/records*": ok({
        records: [{ sessionId: "oar-t-merge", runEpoch: 1, oarSeq: 1, globalSeq: 1, at: "2026-12-25T09:00:00.000Z", kind: "assistant", payload: { text: `Done:\n\n${TOKEN}` } }],
        summary: {},
        latestGlobalSeq: 1,
      }),
      "GET *api/attachments/*": (request) =>
        request.url.endsWith("/artifact")
          ? ok({ todoId: "t-merge", scopeKey: "t-merge", fileName: "report.html", kind: "page", versionId: "v1", versionSeq: 1, versionCount: 1 })
          : { status: 200, headers: { "content-type": "text/html" }, body: "<h1>Checkout</h1>" },
      "GET *api/teams/*/artifact-notes": () => ok(saw.notes.map((note) => ({ ...note, status: note.sentAt ? "sent" : "draft" }))),
      "POST *api/teams/*/artifact-notes": (request) => {
        const note = { ...JSON.parse(String(request.body)), id: `n${saw.notes.length + 1}`, createdAt: 1, sentAt: null };
        saw.notes.push(note);
        return { status: 201, body: { ...note, status: "draft" } };
      },
      "PATCH *api/teams/*/artifact-notes/*": (request) => {
        const note = saw.notes.find((candidate) => request.url.endsWith(candidate.id))!;
        note.body = JSON.parse(String(request.body)).body;
        return ok({ ...note, status: "draft" });
      },
      "DELETE *api/teams/*/artifact-notes/*": (request) => {
        saw.removed.push(request.url.split("/").at(-1)!);
        return { status: 204 };
      },
      "POST *api/uploads*": ok({ uploadUrl: "https://cairn.test/up/x", grant: "g", key: "t/crop-1.png", attachmentId: "crop-1" }),
      "POST *up/x/upload": ok({}),
      "POST *api/oar/sessions/*/input": (request) => {
        saw.sent.push(JSON.parse(String(request.body)).text);
        return ok({});
      },
      ...over,
    },
  });
  await app.waitFor("page-block-page-1");
  await app.press("id:page-block-page-1 >> page-block-open");
  await app.waitFor("right-annotate-btn");
  await app.press("right-expand-btn");
  await app.waitUntil(() => !app.shows("stage-portal-root"));
  return { app, saw };
};

test("a note waits above the composer and goes out with the next message, no other words needed", async () => {
  const { app, saw } = await boot();
  await app.keyboard.press("mod+alt+1");
  await app.waitFor("pending-n1");
  await app.press("composer-send-btn");
  await app.waitUntil(() => saw.sent.length === 1);
  expect(saw.sent[0]).toBe('![Note 1 · report.html v1 · h1 "Checkout" at body > h1: smaller](attachment:t/crop-1.png)');
  await app.waitFor("sent-note-1");
  expect(app.shows("pending-n1")).toBe(false);
});

test("words changed before sending are the words sent, and a removed note is not sent", async () => {
  const { app, saw } = await boot();
  await app.keyboard.press("mod+alt+1");
  await app.waitFor("pending-n1");
  await app.keyboard.press("mod+alt+2");
  await app.waitFor("text:bigger");
  await app.waitUntil(() => saw.notes[0]!.body === "bigger");
  await app.hover("pending-n1");
  await app.press("remove-n1");
  await app.waitUntil(() => saw.removed.length === 1);
  expect(app.shows("pending-n1")).toBe(false);
});

test("a note left unsent is there again after a restart", async () => {
  const { app } = await boot({}, [
    { id: "n1", n: 1, body: "smaller", token: "![Note 1 · report.html v1 · h1: smaller](attachment:t/crop-1.png)", scopeKey: "t-merge", fileName: "report.html", sentAt: null, anchor: HEADING },
  ]);
  await app.waitFor("pending-n1");
  expect(app.shows("text:smaller")).toBe(true);
});

test("an upload that fails stays on the tile and goes through on a press", async () => {
  let broken = true;
  const { app, saw } = await boot({ "POST *up/x/upload": () => (broken ? { status: 500, body: "no" } : ok({})) });
  await app.keyboard.press("mod+alt+1");
  await app.waitFor("text:上传失败，点按重试");
  broken = false;
  await app.press("text:smaller");
  await app.waitUntil(() => saw.notes.length === 1);
  await app.waitFor("pending-n1");
});

test("Esc leaves annotating", async () => {
  const { app } = await boot();
  await app.keyboard.press("mod+alt+3");
  await app.waitFor("annotate-hint");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("annotate-hint"));
});
