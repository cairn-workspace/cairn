import { derivePlaceholderTitle, PLACEHOLDER_TITLE_FALLBACK } from '@cairn/shared';
import type { ProjectContent, TodoRecord } from '../src/types/records.js';

export const TEAM_ID = 'BoZYfvqKSGanlxsXVbXSa';
export const PROJECT_ID = 'ZAQczKCu0MOAzC1ZqcFlX';
export const PROJECT_NAME = 'r3-lifecycle';
export const PROJECT_INITIAL = 'r';
export const USER_NAME = 'Alice Chen';
export const MACHINE_NAME = 'studioMac-0001.local';
export const MACHINE_ID = 'TlZ2sSD4EJCxjNJqVhdo_';
export const MACHINE_REMOTE_ID = 'Kd8fG2hJ4mN9pQ1rStUvWx3';
export const MACHINE_REMOTE_NAME = 'mea-wsl';
export const R7_BUILD_ID = '01a0c26e-23ea-734f-9847-cf9cdbce7802';

export const AGENT_MODEL = { modelId: 'claude-sonnet-5', thinkingLevel: null };

export const at = (date: string, h: number, m: number) =>
  Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+08:00`);

export const R7_DAY = '2026-09-21';
export const R3_DAY = '2026-09-19';

export const r7 = (h: number, m: number) => at(R7_DAY, h, m);

export const R8_DAY = '2026-09-22';
export const r8 = (h: number, m: number) => at(R8_DAY, h, m);

export const R3_BUILDER = { id: 'r3-builder', displayName: 'r3-builder' };

export const legacyReview: TodoRecord = {
  id: 'r3-legacy-1',
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: '在 README.md 末尾追加一行「r3 lifecycle probe」',
  spec: '在 README.md 末尾追加一行「r3 lifecycle probe」。',
  phase: 'done',
  phaseAt: at(R3_DAY, 14, 31),
  seqNum: 1,
  orderIndex: 0,
  assignment: { agentId: R3_BUILDER.id },
  agent: R3_BUILDER,
  latestBuildId: 'r3-conv-legacy-1',
  oarSessionId: 'r3-conv-legacy-1',
  lastRunAt: at(R3_DAY, 14, 30),
  hasChanges: false,
  hasPlan: false,
  buildHistory: [{ buildId: 'r3-conv-legacy-1', createdAt: at(R3_DAY, 13, 5) }],
  sourceTodo: null,
  v: 3,
};

export const legacyDone: TodoRecord = {
  id: 'r3-legacy-2',
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: '在 README.md 末尾追加一行「r3 lifecycle probe2」',
  spec: '在 README.md 末尾追加一行「r3 lifecycle probe2」。',
  phase: 'done',
  phaseAt: at(R3_DAY, 15, 5),
  seqNum: 2,
  orderIndex: 0,
  assignment: { agentId: R3_BUILDER.id },
  agent: R3_BUILDER,
  latestBuildId: 'r3-conv-legacy-2',
  oarSessionId: 'r3-conv-legacy-2',
  lastRunAt: at(R3_DAY, 14, 50),
  hasChanges: true,
  hasPlan: true,
  buildHistory: [{ buildId: 'r3-conv-legacy-2', createdAt: at(R3_DAY, 14, 43) }],
  sourceTodo: null,
  v: 4,
};

export const PROBE_ID = '7ve0iOkQ-JBpSL98zSiGc';

export function probeTodo(phase: TodoRecord['phase'], phaseAt: number): TodoRecord {
  return {
    id: PROBE_ID,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    title: '在 README.md 末尾追加一行「r7 rebaseline probe」',
    spec: '在 README.md 末尾追加一行「r7 rebaseline probe」',
    phase,
    phaseAt,
    seqNum: 9,
    orderIndex: 0,
    assignment: { agentId: R3_BUILDER.id },
    agent: R3_BUILDER,
    latestBuildId: phase === 'todo' ? null : R7_BUILD_ID,
    oarSessionId: phase === 'todo' ? null : R7_BUILD_ID,
    lastRunAt: phase === 'todo' ? null : r7(13, 21),
    hasChanges: phase === 'done',
    hasPlan: phase === 'confirm' || phase === 'done',
    buildHistory: phase === 'todo' ? [] : [{ buildId: R7_BUILD_ID, createdAt: r7(13, 21) }],
    sourceTodo: null,
    v: 2,
  };
}

export const darkFreshProbe: TodoRecord = {
  id: 'r7-dark-fresh-probe-10',
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: 'r7-dark-fresh 探针（拍完即删）',
  spec: 'r7-dark-fresh 探针（拍完即删）',
  phase: 'todo',
  phaseAt: r7(13, 55),
  seqNum: 10,
  orderIndex: 0,
  assignment: null,
  agent: null,
  latestBuildId: null,
  lastRunAt: null,
  hasChanges: false,
  hasPlan: false,
  buildHistory: [],
  sourceTodo: null,
  v: 2,
};

export const projectContent: ProjectContent = {
  name: PROJECT_NAME,
  repoName: PROJECT_NAME,
  hosted: true,
  defaultBranch: 'main',
  description: null,
};
export const PROBE_TOOL_PILLS = [
  'edit README.md',
  'bash cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)" && tail -n 3 README.md && echo …',
];

export const PROBE_TOOL_CALL_LABEL = `调用工具：${PROBE_TOOL_PILLS[1]}`;

export function localTodo(seqNum: number, spec: string, now: number): TodoRecord {
  return {
    id: `local-${seqNum}`,
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    title: derivePlaceholderTitle(spec) || PLACEHOLDER_TITLE_FALLBACK,
    spec,
    phase: 'todo',
    phaseAt: now,
    seqNum,
    orderIndex: 0,
    assignment: null,
    agent: null,
    latestBuildId: null,
    lastRunAt: null,
    hasChanges: false,
    hasPlan: false,
    buildHistory: [],
    sourceTodo: null,
    v: 2,
  };
}
