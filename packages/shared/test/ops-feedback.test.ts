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

  test('declares attachments body param, forwards valid attachments, and enforces strict bounds', () => {
    const params = submitParams();
    expect(params?.attachments?.in).toBe('body');
    expect(params?.attachments?.type).toBe('json');

    const attachments = [
      {
        attachmentId: 'att_001',
        fileName: 'screenshot.png',
        mimeType: 'image/png',
        sizeBytes: 120_400,
        kind: 'image' as const,
        url: 'https://example.com/media/screenshot.png',
      },
      {
        attachmentId: 'att_002',
        fileName: 'repro.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 4_200_000,
        kind: 'video' as const,
      },
    ];
    const body = buildSubmitBody({
      message: 'UI glitch with video and screenshot',
      attachments,
    });
    expect(body.attachments).toEqual(attachments);
    const parsed = feedbackSubmitBodySchema.parse(body);
    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.attachments?.[0]?.fileName).toBe('screenshot.png');

    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'too many files',
        attachments: Array.from({ length: 6 }, (_, i) => ({
          fileName: `f${i}.png`,
          mimeType: 'image/png',
          sizeBytes: 1024,
          kind: 'image',
        })),
      }).success,
    ).toBe(false);

    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'single file too big',
        attachments: [
          {
            fileName: 'huge.mp4',
            mimeType: 'video/mp4',
            sizeBytes: 10 * 1024 * 1024 + 1,
            kind: 'video',
          },
        ],
      }).success,
    ).toBe(false);

    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'total bytes too big',
        attachments: Array.from({ length: 3 }, (_, i) => ({
          fileName: `clip-${i}.mp4`,
          mimeType: 'video/mp4',
          sizeBytes: 9 * 1024 * 1024,
          kind: 'video',
        })),
      }).success,
    ).toBe(false);

    expect(
      feedbackSubmitBodySchema.safeParse({
        message: 'unsafe url',
        attachments: [
          {
            fileName: 'shot.png',
            mimeType: 'image/png',
            sizeBytes: 512,
            kind: 'image',
            url: 'javascript:alert(1)',
          },
        ],
      }).success,
    ).toBe(false);
  });

  test('declares required params, forwards route and errorSummary strings only, and defines read-only feedback.status', () => {
    const submitOp = FEEDBACK_API_OPS.find((entry) => entry.id === 'feedback.submit');
    const statusOp = FEEDBACK_API_OPS.find((entry) => entry.id === 'feedback.status');

    expect(submitOp?.params?.message?.required).toBe(true);
    expect(submitOp?.params?.includeLogs?.description).toContain('default true');
    expect(submitOp?.buildPath({})).toBe('/api/feedback');

    const withStrings = buildSubmitBody({
      message: 'Crash on settings',
      route: '/settings/models',
      errorSummary: 'TypeError: cannot read',
    });
    expect(withStrings.route).toBe('/settings/models');
    expect(withStrings.errorSummary).toBe('TypeError: cannot read');

    const withNonStrings = buildSubmitBody({
      message: 'Crash on settings',
      route: 404,
      errorSummary: null,
    });
    expect('route' in withNonStrings).toBe(false);
    expect('errorSummary' in withNonStrings).toBe(false);

    expect(statusOp?.agentPolicy?.readOnly).toBe(true);
    expect(statusOp?.params?.reportId?.required).toBe(true);
    expect(statusOp?.buildPath({ reportId: 'rpt/1' })).toBe('/api/feedback/rpt%2F1');

    const logsOp = FEEDBACK_API_OPS.find((entry) => entry.id === 'feedback.logs');
    expect(logsOp?.method).toBe('GET');
    expect(logsOp?.routeTemplate).toBe('/api/feedback/logs');
    expect(logsOp?.agentPolicy?.readOnly).toBe(true);
    expect(logsOp?.buildPath({})).toBe('/api/feedback/logs');
  });
});
