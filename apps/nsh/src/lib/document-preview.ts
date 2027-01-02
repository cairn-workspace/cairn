const OFFICE_EXTS = new Set(["doc", "docx", "ppt", "pptx", "xls", "xlsx"]);

/** Files that show page by page in the panel. */
export function isDocumentFile(ext: string): boolean {
  const key = ext.toLowerCase();
  return key === "pdf" || OFFICE_EXTS.has(key);
}

export interface DocumentHost {
  /** Null on a computer without a converter. */
  convertCommand(path: string, folder: string): { command: string; args: string[] } | null;
  readonly cacheDir: string;
  makeDir(path: string): Promise<unknown>;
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

/** The file comes from someone else: it runs no script and loads nothing from the network. */
const ONLY_ITSELF =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline' data:; img-src data:; font-src data:; frame-src data:; object-src data:\">";

/**
 * Paper is white in a dark window too; what the file sets itself comes later and wins. A page with a fixed
 * width shrinks to the panel, so a slide shows whole beside the conversation.
 */
const paper = (html: string) => {
  const width = /<meta name="viewport" content="width=(\d+)/.exec(html)?.[1];
  const fit = width === undefined ? "" : `html{width:${width}px;margin:0 auto;zoom:min(1,tan(atan2(100vw,${width}px)))}`;
  return `<style>:root{color-scheme:light}body{margin:0}body,div.slide{background:#fff}${fit}</style>`;
};

const extOf = (name: string) => name.slice(name.lastIndexOf(".") + 1).toLowerCase();
const dataUrl = (type: string, bytes: Uint8Array | string) => `data:${type};base64,${Buffer.from(bytes as Uint8Array).toString("base64")}`;
const page = (body: string, style = "") =>
  `<!doctype html><html><head><meta charset="utf-8">${ONLY_ITSELF}<style>html,body{margin:0;height:100%;background:#fff}${style}</style></head><body>${body}</body></html>`;

/** A web view shows a blank page for anything else. */
const isPdf = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-");

function pdfPage(bytes: Uint8Array): string | null {
  if (!isPdf(bytes)) return null;
  return page(`<embed type="application/pdf" src="${dataUrl("application/pdf", bytes)}" style="position:fixed;inset:0;width:100%;height:100%">`);
}

const withOwnFiles = (html: string, files: ReadonlyMap<string, string>, look: string) =>
  html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/\b(src|href)="([^"]+)"/g, (whole, name: string, target: string) => {
      const found = files.get(target);
      return found === undefined ? whole : `${name}="${found}"`;
    })
    .replace(/<head>/i, `<head>${ONLY_ITSELF}${look}`);

/** The converter switches sheets with a script; here a row of radio buttons does it. */
function sheetsPage(sheets: readonly { name: string; html: string }[]): string {
  const on = (rule: (index: number) => string) => sheets.map((_, index) => rule(index)).join("");
  return page(
    `${sheets.map((_, n) => `<input type="radio" name="sheet" id="s${n}"${n === 0 ? " checked" : ""}>`).join("")}` +
      `<main>${sheets.map(({ html }, n) => `<iframe class="p${n}" src="${dataUrl("text/html;charset=utf-8", html)}"></iframe>`).join("")}</main>` +
      `<nav>${sheets.map(({ name }, n) => `<label for="s${n}" class="t${n}">${name}</label>`).join("")}</nav>`,
    "input{position:absolute;opacity:0}main{position:fixed;inset:0 0 36px}iframe{display:none;width:100%;height:100%;border:0}" +
      "nav{position:fixed;inset:auto 0 0;height:36px;display:flex;align-items:center;gap:4px;padding:0 10px;overflow-x:auto;background:#f6f6f7;border-top:.5px solid #ddd;font:12px -apple-system,sans-serif}" +
      "label{flex:none;padding:5px 10px;border-radius:8px;color:#666}" +
      on((n) => `#s${n}:checked~main .p${n}{display:block}#s${n}:checked~nav .t${n}{background:#e4e4e7;color:#111}`),
  );
}

const SHEET_TAB = /<div class="TabHeader">([\s\S]*?)<\/div>\s*<a href="([^"]+)">/g;

async function officePage(path: string, key: string, host: DocumentHost): Promise<string | null> {
  const folder = `${host.cacheDir}/${key.replace(/[^\w-]/g, "_").slice(-120)}`;
  const made = `${folder}/${path.slice(path.lastIndexOf("/") + 1)}.qlpreview`;
  const convert = host.convertCommand(path, folder);
  if (convert === null) return null;
  await host.makeDir(folder);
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

/**
 * The page the panel shows for a document, or null when this computer cannot show it. Web views show a PDF
 * inside a page; macOS turns an Office file into a page with the converter behind Quick Look.
 */
export async function documentPage(path: string, ext: string, key: string, host: DocumentHost): Promise<string | null> {
  const kind = ext.toLowerCase();
  if (kind === "pdf") return pdfPage(await host.readBytes(path));
  return OFFICE_EXTS.has(kind) ? officePage(path, key, host) : null;
}
