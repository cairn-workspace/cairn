import { describe, expect, test } from 'vitest';
import {
  describeDispatchOutcome,
  describeInspectStatus,
  describeSteerOutcome,
  describeStopOutcome,
} from '../src/runtime/coordinator/coordinator-tool-summary.js';

const STARTED = 'Started on tw-dev; Cairn will report back automatically when it finishes.';

describe('describeDispatchOutcome', () => {
  test('a plain start says only where it started and keeps raw runner names out of the reply note', () => {
    const plain = describeDispatchOutcome({ status: 'opening', machineName: 'tw-dev' });
    expect(plain.summary).toBe(STARTED);
    expect(plain.note).not.toContain('model switch');
    expect(plain.note).not.toContain('which computer');
    expect(plain.note).toMatch(/omit machine names in default dispatch confirmations/i);
    const iso = describeDispatchOutcome({
      status: 'opening',
      machineName: 'verify-mac-e7005f22',
    });
    expect(iso.summary).not.toContain('verify-mac-e7005f22');
    expect(iso.note).not.toContain('verify-mac-e7005f22');
    const dotLocal = describeDispatchOutcome({
      status: 'opening',
      machineName: 'Mac-mini.local',
    });
    expect(dotLocal.summary).not.toContain('.local');
    expect(dotLocal.summary).toContain('Mac-mini');
  });

  test('a rate-limited #1 is named in one short clause', () => {
    const plain = describeDispatchOutcome({
      status: 'opening',
      machineName: 'tw-dev',
      modelFallback: {
        from: 'claude-code/claude-sonnet-4-6',
        to: 'codex/gpt-5.5',
        reason: 'rate_limited',
      },
    });
    expect(plain.summary).toBe(
      `claude-code/claude-sonnet-4-6 is rate limited, so this task uses the next top model codex/gpt-5.5. ${STARTED}`,
    );
    expect(plain.note).toContain('mention the model switch in one short clause');
  });

  test('an unavailable #1 says unavailable', () => {
    const plain = describeDispatchOutcome({
      status: 'opening',
      machineName: 'tw-dev',
      modelFallback: { from: 'a/x', to: 'b/y', reason: 'unavailable' },
    });
    expect(
      plain.summary.startsWith('a/x is unavailable, so this task uses the next top model b/y.'),
    ).toBe(true);
  });

  test('parked_offline offers clear owner choices without jargon', () => {
    const parked = describeDispatchOutcome({ status: 'parked_offline', machineName: null });
    expect(parked.note).toContain('offer clear choices');
    expect(parked.note).not.toContain('parked_offline');
  });
});

describe('describeSteerOutcome', () => {
  test('formats live_steer, followup_queued, and followup_resume with and without trimmed host', () => {
    expect(describeSteerOutcome({ mode: 'live_steer', machineName: ' tw-dev ' })).toBe(
      'Follow-up message delivered to the running task on tw-dev.',
    );
    expect(describeSteerOutcome({ mode: 'live_steer', machineName: '   ' })).toBe(
      'Follow-up message delivered to the running task.',
    );
    expect(describeSteerOutcome({ mode: 'followup_queued', machineName: 'macmini' })).toBe(
      'Follow-up received; it will continue on macmini after the current step finishes.',
    );
    expect(describeSteerOutcome({ mode: 'followup_queued', machineName: null })).toBe(
      'Follow-up received; it will continue after the current step finishes.',
    );
    expect(describeSteerOutcome({ mode: 'followup_resume', machineName: 'tw-dev' })).toBe(
      'Follow-up sent; the task resumed on tw-dev and will report back automatically when finished.',
    );
    expect(describeSteerOutcome({ mode: 'followup_resume' })).toBe(
      'Follow-up sent; the task resumed on an online computer and will report back automatically when finished.',
    );
    expect(describeSteerOutcome({ mode: 'live_steer', forwardedAttachments: 2 })).toBe(
      "Follow-up message delivered to the running task. The owner's 2 attachments went with it.",
    );
  });
});

describe('describeStopOutcome', () => {
  test('distinguishes delivered, already stopped, and pending stop', () => {
    expect(describeStopOutcome({ status: 'active', delivered: true })).toBe(
      'Stop request sent; the task is shutting down now.',
    );
    expect(describeStopOutcome({ status: 'disposed', delivered: false })).toBe(
      'The task is already stopped.',
    );
    expect(describeStopOutcome({ status: 'failed', delivered: false })).toBe(
      'The task is already stopped.',
    );
    expect(describeStopOutcome({ status: 'active', delivered: false })).toBe(
      'The task has been marked to stop.',
    );
  });
});

describe('describeInspectStatus', () => {
  test('includes trimmed machine name when present and omits it when absent', () => {
    expect(describeInspectStatus({ status: 'active', machineName: ' tw-dev ' })).toBe(
      'Running on tw-dev.',
    );
    expect(describeInspectStatus({ status: 'active', machineName: '  ' })).toBe('Running.');
    expect(describeInspectStatus({ status: 'parked_offline', machineName: 'macmini' })).toBe(
      'Waiting because macmini is currently offline; will start automatically once it reconnects.',
    );
    expect(describeInspectStatus({ status: 'parked_offline', machineName: null })).toBe(
      'Waiting because no computer is online; will start automatically once one reconnects.',
    );
  });
});
