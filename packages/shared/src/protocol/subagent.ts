import { replaceDelimitedSpans } from '../tools/linear-text.js';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';

export const SUBAGENT_TOOL_NAME = TOOL_NAMES.subagent;
const SUBAGENT_SUMMARY_MAX_CHARS = 8_000;

export const SUBAGENT_TOOL_DEF: RemoteToolDef = {
  name: SUBAGENT_TOOL_NAME,
  description:
    'Run a focused read-only sub-agent in this Coordinator turn and return its bounded summary straight back without creating a task thread. Use for parallel multi-record lookups, run diagnostics, or history checks.',
  replaySafe: true,
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Self-contained lookup or analysis task for the sub-agent.',
      },
      label: {
        type: 'string',
        description: 'Short label shown in the chat trace row (at most 60 characters).',
      },
      context: {
        type: 'string',
        description: 'Optional focused background context (at most 16,000 characters).',
      },
      mode: {
        type: 'string',
        description:
          'Optional mode: "fresh" (default) starts clean; "fork" clones parent history to reuse prompt cache.',
      },
      tools: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional read-only tool subset; omit for all default read-only tools.',
      },
    },
    required: ['task'],
  },
};

const CONTROL_TAG_OPEN_RE =
  /<(\/?(?:system-reminder|turn_state|untrusted|preferences|how_you_work|work|interjections|truth|channel|asking|talking|events|delivery|tools|turn_notes|quick_replies))\b/i;
const ROLE_LINE_RE = /^([ \t]*)(Human|Assistant|System):/gm;

export function sanitizeSubagentSummary(
  text: string,
  childId: string,
): { summary: string; truncated: boolean; flaggedPatterns: string[] } {
  const flagged = new Set<string>();
  let cleaned = replaceDelimitedSpans(
    text,
    { open: CONTROL_TAG_OPEN_RE, close: () => '>' },
    (span, open) => {
      flagged.add((open[1] ?? '').replace(/^\//, '').toLowerCase());
      return `&lt;${span.slice(1)}`;
    },
  );
  cleaned = cleaned.replace(ROLE_LINE_RE, (_match, indent: string, role: string) => {
    flagged.add(`${role}:`);
    return `${indent}\\${role}:`;
  });
  const flaggedPatterns = [...flagged];
  if (flaggedPatterns.length > 0) {
    cleaned = `[subagent output escaped instruction-shaped pattern(s): ${flaggedPatterns.join(', ')}]\n${cleaned}`;
  }
  if (cleaned.length <= SUBAGENT_SUMMARY_MAX_CHARS) {
    return { summary: cleaned, truncated: false, flaggedPatterns };
  }
  const suffix = `\n[truncated; full trace in childId=${childId}]`;
  return {
    summary: `${cleaned.slice(0, SUBAGENT_SUMMARY_MAX_CHARS)}${suffix}`,
    truncated: true,
    flaggedPatterns,
  };
}
