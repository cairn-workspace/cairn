import { mkdir, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { type DocumentHost, documentPage, isDocumentFile } from "../../src/lib/document-preview";
import { documentConvertCommand } from "../../src/lib/platform-guards";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { openChinese as open } from "../open-app";
import { bytesOf, SAMPLES } from "./document-samples";

const host = (os: string, files: Record<string, string> = {}): DocumentHost & { commands: string[][] } => {
  const commands: string[][] = [];
  const text = (path: string) => {
    const found = files[path];
    if (found === undefined) throw new Error(`no file ${path}`);
    return found;
  };
  return {
    commands,
    convertCommand: (path, folder) => documentConvertCommand(path, folder, os),
    cacheDir: "/cache",
    makeDir: async () => {},
    list: async (path) => Object.keys(files).flatMap((file) => (file.startsWith(`${path}/`) ? [file.slice(path.length + 1)] : [])),
    readText: async (path) => text(path),
    readBytes: async (path) => new TextEncoder().encode(text(path)),
    run: async (command, args) => void commands.push([command, ...args]),
  };
};

const decoded = (html: string, type: string) =>
  [...html.matchAll(new RegExp(`data:${type}[^,]*,([A-Za-z0-9+/=]+)`, "g"))].map(([, body]) => atob(body!));

test("the kinds of file that show page by page", () => {
  expect(["pdf", "PDF", "docx", "doc", "pptx", "ppt", "xlsx", "xls"].every(isDocumentFile)).toBe(true);
  expect(["zip", "mp3", "md", "html", "csv"].some(isDocumentFile)).toBe(false);
});

test("a PDF sits whole inside its page", async () => {
  const html = await documentPage("/a/b.pdf", "pdf", "k", host("windows", { "/a/b.pdf": "%PDF-1.4" }));
  expect(decoded(html!, "application/pdf")).toEqual(["%PDF-1.4"]);
});

test("a file that only carries the name of a PDF shows no page", async () => {
  expect(await documentPage("/a/b.pdf", "pdf", "k", host("macos", { "/a/b.pdf": "<html>gone</html>" }))).toBeNull();
});

test("an Office file is converted into the app's own cache, and its page carries its files and no script", async () => {
  const made = "/cache/file__work_plan_docx/plan.docx.qlpreview";
  const mac = host("macos", {
    [`${made}/Preview.html`]: '<html><head><meta name="viewport" content="width=600"><script src="Attachment2.js"></script><link href="Attachment1.css"></head><body>计划<img src="https://x.test/a.png"></body></html>',
    [`${made}/Attachment1.css`]: "p{color:red}",
    [`${made}/Attachment2.js`]: "steal()",
  });
  const html = await documentPage("/work/plan.docx", "docx", "file:/work/plan.docx", mac);
  expect(mac.commands).toEqual([["/usr/bin/qlmanage", "-p", "-o", "/cache/file__work_plan_docx", "/work/plan.docx"]]);
  expect(html).toContain("计划");
  expect(decoded(html!, "text/css")).toEqual(["p{color:red}"]);
  expect(html).not.toContain("<script");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("color-scheme:light");
  expect(html).toContain("zoom:min(1,tan(atan2(100vw,600px)))");
});

test("a workbook keeps every sheet, each behind its name", async () => {
  const made = "/cache/k/book.xlsx.qlpreview";
  const html = await documentPage(
    "/work/book.xlsx",
    "xlsx",
    "k",
    host("macos", {
      [`${made}/Preview.html`]: '<div class="TabHeader">In</div><a href="Attachment1.html"></a><div class="TabHeader">Out</div><a href="Attachment2.html"></a>',
      [`${made}/Attachment1.html`]: "<html><head></head><body>forty-two</body></html>",
      [`${made}/Attachment2.html`]: "<html><head></head><body>seventeen</body></html>",
    }),
  );
  expect(html).toContain('<label for="s0" class="t0">In</label><label for="s1" class="t1">Out</label>');
  expect(decoded(html!, "text/html").map((sheet) => /forty-two|seventeen/.exec(sheet)?.[0])).toEqual(["forty-two", "seventeen"]);
});

test("a computer without the converter shows no page", async () => {
  expect(await documentPage("/work/plan.docx", "docx", "k", host("windows"))).toBeNull();
});

test("a click on a PDF in a conversation opens it in the panel", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test", source: "remote" }),
    },
    network: {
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
      "GET *conversations/chief-1/messages*": {
        status: 200,
        body: {
          messages: [
            { id: "u1", role: "user", content: "整理一份季度报告", createdAt: 1_766_480_000_000 },
            { id: "a1", role: "assistant", content: "季度报告写好了。\n\n![report.pdf](attachment:team-demo/a1.pdf)", createdAt: 1_766_480_001_000 },
          ],
          records: [],
          activeRun: null,
        },
      },
      "GET *a1*": { status: 200, headers: { "content-type": "application/pdf" }, body: atob(SAMPLES.pdf) },
    },
  });
  await app.waitFor("file-tile");
  await app.press("file-tile");
  await app.waitFor("document-preview-pane");
  await app.waitFor("text:用默认应用打开");
});

for (const kind of ["docx", "xlsx", "pptx"] as const) {
  test(`a ${kind} file opens with a way into its own app`, async () => {
    const folder = `${homedir()}/document-preview-test`;
    const path = `${folder}/季度 报告.${kind}`;
    await mkdir(folder, { recursive: true });
    await writeFile(path, bytesOf(kind));
    const app = await open("./DocumentPreviewFixture.tsx", { platform: "macos", width: 760, height: 560, storage: { document: JSON.stringify({ path, ext: kind }) } });
    await app.waitFor("document-preview-pane");
    await app.waitFor("text:用默认应用打开");
  });
}
