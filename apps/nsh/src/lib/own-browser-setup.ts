import {
  OWN_BROWSER_EXTENSION_URL,
  OWN_BROWSER_TOOL,
  type OwnBrowserSetup,
  ownBrowserSetupOf,
} from "../../../../packages/shared/src/protocol/own-browser";
import { unwrapCairnToolCall } from "../../../../packages/shared/src/tools/tool-call";
import { toolResultText } from "../../../../packages/shared/src/tools/tool-result";
import type { CairnMessage } from "../api/types";
import { t } from "../i18n";

export { OWN_BROWSER_EXTENSION_URL, OWN_BROWSER_TOOL, type OwnBrowserSetup, ownBrowserSetupOf };

export interface OwnBrowserSetupCardData {
  id: string;
  setup: OwnBrowserSetup;
}

export interface OwnBrowserSetupCopy {
  stepBadge: string;
  title: string;
  detail: string;
  primaryLabel: string;
  primaryKind: "install" | "continue";
  code: string | null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function ownBrowserSetupCallOf(
  content: unknown,
): { finished: boolean; setup: OwnBrowserSetup | null } | null {
  const root = asObject(content);
  if (root === null || root.kind !== "toolcall") return null;
  const rawCall = asObject(root.call);
  if (rawCall === null || typeof rawCall.name !== "string") return null;
  const unwrapped = unwrapCairnToolCall({
    name: rawCall.name,
    arguments: rawCall.arguments,
  });
  if (unwrapped.name !== OWN_BROWSER_TOOL) return null;
  const finished = rawCall.result !== undefined || rawCall.endedAt !== undefined || rawCall.isError === true;
  if (!finished) return { finished: false, setup: null };
  const resultText = toolResultText(rawCall.result) ?? "";
  return { finished: true, setup: ownBrowserSetupOf(resultText) };
}

export function latestOwnBrowserSetup(messages: readonly CairnMessage[]): OwnBrowserSetupCardData | null {
  let latest: OwnBrowserSetupCardData | null = null;
  for (const msg of messages) {
    const call = ownBrowserSetupCallOf(msg.content);
    if (call === null || !call.finished) continue;
    latest = call.setup !== null ? { id: msg.id, setup: call.setup } : null;
  }
  return latest;
}

export function ownBrowserSetupCopy(setup: OwnBrowserSetup): OwnBrowserSetupCopy {
  if (setup.state === "not-connected") {
    return {
      stepBadge: t("ownBrowser.stepNotConnected"),
      title: t("ownBrowser.titleNotConnected"),
      detail: t("ownBrowser.detailNotConnected"),
      primaryLabel: t("ownBrowser.install"),
      primaryKind: "install",
      code: null,
    };
  }
  if (setup.state === "pairing") {
    return {
      stepBadge: t("ownBrowser.stepPairing"),
      title: t("ownBrowser.titlePairing"),
      detail: setup.code !== null ? t("ownBrowser.detailPairingWithCode") : t("ownBrowser.detailPairing"),
      primaryLabel: t("ownBrowser.continue"),
      primaryKind: "continue",
      code: setup.code,
    };
  }
  return {
    stepBadge: t("ownBrowser.stepPaused"),
    title: t("ownBrowser.titlePaused"),
    detail: t("ownBrowser.detailPaused"),
    primaryLabel: t("ownBrowser.continue"),
    primaryKind: "continue",
    code: null,
  };
}

export function ownBrowserStepCheckMessage(setup: OwnBrowserSetup): string {
  if (setup.state === "not-connected") return t("ownBrowser.stuckNotConnected");
  if (setup.state === "pairing") return t("ownBrowser.stuckPairing");
  return t("ownBrowser.stuckPaused");
}
