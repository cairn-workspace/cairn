import { describe, expect, it } from 'vitest';
import {
  langfuseBaseAddress,
  sameTracingHost,
  TRACING_KEY_SECRET,
  tracingConnectionSchema,
  tracingDeliverySchema,
  tracingEndpoint,
  tracingRedactionValues,
  tracingSettingsSchema,
  tracingTestResponseSchema,
  tracingUpdateBodySchema,
} from '../src/tools/tracing-settings.js';

describe('tracing-settings', () => {
  it('normalizes langfuse base addresses and endpoints', () => {
    expect(langfuseBaseAddress('  https://cloud.langfuse.com///  ')).toBe(
      'https://cloud.langfuse.com',
    );
    expect(langfuseBaseAddress('https://cloud.langfuse.com/api/public/otel/v1/traces/')).toBe(
      'https://cloud.langfuse.com',
    );
    expect(langfuseBaseAddress('https://cloud.langfuse.com/api/public/otel/')).toBe(
      'https://cloud.langfuse.com',
    );
    expect(
      tracingEndpoint('langfuse', 'https://cloud.langfuse.com/api/public/otel/v1/traces'),
    ).toBe('https://cloud.langfuse.com/api/public/otel');
    expect(tracingEndpoint('otlp', '  https://otel.example.com/v1/traces  ')).toBe(
      'https://otel.example.com/v1/traces',
    );
  });

  it('compares tracing hosts by origin and rejects invalid URLs', () => {
    expect(
      sameTracingHost('https://cloud.langfuse.com/a', 'https://cloud.langfuse.com/b?x=1'),
    ).toBe(true);
    expect(sameTracingHost('https://cloud.langfuse.com', 'http://cloud.langfuse.com')).toBe(false);
    expect(sameTracingHost('https://cloud.langfuse.com:444', 'https://cloud.langfuse.com')).toBe(
      false,
    );
    expect(sameTracingHost('not-a-url', 'https://cloud.langfuse.com')).toBe(false);
    expect(sameTracingHost('https://cloud.langfuse.com', 'not-a-url')).toBe(false);
  });

  it('extracts redaction values only for TRACING_KEY_SECRET with minimum length 8', () => {
    expect(tracingRedactionValues('other.secret', 'Authorization=Bearer secretvalue123')).toEqual(
      [],
    );
    expect(
      tracingRedactionValues(
        TRACING_KEY_SECRET,
        'Authorization=Bearer token123456, X-Api-Key=short7,=missingName, MalformedEntry, X-Long=12345678',
      ),
    ).toEqual(['Bearer token123456', 'token123456', '12345678', '12345678']);
    expect(tracingRedactionValues(TRACING_KEY_SECRET, 'X-Short=aaaaaaa')).toEqual([]);
  });

  it('validates tracing settings, connection, update, delivery, and test response schemas', () => {
    expect(
      tracingConnectionSchema.parse({
        service: 'langfuse',
        address: '  https://cloud.langfuse.com  ',
        publicKey: '  pk-lf-123  ',
        key: '  sk-lf-123  ',
      }),
    ).toEqual({
      service: 'langfuse',
      address: 'https://cloud.langfuse.com',
      publicKey: 'pk-lf-123',
      key: 'sk-lf-123',
    });
    expect(tracingConnectionSchema.safeParse({ service: 'otlp', address: '   ' }).success).toBe(
      false,
    );
    expect(tracingUpdateBodySchema.parse({ enabled: true, connection: null })).toEqual({
      enabled: true,
      connection: null,
    });
    expect(tracingDeliverySchema.safeParse({ at: -1, error: null }).success).toBe(false);
    expect(
      tracingSettingsSchema.parse({
        managedByEnvironment: false,
        enabled: true,
        service: 'otlp',
        address: 'https://otel.example.com',
        publicKey: null,
        hasKey: true,
        headerNames: ['Authorization'],
        lastDelivery: { at: 0, error: null },
      }).hasKey,
    ).toBe(true);
    expect(
      tracingTestResponseSchema.parse({
        ok: false,
        latencyMs: 12,
        problem: 'unreachable',
        detail: 'ECONNREFUSED',
      }).problem,
    ).toBe('unreachable');
    expect(tracingTestResponseSchema.safeParse({ ok: true, latencyMs: 1.5 }).success).toBe(false);
  });
});
