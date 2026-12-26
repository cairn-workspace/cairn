import { newClientMessageId } from "../api/http";

const SPOKEN = "voice-";

export const spokenMessageId = () => `${SPOKEN}${newClientMessageId()}`;

export const isSpokenId = (id: unknown): boolean => typeof id === "string" && id.startsWith(SPOKEN);

export function spokenAnswers<T>(
  rows: readonly T[],
  read: (row: T) => { id: string; from: "user" | "assistant" | null; spoken?: boolean },
): ReadonlySet<string> {
  const answers = new Set<string>();
  let talking = false;
  for (const row of rows) {
    const { id, from, spoken } = read(row);
    if (from === "user") talking = spoken ?? false;
    else if (from === "assistant" && talking) answers.add(id);
  }
  return answers;
}
