import { computed, signal } from "nsh";
import { expect, test } from "nsh/test";
import { createQuestionSession, resetQuestionSessionStore } from "../src/features/conversation/QuestionPanel";
import { mentionPieces, mentionsAsText } from "../src/lib/mentions";
import {
  parseWorkerQuestionAnswer,
  type QuestionAttachment,
  type QuestionCard,
  questionAttachmentsForPrompt,
  questionAttachmentsUncitedAcrossCard,
  questionCardOf,
  questionHasPerQuestionAttachments,
  questionTextWithInlineAttachments,
  questionUnboundCardAttachments,
  sameQuestionCard,
} from "../src/lib/pending-question";

const PROTO: QuestionAttachment = {
  attachmentId: "att-proto",
  key: "team/att-proto.html",
  label: "favorite-models-ui-prototype.html",
  ext: "html",
  mimeType: "text/html",
  seq: 1,
};

const NOTES: QuestionAttachment = {
  attachmentId: "att-notes",
  key: "team/att-notes.md",
  label: "notes.md",
  ext: "md",
  mimeType: "text/markdown",
};

function makeCard(overrides: Partial<QuestionCard> = {}): QuestionCard {
  return {
    requestId: "ask-1",
    status: "pending",
    replaced: false,
    questions: [
      { header: "UI", question: "看过上方设计稿了吗？", options: [{ label: "通过" }, { label: "微调" }], multiSelect: false },
      { header: "拆分", question: "按什么粒度拆分 [notes.md](attachment:att-notes)？", options: [{ label: "整包" }, { label: "拆分" }], multiSelect: false },
      { header: "补全", question: "是否一并对齐？", options: [{ label: "是" }, { label: "否" }], multiSelect: false },
    ],
    answers: [],
    attachments: [],
    ...overrides,
  };
}

function nextSeed(seed: number): number {
  return (seed * 1664525 + 1013904223) >>> 0;
}

test("sameQuestionCard detects attachment and metadata updates while matching identical cards", () => {
  const base = makeCard();
  expect(sameQuestionCard(base, makeCard())).toBe(true);
  expect(sameQuestionCard(base, makeCard({ attachments: [PROTO] }))).toBe(false);
  expect(sameQuestionCard(makeCard({ attachments: [PROTO] }), makeCard({ attachments: [{ ...PROTO, seq: 2 }] }))).toBe(false);
  expect(sameQuestionCard(base, makeCard({ status: "answered" }))).toBe(false);
  expect(sameQuestionCard(base, null)).toBe(false);
  expect(sameQuestionCard(null, null)).toBe(true);
});

test("questionAttachmentsUncitedAcrossCard omits inline-cited attachments across all questions", () => {
  const card = makeCard({ attachments: [PROTO, NOTES] });
  expect(questionAttachmentsUncitedAcrossCard(card).map((a) => a.attachmentId)).toEqual(["att-proto"]);
});

test("questionTextWithInlineAttachments appends uncited chips inline and round-trips safely", () => {
  expect(questionTextWithInlineAttachments("Approve?", [])).toBe("Approve?");
  expect(questionTextWithInlineAttachments("Approve this UI design?", [PROTO])).toBe(
    "Approve this UI design? [favorite-models-ui-prototype.html](attachment:att-proto)",
  );
  expect(questionTextWithInlineAttachments("看过上方设计稿了吗？", [PROTO])).toBe(
    "看过上方设计稿了吗？ [favorite-models-ui-prototype.html](attachment:att-proto)",
  );
  expect(questionTextWithInlineAttachments("Line 1\nLine 2\n  ", [PROTO, NOTES])).toBe(
    "Line 1\nLine 2 [favorite-models-ui-prototype.html](attachment:att-proto) [notes.md](attachment:att-notes)",
  );
  expect(questionTextWithInlineAttachments("   ", [PROTO])).toBe(
    "[favorite-models-ui-prototype.html](attachment:att-proto)",
  );

  const tricky: QuestionAttachment = {
    attachmentId: "att (1) %x",
    key: "team/tricky.html",
    label: "a]b\\c\nd.html",
    ext: "html",
  };
  const merged = questionTextWithInlineAttachments("Check?", [tricky]);
  const pieces = mentionPieces(merged);
  expect(pieces).toEqual([
    { text: "Check? " },
    { mention: { kind: "attachment", id: "att (1) %x", label: "a]b\\c d.html" } },
  ]);
  expect(mentionsAsText(merged)).toBe("Check? a]b\\c d.html");

  const card = makeCard({ attachments: [PROTO, NOTES] });
  const uncited = questionAttachmentsUncitedAcrossCard(card);
  const firstLine = questionTextWithInlineAttachments(card.questions[0]!.question, uncited);
  expect(firstLine).toBe(
    "看过上方设计稿了吗？ [favorite-models-ui-prototype.html](attachment:att-proto)",
  );
  expect(firstLine).not.toContain("att-notes");
});

test("seeded interleaving preserves collapsed state, step, and late attachments on same requestId and resets on new requestId", () => {
  let seed = 0x20261229;
  const delivered: string[] = [];
  let currentCard = makeCard({ requestId: "req-1", attachments: [] });
  const cardSig = signal(currentCard);

  const cardId = computed(() => cardSig().requestId);
  const sessionComp = computed(() => {
    const id = cardId();
    return createQuestionSession(() => cardSig(), async () => {
      delivered.push(id);
    });
  });

  const sync = (next: QuestionCard) => {
    currentCard = next;
    cardSig.set(next);
    return sessionComp();
  };

  let session = sync(currentCard);
  let expectedCollapsed = false;
  let expectedStep = 0;

  for (let i = 0; i < 60; i += 1) {
    seed = nextSeed(seed);
    const op = seed % 5;
    if (op === 0) {
      expectedCollapsed = !expectedCollapsed;
      session.setCollapsed(expectedCollapsed);
    } else if (op === 1) {
      expectedStep = (expectedStep + 1) % currentCard.questions.length;
      session.goTo(expectedStep);
    } else if (op === 2) {
      const nextAtts = currentCard.attachments.length === 0 ? [PROTO] : [PROTO, { ...NOTES, label: `notes-${i}.md` }];
      const nextSession = sync(makeCard({ requestId: currentCard.requestId, attachments: nextAtts }));
      expect(nextSession).toBe(session);
      expect(nextSession.collapsed()).toBe(expectedCollapsed);
      expect(nextSession.step()).toBe(expectedStep);
      expect(nextSession.card.attachments.map((a) => a.attachmentId)).toEqual(nextAtts.map((a) => a.attachmentId));
      session = nextSession;
    } else if (op === 3) {
      // Simulate server stamping metadata update on the same requestId without altering attachments.
      const nextSession = sync(makeCard({ requestId: currentCard.requestId, attachments: currentCard.attachments, replaced: i % 2 === 0 }));
      expect(nextSession).toBe(session);
      expect(nextSession.collapsed()).toBe(expectedCollapsed);
      expect(nextSession.step()).toBe(expectedStep);
    } else if (op === 4) {
      const newId = `req-${i + 2}`;
      const nextSession = sync(makeCard({ requestId: newId, attachments: [] }));
      expect(nextSession).not.toBe(session);
      expect(nextSession.collapsed()).toBe(false);
      expect(nextSession.step()).toBe(0);
      session = nextSession;
      expectedCollapsed = false;
      expectedStep = 0;
    }
  }
  expect(delivered).toEqual([]);
});

test("questionCardOf parses per-question attachments and questionAttachmentsForPrompt isolates bindings per question with legacy fallback", () => {
  const PROTO_B: QuestionAttachment = {
    attachmentId: "att-proto-b",
    key: "team/att-proto-b.html",
    label: "palette-prototype.html",
    ext: "html",
    mimeType: "text/html",
  };
  const card = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-per-q",
    status: "pending",
    questions: [
      { header: "Q1", question: "Layout?", options: [{ label: "A" }], attachments: [PROTO] },
      { header: "Q2", question: "Palette?", options: [{ label: "B" }], attachments: [PROTO_B] },
      { header: "Q3", question: "Ship?", options: [{ label: "Yes" }] },
    ],
    answers: [],
    attachments: [PROTO, PROTO_B, NOTES],
  });
  expect(card).not.toBeNull();
  expect(questionHasPerQuestionAttachments(card!)).toBe(true);
  expect(questionAttachmentsForPrompt(card!, 0).map((a) => a.attachmentId)).toEqual(["att-proto"]);
  expect(questionUnboundCardAttachments(card!).map((a) => a.attachmentId)).toEqual(["att-notes"]);
  expect(questionAttachmentsForPrompt(card!, 1).map((a) => a.attachmentId)).toEqual(["att-proto-b"]);
  expect(questionAttachmentsForPrompt(card!, 2).map((a) => a.attachmentId)).toEqual([]);

  const legacy = makeCard({ attachments: [PROTO, NOTES] });
  expect(questionHasPerQuestionAttachments(legacy)).toBe(false);
  expect(questionAttachmentsForPrompt(legacy, 0).map((a) => a.attachmentId)).toEqual(["att-proto"]);
  expect(questionAttachmentsForPrompt(legacy, 1).map((a) => a.attachmentId)).toEqual([]);

  const updated = questionCardOf({
    kind: "ask_user_question",
    requestId: "ask-per-q",
    status: "pending",
    questions: [
      { header: "Q1", question: "Layout?", options: [{ label: "A" }], attachments: [{ ...PROTO, seq: 2 }] },
      { header: "Q2", question: "Palette?", options: [{ label: "B" }], attachments: [PROTO_B] },
      { header: "Q3", question: "Ship?", options: [{ label: "Yes" }] },
    ],
    answers: [],
    attachments: [PROTO, PROTO_B, NOTES],
  });
  expect(sameQuestionCard(card, updated)).toBe(false);
});

test("multi-question dismiss skips only the current question and cancels only when all are skipped", async () => {
  resetQuestionSessionStore();
  const delivered: unknown[] = [];
  let cancelled = 0;
  const card = makeCard({ requestId: "ask-partial" });
  const session = createQuestionSession(
    card,
    async (answers) => {
      delivered.push(answers);
    },
    async () => {
      cancelled += 1;
    },
  );

  // Answer Q1 -> moves to Q2
  session.pick(0);
  expect(session.step()).toBe(1);
  expect(delivered.length).toBe(0);
  expect(cancelled).toBe(0);

  // Skip Q2 -> must NOT cancel; must advance to Q3
  session.dismiss();
  expect(cancelled).toBe(0);
  expect(delivered.length).toBe(0);
  expect(session.step()).toBe(2);
  expect(session.skippedStep(1)).toBe(true);

  // Go back to Q2 and confirm skipped state persists until answered
  session.goTo(1);
  expect(session.skippedStep(1)).toBe(true);
  expect(session.answeredStep(1)).toBe(false);

  // Move to Q3 and answer -> submits Q1 + skipped Q2 + Q3 without calling cancel
  session.goTo(2);
  session.pick(0);
  await Promise.resolve();
  expect(cancelled).toBe(0);
  expect(delivered).toEqual([
    [
      { header: "UI", choices: ["通过"] },
      { header: "拆分", skipped: true },
      { header: "补全", choices: ["是"] },
    ],
  ]);

  // Skipping every single question in a multi-question card falls back to cancel()
  const deliveredAll: unknown[] = [];
  let cancelledAll = 0;
  const skipAllSession = createQuestionSession(
    makeCard({ requestId: "ask-skip-all" }),
    async (answers) => {
      deliveredAll.push(answers);
    },
    async () => {
      cancelledAll += 1;
    },
  );
  skipAllSession.dismiss();
  expect(skipAllSession.step()).toBe(1);
  expect(cancelledAll).toBe(0);
  skipAllSession.dismiss();
  expect(skipAllSession.step()).toBe(2);
  expect(cancelledAll).toBe(0);
  skipAllSession.dismiss();
  await Promise.resolve();
  expect(deliveredAll).toEqual([]);
  expect(cancelledAll).toBe(1);
  resetQuestionSessionStore();
});

test("sameQuestionCard detects skipped flag differences", () => {
  const a = makeCard({
    status: "answered",
    answers: [{ header: "UI", skipped: true }],
  });
  const b = makeCard({
    status: "answered",
    answers: [{ header: "UI", choices: ["通过"] }],
  });
  expect(sameQuestionCard(a, b)).toBe(false);
  expect(
    sameQuestionCard(a, makeCard({ status: "answered", answers: [{ header: "UI", skipped: true }] })),
  ).toBe(true);
});

test("prev/next preserves typed drafts, picked option badges, and parseWorkerQuestionAnswer parses multi-line replies and attachments", () => {
  resetQuestionSessionStore();
  const card = makeCard({ requestId: "ask-persist-round2" });
  const session = createQuestionSession(card, async () => {});
  session.setDraft("我的第一题自定义答案");
  session.goTo(1);
  expect(session.draft()).toBe("");
  session.goTo(0);
  expect(session.draft()).toBe("我的第一题自定义答案");

  session.pick(1);
  expect(session.step()).toBe(1);
  session.goTo(0);
  expect(session.pickedOption()).toBe(1);
  expect(session.answeredStep(0)).toBe(true);

  const raw = [
    "The owner answered the question that paused this work.",
    "- 方案: 选择哪一版？",
    "  Answer: 方案 A",
    "  第二行补充说明",
    "  ![shot.png](attachment:team1/att-1.png)",
    "- 范围: 是否包含移动端？",
    "  Answer: 暂时不包含",
    "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.",
  ].join("\n");
  expect(parseWorkerQuestionAnswer(raw)).toEqual({
    items: [
      {
        header: "方案",
        question: "选择哪一版？",
        answer: "方案 A\n第二行补充说明\n![shot.png](attachment:team1/att-1.png)",
      },
      {
        header: "范围",
        question: "是否包含移动端？",
        answer: "暂时不包含",
      },
    ],
  });
  expect(parseWorkerQuestionAnswer("普通用户消息，不应解析为 Q/A")).toBeNull();
  resetQuestionSessionStore();
});

test("a card that is drawn again shows the ticks of an answered step, and no revision that was sent", async () => {
  resetQuestionSessionStore();
  const card = makeCard({
    requestId: "ask-drawn-again",
    questions: [
      { header: "范围", question: "做哪些？", options: [{ label: "A" }, { label: "B" }], multiSelect: true },
      { header: "时间", question: "何时？", options: [{ label: "今天" }, { label: "明天" }], multiSelect: false },
    ],
  });
  const draw = () => createQuestionSession(card, async () => {});
  const first = draw();
  first.submit();
  first.goTo(0);
  expect(first.checked()).toEqual(["A"]);
  expect(draw().checked()).toEqual(["A"]);

  const revised = draw();
  revised.startRevise("修改");
  revised.submit("换一种说法");
  await new Promise((resolve) => setTimeout(resolve, 0));
  revised.move(1);
  expect(draw().reviseLabel()).toBe(null);
  resetQuestionSessionStore();
});
