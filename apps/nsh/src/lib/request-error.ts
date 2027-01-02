import { COORDINATOR_NOT_READY } from "../../../../packages/shared/src/protocol/chief";
import { REPORT_EXPIRED } from "../../../../packages/shared/src/protocol/artifact";
import { t } from "../i18n";
import { hostLabel } from "./sign-in";

function safeGithubPermissionsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("https://github.com/")) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname === "github.com" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly reason: string | null = null,
    readonly code: string | null = null,
    readonly fallback: string | null = null,
    readonly missingPermissions: readonly string[] = [],
    readonly updatePermissionsUrl: string | null = null,
  ) {
    super(message);
    this.name = "RequestError";
  }
}

function serverAnswer(body: string): {
  text: string | null;
  reason: string | null;
  code: string | null;
  fallback: string | null;
  missingPermissions: readonly string[];
  updatePermissionsUrl: string | null;
} {
  try {
    const parsed = JSON.parse(body) as {
      error?: unknown;
      message?: unknown;
      reason?: unknown;
      code?: unknown;
      fallback?: unknown;
      missingPermissions?: unknown;
      updatePermissionsUrl?: unknown;
    } | null;
    const text = parsed?.error ?? parsed?.message;
    const missingPermissions = Array.isArray(parsed?.missingPermissions)
      ? parsed.missingPermissions.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    return {
      text: typeof text === "string" && text.trim() ? text.trim() : null,
      reason: typeof parsed?.reason === "string" ? parsed.reason : null,
      code: typeof parsed?.code === "string" ? parsed.code : null,
      fallback: typeof parsed?.fallback === "string" ? parsed.fallback : null,
      missingPermissions,
      updatePermissionsUrl: safeGithubPermissionsUrl(parsed?.updatePermissionsUrl),
    };
  } catch {
    return {
      text: null,
      reason: null,
      code: null,
      fallback: null,
      missingPermissions: [],
      updatePermissionsUrl: null,
    };
  }
}

function byStatus(status: number): string {
  if (status === 403) return t("reqErr.403");
  if (status === 404) return t("reqErr.404");
  if (status === 413) return t("reqErr.413");
  if (status === 429) return t("reqErr.429");
  if (status >= 500) return t("reqErr.5xx", { status });
  return t("reqErr.other", { status });
}

export function requestError(status: number, body: string): RequestError {
  if (status === 401) return new RequestError(status, t("reqErr.401"));
  const { text, reason, code, fallback, missingPermissions, updatePermissionsUrl } = serverAnswer(body);
  return new RequestError(
    status,
    text ?? byStatus(status),
    reason,
    code,
    fallback,
    missingPermissions,
    updatePermissionsUrl,
  );
}

export function unreachableError(url: string): RequestError {
  return new RequestError(0, t("reqErr.unreachable", { host: hostLabel(url) }));
}

const hasStatus = (status: number) => (err: unknown): boolean => err instanceof RequestError && err.status === status;

export const isUnreachableError = hasStatus(0);
export const isLoginExpired = hasStatus(401);
export const isNotFound = hasStatus(404);
export const isConflict = hasStatus(409);
export const needsModel = (err: unknown): boolean => err instanceof RequestError && err.reason === COORDINATOR_NOT_READY;
export const isReportExpired = (err: unknown): boolean => err instanceof RequestError && err.reason === REPORT_EXPIRED;
export const isNoCapableRunnerError = (err: unknown): boolean =>
  err instanceof RequestError &&
  (err.code === "no_capable_runner" || err.fallback === "system-speech");

export const githubUpdatePermissionsUrlOf = (err: unknown): string | null =>
  err instanceof RequestError ? err.updatePermissionsUrl : null;
