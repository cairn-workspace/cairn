import { t } from "../i18n";
import { parseHostPairingLink, parseRelayPairingLink, type RelayPairingPayload } from "../../../../packages/shared/src/protocol/e2ee-relay/relay-protocol";

export const CAIRN_URL_SCHEME = "cairn";

export type DeepLinkAuthKind = "github-connection" | "mcp-connector" | "providers";
export type DeepLinkAuthErrorReason = "denied" | "state" | "exchange" | "conflict" | "unknown";

export type DeepLinkRoute =
  | { kind: "todo"; todoId: string }
  | { kind: "chief"; chiefId: string | null }
  | { kind: "machine-authorize"; enrollId: string }
  | { kind: "pair"; url: string; code: string; environmentId: string; relayUrl?: string }
  | { kind: "auth-done"; authKind: DeepLinkAuthKind; connectorId: string | null }
  | {
      kind: "auth-error";
      authKind: DeepLinkAuthKind;
      reason: DeepLinkAuthErrorReason;
      message: string;
    };

export type DeepLinkErrorCode =
  | "malformed-url"
  | "invalid-scheme"
  | "unsafe-url"
  | "invalid-id"
  | "unsupported-route";

export type DeepLinkParseResult =
  | { ok: true; route: DeepLinkRoute }
  | { ok: false; code: DeepLinkErrorCode };

export interface DeepLinkHandlers {
  onTodo: (todoId: string) => void | Promise<void>;
  onChief: (chiefId: string | null) => void | Promise<void>;
  onMachineAuthorize: (enrollId: string) => void | Promise<void>;
  onPair?: (payload: { url: string; code: string; environmentId: string; relayUrl?: string }) => void | Promise<void>;
  onAuthDone: (authKind: DeepLinkAuthKind, connectorId: string | null) => void | Promise<void>;
  onAuthError: (
    authKind: DeepLinkAuthKind,
    reason: DeepLinkAuthErrorReason,
    message: string,
  ) => void | Promise<void>;
  onRejected?: (code: DeepLinkErrorCode, rawUrl: string) => void | Promise<void>;
}

const MAX_URL_LENGTH = 2048;
const MAX_DETAIL_LENGTH = 160;
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const AUTH_KINDS = new Set<string>(["github-connection", "mcp-connector", "providers"]);
const AUTH_REASONS = new Set<string>(["denied", "state", "exchange", "conflict"]);

function isAuthKind(value: string): value is DeepLinkAuthKind {
  return AUTH_KINDS.has(value);
}

function isAuthReason(value: string): value is Exclude<DeepLinkAuthErrorReason, "unknown"> {
  return AUTH_REASONS.has(value);
}

function decodeSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    if (!decoded || decoded === "." || decoded === "..") return null;
    if (decoded.includes("/") || decoded.includes("\\") || CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

function validateId(raw: string | null): string | null {
  if (raw === null) return null;
  if (raw === "." || raw === "..") return null;
  if (!SAFE_ID_RE.test(raw)) return null;
  return raw;
}

function sanitizeDetail(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = raw.replace(CONTROL_CHAR_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_DETAIL_LENGTH
    ? `${cleaned.slice(0, MAX_DETAIL_LENGTH - 1)}…`
    : cleaned;
}

export function authKindLabel(kind: DeepLinkAuthKind): string {
  if (kind === "github-connection") return "GitHub";
  if (kind === "mcp-connector") return t("deepLink.mcpConnector");
  return t("deepLink.modelProvider");
}

export function formatAuthDoneMessage(kind: DeepLinkAuthKind): string {
  return t("deepLink.connected", { label: authKindLabel(kind) });
}

export function formatAuthErrorMessage(
  kind: DeepLinkAuthKind,
  reason: DeepLinkAuthErrorReason,
  detail: string | null,
): string {
  const label = authKindLabel(kind);
  let explanation: string;
  switch (reason) {
    case "denied":
      explanation = t("deepLink.err.denied");
      break;
    case "state":
      explanation = t("deepLink.err.state");
      break;
    case "conflict":
      explanation = t("deepLink.err.conflict");
      break;
    case "exchange":
      explanation = t("deepLink.err.exchange");
      break;
    default:
      explanation = t("deepLink.err.unknown");
      break;
  }
  return detail
    ? t("deepLink.failedWithDetail", { label, explanation, detail })
    : t("deepLink.failed", { label, explanation });
}

function parseRawSegments(pathname: string): string[] | null {
  if (pathname === "" || pathname === "/") return [];
  const rawParts = pathname.replace(/^\/+|\/+$/g, "").split("/");
  const decoded: string[] = [];
  for (const part of rawParts) {
    if (part === "") return null;
    const value = decodeSegment(part);
    if (value === null) return null;
    decoded.push(value);
  }
  return decoded;
}

export function parseDeepLink(rawUrl: string): DeepLinkParseResult {
  if (typeof rawUrl !== "string") {
    return { ok: false, code: "malformed-url" };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: "unsafe-url" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "malformed-url" };
  }

  if (parsed.protocol.toLowerCase() !== `${CAIRN_URL_SCHEME}:`) {
    return { ok: false, code: "invalid-scheme" };
  }

  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return { ok: false, code: "unsafe-url" };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { ok: false, code: "unsupported-route" };
  }

  const segments = parseRawSegments(parsed.pathname);
  if (segments === null) {
    return { ok: false, code: "unsafe-url" };
  }

  if (host === "todo") {
    if (segments.length > 1) return { ok: false, code: "unsupported-route" };
    const candidate = segments.length === 1 ? segments[0] : parsed.searchParams.get("id");
    const todoId = validateId(candidate);
    if (!todoId) return { ok: false, code: "invalid-id" };
    return { ok: true, route: { kind: "todo", todoId } };
  }

  if (host === "chief" || host === "coordinator") {
    if (segments.length > 1) return { ok: false, code: "unsupported-route" };
    const candidate = segments.length === 1 ? segments[0] : parsed.searchParams.get("id");
    if (candidate === null || candidate === "") {
      return { ok: true, route: { kind: "chief", chiefId: null } };
    }
    const chiefId = validateId(candidate);
    if (!chiefId) return { ok: false, code: "invalid-id" };
    return { ok: true, route: { kind: "chief", chiefId } };
  }

  if (host === "pair") {
    if (segments.length > 0) return { ok: false, code: "unsupported-route" };
    const normalized = trimmed.replace(/^cairn:\/\//i, "cairn://");
    const pairPayload = parseHostPairingLink(normalized);
    if (!pairPayload) return { ok: false, code: "unsafe-url" };
    return {
      ok: true,
      route: {
        kind: "pair",
        url: pairPayload.url,
        code: pairPayload.code,
        environmentId: pairPayload.environmentId,
        ...(pairPayload.relayUrl ? { relayUrl: pairPayload.relayUrl } : {}),
      },
    };
  }

  if (host === "machines") {
    if (segments.length !== 1 || segments[0].toLowerCase() !== "authorize") {
      return { ok: false, code: "unsupported-route" };
    }
    const enrollId = validateId(parsed.searchParams.get("enroll"));
    if (!enrollId) return { ok: false, code: "invalid-id" };
    return { ok: true, route: { kind: "machine-authorize", enrollId } };
  }

  if (host === "oauth" || host === "auth") {
    if (segments.length !== 1) return { ok: false, code: "unsupported-route" };
    const action = segments[0].toLowerCase();
    if (action !== "complete" && action !== "done" && action !== "error") {
      return { ok: false, code: "unsupported-route" };
    }

    const rawStatus = parsed.searchParams.get("status")?.toLowerCase() ?? null;
    let status: "connected" | "error";
    if (action === "error") {
      if (rawStatus !== null && rawStatus !== "error") {
        return { ok: false, code: "unsupported-route" };
      }
      status = "error";
    } else if (rawStatus === null) {
      status = "connected";
    } else if (rawStatus === "connected" || rawStatus === "error") {
      status = rawStatus;
    } else {
      return { ok: false, code: "unsupported-route" };
    }

    const rawKind = parsed.searchParams.get("kind")?.toLowerCase() ?? "providers";
    if (!isAuthKind(rawKind)) {
      return { ok: false, code: "unsupported-route" };
    }

    if (status === "connected") {
      const rawConnector = parsed.searchParams.get("connector");
      if (rawConnector !== null && rawConnector !== "") {
        const connectorId = validateId(rawConnector);
        if (!connectorId) return { ok: false, code: "invalid-id" };
        return {
          ok: true,
          route: { kind: "auth-done", authKind: rawKind, connectorId },
        };
      }
      return {
        ok: true,
        route: { kind: "auth-done", authKind: rawKind, connectorId: null },
      };
    }

    const rawReason = parsed.searchParams.get("reason")?.toLowerCase() ?? null;
    const reason: DeepLinkAuthErrorReason =
      rawReason !== null && isAuthReason(rawReason) ? rawReason : "unknown";
    const detail = sanitizeDetail(
      parsed.searchParams.get("detail") ?? parsed.searchParams.get("error_description"),
    );
    return {
      ok: true,
      route: {
        kind: "auth-error",
        authKind: rawKind,
        reason,
        message: formatAuthErrorMessage(rawKind, reason, detail),
      },
    };
  }

  return { ok: false, code: "unsupported-route" };
}

export function parseOAuthCallbackEvent(
  event: Record<string, unknown>,
): Extract<DeepLinkRoute, { kind: "auth-done" | "auth-error" }> | null {
  if (event.type !== "oauth_callback") return null;
  const rawStatus = typeof event.status === "string" ? event.status.toLowerCase() : null;
  if (rawStatus !== "connected" && rawStatus !== "error") return null;
  const rawKind = typeof event.kind === "string" ? event.kind.toLowerCase() : "providers";
  if (!isAuthKind(rawKind)) return null;
  if (rawStatus === "connected") {
    const rawConnector = typeof event.connectorId === "string" ? event.connectorId : null;
    if (rawConnector !== null && rawConnector !== "") {
      const connectorId = validateId(rawConnector);
      if (!connectorId) return null;
      return { kind: "auth-done", authKind: rawKind, connectorId };
    }
    return { kind: "auth-done", authKind: rawKind, connectorId: null };
  }
  const rawReason = typeof event.reason === "string" ? event.reason.toLowerCase() : null;
  const reason: DeepLinkAuthErrorReason =
    rawReason !== null && isAuthReason(rawReason) ? rawReason : "unknown";
  const detail = sanitizeDetail(typeof event.detail === "string" ? event.detail : null);
  return {
    kind: "auth-error",
    authKind: rawKind,
    reason,
    message: formatAuthErrorMessage(rawKind, reason, detail),
  };
}

export async function routeDeepLink(
  rawUrl: string,
  handlers: DeepLinkHandlers,
): Promise<boolean> {
  const parsed = parseDeepLink(rawUrl);
  if (!parsed.ok) {
    await handlers.onRejected?.(parsed.code, rawUrl);
    return false;
  }
  const { route } = parsed;
  switch (route.kind) {
    case "todo":
      await handlers.onTodo(route.todoId);
      return true;
    case "chief":
      await handlers.onChief(route.chiefId);
      return true;
    case "machine-authorize":
      await handlers.onMachineAuthorize(route.enrollId);
      return true;
    case "pair":
      await handlers.onPair?.({
        url: route.url,
        code: route.code,
        environmentId: route.environmentId,
        ...(route.relayUrl ? { relayUrl: route.relayUrl } : {}),
      });
      return true;
    case "auth-done":
      await handlers.onAuthDone(route.authKind, route.connectorId);
      return true;
    case "auth-error":
      await handlers.onAuthError(route.authKind, route.reason, route.message);
      return true;
  }
}

export type RelayPairingDeepLinkParseResult =
  | { ok: true; payload: RelayPairingPayload }
  | { ok: false; code: DeepLinkErrorCode };

export function parseRelayPairingDeepLink(rawUrl: string): RelayPairingDeepLinkParseResult {
  if (typeof rawUrl !== "string") return { ok: false, code: "malformed-url" };
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: "unsafe-url" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "malformed-url" };
  }
  if (parsed.protocol.toLowerCase() !== `${CAIRN_URL_SCHEME}:`) {
    return { ok: false, code: "invalid-scheme" };
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.port !== "") {
    return { ok: false, code: "unsafe-url" };
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "pair") {
    return { ok: false, code: "unsupported-route" };
  }
  const segments = parseRawSegments(parsed.pathname);
  if (segments === null) return { ok: false, code: "unsafe-url" };
  if (segments.length > 0) return { ok: false, code: "unsupported-route" };
  const normalized = trimmed.replace(/^cairn:\/\//i, "cairn://");
  const payload = parseRelayPairingLink(normalized);
  if (!payload) return { ok: false, code: "unsafe-url" };
  return { ok: true, payload };
}
