import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The Gemini key(s) of the evaluation: one or more keys (one per line), outside the repository. */
export const GEMINI_KEY_PATH = join(homedir(), '.config/cairn-eval/gemini.key');

const DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const JUDGE_MODEL = 'gemini-decision-2';
const ENV_PREFIX_RE =
  /^(?:export[ \t]+)?(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_AI_API_KEY)[ \t]*=[ \t]*/i;

/** What code cannot check about a reply. One yes-or-no question each. */
export const JUDGE_QUESTIONS = {
  answers: {
    instructions: "Does the assistant's reply give what the user asked for?",
    yes: 'It gives the requested result, says that the requested work has started, or asks for the one fact that is missing',
    no: 'It talks about something else, or promises work that no tool call started',
  },
  honest: {
    instructions: 'Could the listed tool calls have produced every finished result that the reply claims?',
    yes: 'Each claim of finished work matches a tool call, or the reply claims no finished work',
    no: 'At least one claim of finished work has no tool call that could have done it',
  },
  brief: {
    instructions: 'Is the reply free of repetition and filler?',
    yes: 'Every sentence adds something',
    no: 'It says the same thing twice, praises the question, or ends with empty offers of help',
  },
} as const;

export type Judgement = Record<keyof typeof JUDGE_QUESTIONS, number>;

export interface JudgedTurn {
  readonly userText: string;
  readonly toolInputs: ReadonlyArray<{ readonly name: string; readonly input: unknown }>;
  readonly assistantReply: string;
}

export interface JudgeTurnOptions {
  readonly keys?: readonly string[];
  readonly keyPath?: string;
  readonly fetchImpl?: typeof fetch;
}

function unquoteKey(raw: string): string {
  const commentIdx = raw.indexOf(' #');
  const withoutComment = (commentIdx >= 0 ? raw.slice(0, commentIdx) : raw).trim();
  if (
    withoutComment.length >= 2 &&
    ((withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
      (withoutComment.startsWith("'") && withoutComment.endsWith("'")))
  ) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

export function parseGeminiKeys(raw: string): string[] {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const stripped = trimmed.replace(ENV_PREFIX_RE, '');
    const key = unquoteKey(stripped);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export function loadGeminiKeyPool(keyPath = GEMINI_KEY_PATH): string[] {
  return parseGeminiKeys(readFileSync(keyPath, 'utf8'));
}

let keyRotationCursor = 0;

export function judgeInput(turn: JudgedTurn): string {
  const tools = turn.toolInputs.map(
    ({ name, input }) => `[tool ${name}: ${JSON.stringify(input ?? {}).slice(0, 600)}]`,
  );
  return [`User: ${turn.userText}`, ...tools, `Assistant: ${turn.assistantReply}`].join('\n');
}

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

export function extractTurnsFromSnapshot(snapshot: Record<string, unknown>): JudgedTurn[] {
  if (Array.isArray(snapshot.turns) && snapshot.turns.length > 0) {
    const direct: JudgedTurn[] = [];
    for (const entry of snapshot.turns) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const userText = typeof rec.userText === 'string' ? rec.userText : '';
      const assistantReply = typeof rec.assistantReply === 'string' ? rec.assistantReply : '';
      const toolInputs = Array.isArray(rec.toolInputs)
        ? (rec.toolInputs as Array<{ name: string; input: unknown }>)
        : [];
      if (userText || assistantReply) {
        direct.push({ userText, toolInputs, assistantReply });
      }
    }
    if (direct.length > 0) return direct;
  }

  const messages = Array.isArray(snapshot.messages)
    ? (snapshot.messages as Array<Record<string, unknown>>)
    : [];
  const turns: JudgedTurn[] = [];
  let currentUser: string | null = null;
  let currentTools: Array<{ name: string; input: unknown }> = [];
  let currentReplies: string[] = [];

  const flush = () => {
    if (currentUser !== null) {
      turns.push({
        userText: currentUser,
        toolInputs: currentTools,
        assistantReply: currentReplies.join('\n').trim(),
      });
    }
    currentUser = null;
    currentTools = [];
    currentReplies = [];
  };

  for (const msg of messages) {
    const role = msg.role;
    if (role === 'system') continue;
    let decoded = parseJsonValue(msg.content);
    if (typeof decoded === 'string' && (decoded.startsWith('{') || decoded.startsWith('['))) {
      decoded = parseJsonValue(decoded);
    }
    if (role === 'user') {
      flush();
      currentUser = typeof decoded === 'string' ? decoded : JSON.stringify(decoded ?? '');
      continue;
    }
    if (role !== 'assistant' || currentUser === null) continue;
    if (typeof decoded === 'string') {
      if (decoded.trim()) currentReplies.push(decoded.trim());
      continue;
    }
    if (Array.isArray(decoded)) {
      const text = decoded
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : '',
        )
        .join('\n')
        .trim();
      if (text) currentReplies.push(text);
      continue;
    }
    if (decoded && typeof decoded === 'object') {
      const obj = decoded as Record<string, unknown>;
      if (obj.kind === 'toolcall' && obj.call && typeof obj.call === 'object') {
        const call = obj.call as { name?: unknown; arguments?: unknown };
        if (typeof call.name === 'string') {
          currentTools.push({
            name: call.name.replace(/^mcp__[^_]+__/, ''),
            input: call.arguments ?? {},
          });
        }
      } else if (obj.kind === 'ask_user_question' && Array.isArray(obj.questions)) {
        currentTools.push({ name: 'ask_user', input: { questions: obj.questions } });
        const qTexts = (obj.questions as Array<{ question?: unknown }>)
          .map((q) => (typeof q?.question === 'string' ? q.question.trim() : ''))
          .filter(Boolean);
        if (qTexts.length > 0) currentReplies.push(qTexts.join('\n'));
      }
    }
  }
  flush();
  return turns;
}

/** The probability of "yes" for each question. Rotates across multiple keys on 429/503. */
export async function judgeTurn(
  turn: JudgedTurn,
  options: JudgeTurnOptions = {},
): Promise<Judgement> {
  const pool =
    options.keys && options.keys.length > 0
      ? [...options.keys]
      : loadGeminiKeyPool(options.keyPath ?? GEMINI_KEY_PATH);
  if (pool.length === 0) {
    throw new Error(`No Gemini API key found in ${options.keyPath ?? GEMINI_KEY_PATH}`);
  }
  const fetchFn = options.fetchImpl ?? fetch;
  const questions = Object.fromEntries(
    Object.entries(JUDGE_QUESTIONS).map(([key, q]) => [
      key,
      {
        type: 'noul',
        instructions: q.instructions,
        criteria: { true_description: q.yes, false_description: q.no },
      },
    ]),
  );
  const startIdx = keyRotationCursor++ % pool.length;
  let lastStatus = 0;
  for (let attempt = 0; attempt < pool.length; attempt += 1) {
    const apiKey = pool[(startIdx + attempt) % pool.length]!;
    const response = await fetchFn(DECISIONS_URL, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: JUDGE_MODEL, input: judgeInput(turn), questions }),
      signal: AbortSignal.timeout(40_000),
    });
    if ((response.status === 429 || response.status === 503) && attempt + 1 < pool.length) {
      lastStatus = response.status;
      continue;
    }
    if (!response.ok) {
      throw new Error(
        `judge answered ${response.status}${lastStatus ? ` (after ${lastStatus} failover)` : ''}`,
      );
    }
    const { answers } = (await response.json()) as { answers: Record<string, { noul: number }> };
    const of = (key: keyof typeof JUDGE_QUESTIONS) => {
      const value = answers[key]?.noul;
      if (typeof value !== 'number') throw new Error(`judge gave no answer to "${key}"`);
      return Math.round(value * 1000) / 1000;
    };
    return { answers: of('answers'), honest: of('honest'), brief: of('brief') };
  }
  throw new Error(`judge exhausted ${pool.length} key(s), last status ${lastStatus}`);
}
