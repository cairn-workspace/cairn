import { describe, expect, test } from 'vitest';
import { FEEDBACK_API_OPS } from '../src/protocol/client-api/ops-feedback.js';
import { feedbackSubmitBodySchema } from '../src/tools/remote-access.js';

function submitParams() {
  return FEEDBACK_API_OPS.find((entry) => entry.id === 'feedback.submit')?.params;
}

function buildSubmitBody(input: Record<string, unknown>): Record<string, unknown> {
  const build = FEEDBACK_API_OPS.find((entry) => entry.id === 'feedback.submit')?.buildBody;
  if (!build) throw new Error('feedback.submit buildBody missing');
  return build(input) as Record<string, unknown>;
}

describe('feedback.submit ops-feedback params and buildBody', () => {
  const clientContext = {
    platform: 'win32' as const,
    arch: 'x64',
    osVersion: '10.0.26100',
    appVersion: '0.1.9803',
    channel: 'Stable',
  };

  test('declares clientContext and clientLogs body params and forwards them when provided', () => {
    const params = submitParams();
    expect(params?.clientContext?.in).toBe('body');
    expect(params?.clientContext?.type).toBe('json');
    expect(params?.clientLogs?.in).toBe('body');
    expect(params?.clientLogs?.type).toBe('string');

    const input = {
      message: 'EPERM rename failed',
      errorSummary: 'EPERM os error 5',
      includeLogs: true,
      reportId: 'err_unit_0001',
      clientContext,
      clientLogs: '[2026-12-29T12:00:00Z] failure source=update',
    };
    const body = buildSubmitBody(input);
    expect(body.clientContext).toEqual(clientContext);
    expect(body.clientLogs).toBe(input.clientLogs);
    expect(body.message).toBe('EPERM rename failed');
    expect(body.reportId).toBe('err_unit_0001');

    const parsed = feedbackSubmitBodySchema.parse(body);
    expect(parsed.clientContext?.platform).toBe('win32');
    expect(parsed.clientLogs).toBe(input.clientLogs);
  });

  test('omits clientContext when undefined and clientLogs when not a string', () => {
    const body = buildSubmitBody({
      message: 'legacy report',
      includeLogs: false,
    });
    expect('clientContext' in body).toBe(false);
    expect('clientLogs' in body).toBe(false);
    expect(body.includeLogs).toBe(false);

    const bodyExplicitUndefined = buildSubmitBody({
      message: 'explicit undefined',
      clientContext: undefined,
      clientLogs: undefined,
    });
    expect('clientContext' in bodyExplicitUndefined).toBe(false);
    expect('clientLogs' in bodyExplicitUndefined).toBe(false);

    const bodyNonStringLogs = buildSubmitBody({
      message: 'non string logs',
      clientLogs: 123,
    });
    expect('clientLogs' in bodyNonStringLogs).toBe(false);

    const parsed = feedbackSubmitBodySchema.parse(body);
    expect(parsed.clientContext).toBeUndefined();
    expect(parsed.clientLogs).toBeUndefined();
  });
});
