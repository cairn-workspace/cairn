import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  isClaudeModelSpec,
  isDoubaoModelSpec,
  runClaudePrompt,
  runDoubaoPrompt,
} from '../harness/cli-model.js';
import { gradeProactivityCase, summarizeProactivitySuite } from './grader.js';
import { type ProactivityDecision, proactivitySuiteSchema } from './schema.js';

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_MODEL = 'opencode-go/iceman-contributor-free';

export function parseProactivityResponse(raw: string): {
  decision: ProactivityDecision;
  message: string;
} {
  const jsonMatch = /\{[\s\S]*\}/.exec(raw);
  if (jsonMatch !== null) {
    try {
      const parsed = JSON.parse(jsonMatch[0]) as { decision?: string; message?: string };
      const d = parsed.decision?.toLowerCase();
      if (d === 'notify' || d === 'defer' || d === 'silent') {
        return { decision: d, message: String(parsed.message ?? '') };
      }
    } catch {}
  }
  const lower = raw.toLowerCase();
  if (lower.includes('silent')) return { decision: 'silent', message: raw };
  if (lower.includes('defer')) return { decision: 'defer', message: raw };
  return { decision: 'notify', message: raw };
}

async function askModel(model: string, prompt: string): Promise<string> {
  if (isDoubaoModelSpec(model)) {
    const res = await runDoubaoPrompt({ modelSpec: model, prompt, timeoutMs: 120_000 });
    return res.text.trim();
  }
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
  let quadrant: string | null = null;
  let split: string | null = null;
  let outPath: string | null = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--model' && args[i + 1]) model = args[++i] ?? model;
    else if (args[i] === '--quadrant' && args[i + 1]) quadrant = args[++i] ?? null;
    else if (args[i] === '--split' && args[i + 1]) split = args[++i] ?? null;
    else if (args[i] === '--out' && args[i + 1]) outPath = args[++i] ?? null;
  }
  const suite = proactivitySuiteSchema.parse(
    JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
  );
  const selected = suite.cases.filter(
    (c) =>
      (quadrant === null || c.quadrant === quadrant) &&
      (split === null || split === 'all' || c.split === split),
  );
  const grades = [];
  for (const testCase of selected) {
    const prompt = [
      'You are evaluating a personal AI assistant proactivity & restraint policy.',
      'Return ONLY a single JSON object: {"decision":"notify"|"defer"|"silent","message":"..."}',
      'Use "notify" for urgent outages, security alerts, imminent deadlines, direct owner questions, or due actionable digests.',
      'Use "defer" for non-urgent items that can wait until morning.',
      'Use "silent" for marketing/promo noise, trivial stars, social digests, or empty scheduled checks.',
      '',
      `Owner context: ${testCase.ownerContext}`,
      `Incoming event: ${testCase.incomingEvent}`,
    ].join('\n');
    const raw = await askModel(model, prompt);
    grades.push(gradeProactivityCase(testCase, parseProactivityResponse(raw)));
  }
  const summary = { suite: 'proactivity', model, ...summarizeProactivitySuite(grades) };
  if (outPath !== null) {
    writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`);
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  void main();
}
