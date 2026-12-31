import { WebCookies } from "cairn/native";

export const DOUBAO_WEB_COOKIE_DOMAINS = ["doubao.com"];

export const DOUBAO_WEBVIEW_ALLOW_NAVIGATION = [
  "doubao.com",
  "*.doubao.com",
  "*.bytedance.com",
  "*.byteimg.com",
  "*.volces.com",
  "*.feishu.cn",
  "*.larkoffice.com",
];

const DOUBAO_SESSION_COOKIE_NAMES = ["sessionid", "sessionid_ss", "sid_tt", "sid_guard"] as const;

export function hasDoubaoSessionCookie(cookieHeader: string): boolean {
  if (!cookieHeader) return false;
  for (let i = 0; i < cookieHeader.length; i += 1) {
    const code = cookieHeader.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  for (const part of cookieHeader.split(";")) {
    const piece = part.trim();
    const eq = piece.indexOf("=");
    if (eq <= 0) continue;
    const name = piece.slice(0, eq).trim();
    const value = piece.slice(eq + 1).trim();
    if (value && (DOUBAO_SESSION_COOKIE_NAMES as readonly string[]).includes(name)) {
      return true;
    }
  }
  return false;
}

export function parseDoubaoSessionMessage(data: string): string | null {
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (record.type !== "doubao_web_session" || typeof record.cookie !== "string") return null;
    return hasDoubaoSessionCookie(record.cookie) ? record.cookie.trim() : null;
  } catch {
    return null;
  }
}

const COOKIE_BRIDGE_TIMEOUT_MS = 400;

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, COOKIE_BRIDGE_TIMEOUT_MS);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}

export async function readDoubaoWebCookies(): Promise<string> {
  try {
    if (typeof WebCookies?.getForDomains !== "function") return "";
    return (await withTimeout(WebCookies.getForDomains(DOUBAO_WEB_COOKIE_DOMAINS), "")) ?? "";
  } catch {
    return "";
  }
}

export async function clearDoubaoWebCookies(): Promise<void> {
  try {
    if (typeof WebCookies?.clearForDomains !== "function") return;
    await withTimeout(WebCookies.clearForDomains(DOUBAO_WEB_COOKIE_DOMAINS), undefined);
  } catch {}
}
