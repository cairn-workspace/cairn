import {
  type TakeoverCardContent,
  type TakeoverOutcome,
  takeoverCardOf,
  takeoverComputer,
  takeoverMinutesLeft,
} from "../../../../packages/shared/src/protocol/takeover-card";
import type { ComputerRecord } from "../api/types";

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
      title: card.endedAt !== null ? `已交还 · ${takeoverClockTime(card.endedAt)}` : "已交还",
      detail: "Coordinator 已继续",
      retryable: false,
    };
  }
  return {
    title: "没有完成",
    detail: "这一步已停止，可以再来一次",
    retryable: true,
  };
}

export function takeoverTargetTitle(computer: ComputerRecord): string {
  const machineName = computer.machine?.name?.trim() ?? "";
  if (computer.kind === "browser") {
    return machineName ? `${machineName} · 浏览器` : "应用浏览器";
  }
  return machineName || "远程电脑";
}
