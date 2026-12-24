import { openUrl } from "nsh";
import { resolveTraceLocale, type TraceLocale } from "./trace-text";

export const CAIRN_DOCS_ORIGIN = "https://cairne.org";

export type CairnDocsPage = "intro" | "install" | "first-task" | "shortcuts";

export function cairnDocsUrl(locale: string | null | undefined, page: CairnDocsPage = "intro"): string {
  const normalized = (locale ?? "").trim().toLowerCase();
  const lang: TraceLocale =
    normalized === "en" || normalized.startsWith("en-") ? "en" : resolveTraceLocale(locale);
  const prefix = lang === "en" ? "" : "/zh-cn";
  return `${CAIRN_DOCS_ORIGIN}${prefix}/docs/${page}/`;
}

export function openCairnDocs(locale: string | null | undefined, page: CairnDocsPage = "intro"): Promise<unknown> {
  return openUrl(cairnDocsUrl(locale, page));
}
