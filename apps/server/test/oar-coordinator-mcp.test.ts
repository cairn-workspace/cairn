import type { TaskRequest } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { enrichWorkerPromptWithOwnerRequest } from '../src/services/oar-coordinator-mcp.js';

function makeRequest(texts: string[]): TaskRequest {
  return {
    segments: texts.map((text, index) => ({
      author: 'owner',
      sourceRef: null,
      text,
      source: { kind: 'chat', threadId: 'chief-1', messageId: `m-${index}`, span: 'whole' },
    })),
    siblings: [],
    difficulty: null,
    titleSource: 'coordinator',
    titleSourceRef: null,
  };
}

describe('enrichWorkerPromptWithOwnerRequest', () => {
  test('appends non-empty verbatim owner segments missing from the Coordinator prompt', () => {
    const out = enrichWorkerPromptWithOwnerRequest(
      'Paraphrased task instructions.',
      makeRequest(['  ', 'Fix the task-shipping helper for multi-spec E2E.']),
    );
    expect(out).toBe(
      'Paraphrased task instructions.\n\nOriginal owner request (verbatim):\nFix the task-shipping helper for multi-spec E2E.',
    );
  });

  test('returns prompt unchanged when request is undefined or already verbatim in prompt', () => {
    expect(enrichWorkerPromptWithOwnerRequest('Keep as-is.', undefined)).toBe('Keep as-is.');
    expect(
      enrichWorkerPromptWithOwnerRequest(
        'Fix the typo in README.md.',
        makeRequest(['Fix the typo in README.md.']),
      ),
    ).toBe('Fix the typo in README.md.');
  });
});
