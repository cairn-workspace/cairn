import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isClaudeModelSpec,
  isDoubaoModelSpec,
  runClaudePrompt,
  runDoubaoPrompt,
} from '../../harness/cli-model.js';
import type { ModelDecision, OpenAiRequest, ParsedModelTurn } from '../coordinator/runner.js';

const TURN_TIMEOUT_MS = 240_000;

const said = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((part: { text?: unknown }) => (typeof part.text === 'string' ? part.text : ''))
          .join('')
      : '';

export function promptOf(request: OpenAiRequest): { system: string; conversation: string } {
  const system = request.messages
    .filter((m) => m.role === 'system' || m.role === 'developer')
    .map((m) => said(m.content))
    .join('\n\n');
  const tools = (request.tools ?? []).map((tool) => tool.function);
  const conversation = request.messages
    .filter((m) => m.role !== 'system' && m.role !== 'developer')
    .map((m) =>
      m.tool_calls !== undefined && m.tool_calls.length > 0
        ? `[${m.role} called tools] ${JSON.stringify(m.tool_calls.map((call) => call.function))}`
        : `[${m.role}] ${said(m.content)}`,
    )
    .join('\n\n');
  return {
    system: `${system}\n\n<tools>\n${JSON.stringify(tools)}\n</tools>\nTo call a tool, write only <tool_call>{"name":"…","arguments":{…}}</tool_call>, one per call, and nothing else. Otherwise write the reply itself, as the user will read it.`,
    conversation,
  };
}

export function turnOf(raw: string): ParsedModelTurn {
  const calls = [...raw.matchAll(/<tool_call>([\s\S]*?)<\/tool_call>/g)].map((match) => {
    const call = JSON.parse(match[1] ?? '') as {
      name: string;
      arguments?: Record<string, unknown>;
    };
    return { name: call.name, arguments: call.arguments ?? {} };
  });
  return calls.length > 0
    ? { content: null, tool_calls: calls }
    : { content: raw.trim(), tool_calls: [] };
}

async function runCodex(model: string, input: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'reply-drawing-codex-'));
  const out = join(dir, 'reply.md');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.env.CODEX_BIN ?? 'codex',
        ['exec', '--skip-git-repo-check', '-s', 'read-only', '-m', model, '-o', out, '-'],
        { cwd: dir, stdio: ['pipe', 'ignore', 'pipe'], timeout: TURN_TIMEOUT_MS },
      );
      let problem = '';
      child.stderr.on('data', (data) => {
        problem = `${problem}${data}`.slice(-400);
      });
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`codex exited ${code}: ${problem}`)),
      );
      child.stdin.end(input);
    });
    return readFileSync(out, 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function modelTurn(
  model: string,
  rewrite: (system: string) => string,
): (request: OpenAiRequest) => Promise<ModelDecision> {
  return async (request) => {
    const asked = promptOf(request);
    const system = rewrite(asked.system);
    if (isClaudeModelSpec(model)) {
      const reply = await runClaudePrompt({
        modelSpec: model,
        systemPrompt: system,
        prompt: asked.conversation,
        timeoutMs: TURN_TIMEOUT_MS,
      });
      return { parsed: turnOf(reply.text), usage: reply.usage };
    }
    if (isDoubaoModelSpec(model)) {
      const reply = await runDoubaoPrompt({
        modelSpec: model,
        systemPrompt: system,
        prompt: asked.conversation,
        timeoutMs: TURN_TIMEOUT_MS,
      });
      return { parsed: turnOf(reply.text), usage: reply.usage };
    }
    const text = await runCodex(
      model.replace(/^codex\//, ''),
      `${system}\n\n<conversation>\n${asked.conversation}\n</conversation>\n\nWrite the next assistant turn. Do not run commands or write files.`,
    );
    return { parsed: turnOf(text), usage: { prompt: 0, completion: 0, cached: 0 } };
  };
}
