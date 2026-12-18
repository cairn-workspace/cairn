import { describe, expect, test } from 'vitest';
import {
  commitSubjectViolation,
  githubUserCommitIdentity,
  taskCommitSubject,
} from '../src/index.js';

const FORWARDED =
  '[Forwarded verbatim from the owner]\n![pasted-image-1.png](attachment:x/y.png)\n> scrolling fast leaves a ghost card\n[End of forwarded owner message]\n\n[Briefing from the Coordinator: clues]\nGhost card on fast scroll';

describe('taskCommitSubject', () => {
  test('uses the task title when there is one', () => {
    expect(taskCommitSubject({ title: 'fix ghost card', prompt: FORWARDED, sessionId: 's1' })).toBe(
      'fix ghost card',
    );
  });

  test('without a title skips protocol headers, images and quotes', () => {
    expect(taskCommitSubject({ prompt: FORWARDED, sessionId: 's1' })).toBe(
      'Ghost card on fast scroll',
    );
  });

  test('falls back to the session id when nothing usable remains', () => {
    expect(
      taskCommitSubject({ prompt: '[Forwarded verbatim from the owner]\n', sessionId: 's1' }),
    ).toBe('Cairn task s1');
  });

  test('keeps one short line', () => {
    const subject = taskCommitSubject({
      title: `a\n${'b'.repeat(300)}`,
      prompt: '',
      sessionId: 's1',
    });
    expect(subject).not.toContain('\n');
    expect(subject.length).toBeLessThanOrEqual(100);
  });
});

describe('commitSubjectViolation', () => {
  test.each([
    '[Forwarded verbatim from the owner]',
    '[Briefing from the Coordinator: factual clues]',
    '[End of forwarded owner message]',
    '[anything in brackets]',
    '',
  ])('refuses %j', (subject) => {
    expect(commitSubjectViolation(subject)).not.toBeNull();
  });

  test.each(['fix(web): stop ghost hover cards on fast scroll', '[web] fix ghost hover cards'])(
    'accepts %j',
    (subject) => {
      expect(commitSubjectViolation(subject)).toBeNull();
    },
  );
});

describe('githubUserCommitIdentity', () => {
  test('uses the account id noreply email and the profile name', () => {
    expect(
      githubUserCommitIdentity({ login: 'octo', githubUserId: 42, githubName: 'Octo Cat' }),
    ).toEqual({ name: 'Octo Cat', email: '42+octo@users.noreply.github.com' });
  });

  test('without an id or name falls back to the login', () => {
    expect(
      githubUserCommitIdentity({ login: 'octo', githubUserId: null, githubName: null }),
    ).toEqual({
      name: 'octo',
      email: 'octo@users.noreply.github.com',
    });
  });
});
