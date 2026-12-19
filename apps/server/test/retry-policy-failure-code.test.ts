import { describe, expect, test } from 'vitest';
import { failureCodeOfOarError } from '../src/services/tasks/retry-policy.js';

const PROVIDER_401 = '401: {"type":"authentication_error","message":"Invalid credential"}';

describe('a failed task is named by the runner class first, then by its message', () => {
  test('a runner class other than unknown names the failure even when the message reads like a provider error', () => {
    expect(failureCodeOfOarError({ code: 'runtime_exited', message: PROVIDER_401 })).toBe(
      'runtime_exited',
    );
  });

  test('an unknown runner class falls back to the shared message classifier', () => {
    expect(failureCodeOfOarError({ code: 'unknown', message: PROVIDER_401 })).toBe('auth');
  });
});
