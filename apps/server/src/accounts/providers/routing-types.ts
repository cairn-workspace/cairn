import type { RequiredCapabilities } from '@cairn/shared';

export interface RouteProfile {
  id: string;
  teamId: string;
  displayName: string;
  description: string | null;
  provider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  machineId: string | null;
  tools: string[];
  secrets: string[];
  defaultSkill: string | null;
  skillsAllowlist: string[] | null;
  requiredCapabilities: RequiredCapabilities | null;
  updatedAt?: number;
  switchedFrom?: { provider: string; modelId: string; reason: string };
}
