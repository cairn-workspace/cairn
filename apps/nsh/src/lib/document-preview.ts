const OFFICE_EXTS = new Set(["doc", "docx", "ppt", "pptx", "xls", "xlsx"]);

const extOf = (name: string) => name.slice(name.lastIndexOf(".") + 1).toLowerCase();

/** Files that show page by page in the panel. */
export function isDocumentFile(name: string): boolean {
  const key = extOf(name);
  return key === "pdf" || OFFICE_EXTS.has(key);
}

export interface DocumentHost {
  /** Null on a computer without a converter. */
  convertCommand(path: string, folder: string): { command: string; args: string[] } | null;
  readonly cacheDir: string;
  /** Makes the folder, without what an earlier version of the file left in it. */
  emptyDir(path: string): Promise<unknown>;
  list(path: string): Promise<readonly string[]>;
  readBytes(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  run(command: string, args: string[], timeoutMs: number): Promise<unknown>;
}

const CONVERT_TIMEOUT_MS = 20_000;
const CONVERTED_PAGE = "Preview.html";

const ATTACHED_TYPES: Record<string, string> = {
  css: "text/css",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  tiff: "image/tiff",
  pdf: "application/pdf",
};

/** The file comes from someone else: unlike a page an agent made, it runs no script. */
const ONLY_ITSELF =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; object-src data:\">";

/** Slides lie on the same ground as the pages of a PDF. */
const SLIDES = "body:has(div.slide){background:#e9e9eb!important}div.slide{background:#fff;box-shadow:0 1px 4px #0003!important}";

/**
 * Paper is white in a dark window too; what the file sets itself comes later and wins. A page with a fixed
 * width shrinks to the panel, so a slide shows whole beside the conversation.
 */
const paper = (html: string) => {
  const width = /<meta name="viewport" content="width=(\d+)/.exec(html)?.[1];
  const fit = width === undefined ? "" : `html{width:${width}px;margin:0 auto;zoom:min(1,tan(atan2(100vw,${width}px)))}`;
  return `<style>:root{color-scheme:light}body{margin:0;background:#fff}${SLIDES}${fit}</style>`;
};

const dataUrl = (type: string, bytes: Uint8Array | string) => `data:${type};base64,${Buffer.from(bytes as Uint8Array).toString("base64")}`;
const page = (body: string, style = "") =>
  `<!doctype html><html><head><meta charset="utf-8">${ONLY_ITSELF}<style>html,body{margin:0;height:100%;background:#fff}${style}</style></head><body>${body}</body></html>`;

/** A web view shows a blank page for anything else. */
const isPdf = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-");

const pdfUrl = (bytes: Uint8Array) => dataUrl("application/pdf", bytes);

/** macOS shows each page as a picture that stays sharp; elsewhere the web view has its own PDF reader. */
async function pdfPage(path: string, folder: string, host: DocumentHost): Promise<string | null> {
  const bytes = await host.readBytes(path);
  if (!isPdf(bytes)) return null;
  const split = host.convertCommand(path, folder);
  if (split === null) return page(`<embed type="application/pdf" src="${pdfUrl(bytes)}#toolbar=0" style="position:fixed;inset:0;width:100%;height:100%">`);
  await host.run(split.command, split.args, CONVERT_TIMEOUT_MS);
  const names = (await host.list(folder)).filter((name) => /^\d+\.pdf$/.test(name)).sort((left, right) => parseInt(left) - parseInt(right));
  const sheets = await Promise.all(names.map(async (name) => `<img src="${pdfUrl(await host.readBytes(`${folder}/${name}`))}">`));
  return sheets.length === 0 ? null : page(sheets.join(""), "body{padding:12px;box-sizing:border-box;background:#e9e9eb}img{display:block;width:100%;max-width:900px;margin:0 auto 12px;background:#fff;box-shadow:0 1px 4px #0003}");
}

/** A script becomes a template: the page neither runs nor shows what is in one. */
const withOwnFiles = (html: string, files: ReadonlyMap<string, string>, look: string) => {
  const inert = html
    .replace(/<(\/?)script/gi, "<$1template")
    .replace(/\b(src|href)="([^"]+)"/g, (whole, name: string, target: string) => {
      const found = files.get(target);
      return found === undefined ? whole : `${name}="${found}"`;
    });
  const head = `<head>${ONLY_ITSELF}${look}`;
  return /<head>/i.test(inert) ? inert.replace(/<head>/i, () => head) : `${head}</head>${inert}`;
};

/**
 * The converter switches sheets with a script inside frames, and the panel allows a page neither: here a row of
 * radio buttons does it, and each sheet keeps its own styles in a shadow root.
 */
function sheetsPage(sheets: readonly { name: string; html: string }[]): string {
  const on = (rule: (index: number) => string) => sheets.map((_, index) => rule(index)).join("");
  return page(
    `${sheets.map((_, n) => `<input type="radio" name="sheet" id="s${n}"${n === 0 ? " checked" : ""}>`).join("")}` +
      `<main>${sheets.map(({ html }, n) => `<section class="p${n}"><template shadowrootmode="open">${html}</template></section>`).join("")}</main>` +
      `<nav>${sheets.map(({ name }, n) => `<label for="s${n}" class="t${n}">${name}</label>`).join("")}</nav>`,
    "input{position:absolute;opacity:0}main{position:fixed;inset:0 0 36px}section{display:none;width:100%;height:100%;overflow:auto}" +
      "nav{position:fixed;inset:auto 0 0;height:36px;display:flex;align-items:center;gap:4px;padding:0 10px;overflow-x:auto;background:#f6f6f7;border-top:.5px solid #ddd;font:12px -apple-system,sans-serif}" +
      "label{flex:none;padding:5px 10px;border-radius:8px;color:#666}" +
      on((n) => `#s${n}:checked~main .p${n}{display:block}#s${n}:checked~nav .t${n}{background:#e4e4e7;color:#111}`),
  );
}

const SHEET_TAB = /<div class="TabHeader">([\s\S]*?)<\/div>\s*<a href="([^"]+)">/g;

async function officePage(path: string, folder: string, host: DocumentHost): Promise<string | null> {
  const made = `${folder}/${path.slice(path.lastIndexOf("/") + 1)}.qlpreview`;
  const convert = host.convertCommand(path, folder);
  if (convert === null) return null;
  await host.run(convert.command, convert.args, CONVERT_TIMEOUT_MS);
  const files = new Map<string, string>();
  for (const name of await host.list(made)) {
    const type = ATTACHED_TYPES[extOf(name)];
    if (type !== undefined) files.set(name, dataUrl(type, await host.readBytes(`${made}/${name}`)));
  }
  const main = await host.readText(`${made}/${CONVERTED_PAGE}`);
  const sheets: { name: string; html: string }[] = [];
  for (const [, name, file] of main.matchAll(SHEET_TAB)) {
    sheets.push({ name: name!, html: withOwnFiles(await host.readText(`${made}/${file!}`), files, paper("")) });
  }
  return sheets.length > 0 ? sheetsPage(sheets) : withOwnFiles(main, files, paper(main));
}

/** The page the panel shows for a document, or null when this computer cannot show it. */
export async function documentPage(path: string, key: string, host: DocumentHost): Promise<string | null> {
  const folder = `${host.cacheDir}/${key.replace(/[^\w-]/g, "_").slice(-120)}`;
  await host.emptyDir(folder);
  return extOf(path) === "pdf" ? pdfPage(path, folder, host) : officePage(path, folder, host);
}
