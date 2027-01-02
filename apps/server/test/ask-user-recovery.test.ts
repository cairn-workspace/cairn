import { describe, expect, it } from 'vitest';
import { createAskUserProgressTracker } from '../src/runtime/coordinator/oar-coordinator-supervisor/ask-user-recovery.js';

describe('ask-user-recovery', () => {
  it('treats progress as present before ask_user ends and detects stalled post-ask_user turns', () => {
    const tracker = createAskUserProgressTracker();
    expect(tracker.hasPostAskUserProgress(0, '')).toBe(true);

    tracker.onToolEnded('bash', 1, 5);
    expect(tracker.hasPostAskUserProgress(1, 'hello')).toBe(true);

    tracker.onToolEnded('ask_user', 2, 5);
    expect(tracker.hasPostAskUserProgress(2, 'hello')).toBe(false);
    expect(tracker.hasPostAskUserProgress(2, 'hello   \n\t ')).toBe(false);
    expect(tracker.hasPostAskUserProgress(3, 'hello')).toBe(true);
    expect(tracker.hasPostAskUserProgress(2, 'hello next')).toBe(true);
  });

  it('tracks post-ask_user tool starts, ignores nested ask_user starts, and resets cleanly', () => {
    const tracker = createAskUserProgressTracker();
    tracker.onToolEnded('ask_user', 1, 3);
    tracker.onToolStarted('ask_user');
    expect(tracker.hasPostAskUserProgress(1, 'abc')).toBe(false);

    tracker.onToolStarted('read_file');
    expect(tracker.hasPostAskUserProgress(1, 'abc')).toBe(true);

    tracker.onToolEnded('ask_user', 2, 3);
    expect(tracker.hasPostAskUserProgress(2, 'abc')).toBe(false);

    tracker.reset();
    expect(tracker.hasPostAskUserProgress(0, '')).toBe(true);
  });
});
