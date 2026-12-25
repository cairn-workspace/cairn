import {
  type TakeoverCardContent,
  type TakeoverOutcome,
  takeoverCardOf,
  takeoverComputer,
  takeoverMinutesLeft,
} from "../../../../packages/shared/src/protocol/takeover-card";
import type { ComputerRecord } from "../api/types";
import { t } from "../i18n";

export {
  type TakeoverCardContent,
  type TakeoverOutcome,
  takeoverCardOf,
  takeoverComputer,
  takeoverMinutesLeft,
};

export function takeoverClockTime(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function takeoverReceipt(card: TakeoverCardContent): {
  title: string;
  detail: string;
  retryable: boolean;
} {
  if (card.outcome === "handed-back") {
    return {
      title: card.endedAt !== null ? t("takeoverCard.handedBackAt", { time: takeoverClockTime(card.endedAt) }) : t("takeoverCard.handedBack"),
      detail: t("takeoverCard.handedBackDetail"),
      retryable: false,
    };
  }
  return {
    title: t("takeoverCard.incompleteTitle"),
    detail: t("takeoverCard.incompleteDetail"),
    retryable: true,
  };
}

export function takeoverTargetTitle(computer: ComputerRecord): string {
  const machineName = computer.machine?.name?.trim() ?? "";
  if (computer.kind === "browser") {
    return machineName ? t("takeoverCard.targetBrowserWithName", { name: machineName }) : t("takeoverCard.targetBrowser");
  }
  return machineName || t("takeoverCard.targetComputer");
}
