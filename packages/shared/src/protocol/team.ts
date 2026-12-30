import { z } from 'zod';
import { agentRecordSchema } from '../models/agent.js';
import { epochMs, recordId } from './common.js';
import { accountSwitchRunningSessionsSchema } from './machine-capabilities.js';
import { userRecordSchema } from './user.js';

export const teamPlanSchema = z.string();

export const teamRecordSchema = z.object({
  id: recordId,
  name: z.string(),
  createdAt: epochMs,
  plan: teamPlanSchema,
  avatarStyle: z.string().nullable(),
  defaultMachineId: recordId.nullable().optional(),
  accountSwitchRunningSessions: accountSwitchRunningSessionsSchema.optional(),
  automaticAccountSwitching: z.boolean().optional(),
});
export type TeamRecord = z.infer<typeof teamRecordSchema>;

export const memberTypeSchema = z.enum(['user', 'agent']);
export const teamMemberSchema = z
  .object({
    id: recordId,
    teamId: recordId,
    actorId: recordId,
    memberType: memberTypeSchema,
    actor: z.union([agentRecordSchema.loose(), userRecordSchema.loose()]).optional(),
  })
  .loose();
export type TeamMember = z.infer<typeof teamMemberSchema>;
