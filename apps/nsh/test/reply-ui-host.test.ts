import { expect, test } from "nsh/test";
import { callUi, runScripts, valueOf } from "../src/lib/reply-ui/evaluate";
import {
  normalizeLineRange,
  resolveWorkspaceFilePath,
  sanitizeDownloadInput,
  sanitizeToastInput,
  workspaceFilePreviewHtml,
} from "../src/lib/reply-ui/host-actions";
import {
  clearReplyMemoriesForTest,
  consumeDirtyReplyContext,
  hostOf,
  memoryOf,
} from "../src/lib/reply-ui/memory";
import { readUiBlock } from "../src/lib/reply-ui/parse";

function scriptOf(code: string) {
  const block = readUiBlock(`<script>\n${code}\n</script>`, 0);
  if (block.node?.type !== "script") throw new Error("expected script block");
  return block.node.ast;
}

test("cairn.* exposes all 8 host capabilities and blocks render-time execution", () => {
  clearReplyMemoriesForTest();
  const calls: string[] = [];
  let rendering = true;
  const host = hostOf(
    () => memoryOf("msg-1", "card text", "sess-1"),
    () => rendering,
    {
      draft: (text) => calls.push(`draft:${text}`),
      send: (text) => calls.push(`send:${text}`),
      copy: (text) => calls.push(`copy:${text}`),
      openFile: (path, opts) => calls.push(`openFile:${path}:${opts?.line ?? ""}-${opts?.endLine ?? ""}`),
      openTask: (todoId) => calls.push(`openTask:${todoId}`),
      download: (filename, content) => calls.push(`download:${filename}:${content.length}`),
      toast: (message, tone) => calls.push(`toast:${tone ?? ""}:${message}`),
      openPreview: (target) => calls.push(`openPreview:${target}`),
    },
  );

  const scope = runScripts(
    [
      scriptOf(`
        ask("passive-ask");
        cairn.draft("passive-draft");
        cairn.send("passive-send");
        cairn.copy("passive-copy");
        cairn.openFile("src/app.ts", { line: 10 });
        cairn.openTask("todo-1");
        cairn.download("out.txt", "hello");
        cairn.toast("hi", "ok");
        cairn.openPreview("art-1");

        const runAll = () => {
          ask("via-ask");
          cairn.draft("via-draft");
          cairn.send("via-send");
          cairn.copy("copied-text");
          cairn.openFile("src/app.ts", { line: 12, endLine: 20 });
          cairn.openTask("todo-42");
          cairn.download("report.md", "# Title");
          cairn.toast("Saved", "ok");
          cairn.openPreview("artifact-9");
        };
      `),
    ],
    host,
  );
  rendering = false;

  expect(calls).toEqual([]);

  callUi(scope.vars.get("runAll"), scope);
  expect(calls).toEqual([
    "draft:via-ask",
    "draft:via-draft",
    "send:via-send",
    "copy:copied-text",
    "openFile:src/app.ts:12-20",
    "openTask:todo-42",
    "download:report.md:7",
    "toast:ok:Saved",
    "openPreview:artifact-9",
  ]);

  const mutateScope = runScripts([scriptOf(`cairn.draft = () => "hijack";`)], host);
  expect(typeof (mutateScope.vars.get("cairn") as { draft?: unknown }).draft).toBe("function");
  const escaped = readUiBlock(`<Text>{cairn.__proto__}</Text>`, 0);
  const expr = escaped.node?.type === "element" ? escaped.node.children[0] : undefined;
  expect(expr?.type === "expr" ? valueOf(expr.ast, scope) : null).toBe(undefined);
});

test("resolveWorkspaceFilePath allows workspace files and rejects traversal or escape", () => {
  const roots = ["/workspace/cairn", "/workspace/cairn-wt"];
  expect(resolveWorkspaceFilePath("apps/nsh/App.tsx", roots)).toBe("/workspace/cairn/apps/nsh/App.tsx");
  expect(resolveWorkspaceFilePath("/workspace/cairn-wt/src/index.ts", roots)).toBe("/workspace/cairn-wt/src/index.ts");

  for (const bad of [
    "",
    "   ",
    "../secret.env",
    "apps/../../etc/passwd",
    "/etc/passwd",
    "/workspace/cairn-evil/file.ts",
    "apps/nsh/App.tsx\0.png",
    "apps/nsh/\nApp.tsx",
  ]) {
    expect(resolveWorkspaceFilePath(bad, roots)).toBe(null);
  }
  expect(resolveWorkspaceFilePath("apps/nsh/App.tsx", [])).toBe(null);
});

test("normalizeLineRange, sanitizeDownloadInput, sanitizeToastInput, and preview HTML enforce bounds", () => {
  expect(normalizeLineRange({ line: 10, endLine: 20 })).toEqual({ line: 10, endLine: 20 });
  expect(normalizeLineRange({ line: 25, endLine: 10 })).toEqual({ line: 25, endLine: 25 });
  expect(normalizeLineRange({ line: -3 })).toBe(undefined);

  expect(sanitizeDownloadInput("../sub/dir/report.csv", "a,b\n1,2")).toEqual({
    filename: "report.csv",
    content: "a,b\n1,2",
  });
  expect(sanitizeDownloadInput("   ", "ok")).toEqual({ filename: "export.txt", content: "ok" });
  expect(sanitizeDownloadInput("huge.txt", "x".repeat(5 * 1024 * 1024 + 1))).toBe(null);

  const longToast = sanitizeToastInput(`  hello\n${"a".repeat(300)}`, "success");
  expect(longToast?.tone).toBe("ok");
  expect(longToast?.message.length).toBe(240);
  expect(sanitizeToastInput("   ", "info")).toBe(null);

  const html = workspaceFilePreviewHtml("line1\n<script>alert(1)</script>\nline3", { line: 2, endLine: 2 });
  expect(html).not.toContain("<script>alert(1)</script>");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).toContain("hl");
});

test("dirty state backflow tracks user edits, consumes once, clears on card action, and expires across turns or sessions", () => {
  clearReplyMemoriesForTest();
  let rendering = true;
  const hostA = hostOf(() => memoryOf("msg-a", "card A", "sess-1"), () => rendering, {
    draft: () => undefined,
    send: () => undefined,
  });
  const scopeA = runScripts(
    [
      scriptOf(`
        const [count, setCount] = useState(5);
        const [mode, setMode] = useState("fast");
        const bump = () => setCount(8);
        const same = () => setMode("fast");
        const triggerDraft = () => cairn.draft("use 8");
      `),
    ],
    hostA,
  );
  rendering = false;

  callUi(scopeA.vars.get("same"), scopeA);
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  callUi(scopeA.vars.get("bump"), scopeA);
  expect(consumeDirtyReplyContext("sess-2")).toBe(null);
  const ctx = consumeDirtyReplyContext("sess-1");
  expect(ctx).toContain("count=8");
  expect(ctx).not.toContain("mode=");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  callUi(scopeA.vars.get("bump"), scopeA);
  const hostA2 = hostOf(() => memoryOf("msg-a", "card A", "sess-1"), () => false, {
    draft: () => undefined,
    send: () => undefined,
  });
  const scopeA2 = runScripts(
    [
      scriptOf(`
        const [count, setCount] = useState(5);
        const edit = () => setCount(12);
        const submit = () => cairn.send("go");
      `),
    ],
    hostA2,
  );
  callUi(scopeA2.vars.get("edit"), scopeA2);
  callUi(scopeA2.vars.get("submit"), scopeA2);
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  callUi(scopeA2.vars.get("edit"), scopeA2);
  memoryOf("msg-newer", "next assistant reply", "sess-1");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);
});
