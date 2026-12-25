import { type SecretCardContent, secretCardOf } from "../../../../packages/shared/src/protocol/secret-request";
import type { CairnMessage } from "../api/types";
import { t } from "../i18n";
import { NBSP } from "../ui/typography-tokens";

export { type SecretCardContent, secretCardOf };

const KEY_SHAPE = /(?<![\w-])(?:tvly-|sk-|xai-|ghp_|AIza)(?=[\w-]*\d)[\w-]{6,}/;

export function keyIn(text: string): string | null {
  return KEY_SHAPE.exec(text)?.[0] ?? null;
}

export function waitingSecret(messages: readonly CairnMessage[]): SecretCardContent | null {
  return messages.map((message) => secretCardOf(message.content)).findLast((card) => card?.status === "waiting") ?? null;
}

export function secretTitle(card: SecretCardContent): string {
  return card.engine ? t("secretCard.titleWithEngine", { label: card.label }) : card.label;
}

export function secretReceipt(card: SecretCardContent): { text: string; detail: string; action: string } {
  if (card.status === "declined") return { text: t("secretCard.declined", { title: secretTitle(card) }), detail: "", action: t("secretCard.fillNow") };
  if (card.check?.ok) return { text: t("secretCard.ok", { label: card.label }), detail: `${card.check.latencyMs}${NBSP}ms`, action: t("secretCard.replace") };
  return { text: t("secretCard.saved", { title: secretTitle(card) }), detail: card.check ? t("secretCard.untested") : "", action: t("secretCard.replace") };
}
