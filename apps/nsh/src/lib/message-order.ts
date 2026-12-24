import type { CairnMessage } from "../api/types";
import { extractMessageText } from "./format";

const isUnsent = (message: CairnMessage) => message.id.startsWith("local-");
const sentAt = (message: CairnMessage) => (message.createdAt == null ? Number.NaN : new Date(message.createdAt).getTime());

export function placeMessage(shown: readonly CairnMessage[], incoming: CairnMessage): CairnMessage[] {
  const text = extractMessageText(incoming.content);
  const rest = shown.filter(
    (m) => m.id !== incoming.id && !(incoming.role === "user" && isUnsent(m) && extractMessageText(m.content) === text),
  );
  const at = sentAt(incoming);
  const later = rest.findIndex((m) => isUnsent(m) || sentAt(m) > at);
  return later < 0 ? [...rest, incoming] : [...rest.slice(0, later), incoming, ...rest.slice(later)];
}
