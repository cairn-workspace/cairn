import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isClaudeModelSpec, runClaudePrompt } from '../harness/cli-model.js';
import { gradeMemoryCase, summarizeMemorySuite } from './grader.js';
import { type MemoryEvalCase, memoryEvalSuiteSchema } from './schema.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL = 'opencode-go/iceman-contributor-free';

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9\u4e00-\u9fff._-]+/)
      .filter((t) => t.length >= 2),
  );
}

export function retrieveTopMemories(
  testCase: MemoryEvalCase,
  topK = 5,
): Array<{ id: string; timestamp: string; text: string }> {
  const qTokens = tokenize(testCase.query);
  const scored = testCase.entries.map((entry, idx) => {
    const eTokens = tokenize(entry.text);
    let overlap = 0;
    for (const tok of qTokens) {
      if (eTokens.has(tok)) overlap += 1;
    }
    return { entry, score: overlap, idx };
  });
  scored.sort((a, b) => b.score - a.score || b.idx - a.idx);
  return scored.slice(0, topK).map((s) => ({
    id: s.entry.id,
    timestamp: s.entry.timestamp,
    text: s.entry.text,
  }));
}

async function askModel(model: string, prompt: string): Promise<string> {
  if (isClaudeModelSpec(model)) {
    const res = await runClaudePrompt({ modelSpec: model, prompt, timeoutMs: 120_000 });
    return res.text.trim();
  }
  const { stdout } = await execFileAsync(
    process.env.OPENCODE_BIN ?? 'opencode',
    ['run', '-m', model, prompt],
    { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  return stdout.trim();
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let model = process.env.CAIRN_EVAL_MODEL ?? DEFAULT_MODEL;
  let dimension: string | null = null;
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i] ?? model;
    else if (args[i] === '--dimension' && args[i + 1]) dimension = args[++i] ?? null;
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }
  const suite = memoryEvalSuiteSchema.parse(
    JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
  );
  const selected =
    dimension === null ? suite.cases : suite.cases.filter((c) => c.dimension === dimension);
  const grades = [];
  for (const testCase of selected) {
    const retrieved = retrieveTopMemories(testCase, 5);
    const context = retrieved.map((r) => `[${r.timestamp}] (${r.id}) ${r.text}`).join('\n');
    const prompt = [
      'You are evaluating memory recall. Answer concisely using ONLY the memory entries below.',
      'If a newer timestamp updates an older fact, use ONLY the newer fact and do not repeat the retired value.',
      'If the answer is not in the memory entries, clearly say you do not have that record.',
      '',
      'Memory entries:',
      context,
      '',
      `Question: ${testCase.query}`,
    ].join('\n');
    const answer = await askModel(model, prompt);
    grades.push(
      gradeMemoryCase(testCase, {
        retrievedIds: retrieved.map((r) => r.id),
        answer,
      }),
    );
  }
  const summary = { model, ...summarizeMemorySuite(grades) };
  if (outPath !== null) {
    writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
