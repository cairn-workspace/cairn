import { expect, test } from "nsh/test";
import { submitStagePortalDraft } from "../src/lib/stage-portal-actions";
import {
  MAIN_ATTACHMENT_SCOPE,
  pendingAttachmentsFor,
  setPendingAttachmentsFor,
} from "../src/store/app-store";
import { createQuestionSession, resetQuestionSessionStore } from "../src/features/conversation/QuestionPanel";
import {
  answerFor,
  answerText,
  askAttachmentScope,
  formatReviseFeedbackAnswer,
  type QuestionAnswer,
  type QuestionCard,
  sameQuestionCard,
} from "../src/lib/pending-question";

const IMG_TOKEN = "![mockup.png](attachment:team1/att-img.png)";
const IMG_TOKEN_2 = "![detail.webp](attachment:team1/att-img2.webp)";
const PDF_TOKEN = "[spec.pdf](attachment:team1/att-spec.pdf)";

function makeFreeTextCard(): QuestionCard {
  return {
    requestId: "ask-att-1",
    status: "pending",
    replaced: false,
    questions: [
      { header: "Reference", question: "Share a screenshot or details", options: [], multiSelect: false },
    ],
    answers: [],
    attachments: [],
  };
}

function makeChoiceCard(): QuestionCard {
  return {
    requestId: "ask-att-2",
    status: "pending",
    replaced: false,
    questions: [
      {
        header: "Direction",
        question: "Which style should we use?",
        options: [{ label: "Minimal" }, { label: "Dense" }],
        multiSelect: false,
      },
    ],
    answers: [],
    attachments: [],
  };
}

function makeApprovalCard(): QuestionCard {
  return {
    requestId: "ask-att-3",
    status: "pending",
    replaced: false,
    questions: [
      {
        header: "Approval",
        question: "Allow running deploy?",
        options: [
          { label: "Approve", decision: "allow" },
          { label: "Decline", decision: "refuse" },
        ],
        multiSelect: false,
      },
    ],
    answers: [],
    attachments: [],
  };
}

test("answerFor accepts image-only, text+image, and non-image file attachments on free-text questions", () => {
  const prompt = makeFreeTextCard().questions[0]!;
  expect(answerFor(prompt, { typed: "", checked: [], highlighted: 0, attachments: [IMG_TOKEN] })).toEqual({
    header: "Reference",
    attachments: [IMG_TOKEN],
  });
  expect(
    answerFor(prompt, { typed: "Use this layout", checked: [], highlighted: 0, attachments: [IMG_TOKEN, PDF_TOKEN] }),
  ).toEqual({
    header: "Reference",
    text: `Use this layout\n\n${PDF_TOKEN}`,
    attachments: [IMG_TOKEN],
  });
  expect(answerFor(prompt, { typed: "", checked: [], highlighted: 0, attachments: [PDF_TOKEN] })).toEqual({
    header: "Reference",
    text: PDF_TOKEN,
  });
});

test("answerFor attaches images alongside choices and rejects attachments on approval prompts", () => {
  const choicePrompt = makeChoiceCard().questions[0]!;
  expect(answerFor(choicePrompt, { typed: "", checked: [], highlighted: 1, attachments: [IMG_TOKEN] })).toEqual({
    header: "Direction",
    choices: ["Dense"],
    attachments: [IMG_TOKEN],
  });
  const approvalPrompt = makeApprovalCard().questions[0]!;
  expect(answerFor(approvalPrompt, { typed: "", checked: [], highlighted: 0, attachments: [IMG_TOKEN] })).toBeNull();
});

test("formatReviseFeedbackAnswer and answerText preserve image attachments", () => {
  const revised = formatReviseFeedbackAnswer("Review", "Revise", "Match spacing", [IMG_TOKEN]);
  expect(revised).toEqual({
    header: "Review",
    text: "Revise：Match spacing",
    attachments: [IMG_TOKEN],
  });
  expect(answerText({ header: "Reference", attachments: [IMG_TOKEN, IMG_TOKEN_2] })).toBe("mockup.png、detail.webp");
  expect(answerText({ header: "Reference", text: "See attached", attachments: [IMG_TOKEN] })).toBe(
    "See attached · mockup.png",
  );
});

test("sameQuestionCard compares answer attachments and createQuestionSession forwards attachments", () => {
  const base = makeFreeTextCard();
  const a1: QuestionCard = { ...base, status: "answered", answers: [{ header: "Reference", attachments: [IMG_TOKEN] }] };
  const a2: QuestionCard = { ...base, status: "answered", answers: [{ header: "Reference", attachments: [IMG_TOKEN_2] }] };
  expect(sameQuestionCard(a1, a2)).toBe(false);

  const delivered: QuestionAnswer[][] = [];
  let cleared = 0;
  const session = createQuestionSession(
    makeFreeTextCard(),
    async (answers) => {
      delivered.push([...answers]);
    },
    async () => {},
    {
      takeAttachments: () => ({
        ok: true,
        tokens: [IMG_TOKEN],
        clear: () => {
          cleared += 1;
        },
      }),
    },
  );
  expect(session.submit("")).toBe(true);
  expect(cleared).toBe(1);
  expect(delivered).toEqual([[{ header: "Reference", attachments: [IMG_TOKEN] }]]);
});


test("submitStagePortalDraft never steals or clears MAIN_ATTACHMENT_SCOPE when answering AskUser", async () => {
  setPendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE, [
    {
      id: "main-shot",
      fileName: "main-shot.png",
      mimeType: "image/png",
      sizeBytes: 240,
      uploading: false,
      token: IMG_TOKEN_2,
    },
  ]);
  const calls: Array<{ typed: string; attachments?: readonly string[] }> = [];
  let clearedDraft = 0;
  const session = {
    collapsed: () => false,
    submit: (typed: string, attachments?: readonly string[]) => {
      calls.push({ typed, attachments });
      return true;
    },
  };
  const ok = await submitStagePortalDraft({
    targetView: { kind: "coordinator" },
    draftScope: "coordinator",
    words: "合并到主干",
    canSend: true,
    running: false,
    sending: false,
    question: session,
    quickQuestion: true,
    quote: null,
    voice: { consumeLastVoiceText: () => null },
    clearDraft: () => {
      clearedDraft += 1;
    },
    sendAndEmpty: async () => false,
  });
  expect(ok).toBe(true);
  expect(calls).toEqual([{ typed: "合并到主干", attachments: undefined }]);
  expect(clearedDraft).toBe(1);
  expect(pendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE).map((a) => a.id)).toEqual(["main-shot"]);
  setPendingAttachmentsFor(MAIN_ATTACHMENT_SCOPE, []);
});

test("decoupled AskUser step attachment scopes never pollute main composer and survive prev/next until final submit", async () => {
  resetQuestionSessionStore();
  const mainScope = "main";
  const requestId = "ask-decoupled-1";
  const s0 = askAttachmentScope(requestId, 0);
  const s1 = askAttachmentScope(requestId, 1);
  setPendingAttachmentsFor(mainScope, [
    { id: "main-1", fileName: "main.png", mimeType: "image/png", sizeBytes: 10, uploading: false, token: IMG_TOKEN_2 },
  ]);
  setPendingAttachmentsFor(s0, [
    { id: "ask-0", fileName: "mockup.png", mimeType: "image/png", sizeBytes: 10, uploading: false, token: IMG_TOKEN },
  ]);

  const delivered: QuestionAnswer[][] = [];
  const card: QuestionCard = {
    requestId,
    status: "pending",
    replaced: false,
    questions: [
      { header: "第一题", question: "附截图说明", options: [], multiSelect: false },
      { header: "第二题", question: "选一个方案", options: [{ label: "A" }, { label: "B" }], multiSelect: false },
    ],
    answers: [],
    attachments: [],
  };
  const session = createQuestionSession(card, async (answers) => {
    delivered.push([...answers]);
  });

  // Submitting step 0 advances to step 1 without clearing step 0's attachment or touching main composer.
  expect(session.submit("第一题回复")).toBe(true);
  expect(session.step()).toBe(1);
  expect(pendingAttachmentsFor(s0)).toHaveLength(1);
  expect(pendingAttachmentsFor(mainScope)).toHaveLength(1);

  // Going back restores step 0's draft & attachment scope remains intact.
  session.goTo(0);
  expect(session.draft()).toBe("第一题回复");
  expect(pendingAttachmentsFor(s0)).toHaveLength(1);

  session.goTo(1);
  setPendingAttachmentsFor(s1, [
    { id: "ask-1", fileName: "detail.webp", mimeType: "image/webp", sizeBytes: 10, uploading: false, token: IMG_TOKEN_2 },
  ]);
  session.pick(1);
  await new Promise<void>((resolve) => setTimeout(resolve, 10));

  expect(delivered).toEqual([
    [
      { header: "第一题", text: "第一题回复", attachments: [IMG_TOKEN] },
      { header: "第二题", choices: ["B"], attachments: [IMG_TOKEN_2] },
    ],
  ]);
  expect(pendingAttachmentsFor(s0)).toEqual([]);
  expect(pendingAttachmentsFor(s1)).toEqual([]);
  expect(pendingAttachmentsFor(mainScope)).toHaveLength(1);
  setPendingAttachmentsFor(mainScope, []);
  resetQuestionSessionStore();
});
