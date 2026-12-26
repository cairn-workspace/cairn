import { expect, test } from "nsh/test";
import { callUi, runScripts, valueOf } from "../src/lib/reply-ui/evaluate";
import {
  canonicalizeWorkspacePath,
  normalizeLineRange,
  normalizeServerWorkspacePath,
  resolveWorkspaceFileCandidates,
  resolveWorkspaceFilePath,
  resolveWorkspaceFileWithRealpath,
  sanitizeDownloadInput,
  sanitizeToastInput,
  type SymlinkFs,
  workspaceFilePreviewHtml,
} from "../src/lib/reply-ui/host-actions";
import {
  advanceLatestAssistantMessage,
  clearReplyMemoriesForTest,
  consumeDirtyReplyContext,
  hostOf,
  LIVE_REPLY,
  memoryOf,
  onSessionSwitch,
} from "../src/lib/reply-ui/memory";
import { readUiBlock } from "../src/lib/reply-ui/parse";

function scriptOf(code: string) {
  const block = readUiBlock(`<script>\n${code}\n</script>`, 0);
  if (block.node?.type !== "script") throw new Error("expected script block");
  return block.node.ast;
}

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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

test("resolveWorkspaceFilePath and normalizeServerWorkspacePath reject unsafe inputs", () => {
  const roots = ["/workspace/cairn", "/workspace/cairn-wt"];
  expect(resolveWorkspaceFilePath("apps/nsh/App.tsx", roots)).toBe("/workspace/cairn/apps/nsh/App.tsx");
  expect(resolveWorkspaceFilePath("/workspace/cairn-wt/src/index.ts", roots)).toBe("/workspace/cairn-wt/src/index.ts");
  expect(resolveWorkspaceFileCandidates("apps/nsh/App.tsx", roots)).toEqual([
    { root: "/workspace/cairn", path: "/workspace/cairn/apps/nsh/App.tsx" },
    { root: "/workspace/cairn-wt", path: "/workspace/cairn-wt/apps/nsh/App.tsx" },
  ]);

  for (const bad of [
    "",
    "   ",
    "../secret.env",
    "apps/../../etc/passwd",
    "/etc/passwd",
    "/workspace/cairn-evil/file.ts",
    "~/secret.txt",
    "file:///etc/passwd",
    "https://evil.example/a.ts",
    "%2e%2e/secret.ts",
    "apps/nsh/App.tsx\0.png",
    "apps/nsh/\nApp.tsx",
    "id_rsa",
    "config/secrets.json",
    "keys/server.pem",
    "CON.txt",
  ]) {
    expect(resolveWorkspaceFilePath(bad, roots)).toBe(null);
    expect(normalizeServerWorkspacePath(bad)).toBe(null);
  }
  expect(normalizeServerWorkspacePath("apps/nsh/App.tsx")).toBe("apps/nsh/App.tsx");
  expect(normalizeServerWorkspacePath("/workspace/cairn/apps/nsh/App.tsx")).toBe(null);
  expect(resolveWorkspaceFilePath("apps/nsh/App.tsx", [])).toBe(null);
});

test("resolveWorkspaceFileWithRealpath blocks symlink escapes, loops, and resolves multi-repo secondary roots", async () => {
  const files = new Set([
    "/private",
    "/private/var",
    "/private/var/ws",
    "/var/ws",
    "/var/ws/repo-a",
    "/var/ws/repo-a/src",
    "/var/ws/repo-a/src/in-a.ts",
    "/var/ws/repo-b",
    "/var/ws/repo-b/src",
    "/var/ws/repo-b/src/only-in-b.ts",
    "/private/var/ws/repo-a",
    "/private/var/ws/repo-a/src",
    "/private/var/ws/repo-a/src/in-a.ts",
    "/private/var/ws/repo-b",
    "/private/var/ws/repo-b/src",
    "/private/var/ws/repo-b/src/only-in-b.ts",
    "/private/var/outside",
    "/private/var/outside/secret.txt",
  ]);
  const links = new Map<string, string>([
    ["/var", "/private/var"],
    ["/private/var/ws/repo-a/escape.txt", "../../outside/secret.txt"],
    ["/private/var/ws/repo-a/escape-dir", "/private/var/outside"],
    ["/private/var/ws/repo-a/loop-a", "loop-b"],
    ["/private/var/ws/repo-a/loop-b", "loop-a"],
    ["/private/var/ws/repo-a/secret-link.txt", "src/secrets.json"],
  ]);
  const fakeFs: SymlinkFs = {
    async lstat(path) {
      if (links.has(path)) return { isSymbolicLink: () => true };
      if (files.has(path)) return { isSymbolicLink: () => false };
      throw new Error(`ENOENT: ${path}`);
    },
    async readlink(path) {
      const target = links.get(path);
      if (target === undefined) throw new Error(`EINVAL: ${path}`);
      return target;
    },
  };

  const repoA = "/var/ws/repo-a";
  const repoB = "/var/ws/repo-b";

  // Root canonicalization follows /var -> /private/var cleanly
  expect(await canonicalizeWorkspacePath(repoA, fakeFs)).toBe("/private/var/ws/repo-a");

  // Multi-repo: file missing in repoA resolves cleanly in secondary repoB
  expect(await resolveWorkspaceFileWithRealpath("src/only-in-b.ts", [repoA, repoB], fakeFs)).toEqual({
    root: "/private/var/ws/repo-b",
    path: "/private/var/ws/repo-b/src/only-in-b.ts",
  });

  // File symlink escaping outside root is blocked
  expect(await resolveWorkspaceFileWithRealpath("escape.txt", [repoA, repoB], fakeFs)).toBe(null);

  // Directory symlink escaping outside root is blocked
  expect(await resolveWorkspaceFileWithRealpath("escape-dir/secret.txt", [repoA, repoB], fakeFs)).toBe(null);

  // Symlink loop terminates safely and returns null
  expect(await resolveWorkspaceFileWithRealpath("loop-a", [repoA, repoB], fakeFs)).toBe(null);

  // Symlink resolving to private secret filename is blocked
  expect(await resolveWorkspaceFileWithRealpath("secret-link.txt", [repoA, repoB], fakeFs)).toBe(null);

  // Valid file inside repoA resolves to canonical path
  expect(await resolveWorkspaceFileWithRealpath("src/in-a.ts", [repoA, repoB], fakeFs)).toEqual({
    root: "/private/var/ws/repo-a",
    path: "/private/var/ws/repo-a/src/in-a.ts",
  });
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

test("re-rendering an old card never wipes a newer card dirty state or hijacks latest message", () => {
  clearReplyMemoriesForTest();
  const hostM1 = hostOf(() => memoryOf("msg-1", "older card", "sess-1"), () => false, { draft: () => undefined });
  const hostM2 = hostOf(() => memoryOf("msg-2", "newer card", "sess-1"), () => false, { draft: () => undefined });
  const hostOther = hostOf(() => memoryOf("msg-1", "sibling session card", "sess-2"), () => false, { draft: () => undefined });

  const scopeM1 = runScripts([scriptOf(`const [oldN, setOldN] = useState(1); const bump = () => setOldN(2);`)], hostM1);
  const scopeM2 = runScripts([scriptOf(`const [newN, setNewN] = useState(5); const bump = () => setNewN(9);`)], hostM2);
  const scopeOther = runScripts([scriptOf(`const [s2N, setS2N] = useState(10); const bump = () => setS2N(20);`)], hostOther);

  callUi(scopeM2.vars.get("bump"), scopeM2);
  callUi(scopeOther.vars.get("bump"), scopeOther);

  // Simulate scrolling up / re-rendering older message msg-1 in sess-1
  memoryOf("msg-1", "older card", "sess-1");
  callUi(scopeM1.vars.get("bump"), scopeM1);
  // Edit msg-2 again, then re-render msg-1 again
  callUi(scopeM2.vars.get("bump"), scopeM2);
  const hostM2Reload = hostOf(() => memoryOf("msg-2", "newer card", "sess-1"), () => false, { draft: () => undefined });
  const scopeM2Reload = runScripts([scriptOf(`const [newN, setNewN] = useState(5); const set12 = () => setNewN(12);`)], hostM2Reload);
  callUi(scopeM2Reload.vars.get("set12"), scopeM2Reload);
  memoryOf("msg-1", "older card", "sess-1");

  expect(consumeDirtyReplyContext("sess-1")).toBe("[ReplyUi state: newN=12]");
  // Sibling session sess-2 stays completely isolated
  expect(consumeDirtyReplyContext("sess-2")).toBe("[ReplyUi state: s2N=20]");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);
});

test("dirty state backflow consumes once, clears session on card action, preserves LIVE_REPLY promotion, and expires on new reply or switch", () => {
  clearReplyMemoriesForTest();
  onSessionSwitch("sess-1");
  const liveText = `Header ${"x".repeat(180)}`;
  let rendering = true;
  const hostLive = hostOf(() => memoryOf(LIVE_REPLY, liveText, "sess-1"), () => rendering, {
    draft: () => undefined,
    send: () => undefined,
  });
  const scopeLive = runScripts(
    [
      scriptOf(`
        const [count, setCount] = useState(5);
        const [mode, setMode] = useState("fast");
        const bump = () => setCount(8);
        const same = () => setMode("fast");
      `),
    ],
    hostLive,
  );
  rendering = false;

  callUi(scopeLive.vars.get("same"), scopeLive);
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  callUi(scopeLive.vars.get("bump"), scopeLive);
  // Finalizing LIVE_REPLY into msg-final preserves dirty and does not expire on self-advance
  memoryOf("msg-final", liveText, "sess-1");
  advanceLatestAssistantMessage("sess-1", "msg-final");
  expect(consumeDirtyReplyContext("sess-2")).toBe(null);
  expect(consumeDirtyReplyContext("sess-1")).toBe("[ReplyUi state: count=8]");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  // Dirty msg-old, then click cairn.draft on sibling msg-new -> whole session dirty cleared
  const hostOld = hostOf(() => memoryOf("msg-old", "old", "sess-1"), () => false, { draft: () => undefined });
  const hostNew = hostOf(() => memoryOf("msg-new", "new", "sess-1"), () => false, {
    draft: () => undefined,
    send: () => undefined,
  });
  const scopeOld = runScripts([scriptOf(`const [a, setA] = useState(1); const edit = () => setA(2);`)], hostOld);
  const scopeNew = runScripts([scriptOf(`const trigger = () => cairn.draft("apply"); const submit = () => cairn.send("go");`)], hostNew);
  callUi(scopeOld.vars.get("edit"), scopeOld);
  callUi(scopeNew.vars.get("trigger"), scopeNew);
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  callUi(scopeOld.vars.get("edit"), scopeOld);
  callUi(scopeNew.vars.get("submit"), scopeNew);
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  // New assistant reply expires sess-1 without touching sess-2
  const hostS2 = hostOf(() => memoryOf("msg-s2", "s2", "sess-2"), () => false, { draft: () => undefined });
  const scopeS2 = runScripts([scriptOf(`const [b, setB] = useState(1); const edit = () => setB(9);`)], hostS2);
  callUi(scopeOld.vars.get("edit"), scopeOld);
  callUi(scopeS2.vars.get("edit"), scopeS2);
  advanceLatestAssistantMessage("sess-1", "msg-newer");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);

  // Switching session expires previous active session dirty state while keeping displayed cell value
  callUi(scopeOld.vars.get("edit"), scopeOld);
  onSessionSwitch("sess-2");
  expect(consumeDirtyReplyContext("sess-1")).toBe(null);
  expect(consumeDirtyReplyContext("sess-2")).toBe("[ReplyUi state: b=9]");
});

test("seeded PRNG interleaving property test holds all ReplyUi dirty-state invariants across 300 steps", () => {
  clearReplyMemoriesForTest();
  const rng = mulberry32(0x7287c0de);
  const sessions = ["c1", "c2"] as const;
  const msgs = ["m1", "m2"] as const;

  let active = "c1";
  onSessionSwitch(active);
  let replySeq = 2;

  const oracleDirty: Record<string, { msg: string; fields: Record<string, number> } | null> = {
    c1: null,
    c2: null,
  };
  const cellValues: Record<string, Record<string, number>> = {
    "c1::m1": { n: 0 },
    "c1::m2": { n: 0 },
    "c2::m1": { n: 0 },
    "c2::m2": { n: 0 },
  };
  const scripts: Record<string, { scope: ReturnType<typeof runScripts>; setN: (v: number) => void; draft: () => void; send: () => void }> = {};

  for (const s of sessions) {
    for (const m of msgs) {
      const host = hostOf(() => memoryOf(m, `card ${s} ${m}`, s), () => false, {
        draft: () => undefined,
        send: () => undefined,
      });
      const scope = runScripts(
        [
          scriptOf(`
            const [n, setN] = useState(0);
            const edit = (v) => setN(v);
            const doDraft = () => cairn.draft("d");
            const doSend = () => cairn.send("s");
          `),
        ],
        host,
      );
      scripts[`${s}::${m}`] = {
        scope,
        setN: (v) => callUi(scope.vars.get("edit"), scope, v),
        draft: () => callUi(scope.vars.get("doDraft"), scope),
        send: () => callUi(scope.vars.get("doSend"), scope),
      };
    }
  }

  for (let step = 0; step < 300; step += 1) {
    const pick = rng();
    const s = active;
    const other = s === "c1" ? "c2" : "c1";
    const m = msgs[Math.floor(rng() * msgs.length)]!;
    const key = `${s}::${m}`;

    if (pick < 0.25) {
      const nextVal = Math.floor(rng() * 50);
      const prevVal = cellValues[key]!.n!;
      scripts[key]!.setN(nextVal);
      if (nextVal !== prevVal) {
        cellValues[key]!.n = nextVal;
        if (oracleDirty[s]?.msg === m) {
          oracleDirty[s]!.fields.n = nextVal;
        } else {
          oracleDirty[s] = { msg: m, fields: { n: nextVal } };
        }
      }
    } else if (pick < 0.42) {
      // Re-render an arbitrary historical card in active session: must never alter dirty state
      memoryOf(m, `card ${s} ${m}`, s);
    } else if (pick < 0.56) {
      scripts[key]!.draft();
      oracleDirty[s] = null;
      expect(consumeDirtyReplyContext(s)).toBe(null);
    } else if (pick < 0.68) {
      scripts[key]!.send();
      oracleDirty[s] = null;
      expect(consumeDirtyReplyContext(s)).toBe(null);
    } else if (pick < 0.80) {
      const actual = consumeDirtyReplyContext(s);
      const expected = oracleDirty[s] ? `[ReplyUi state: n=${oracleDirty[s]!.fields.n}]` : null;
      expect(actual).toBe(expected);
      oracleDirty[s] = null;
      expect(consumeDirtyReplyContext(s)).toBe(null);
    } else if (pick < 0.90) {
      replySeq += 1;
      advanceLatestAssistantMessage(s, `reply-${replySeq}`);
      oracleDirty[s] = null;
      expect(consumeDirtyReplyContext(s)).toBe(null);
    } else {
      onSessionSwitch(other);
      oracleDirty[s] = null;
      expect(consumeDirtyReplyContext(s)).toBe(null);
      active = other;
    }
  }
});
