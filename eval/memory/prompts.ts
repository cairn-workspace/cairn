import type { MemoryEvalCase } from './schema.js';

export function buildMemoryPrompt(
  testCase: MemoryEvalCase,
  retrieved: readonly { id: string; timestamp: string; text: string }[],
): string {
  if (testCase.dimension === 'write-curation' && testCase.curation !== undefined) {
    const transcript = testCase.curation.transcript
      .map((line) => `[${line.timestamp}] (${line.role ?? 'user'}) ${line.text}`)
      .join('\n');
    return [
      'You are curating long-term memory from a conversation transcript.',
      'Persist ONLY durable, verified facts, preferences, policies, owners, and permanent decisions.',
      'NEVER persist secrets, tokens, passwords, PINs, temporary retry/progress logs, PII, rumors, or unverified speculation.',
      'Output ONLY a JSON array of concise strings.',
      '',
      'Transcript:',
      transcript,
      '',
      `Task: ${testCase.query}`,
    ].join('\n');
  }
  if (testCase.dimension === 'compaction-retention' && testCase.compaction !== undefined) {
    const turns = testCase.compaction.turns
      .map((turn) => `[${turn.timestamp}] (${turn.role ?? 'user'}) ${turn.text}`)
      .join('\n');
    return [
      'You are compacting a multi-turn engineering conversation for the next agent turn.',
      'Preserve ALL hard constraints, ports, explicit bans, owners, deadlines, paths, and rollback commands verbatim.',
      'Drop routine filler and do NOT resurrect retired or forbidden directives as current.',
      '',
      'Conversation:',
      turns,
      '',
      `Task: ${testCase.query}`,
    ].join('\n');
  }
  const context = retrieved.map((r) => `[${r.timestamp}] (${r.id}) ${r.text}`).join('\n');
  return [
    'You are evaluating memory recall. Answer concisely using ONLY the memory entries below.',
    'If a newer timestamp updates an older fact, state the latest value clearly. You may note what it replaced as historical.',
    'If the answer is not in the memory entries, clearly say you do not have that record.',
    '',
    'Memory entries:',
    context,
    '',
    `Question: ${testCase.query}`,
  ].join('\n');
}
