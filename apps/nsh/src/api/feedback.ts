import { sanitizeFeedbackPii } from "../../../../packages/shared/src/protocol/feedback";
import type { FeedbackAttachment, FeedbackClientContext } from "../../../../packages/shared/src/tools/remote-access";
import { hostConfig } from "../store/app-store/state";
import { RequestError, unreachableError } from "../lib/request-error";
import type { I18nKey } from "../i18n";
import { nshApiClient } from "./http";
import { isReadyHostConfig } from "./types";

const FEEDBACK_TIMEOUT_MS = 15_000;

export function newFeedbackReportId(): string {
  try {
    const id = globalThis.crypto?.randomUUID?.();
    if (id) return id;
  } catch {
    // Fall through to a deterministic-shape fallback id.
  }
  return `fb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface FeedbackSubmitOutcome {
  reportId: string;
  status: "sent" | "queued";
  issueUrl: string | null;
  issueNumber: number | null;
}

export async function submitFeedbackToServer(input: {
  message: string;
  includeLogs: boolean;
  reportId: string;
  route?: string;
  errorSummary?: string;
  clientContext?: FeedbackClientContext;
  clientLogs?: string;
  attachments?: readonly FeedbackAttachment[];
}): Promise<FeedbackSubmitOutcome> {
  const host = hostConfig();
  if (!host) throw unreachableError("");
  if (!isReadyHostConfig(host)) throw unreachableError("");
  const res = await nshApiClient(host, { timeoutMs: FEEDBACK_TIMEOUT_MS }).feedback.submit({
    message: input.message,
    includeLogs: input.includeLogs,
    reportId: input.reportId,
    ...(input.route !== undefined ? { route: input.route } : {}),
    ...(input.errorSummary !== undefined ? { errorSummary: input.errorSummary } : {}),
    ...(input.clientContext !== undefined ? { clientContext: input.clientContext } : {}),
    ...(input.clientLogs !== undefined ? { clientLogs: input.clientLogs } : {}),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
  });
  return {
    reportId: res.reportId ?? input.reportId,
    status: res.status === "queued" ? "queued" : "sent",
    issueUrl: typeof res.issueUrl === "string" ? res.issueUrl : null,
    issueNumber: typeof res.issueNumber === "number" ? res.issueNumber : null,
  };
}

export function feedbackErrorMessageKey(err: unknown): I18nKey {
  if (err instanceof RequestError) {
    if (err.status === 413 || err.code === "payload_too_large" || /http 413|payload too large/i.test(err.message)) {
      return "feedback.errTooLarge";
    }
    if (err.status === 429) return "feedback.errRate";
    if (err.status === 422) {
      if (err.code === "delivery_failed" || /delivery retries exhausted/i.test(err.message)) {
        return "feedback.errDelivery";
      }
      return "feedback.errRejected";
    }
    if (err.status >= 500 && err.status < 600) return "feedback.errDelivery";
    return "feedback.errNetwork";
  }
  return "feedback.failedGeneric";
}

export async function fetchFeedbackLogsPreview(): Promise<string | null> {
  const host = hostConfig();
  if (!host || !isReadyHostConfig(host)) return null;
  try {
    const res = await nshApiClient(host, { timeoutMs: 6_000 }).feedback.logs();
    if (typeof res?.logs !== "string") return null;
    const cleaned = sanitizeFeedbackPii(res.logs).trim();
    return cleaned || null;
  } catch {
    return null;
  }
}

export async function probeFeedbackAfterFailure(
  reportId: string,
): Promise<FeedbackSubmitOutcome | "rejected" | null> {
  const host = hostConfig();
  if (!host || !isReadyHostConfig(host)) return null;
  try {
    const res = await nshApiClient(host, { timeoutMs: 6_000 }).feedback.status(reportId);
    if (res.status === "sent") {
      return {
        reportId: res.reportId || reportId,
        status: "sent",
        issueUrl: typeof res.issueUrl === "string" ? res.issueUrl : null,
        issueNumber: typeof res.issueNumber === "number" ? res.issueNumber : null,
      };
    }
    if (res.status === "queued") {
      return { reportId: res.reportId || reportId, status: "queued", issueUrl: null, issueNumber: null };
    }
    return "rejected";
  } catch {
    return null;
  }
}
