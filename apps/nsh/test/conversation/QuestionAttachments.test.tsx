import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const ONE_PIXEL_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aF9kAAAAASUVORK5CYII=";

const settleFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 900));

function expectVerticallyInside(
  inner: { x: number; y: number; width: number; height: number } | null | undefined,
  outer: { x: number; y: number; width: number; height: number } | null | undefined,
  label: string,
) {
  if (!inner) throw new Error(`${label} inner layout missing`);
  if (!outer) throw new Error(`${label} outer layout missing`);
  if (inner.y < outer.y - 2) throw new Error(`${label} y=${inner.y} above outer y=${outer.y}`);
  if (inner.y + inner.height > outer.y + outer.height + 2) {
    throw new Error(`${label} bottom=${inner.y + inner.height} below outer bottom=${outer.y + outer.height}`);
  }
  expect(true).toBe(true);
}

function makeQuestionApp(
  card: Record<string, unknown>,
  extraNetwork: Record<string, { status: number; body?: unknown; headers?: Record<string, string> } | ((request: { url: string; method: string; body?: unknown }) => { status: number; body?: unknown; headers?: Record<string, string> })> = {},
) {
  let currentCard = { ...card };
  const network: OpenOptions["network"] = {
    "GET *api/bootstrap": {
      status: 200,
      body: {
        teamId: "team-demo",
        user: { id: "u1", name: "Alex Chen" },
        projects: [],
        todos: [],
        machines: [],
        chiefThreads: [{ id: "chief-1", projectId: null }],
        coordinatorChief: { threadId: "chief-1" },
      },
    },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *conversations/chief-1/messages*": () => ({
      status: 200,
      body: { messages: [{ id: "ask-1", role: "assistant", content: JSON.stringify(currentCard), createdAt: 1 }] },
    }),
    "POST *questions/ask-1/answer": (request) => {
      currentCard = { ...currentCard, status: "answered", answers: JSON.parse(String(request.body)).answers };
      return { status: 200, body: currentCard };
    },
    "POST *questions/ask-1/cancel": () => {
      currentCard = { ...currentCard, status: "cancelled", answers: null };
      return { status: 200, body: { ok: true } };
    },
    ...extraNetwork,
  };
  return open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });
}

test("inline HTML chip opens RightPanel while keeping QuestionPanel open, and folded header shows plain label + count", async () => {
  const app = await makeQuestionApp(
    {
      kind: "ask_user_question",
      requestId: "ask-1",
      status: "pending",
      answers: null,
      questions: [
        {
          header: "Merge",
          question: "Review [qa-report.html](attachment:att-html) before merging to main?",
          options: [
            { label: "Merge now", recommended: true, decision: "approve" },
            { label: "Keep open", decision: "refuse" },
          ],
        },
      ],
      attachments: [
        { attachmentId: "att-html", key: "k-html", label: "qa-report.html", ext: "html", seq: 2 },
        { attachmentId: "att-notes", key: "k-notes", label: "release-notes.md", ext: "md" },
      ],
    },
    {
      "GET *api/attachments/att-html": {
        status: 200,
        headers: { "content-type": "text/html" },
        body: "<!doctype html><html><body><h1>QA Report</h1><p>All 42 checks passed.</p></body></html>",
      },
    },
  );

  await app.waitFor("question-panel");
  await app.waitFor("id:question-panel >> open-mention-att-html");
  await app.waitFor("id:question-panel >> question-attachment-att-notes");
  expect(app.shows("question-attachments")).toBe(false);
  expect(app.count("id:question-panel >> open-mention-att-html")).toBe(1);
  expect(app.count("id:question-panel >> question-attachment-att-notes")).toBe(1);
  const panelText = app.layout("id:question-panel >> question-text");
  expectVerticallyInside(app.layout("id:question-panel >> open-mention-att-html"), panelText, "panel html chip");
  expectVerticallyInside(app.layout("id:question-panel >> question-attachment-att-notes"), panelText, "panel notes chip");

  await app.press("id:question-panel >> open-mention-att-html");
  await app.waitFor("right-panel");
  expect(app.shows("question-panel")).toBe(true);
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-7807-01-card-and-preview.png").catch(() => undefined);

  await app.press("question-collapse");
  await app.waitFor("question-attachment-count");
  expect(app.shows("Review qa-report.html before merging to main?")).toBe(true);
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-7807-02-folded-header.png").catch(() => undefined);
});

test("multi-attachment strip expands +N overflow and Esc in MediaViewer never dismisses QuestionPanel", async () => {
  const app = await makeQuestionApp(
    {
      kind: "ask_user_question",
      requestId: "ask-1",
      status: "pending",
      answers: null,
      questions: [
        {
          header: "Review",
          question: "Check the captured prototype artifacts?",
          options: [
            { label: "Ship it", recommended: true },
            { label: "Revise", description: "Needs tweaks" },
          ],
        },
      ],
      attachments: [
        { attachmentId: "att-img", key: "k-img", label: "screen-1.png", ext: "png", mimeType: "image/png" },
        { attachmentId: "att-2", key: "k-2", label: "spec-a.html", ext: "html" },
        { attachmentId: "att-3", key: "k-3", label: "spec-b.html", ext: "html" },
        { attachmentId: "att-4", key: "k-4", label: "notes.md", ext: "md" },
      ],
    },
    {
      "GET *api/attachments/att-img": {
        status: 200,
        headers: { "content-type": "image/png" },
        body: Buffer.from(ONE_PIXEL_PNG_BASE64, "base64"),
      },
    },
  );

  await app.waitFor("question-panel");
  await app.waitFor("id:question-panel >> question-attachments-more");
  expect(app.shows("question-attachments")).toBe(false);
  expect(app.shows("id:question-panel >> question-attachment-att-4")).toBe(false);
  const panelTextBefore = app.layout("id:question-panel >> question-text");
  expectVerticallyInside(
    app.layout("id:question-panel >> question-attachments-more"),
    panelTextBefore,
    "panel +1 inline chip",
  );

  await app.press("id:question-panel >> question-attachments-more");
  await app.waitFor("id:question-panel >> question-attachment-att-4");
  expect(app.shows("id:question-panel >> question-attachments-more")).toBe(false);
  const panelTextAfter = app.layout("id:question-panel >> question-text");
  expectVerticallyInside(
    app.layout("id:question-panel >> question-attachment-att-4"),
    panelTextAfter,
    "panel expanded att-4 chip",
  );
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-7807-03-multi-expanded.png").catch(() => undefined);

  await app.press("id:question-panel >> question-attachment-att-img");
  await app.waitFor("media-viewer");
  await app.keyboard.press("Escape");
  await app.waitUntil(() => !app.shows("media-viewer"));
  expect(app.shows("question-panel")).toBe(true);
});

test("settled receipt retains clickable attachment chips and 404 preview error does not block answering", async () => {
  const app = await makeQuestionApp(
    {
      kind: "ask_user_question",
      requestId: "ask-1",
      status: "pending",
      answers: null,
      questions: [
        {
          header: "Confirm",
          question: "Approve [missing.html](attachment:att-404)?",
          options: [
            { label: "Approve", recommended: true },
            { label: "Reject", description: "Hold release" },
          ],
        },
      ],
      attachments: [
        { attachmentId: "att-404", key: "k-404", label: "missing.html", ext: "html" },
        { attachmentId: "att-log", key: "k-log", label: "build.log", ext: "log" },
      ],
    },
    {
      "GET *api/attachments/att-404": { status: 404, body: { error: "not found" } },
    },
  );

  await app.waitFor("question-panel");
  await app.press("id:question-panel >> open-mention-att-404");
  await app.wait(250);
  expect(app.shows("question-panel")).toBe(true);

  await app.press("question-option-1");
  await app.waitFor("question-receipt-ask-1");
  const collapsedReceipt = app.layout("question-receipt-ask-1")!;
  expect(collapsedReceipt.height).toBeLessThanOrEqual(56);
  await app.waitFor("question-receipt-toggle-ask-1");
  await app.press("question-receipt-toggle-ask-1");
  await app.waitFor("id:question-receipt-ask-1 >> open-mention-att-404");
  await app.waitFor("id:question-receipt-ask-1 >> question-attachment-att-log");
  expect(app.shows("question-attachments")).toBe(false);
  const receiptText = app.layout("id:question-receipt-ask-1 >> suggested-question");
  expectVerticallyInside(
    app.layout("id:question-receipt-ask-1 >> question-attachment-att-log"),
    receiptText,
    "receipt log chip",
  );
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-7807-04-settled-receipt.png").catch(() => undefined);
});

test("collapsing QuestionPanel releases composer to send normal messages without answering the question", async () => {
  const sentMessages: string[] = [];
  const answerCalls: string[] = [];
  const app = await makeQuestionApp(
    {
      kind: "ask_user_question",
      requestId: "ask-1",
      status: "pending",
      answers: null,
      questions: [
        {
          header: "Design",
          question: "Approve this UI design?",
          options: [
            { label: "Approve", recommended: true },
            { label: "Revise" },
          ],
        },
        {
          header: "Scope",
          question: "Split into 4 PRs?",
          options: [
            { label: "Split", recommended: true },
            { label: "Combine" },
          ],
        },
      ],
      attachments: [
        { attachmentId: "att-proto", key: "k-proto", label: "favorite-models-ui-prototype.html", ext: "html" },
      ],
    },
    {
      "POST *questions/ask-1/answer": () => {
        answerCalls.push("answered");
        return { status: 200, body: { ok: true } };
      },
      "POST *conversations/chief-1/messages*": (request) => {
        sentMessages.push(String(request.body));
        return { status: 200, body: { id: "m-user-1", role: "user", content: String(request.body), createdAt: 2 } };
      },
    },
  );

  await app.waitFor("question-panel");
  await app.waitFor("id:question-panel >> question-attachment-att-proto");
  expect(app.shows("question-attachments")).toBe(false);
  expect(app.count("question-attachment-att-proto")).toBe(2);
  const panelTextBox = app.layout("id:question-panel >> question-text");
  const panelProtoChip = app.layout("id:question-panel >> question-attachment-att-proto");
  expectVerticallyInside(panelProtoChip, panelTextBox, "panel proto chip");
  if (!(panelProtoChip!.x > panelTextBox!.x + 20 && panelProtoChip!.y <= panelTextBox!.y + 16)) {
    throw new Error(
      `expected proto chip inline on first line: chip=(${panelProtoChip!.x},${panelProtoChip!.y}) text=(${panelTextBox!.x},${panelTextBox!.y})`,
    );
  }
  expect(panelProtoChip!.x > panelTextBox!.x + 20 && panelProtoChip!.y <= panelTextBox!.y + 16).toBe(true);
  expect(app.shows("question-answer")).toBe(true);
  expect(app.shows("composer-send-btn")).toBe(false);
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-8023-01-question-with-html.png").catch(() => undefined);

  await app.press("question-collapse");
  await app.waitFor("question-attachment-count");
  expect(app.shows("question-answer")).toBe(false);

  await app.type("composer-input", "先派发另一个紧急任务");
  await app.waitFor("composer-send-btn");
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-8023-02-collapsed-composer-free.png").catch(() => undefined);

  await app.keyboard.press("enter");
  await app.waitUntil(() => sentMessages.length === 1);
  expect(answerCalls).toEqual([]);
  expect(app.shows("question-panel")).toBe(true);

  await app.press("question-collapse");
  await app.waitFor("question-answer");
  await settleFrame();
  await app.screenshot("dist/nsh-screenshots/pr-8023-03-reexpanded.png").catch(() => undefined);
});
