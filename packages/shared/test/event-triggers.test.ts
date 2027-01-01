import { describe, expect, it } from 'vitest';
import {
  eventDeliveryLogRecordSchema,
  eventTriggerFilterRulesSchema,
  PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS,
  PR_SUBSCRIPTION_DEFAULT_MAX_WAKES,
  parseTriggerYamlFile,
  prSubscriptionSpecSchema,
  SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS,
  SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS,
  scriptProbeSpecSchema,
} from '../src/protocol/event-triggers.js';

describe('event-triggers', () => {
  it('parses valid trigger YAML and rejects path traversal, malformed YAML, and source/topic mismatches', () => {
    expect(parseTriggerYamlFile('source: github\nprompt: Check PR\n', '   ')).toEqual({
      ok: false,
      error: 'invalid trigger file name',
    });
    expect(parseTriggerYamlFile('source: github\nprompt: Check PR\n', '../evil.yaml')).toEqual({
      ok: false,
      error: 'invalid trigger file name',
    });
    expect(parseTriggerYamlFile('source: github\nprompt: Check PR\n', 'sub\\evil.yaml')).toEqual({
      ok: false,
      error: 'invalid trigger file name',
    });

    const malformed = parseTriggerYamlFile('source: [unclosed', 'bad.yaml');
    expect(malformed.ok).toBe(false);

    const mismatch = parseTriggerYamlFile(
      'source: github\ntopic: slack.mention\nprompt: Check\n',
      'mismatch.yaml',
    );
    expect(mismatch).toEqual({
      ok: false,
      error: 'topic slack.mention does not match source github',
    });

    const unknownKey = parseTriggerYamlFile(
      'source: github\nprompt: Check\nextraField: 1\n',
      'extra.yaml',
    );
    expect(unknownKey.ok).toBe(false);

    const ok = parseTriggerYamlFile(
      'name: PR Watcher\nsource: github\ntopic: github.pull_request\nprompt: Review PR\nrules:\n  label: urgent\n  pattern: "^fix:"\n',
      '  pr-watch.yaml  ',
    );
    expect(ok).toEqual({
      ok: true,
      trigger: {
        name: 'PR Watcher',
        source: 'github',
        topic: 'github.pull_request',
        enabled: true,
        prompt: 'Review PR',
        rules: { label: 'urgent', pattern: '^fix:' },
        codeKey: 'code:.cairn/triggers/pr-watch.yaml',
      },
    });
  });

  it('enforces prSubscriptionSpecSchema defaults, bounds, and strictness', () => {
    expect(
      prSubscriptionSpecSchema.parse({
        prNumber: 42,
        events: ['merged', 'check_failed'],
      }),
    ).toEqual({
      prNumber: 42,
      events: ['merged', 'check_failed'],
      maxWakes: PR_SUBSCRIPTION_DEFAULT_MAX_WAKES,
      wakeCount: 0,
      debounceMs: PR_SUBSCRIPTION_DEFAULT_DEBOUNCE_MS,
    });
    expect(prSubscriptionSpecSchema.safeParse({ prNumber: 0, events: ['merged'] }).success).toBe(
      false,
    );
    expect(prSubscriptionSpecSchema.safeParse({ prNumber: 1, events: [] }).success).toBe(false);
    expect(
      prSubscriptionSpecSchema.safeParse({ prNumber: 1, events: ['merged'], maxWakes: 51 }).success,
    ).toBe(false);
    expect(
      prSubscriptionSpecSchema.safeParse({ prNumber: 1, events: ['merged'], unknown: true })
        .success,
    ).toBe(false);
  });

  it('enforces scriptProbeSpecSchema bounds and ReDoS regex guards', () => {
    expect(scriptProbeSpecSchema.parse({ command: 'echo ok' })).toEqual({
      command: 'echo ok',
      intervalSeconds: SCRIPT_PROBE_DEFAULT_INTERVAL_SECONDS,
      probeTimeoutSeconds: SCRIPT_PROBE_DEFAULT_PROBE_TIMEOUT_SECONDS,
      timeoutSeconds: SCRIPT_PROBE_DEFAULT_TIMEOUT_SECONDS,
      maxConsecutiveErrors: SCRIPT_PROBE_DEFAULT_MAX_CONSECUTIVE_ERRORS,
    });
    expect(
      scriptProbeSpecSchema.safeParse({ command: 'echo ok', intervalSeconds: 4 }).success,
    ).toBe(false);
    expect(
      scriptProbeSpecSchema.safeParse({ command: 'echo ok', expectStdoutRegex: '(a+)+$' }).success,
    ).toBe(false);
    expect(eventTriggerFilterRulesSchema.safeParse({ pattern: '(a+)+$' }).success).toBe(false);
    expect(
      eventDeliveryLogRecordSchema.parse({
        id: 'ev-1',
        teamId: 'tm-1',
        projectId: null,
        scheduleId: null,
        source: 'github',
        topic: 'github.pull_request',
        deliveryId: 'del-1',
        status: 'unrouted',
        reason: 'no_project_route',
        actor: 'alice',
        repository: 'org/repo',
        summary: 'PR opened',
        createdAt: 1_700_000_000_000,
      }).status,
    ).toBe('unrouted');
  });
});
