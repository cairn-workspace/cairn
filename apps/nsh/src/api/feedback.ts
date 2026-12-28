import { hostConfig } from "../store/app-store";
import { unreachableError } from "../lib/request-error";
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
  });
  return {
    reportId: res.reportId ?? input.reportId,
    status: res.status === "queued" ? "queued" : "sent",
    issueUrl: typeof res.issueUrl === "string" ? res.issueUrl : null,
    issueNumber: typeof res.issueNumber === "number" ? res.issueNumber : null,
  };
}
