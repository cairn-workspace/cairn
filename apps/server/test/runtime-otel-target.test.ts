import { describe, expect, it } from 'vitest';
import { langfuseScoresTarget, runtimeTarget } from '../src/system/runtime-otel-target.js';

describe('system/runtime-otel-target', () => {
  it('parses valid CAIRN_OTEL_ENDPOINT targets and returns null for missing or invalid endpoints', () => {
    expect(runtimeTarget({})).toBeNull();
    expect(runtimeTarget({ CAIRN_OTEL_ENDPOINT: 'not-a-url' })).toBeNull();

    const parsed = runtimeTarget({
      CAIRN_OTEL_ENDPOINT: 'https://cloud.langfuse.com/api/public/otel/v1/traces',
      CAIRN_OTEL_HEADERS: 'Authorization=Basic abc123',
    });
    expect(parsed?.url.href).toBe('https://cloud.langfuse.com/api/public/otel/v1/traces');
    expect(parsed?.headers.authorization).toBe('Basic abc123');
  });

  it('derives Langfuse scores URL from CAIRN_OTEL_ENDPOINT or OTEL_EXPORTER_OTLP_ENDPOINT fallback', () => {
    expect(
      langfuseScoresTarget({
        CAIRN_OTEL_ENDPOINT: 'https://lf.example.com/prefix/api/public/otel/v1/traces///',
        CAIRN_OTEL_HEADERS: 'Authorization=Basic token-cairn',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://ignored.example.com/api/public/otel/v1/traces',
      }),
    ).toEqual({
      url: 'https://lf.example.com/prefix/api/public/scores',
      authorization: 'Basic token-cairn',
    });

    expect(
      langfuseScoresTarget({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://lf.example.com/api/public/otel/v1/traces',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Basic token-otel',
      }),
    ).toEqual({
      url: 'https://lf.example.com/api/public/scores',
      authorization: 'Basic token-otel',
    });

    expect(
      langfuseScoresTarget({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://lf.example.com/api/public/otel/v1/traces',
      }),
    ).toEqual({
      url: 'https://lf.example.com/api/public/scores',
    });

    expect(
      langfuseScoresTarget({
        CAIRN_OTEL_ENDPOINT: 'https://collector.example.com/v1/traces',
      }),
    ).toBeNull();
    expect(
      langfuseScoresTarget({
        OTEL_EXPORTER_OTLP_ENDPOINT: '://bad',
      }),
    ).toBeNull();
  });
});
