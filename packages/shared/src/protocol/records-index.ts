import type { z } from 'zod';
import { apiKeyRecordSchema } from '../models/api-key.js';
import { providerRecordSchema } from '../models/provider.js';
import { tokenUsageSchema } from '../models/token-usage.js';
import { buildRecordSchema } from './build.js';
import { chiefRecordSchema, chiefThreadSchema } from './chief.js';
import { githubLabelRecordSchema } from './github-label.js';
import { machineRecordSchema } from './machine.js';
import { memoryRecordSchema } from './memory.js';
import { messageRecordSchema } from './message.js';
import { notificationRecordSchema } from './notification.js';
import { planRecordSchema } from './plan.js';
import { projectRecordSchema } from './project.js';
import { scheduleRecordSchema } from './schedule.js';
import { secretRecordSchema } from './secret.js';
import { teamRecordSchema } from './team.js';
import { todoRecordSchema } from './todo.js';
import { userRecordSchema } from './user.js';

export * from '../contracts/capabilities.js';
export * from '../contracts/global-instructions.js';
export * from '../contracts/work-policy.js';
export * from '../models/account-policy.js';
export * from '../models/account-suspension.js';
export * from '../models/account-sync.js';
export * from '../models/account-weight.js';
export * from '../models/account-weight-calibration.js';
export * from '../models/acp-config.js';
export * from '../models/agent.js';
export * from '../models/api-key.js';
export * from '../models/claude-login.js';
export * from '../models/claude-rate-limit.js';
export * from '../models/conversation-model.js';
export * from '../models/conversation-usage.js';
export * from '../models/daily-usage.js';
export * from '../models/model-display.js';
export * from '../models/model-source.js';
export * from '../models/model-unavailable.js';
export * from '../models/provider.js';
export * from '../models/provider-model-input.js';
export * from '../models/provider-preset-data.js';
export * from '../models/provider-preset-labels.js';
export {
  defaultAuthHeaderForProvider,
  isPresetAnthropicAuthHeaderMismatch,
  maskProviderApiKey,
  PROVIDER_PRESET_META,
  type ProviderPresetMeta,
} from '../models/provider-preset-meta.js';
export * from '../models/provider-presets.js';
export * from '../models/routing-rule.js';
export * from '../models/runner-accounts.js';
export * from '../models/token-usage.js';
export * from '../models/top-models.js';
export * from '../tools/composio.js';
export * from '../tools/connector-directory.js';
export * from '../tools/diff-glance.js';
export * from '../tools/document-diff.js';
export {
  COMPARE_FILE_STATUSES,
  type CompareFile,
  compareFileSchema,
} from '../tools/git-ops.js';
export * from '../tools/mcp-connector.js';
export * from '../tools/mcp-local.js';
export * from '../tools/skill.js';
export * from '../tools/verify.js';
export * from './artifact.js';
export * from './artifact-note.js';
export * from './backup-status.js';
export * from './build.js';
export * from './chat-block.js';
export * from './chat-chart.js';
export * from './chief.js';
export * from './chief-reply-ids.js';
export * from './common.js';
export * from './coordinator-thread.js';
export * from './deploy-status.js';
export * from './design.js';
export * from './github.js';
export * from './github-label.js';
export * from './host-migration.js';
export * from './input-record.js';
export * from './local-api.js';
export * from './machine.js';
export * from './machine-capabilities.js';
export * from './memory.js';
export * from './message.js';
export * from './needs-you.js';
export * from './notification.js';
export * from './plan.js';
export * from './project.js';
export * from './prompts.js';
export * from './quick-replies.js';
export * from './reply-diagram.js';
export * from './reply-mark.js';
export * from './reply-widget.js';
export * from './report.js';
export * from './review.js';
export * from './runtime-block.js';
export * from './schedule.js';
export * from './secret.js';
export * from './step.js';
export * from './system-row.js';
export * from './task-app.js';
export * from './task-request.js';
export * from './tasks.js';
export * from './team.js';
export * from './thread-pr.js';
export * from './todo.js';
export * from './turn-error.js';
export * from './user.js';
export * from './worker-brief-text.js';

export const RECORD_SCHEMAS = {
  user: userRecordSchema,
  team: teamRecordSchema,
  project: projectRecordSchema,
  todo: todoRecordSchema,
  github_label: githubLabelRecordSchema,
  build: buildRecordSchema,
  message: messageRecordSchema,
  plan: planRecordSchema,
  schedule: scheduleRecordSchema,
  notification: notificationRecordSchema,
  agent_memory: memoryRecordSchema,
  provider: providerRecordSchema,
  secret: secretRecordSchema,
  api_key: apiKeyRecordSchema,
  machine: machineRecordSchema,
  token_usage: tokenUsageSchema,
  chief: chiefRecordSchema,
  chief_thread: chiefThreadSchema,
  chief_message: messageRecordSchema,
} as const satisfies Record<string, z.ZodType>;

export type RecordTableName = keyof typeof RECORD_SCHEMAS;
export * from './stream.js';
export * from './stream-summary.js';
export * from './stream-workspace-checkout.js';
