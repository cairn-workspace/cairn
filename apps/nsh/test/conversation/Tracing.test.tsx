import { expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import type { TracingSettings } from "../../../../packages/shared/src/tools/tracing-settings";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const PATH = "api/teams/team-demo/tracing";
const EMPTY: TracingSettings = { managedByEnvironment: false, enabled: false, service: "langfuse", address: null, publicKey: null, hasKey: false, headerNames: [], lastDelivery: null };
const SAVED: TracingSettings = { ...EMPTY, address: "https://langfuse.test", publicKey: "pk-lf-1", hasKey: true };
const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");
const page = (body: TracingSettings) => ({ [`GET *${PATH}`]: { status: 200, body } });

async function start(network: Network, platform: "macos" | "windows" = "macos") {
  const app = await open("../../App.tsx", {
    platform,
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: { teamId: "team-demo", user: { id: "u1", name: "Alex Chen" }, projects: [], todos: [] } },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.press("settings-nav-tracing");
  return app;
}

test("the switch waits for a connection, and saving one leaves it off", async () => {
  const sent: unknown[] = [];
  const app = await start({
    ...page(EMPTY),
    [`PUT *${PATH}`]: (request) => {
      sent.push(bodyOf(request));
      return { status: 200, body: SAVED };
    },
  }, "windows");
  await app.waitFor("tracing-connect");
  expect(app.enabled("tracing-enabled")).toBe(false);
  expect(app.shows("先连接一个服务")).toBe(true);
  expect(app.shows("消息原文、模型的回答、工具的输入和输出")).toBe(true);

  await app.press("tracing-connect");
  await app.waitFor("tracing-address");
  await app.type("tracing-address", "langfuse.test");
  await app.type("tracing-public-key", "pk-lf-1");
  await app.type("tracing-key", "sk-lf-1");
  expect(app.enabled("tracing-sheet-confirm")).toBe(false);
  await app.clear("tracing-address");
  await app.type("tracing-address", "https://langfuse.test");
  expect(app.enabled("tracing-sheet-confirm")).toBe(true);
  await app.press("tracing-sheet-confirm");
  await app.waitUntil(() => !app.shows("tracing-sheet"));
  expect(sent).toEqual([{ connection: { service: "langfuse", address: "https://langfuse.test", publicKey: "pk-lf-1", key: "sk-lf-1" } }]);
  expect(app.enabled("tracing-enabled")).toBe(true);
});

test("the switch turns sending on and the page then shows the last delivery", async () => {
  const sent: unknown[] = [];
  let now: TracingSettings = SAVED;
  const app = await start({
    [`GET *${PATH}`]: () => ({ status: 200, body: now }),
    [`PUT *${PATH}`]: (request) => {
      sent.push(bodyOf(request));
      now = { ...SAVED, enabled: true };
      return { status: 200, body: now };
    },
  });
  await app.waitFor("tracing-enabled");
  expect(app.shows("最近一次发送")).toBe(false);
  await app.nativeEvent("tracing-enabled", "change", { checked: true });
  await app.waitUntil(() => app.shows("还没有发送过，下一次对话后会显示"));
  expect(sent).toEqual([{ enabled: true }]);
  now = { ...now, lastDelivery: { at: Date.now(), error: "Unauthorized" } };
  await app.waitUntil(() => app.shows("没有送达：Unauthorized"), { timeout: 9000 });
});

test("a saved key stays for the same host and is asked for again on another", async () => {
  const app = await start(page(SAVED));
  await app.waitFor("tracing-connect");
  await app.press("tracing-connect");
  await app.waitFor("tracing-key");
  expect(app.value("tracing-key") ?? "").toBe("");
  expect(app.shows("密钥已保存")).toBe(true);
  expect(app.enabled("tracing-sheet-confirm")).toBe(false);
  await app.clear("tracing-address");
  await app.type("tracing-address", "https://other.test");
  expect(app.shows("密钥已保存")).toBe(false);
  expect(app.enabled("tracing-sheet-confirm")).toBe(false);
  await app.type("tracing-key", "sk-lf-2");
  expect(app.enabled("tracing-sheet-confirm")).toBe(true);
});

test("the connection test says why it failed, and what 127.0.0.1 means", async () => {
  const app = await start({
    ...page(EMPTY),
    [`POST *${PATH}/test`]: { status: 200, body: { ok: false, latencyMs: 3, problem: "unreachable", detail: "ECONNREFUSED" } },
  });
  await app.waitFor("tracing-connect");
  await app.press("tracing-connect");
  await app.waitFor("tracing-address");
  await app.type("tracing-address", "http://127.0.0.1:3000");
  expect(app.shows("这里指运行 Cairn 服务端的那台电脑")).toBe(true);
  await app.type("tracing-public-key", "pk");
  await app.type("tracing-key", "sk");
  await app.press("tracing-test");
  await app.waitFor("tracing-test-result");
});

test("another service takes an address and optional headers", async () => {
  const sent: unknown[] = [];
  const app = await start({
    ...page(EMPTY),
    [`PUT *${PATH}`]: (request) => {
      sent.push(bodyOf(request));
      return { status: 200, body: { ...EMPTY, service: "otlp", address: "https://otlp.test", hasKey: true, headerNames: ["x-key"] } };
    },
  });
  await app.waitFor("tracing-connect");
  await app.press("tracing-connect");
  await app.waitFor("tracing-service");
  await app.press("tracing-service");
  expect(app.menu()?.map((entry) => entry.label)).toEqual(["Langfuse", "其他（OTLP）"]);
  await app.chooseMenuItem("其他（OTLP）");
  expect(app.shows("tracing-public-key")).toBe(false);
  await app.type("tracing-address", "https://otlp.test");
  expect(app.enabled("tracing-sheet-confirm")).toBe(true);
  await app.type("tracing-key", "x-key=abc");
  await app.press("tracing-sheet-confirm");
  await app.waitUntil(() => !app.shows("tracing-sheet"));
  expect(sent).toEqual([{ connection: { service: "otlp", address: "https://otlp.test", key: "x-key=abc" } }]);
  expect(app.shows("tracing-open")).toBe(false);
});

test("what the server environment sets can only be looked at", async () => {
  const app = await start(page({ ...SAVED, publicKey: null, managedByEnvironment: true, enabled: true }), "windows");
  await app.waitFor("tracing-enabled");
  expect(app.enabled("tracing-enabled")).toBe(false);
  expect(app.shows("tracing-connect")).toBe(false);
  expect(app.shows("由服务端的环境变量 CAIRN_OTEL_ENDPOINT 设置，去掉它才能在这里改")).toBe(true);
});

test("an older server says it does not know the page yet", async () => {
  const app = await start({ [`GET *${PATH}`]: { status: 404, body: { error: "not found" } } });
  await app.waitFor("tracing-load-error");
});
