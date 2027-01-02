import { expect, test } from "nsh/test";
import { installShare } from "../src/features/shell/InstallProgressLine";
import { approvalOf } from "../src/lib/approval";
import { groupOarRecords } from "../src/lib/work-trace";
import { FEATURES } from "./map";
import { visit } from "./walk";
import { ASKED } from "./world-runtime";

const at = (id: string, network: NonNullable<Parameters<typeof visit>[1]>["network"] = {}) =>
  visit(FEATURES.find((one) => one.id === id)!, { network });
const MODEL = { "PUT *chief/threads/*/model": { status: 200, body: {} } };
type App = Awaited<ReturnType<typeof at>>;
const sent = (app: App, method: string, path: RegExp) =>
  app
    .requests()
    .filter((r) => r.method === method && path.test(r.url))
    .map((r) => JSON.parse(String(r.body)));

test("Fast is kept with the conversation's model, and turning it off sends that too", async () => {
  const app = await at("model-fast", MODEL);
  await app.press("model-picker-fast-toggle");
  await app.waitFor("model-fast-indicator");
  await app.waitUntil(() => sent(app, "PUT", /\/model$/).length === 1);
  await app.press("model-picker-fast-toggle");
  await app.waitUntil(() => sent(app, "PUT", /\/model$/).length === 2);
  expect(sent(app, "PUT", /\/model$/).map((body) => body.model.serviceTier)).toEqual(["fast", null]);
});

test("what a level is for shows when the pointer rests on it, not under the levels", async () => {
  const app = await at("model-fast", MODEL);
  const words = "很快回答，适合小改动和提问";
  expect(app.shows(words)).toBe(false);
  await app.hover("effort-option-low");
  await app.waitUntil(() => app.shows(words));
});

test("a source that reports no tiers and no descriptions looks as before, and nothing extra is sent", async () => {
  const app = await at("model-picker", MODEL);
  expect(app.shows("model-picker-fast-toggle")).toBe(false);
  await app.press("effort-option-low");
  await app.waitUntil(() => sent(app, "PUT", /\/model$/).length === 1);
  expect("serviceTier" in sent(app, "PUT", /\/model$/)[0].model).toBe(false);
});

const PANEL = "id:task-thread-tab-t-run >> ";

test("an approval is answered with the runtime's own choice and then says which one", async () => {
  const app = await at("task-approval", { "POST *approvals/ap-1": { status: 200, body: { ok: true } } });
  expect(app.shows("pnpm db:migrate --target production")).toBe(true);
  await app.press(`${PANEL}question-option-2`);
  await app.waitUntil(() => !app.shows(`${PANEL}question-panel`));
  expect(sent(app, "POST", /oar-t-run\/approvals\/ap-1$/)).toEqual([{ kind: "option", optionId: "always" }]);
  await app.press(`${PANEL}question-receipt-toggle-ap-1`);
  await app.waitFor("这个任务里都允许");
});

test("refusing sends the runtime's own refusal while Escape stays locked", async () => {
  const app = await at("task-approval", { "POST *approvals/ap-1": { status: 200, body: { ok: true } } });
  expect(app.shows(`${PANEL}question-dismiss`)).toBe(false);
  await app.keyboard.press("escape");
  expect(sent(app, "POST", /approvals\/ap-1$/).length).toBe(0);
  await app.press(`${PANEL}question-option-3`);
  await app.waitUntil(() => sent(app, "POST", /approvals\/ap-1$/).length === 1);
  expect(sent(app, "POST", /approvals\/ap-1$/)).toEqual([{ kind: "option", optionId: "no" }]);
});

test("an approval that could not be delivered comes back", async () => {
  const app = await at("task-approval", { "POST *approvals/ap-1": { status: 409, body: { error: "the run has ended" } } });
  await app.press(`${PANEL}question-answer`);
  await app.waitUntil(() => app.texts().join(" ").includes("没有送到"));
  await app.waitFor(`${PANEL}question-panel`);
});

test("the Coordinator's conversation asks in the same panel, names the task, and requires explicit choice", async () => {
  const app = await at("main-approval", { "POST *": { status: 200, body: {} } });
  expect(app.texts().join("")).toContain("Safari 里点不动的登录按钮」需要你同意");
  expect(app.shows("question-dismiss")).toBe(false);
  await app.press("question-option-2");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && String(r.body).includes("不执行")));
});

test("an answer in the records settles the approval, and an approval without choices stays a line", () => {
  const row = (oarSeq: number, payload: Record<string, unknown>) => ({
    sessionId: "s",
    runEpoch: 1,
    oarSeq,
    globalSeq: oarSeq,
    at: 1,
    kind: "approval",
    payload,
  });
  const items = groupOarRecords(
    [row(1, ASKED), row(2, { stage: "answered", requestId: "ap-1", answerLabel: "拒绝" })] as never,
    true,
  );
  expect(items.map((item) => item.approval?.answered)).toEqual(["拒绝"]);
  expect(approvalOf("s", { requestId: "ap-1" })).toBe(undefined);
});

test("a limit reset is only spent after a yes, the one that ends first", async () => {
  const app = await at("limit-reset", { "POST *limit-reset": { status: 200, body: { ok: true } } });
  expect(app.texts().join(" ")).toContain("可重置额度 2 次");
  let answer = "取消";
  app.onDialog(() => answer);
  await app.press("limit-reset-use-acc-codex-1");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(sent(app, "POST", /limit-reset$/).length).toBe(0);
  answer = "用掉一次";
  await app.press("limit-reset-use-acc-codex-1");
  await app.waitUntil(() => sent(app, "POST", /limit-reset$/).length === 1);
  const [body] = sent(app, "POST", /accounts\/codex\/acc-codex-1\/limit-reset$/);
  expect(body.resetId).toBe("rs-1");
  expect(body.idempotencyKey.length > 20).toBe(true);
});

test("an account without limit resets shows no row for them", async () => {
  const app = await at("settings-models");
  expect(app.shows("limit-reset-acc-codex-1")).toBe(false);
});

test("an install shows how far it is in the row it already had, and cannot be started twice", async () => {
  const [before, app] = [await at("machine-page"), await at("install-progress")];
  expect(app.shows("74%")).toBe(true);
  expect(app.accessibility("install-progress-codex")?.label).toContain("40\u00a0MB / 84\u00a0MB");
  expect(app.accessibility("machine-update-codex")?.disabled).toBe(true);
  for (const id of ["machine-runtime-codex", "machine-runtime-claude"]) expect(app.layout(id)).toEqual(before.layout(id));
  expect(app.layout("machine-update-codex")).toEqual(before.layout("machine-update-codex"));
});

test("the bar counts finished stages and the part of the present one", () => {
  const step = { stageIndex: 1, totalStages: 2, step: "x", phase: "progress" as const };
  expect(installShare({ ...step, unit: "bytes", completed: 1, total: 2 })).toBe(0.75);
  expect(installShare({ ...step, unit: "percent", completed: 50 })).toBe(0.75);
  expect(installShare({ ...step, phase: "started" })).toBe(0.5);
  expect(installShare({ ...step, phase: "completed" })).toBe(1);
});
