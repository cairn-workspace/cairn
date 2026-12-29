import {
  OAR_MANAGED_HARNESSES,
  type OarManagedHarnessRuntime,
} from '../contracts/oar-harnesses.js';
import { BRIEF_MARKER_BEGIN, BRIEF_MARKER_END } from './brief-markers.js';

export { BRIEF_MARKER_BEGIN, BRIEF_MARKER_END };

export type BriefBackendId = OarManagedHarnessRuntime | 'claude-code';

export const BRIEF_BACKEND_IDS: readonly BriefBackendId[] = Object.freeze([
  ...OAR_MANAGED_HARNESSES.map((harness) => harness.id as OarManagedHarnessRuntime),
  'claude-code',
]);

const DEFAULT_BRIEF_CANDIDATES: readonly string[] = Object.freeze(['AGENTS.md', 'AGENTS.MD']);

const BRIEF_CANDIDATE_OVERRIDES: Readonly<Partial<Record<BriefBackendId, readonly string[]>>> = {
  pi: ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'],
  claude: ['CLAUDE.md'],
  'claude-code': ['CLAUDE.md'],
  antigravity: ['AGENTS.md', 'AGENTS.MD', 'GEMINI.md'],
};

export const BRIEF_CANDIDATES: Record<BriefBackendId, readonly string[]> = Object.freeze(
  Object.fromEntries(
    BRIEF_BACKEND_IDS.map((backend) => [
      backend,
      BRIEF_CANDIDATE_OVERRIDES[backend] ?? DEFAULT_BRIEF_CANDIDATES,
    ]),
  ) as Record<BriefBackendId, readonly string[]>,
);

export const BRIEF_RECONCILE_FILENAMES: readonly string[] = [
  ...new Set(BRIEF_BACKEND_IDS.flatMap((backend) => BRIEF_CANDIDATES[backend])),
];
