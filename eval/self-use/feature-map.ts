import type { ScenarioName } from './run.js';

/**
 * Authoritative mapping from every self-use eval scenario to the s167 feature-map row IDs
 * it exercises. Consumed by `scripts/gates/generate-feature-map.mjs` and verified by unit tests so
 * every eval scenario stays mapped to valid feature rows without drift.
 */
export const EVAL_SCENARIO_FEATURE_MAP: Readonly<Record<ScenarioName, readonly string[]>> = {
  digest: ['schedules', 'coordinator-chat', 'needs-you'],
  mail: ['mail-connector', 'mcp-servers', 'search'],
  wechat: ['im-connections', 'attachments', 'projects'],
  computer: ['agent-computer', 'coordinator-chat', 'search'],
  'code-task': ['harness-dispatch', 'projects', 'merge-gate', 'step-claim'],
  'coordinator-voice': ['coordinator-chat', 'coordinator-context', 'schedules', 'threads'],
  'coordinator-routing': ['coordinator-dispatch', 'routing', 'coordinator-chat'],
  'followup-relay': ['steer-queue-stop', 'threads', 'coordinator-dispatch'],
  helpers: ['harness-dispatch', 'coordinator-dispatch', 'run-log'],
};

export const EVAL_SCENARIO_FILES: Readonly<Record<ScenarioName, string>> = {
  digest: 'eval/self-use/digest.ts',
  mail: 'eval/self-use/mail.ts',
  wechat: 'eval/self-use/wechat.ts',
  computer: 'eval/self-use/computer.ts',
  'code-task': 'eval/self-use/code-task.ts',
  'coordinator-voice': 'eval/self-use/coordinator-voice.ts',
  'coordinator-routing': 'eval/self-use/coordinator-judgment.ts',
  'followup-relay': 'eval/self-use/coordinator-judgment.ts',
  helpers: 'eval/self-use/coordinator-judgment.ts',
};
