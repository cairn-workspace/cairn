import { exists, mkdir, readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import { type DocumentHost, documentPage, isDocumentFile } from "../../src/lib/document-preview";
import { documentConvertCommand } from "../../src/lib/platform-guards";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { openChinese as open } from "../open-app";
import { SAMPLES } from "./document-samples";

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
    emptyDir: async () => {},
    list: async (path) => Object.keys(files).flatMap((file) => (file.startsWith(`${path}/`) ? [file.slice(path.length + 1)] : [])),
    readText: async (path) => text(path),
    readBytes: async (path) => new TextEncoder().encode(text(path)),
    run: async (command, args) => void commands.push([command, ...args]),
  };
};

const decoded = (html: string, type: string) =>
  [...html.matchAll(new RegExp(`data:${type}[^,]*,([A-Za-z0-9+/=]+)`, "g"))].map(([, body]) => atob(body!));

test("the kinds of file that show page by page", () => {
  expect(["pdf", "PDF", "doc", "pptx", "ppt", "xlsx", "xls"].every(isDocumentFile)).toBe(true);
  expect(["zip", "mp3", "md", "html", "csv"].some(isDocumentFile)).toBe(false);
});

test("a PDF sits whole inside its page", async () => {
  const html = await documentPage("/a/b.pdf", "k", host("windows", { "/a/b.pdf": "%PDF-1.4" }));
  expect(decoded(html!, "application/pdf")).toEqual(["%PDF-1.4"]);
});

test("on macOS every page of a PDF is a picture, in order and without the reader's own buttons", async () => {
  const pages = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`/cache/k/${i}.pdf`, `%PDF-page ${i}`]));
  const mac = host("macos", { "/a/b.pdf": "%PDF-1.4", ...pages, "/cache/k/old.txt": "left over" });
  const html = await documentPage("/a/b.pdf", "k", mac);
  expect(mac.commands[0]!.slice(0, 3)).toEqual(["/usr/bin/osascript", "-l", "JavaScript"]);
  expect(mac.commands[0]!.slice(-2)).toEqual(["/a/b.pdf", "/cache/k"]);
  expect(decoded(html!, "application/pdf")).toEqual(Object.values(pages));
  expect(html).not.toContain("<embed");
});

test("a PDF that cannot be taken apart shows no page", async () => {
  expect(await documentPage("/a/b.pdf", "k", host("macos", { "/a/b.pdf": "%PDF-1.4" }))).toBeNull();
});

test("a file that only carries the name of a PDF shows no page", async () => {
  expect(await documentPage("/a/b.pdf", "k", host("macos", { "/a/b.pdf": "<html>gone</html>" }))).toBeNull();
});

test("an Office file is converted into the app's own cache, and its page carries its files and no script", async () => {
  const made = "/cache/file__work_plan_docx/plan.docx.qlpreview";
  const mac = host("macos", {
    [`${made}/Preview.html`]: '<html><head><meta name="viewport" content="width=600"><script src="Attachment2.js"></script><link href="Attachment1.css"></head><body>计划<img src="https://x.test/a.png"></body></html>',
    [`${made}/Attachment1.css`]: "p{color:red}",
    [`${made}/Attachment2.js`]: "steal()",
  });
  const html = await documentPage("/work/plan.docx", "file:/work/plan.docx", mac);
  expect(mac.commands).toEqual([["/usr/bin/qlmanage", "-p", "-o", "/cache/file__work_plan_docx", "/work/plan.docx"]]);
  expect(html).toContain("计划");
  expect(decoded(html!, "text/css")).toEqual(["p{color:red}"]);
  expect(html).not.toContain("<script");
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("color-scheme:light");
  expect(html).toContain("zoom:min(1,tan(atan2(100vw,600px)))");
});

test("no spelling of a script tag survives, and a page without a head is locked down too", async () => {
  const made = "/cache/k/plan.docx.qlpreview";
  const html = await documentPage(
    "/work/plan.docx",
    "k",
    host("macos", { [`${made}/Preview.html`]: "<body>计划<SCRIPT>one()</script ><scr<script></script>ipt>two()</script\n></body>" }),
  );
  expect(html).not.toMatch(/<\/?script/i);
  expect(html).toContain("计划");
  expect(html).toContain("default-src 'none'");
});

test("a workbook keeps every sheet, each behind its name", async () => {
  const made = "/cache/k/book.xlsx.qlpreview";
  const html = await documentPage(
    "/work/book.xlsx",
    "k",
    host("macos", {
      [`${made}/Preview.html`]: '<div class="TabHeader">In</div><a href="Attachment1.html"></a><div class="TabHeader">Out</div><a href="Attachment2.html"></a>',
      [`${made}/Attachment1.html`]: "<html><head></head><body>forty-two</body></html>",
      [`${made}/Attachment2.html`]: "<html><head></head><body>seventeen</body></html>",
    }),
  );
  expect(html).toContain('<label for="s0" class="t0">In</label><label for="s1" class="t1">Out</label>');
  for (const [at, text] of ["forty-two", "seventeen"].entries()) {
    expect(html).toMatch(new RegExp(`<section class="p${at}"><template shadowrootmode="open">(?:(?!</template>)[\\s\\S])*${text}`));
  }
  expect(html).not.toContain("<iframe");
});

test("a computer without the converter shows no page", async () => {
  expect(await documentPage("/work/plan.docx", "k", host("windows"))).toBeNull();
});

const reply = (files: readonly string[]) => files.map((file, i) => `![${file}](attachment:team-demo/a${i + 1}.${file.split(".").at(-1)})`).join("\n");

/** Answers the converter as macOS does: with files in the folder it was given. */
const convert = async (command: string, args: readonly string[]) => {
  const made = command.endsWith("qlmanage");
  const folder = made ? `${args[2]}/${args[3]!.split("/").at(-1)}.qlpreview` : args.at(-1)!;
  if (await exists(folder + "/Preview.html")) return { code: 0, stdout: "{}", stderr: "" };
  await mkdir(folder, { recursive: true });
  await writeFile(`${folder}/${made ? "Preview.html" : "0.pdf"}`, made ? "<html><head></head><body>page</body></html>" : "%PDF-page");
  return { code: 0, stdout: "{}", stderr: "" };
};

const conversation = (text: string, network: Record<string, unknown> = {}) =>
  open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "test", source: "remote" }),
    },
    modules: { process: { run: convert } },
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
            { id: "m1", role: "assistant", content: `季度报告写好了。\n\n${text}`, createdAt: 1_766_480_001_000 },
          ],
          records: [],
          activeRun: null,
        },
      },
      ...network,
    },
  });

test("a page left by an earlier version of the file is not shown again", async () => {
  const folder = `${homedir()}/Library/Caches/dev.cairn.nsh/documents/a1/report.docx.qlpreview`;
  await mkdir(folder, { recursive: true });
  await writeFile(`${folder}/Preview.html`, "<html><body>earlier</body></html>");
  const app = await conversation(reply(["report.docx"]), { "GET *a1*": { status: 200, body: atob(SAMPLES.docx) } });
  await app.waitFor("file-tile");
  await app.press("file-tile");
  await app.waitFor("sandbox-webview");
  expect(await readFile(`${folder}/Preview.html`, "utf8")).toContain("page");
});

for (const kind of ["pdf", "docx", "xlsx", "pptx"] as const) {
  test(`a click on a ${kind} file opens it where a page opens, with the same buttons`, async () => {
    const app = await conversation(reply([`report.${kind}`]), {
      "GET *a1*": { status: 200, headers: { "content-type": "application/octet-stream" }, body: atob(SAMPLES[kind]) },
    });
    await app.waitFor("file-tile");
    await app.press("file-tile");
    await app.waitFor("sandbox-webview");
    await app.waitFor("right-output-menu");
    await app.waitFor("right-expand-btn");
    await app.hover("right-open-outside");
    await app.waitFor("text:用默认应用打开");
  });
}
