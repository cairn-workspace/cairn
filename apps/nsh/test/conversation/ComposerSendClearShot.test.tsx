import { deflateSync } from "zlib";
import { expect, type OpenOptions, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, data])), 0);
  return Buffer.concat([len, head, data, crc]);
}

function makeDemoScreenshotPng(width = 96, height = 64): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const i = row + 1 + x * 4;
      let r = 244;
      let g = 245;
      let b = 248;
      if (y < 10) {
        r = 228; g = 232; b = 238;
        if (x >= 6 && x <= 10 && y >= 3 && y <= 7) { r = 239; g = 96; b = 88; }
        else if (x >= 14 && x <= 18 && y >= 3 && y <= 7) { r = 245; g = 189; b = 68; }
        else if (x >= 22 && x <= 26 && y >= 3 && y <= 7) { r = 74; g = 197; b = 94; }
      } else if (x < 24) {
        r = 235; g = 238; b = 244;
        if (y >= 18 && y <= 24 && x >= 4 && x <= 20) { r = 45; g = 108; b = 223; }
      } else if (x >= 32 && x <= 86 && y >= 18 && y <= 34) {
        r = 255; g = 255; b = 255;
      } else if (x >= 32 && x <= 74 && y >= 40 && y <= 54) {
        r = 56; g = 152; b = 132;
      }
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = 255;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Uint8Array(
    Buffer.concat([
      sig,
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", deflateSync(raw)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const DEMO_PNG = makeDemoScreenshotPng();

const DEMO_SCREENSHOT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="384" height="240" viewBox="0 0 384 240">
  <rect width="384" height="240" rx="16" fill="#f4f5f8"/>
  <rect width="384" height="36" rx="16" fill="#e6e9ef"/>
  <rect y="20" width="384" height="16" fill="#e6e9ef"/>
  <circle cx="20" cy="18" r="5" fill="#ef6058"/>
  <circle cx="36" cy="18" r="5" fill="#f5bd44"/>
  <circle cx="52" cy="18" r="5" fill="#4ac55e"/>
  <rect x="0" y="36" width="92" height="204" fill="#eceff4"/>
  <rect x="14" y="54" width="64" height="18" rx="6" fill="#2d6cdf" opacity="0.18"/>
  <rect x="20" y="60" width="44" height="6" rx="3" fill="#2d6cdf"/>
  <rect x="14" y="82" width="52" height="10" rx="5" fill="#c7ced8"/>
  <rect x="14" y="100" width="58" height="10" rx="5" fill="#c7ced8"/>
  <rect x="116" y="58" width="242" height="80" rx="12" fill="#ffffff" stroke="#dde1e7"/>
  <rect x="134" y="76" width="118" height="10" rx="5" fill="#1f2937" opacity="0.8"/>
  <rect x="134" y="96" width="190" height="8" rx="4" fill="#9ca3af" opacity="0.6"/>
  <rect x="134" y="112" width="154" height="8" rx="4" fill="#9ca3af" opacity="0.45"/>
  <rect x="116" y="156" width="160" height="58" rx="12" fill="#389884"/>
  <rect x="134" y="176" width="92" height="10" rx="5" fill="#ffffff" opacity="0.9"/>
  <rect x="134" y="194" width="64" height="6" rx="3" fill="#ffffff" opacity="0.65"/>
</svg>`;

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", icon: "flask-conical", color: "teal" }],
  todos: [
    {
      id: "t1",
      title: "页面排版重排与空内容清理",
      projectId: "p1",
      section: "working",
      phase: "building",
      oarSessionId: "oar-t1",
      execution: { runtime: "claude", modelId: "claude-sonnet-4-6", machineId: "m1" },
    },
  ],
  machines: [{ id: "m1", name: "Studio", kind: "local", online: true }],
  chiefThreads: [
    { id: "chief-1", projectId: null, title: "Coordinator", pending: [] },
    { id: "chief-p1", projectId: "p1", title: "cairn", pending: [] },
  ],
  coordinatorChief: { threadId: "chief-1" },
};

const FEEDBACK_LIST_TEXT = [
  "还有提交反馈的问题：",
  "",
  "1. 界面要精简一点，不该有的文字就不要有。",
  "2. 提交反馈时肯定要添加附件，附带最新日志是肯定要的。",
  "3. 按下 Command + Return 时，应该先预览，用户觉得没问题再提交。",
  "4. 添加附件直接弄个加号就行了，没必要这样",
].join("\n");

test("Mac mini native capture: sending list + attachment with warm StageCoordinatorPortal leaves composer empty", async () => {
  const store = new Map<string, { content: string; updatedAt: number }>();
  const puts: Array<{ scope: string; content: string }> = [];
  const sent: Array<{ content?: string }> = [];
  const postedMessages: Array<{
    id: string;
    role: "user";
    content: string;
    clientMessageId?: string;
    createdAt: number;
  }> = [];
  let grantSeq = 0;
  let tick = 100;
  const scopeOf = (url: string) => url.split("/drafts/")[1]?.split("?")[0] ?? "";

  const network: Network = {
    "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
    "GET *api/conversations/*/stream*": {
      status: 200,
      headers: { "content-type": "text/event-stream" },
      body: ": open\n\n",
      parts: [],
      open: true,
    },
    "GET *api/conversations/*/messages*": () => ({
      status: 200,
      body: { messages: postedMessages },
    }),
    "GET *api/oar/sessions": { status: 200, body: { sessions: [] } },
    "GET *api/oar/sessions?*": { status: 200, body: { sessions: [] } },
    "GET *api/attachments/*": {
      status: 200,
      headers: { "content-type": "image/svg+xml" },
      body: DEMO_SCREENSHOT_SVG,
    },
    "GET *api/todos/*/messages*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions/oar-t1*": {
      status: 200,
      body: { session: { id: "oar-t1", runtime: "claude", status: "running", queuedInputs: [] } },
    },
    "GET *api/oar/sessions/oar-t1/records*": { status: 200, body: { records: [] } },
    "GET *api/teams/team-demo/drafts/*": (req) => ({
      status: 200,
      body: store.get(scopeOf(req.url)) ?? { content: "", updatedAt: null },
    }),
    "PUT *api/teams/team-demo/drafts/*": (req) => {
      const scope = scopeOf(req.url);
      const content = (JSON.parse(req.body ?? "{}") as { content?: string }).content ?? "";
      puts.push({ scope, content });
      if (content === "") {
        store.delete(scope);
        return { status: 200, body: { content: "", updatedAt: null } };
      }
      tick += 1;
      const snap = { content, updatedAt: tick };
      store.set(scope, snap);
      return { status: 200, body: snap };
    },
    "POST *api/uploads/grant": (req) => {
      grantSeq += 1;
      const ext = ((JSON.parse(String(req.body ?? "{}")) as { fileName?: string }).fileName ?? "png").split(".").pop() || "png";
      return {
        status: 200,
        body: { uploadUrl: "/api/uploads", grant: `grant-${grantSeq}`, key: `team/att_${grantSeq}.${ext}`, attachmentId: `att_${grantSeq}` },
      };
    },
    "POST *api/uploads/upload": () => ({ status: 201, body: { ok: true } }),
    "POST *api/conversations/chief-p1/messages": (req) => {
      const body = JSON.parse(String(req.body ?? "{}")) as {
        content?: string;
        clientMessageId?: string;
      };
      sent.push(body);
      const saved = {
        id: `msg-${sent.length}`,
        role: "user" as const,
        content: body.content ?? "",
        clientMessageId: body.clientMessageId,
        createdAt: Date.now(),
      };
      postedMessages.push(saved);
      return {
        status: 200,
        delay: 1200,
        body: {
          message: saved,
          thread: { id: "chief-p1", projectId: "p1", pending: [] },
        },
      };
    },
  };

  const app = await open("../../App.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 1280,
    height: 820,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network,
  });

  await app.waitFor("worker-row-t1");
  await app.press("worker-row-t1");
  await app.wait(300);
  await app.waitFor("project-open-p1");
  await app.press("project-open-p1");
  await app.wait(150);

  await app.press("composer-plus-btn");
  await app.waitFor("composer-action-images");
  app.onPick(() => [{ name: "screenshot.png", data: DEMO_PNG }]);
  await app.press("composer-action-images");
  await app.waitUntil(() => app.shows("composer-send-btn"));

  await app.paste("composer-input", { text: FEEDBACK_LIST_TEXT });
  await app.waitUntil(() => app.texts().includes("还有提交反馈的问题：") && app.texts().includes("4."));
  await captureStep(app, "01-composer-before-send", { label: "发送前（编号列表+真实截图附件）" });

  await app.keyboard.press("enter");
  await app.waitUntil(() => sent.length === 1);
  await app.wait(1800);
  await captureStep(app, "02-composer-after-send", { label: "发送后（输入框已清空且无报错）" });

  expect(sent.length).toBe(1);
  expect(app.value("composer-input")).toBe("");
  expect(store.has("chief:p1")).toBe(false);
  expect(app.texts().some((line) => line.includes("还有提交反馈的问题"))).toBe(true);
  expect(app.texts().some((line) => line.includes("无法加载"))).toBe(false);
  expect(app.texts().some((line) => line.includes("读取主对话的步骤失败"))).toBe(false);
  expect(puts.at(-1)?.content).toBe("");
});
