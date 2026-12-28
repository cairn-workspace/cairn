import type { QuestionCard } from "./pending-question";
import { displayRaw } from "./tool-payload";

type Data = Record<string, unknown>;

export interface ApprovalOption {
  optionId: string;
  label: string;
  kind?: string;
}

export interface ApprovalAsk {
  sessionId: string;
  requestId: string;
  title: string;
  command: string;
  options: ApprovalOption[];
  answered?: string;
}

const data = (value: unknown): Data =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Data) : {};
const words = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export function approvalOf(sessionId: string, payload: Data): ApprovalAsk | undefined {
  const requestId = words(payload.requestId);
  const options = (Array.isArray(payload.options) ? payload.options : []).flatMap((one): ApprovalOption[] => {
    const { optionId, label, kind } = data(one);
    return words(optionId) && words(label)
      ? [{ optionId: words(optionId), label: words(label), kind: words(kind) || undefined }]
      : [];
  });
  if (!requestId || options.length === 0) return undefined;
  const action = data(payload.action);
  const input = data(action.input);
  const command = words(input.command) || words(input.path) || (Object.keys(input).length > 0 ? displayRaw(input) : "");
  return { sessionId, requestId, title: words(action.title) || words(action.toolName), command, options };
}

const refuses = (option: ApprovalOption) => option.kind?.startsWith("reject") === true;

export function approvalCard(ask: ApprovalAsk, title: string): QuestionCard {
  const options = [...ask.options].sort((a, b) => Number(refuses(a)) - Number(refuses(b)));
  return {
    requestId: ask.requestId,
    status: ask.answered ? "answered" : "pending",
    replaced: false,
    questions: [
      {
        header: title,
        question: ask.title || title,
        multiSelect: false,
        ...(ask.command ? { command: ask.command } : {}),
        options: options.map((option) => ({ label: option.label, decision: refuses(option) ? "refuse" : "allow-once" })),
      },
    ],
    answers: ask.answered ? [{ header: title, choices: [ask.answered] }] : [],
    attachments: [],
  };
}
