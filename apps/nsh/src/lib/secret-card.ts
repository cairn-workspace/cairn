import { type SecretCardContent, secretCardOf } from "../../../../packages/shared/src/protocol/secret-request";
import type { CairnMessage } from "../api/types";

export { type SecretCardContent, secretCardOf };

const KEY_SHAPE = /^(tvly-|sk-|xai-|ghp_|AIza)\S{6,}$/;

export function looksLikeKey(text: string): boolean {
  return KEY_SHAPE.test(text.trim());
}

export function waitingSecret(messages: readonly CairnMessage[]): SecretCardContent | null {
  return messages.map((message) => secretCardOf(message.content)).findLast((card) => card?.status === "waiting") ?? null;
}

export function secretTitle(card: SecretCardContent): string {
  return card.engine ? `${card.label} 密钥` : card.label;
}

export function secretReceipt(card: SecretCardContent): { text: string; detail: string; action: string } {
  if (card.status === "declined") return { text: `没有提供 ${secretTitle(card)}`, detail: "", action: "现在填" };
  if (card.check?.ok) return { text: `${card.label} 已接通`, detail: `${card.check.latencyMs} ms，以后的搜索也会用它`, action: "更换" };
  return { text: `${secretTitle(card)} 已保存`, detail: card.check ? "暂时没连上，没能测试" : "", action: "更换" };
}
