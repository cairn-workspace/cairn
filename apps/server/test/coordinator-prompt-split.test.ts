import { AGENT_ASK_PARKED_REASON } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  DEFAULT_COORDINATOR_REANCHOR_NOTE,
} from '../src/prompts/coordinator.js';
import {
  assertCoordinatorStablePrefix,
  PromptReanchorTracker,
} from '../src/services/coordinator/prompt-split.js';

describe('coordinator prompt-split & 8-turn re-anchor', () => {
  test('assertCoordinatorStablePrefix accepts the Cairn-authored protocol prompt', () => {
    expect(() => assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT)).not.toThrow();
  });

  test('assertCoordinatorStablePrefix rejects volatile timestamps in stablePrefix', () => {
    expect(() => assertCoordinatorStablePrefix('Prefix with Date.now() leaked')).toThrow(
      /Date\.now/,
    );

    expect(() =>
      assertCoordinatorStablePrefix('Prefix with 2026-12-09T15:51:54Z timestamp'),
    ).toThrow(/ISO-8601/);
  });

  test('PromptReanchorTracker follows 8-turn F........F.. cadence per thread', () => {
    const tracker = new PromptReanchorTracker();
    const pattern: Array<'F' | '.'> = [];
    for (let i = 1; i <= 18; i += 1) {
      const note = tracker.next('thread-a', 1);
      pattern.push(note === null ? '.' : 'F');
    }
    expect(pattern.join('')).toBe('F.......F.......F.');
    expect(tracker.next('thread-b', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-b', 1)).toBeNull();
  });

  test('PromptReanchorTracker re-anchors immediately on reset(threadId) and epoch change', () => {
    const tracker = new PromptReanchorTracker();
    expect(tracker.next('thread-a', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 1)).toBeNull();
    expect(tracker.next('thread-a', 1)).toBeNull();

    tracker.reset('thread-a');
    expect(tracker.peekTurn('thread-a')).toBe(0);
    expect(tracker.next('thread-a', 1)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 1)).toBeNull();

    // Epoch bump (e.g. session compaction / fresh native session) re-anchors immediately.
    expect(tracker.next('thread-a', 2)).toBe(DEFAULT_COORDINATOR_REANCHOR_NOTE);
    expect(tracker.next('thread-a', 2)).toBeNull();
  });

  test('COORDINATOR_PROTOCOL_PROMPT enforces zero-preamble concise prose', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('genui');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('cairn.sendPrompt');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('ask_user');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('attach_file');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('Machine tools');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('dispatch_task');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('list_tasks');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('search_history');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('zero preamble');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('好的，我来帮你');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('message_task');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('memory_write');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('templates/skills');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('linters');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('(todo:');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('file paths');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('in-flight edits');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('unarchived');
    expect(COORDINATOR_PROTOCOL_PROMPT).not.toContain('new goals -> `dispatch_task`');
  });

  test('DEFAULT_COORDINATOR_REANCHOR_NOTE keeps universal verification rule without hardcoded tool names', () => {
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('list_tasks');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('search_history');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toMatch(/verify/i);
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('(todo:');
  });

  test('DEFAULT_COORDINATOR_REANCHOR_NOTE prohibits trailing offer questions and duplicate dispatch over message_task', () => {
    expect(() => assertCoordinatorStablePrefix(DEFAULT_COORDINATOR_REANCHOR_NOTE)).not.toThrow();
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('list_tasks');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain('search_history');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('plain declarative sentences');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('message_task');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).not.toContain(
      'for all new work, call `dispatch_task` normally',
    );
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('`dispatch_task` with `taskId`');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('`dispatch_task` with `sourceTaskId`');
  });
  test('DEFAULT_COORDINATOR_REANCHOR_NOTE and AGENT_ASK_PARKED_REASON forbid trailing offer questions and duplicate parked ask loops', () => {
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toContain('error explanations');
    expect(AGENT_ASK_PARKED_REASON).toContain(
      'a second ask_user would put the same card there twice',
    );
    expect(AGENT_ASK_PARKED_REASON).toContain('Say in one sentence that you are waiting');
  });
});
