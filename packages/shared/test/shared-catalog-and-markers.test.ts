import { describe, expect, test } from 'vitest';
import {
  canonicalModelId,
  MODEL_ALIASES,
  MODEL_FAMILY_QUOTA_GROUPS,
  MODEL_VENDORS,
  modelVendor,
} from '../src/index.js';
import {
  ACTION_PROPOSAL_CARD_MARKER,
  BRIEF_MARKER_BEGIN,
  BRIEF_MARKER_END,
  HAND_BACK_LABELS,
  NEEDS_OWNER_LABEL,
  OAR_SESSION_PREFIX,
  QUIET_NOOP_MARKER,
  RUNNER_OFFLINE_NOTICE_PREFIX,
  WAKE_PROMPT_PREFIX,
  WORKER_ARTIFACT_CHECK_HEADER,
} from '../src/protocol/markers.js';

describe('shared canonical model catalog, quota pools, and protocol markers (#8186)', () => {
  test('canonicalModelId and modelVendor normalize provider prefixes, tags, and aliases', () => {
    expect(canonicalModelId('openai/gpt-5.4[fast]')).toBe('gpt-5.4');
    expect(canonicalModelId('zai-glm-5-3')).toBe('glm-5.3');
    expect(canonicalModelId('balanced')).toBe('kimi-k3');
    expect(modelVendor('anthropic/claude-sonnet-4-6[1m]')).toBe('Anthropic');
    expect(modelVendor('cheap')).toBe('DeepSeek');
    expect(modelVendor('unknown-model-xyz')).toBeNull();
    expect(MODEL_ALIASES.precise).toBe('gpt-5.6-sol');
    expect(MODEL_VENDORS['kimi-k3']).toBe('Moonshot');
  });

  test('MODEL_FAMILY_QUOTA_GROUPS is the single canonical pool list', () => {
    expect(MODEL_FAMILY_QUOTA_GROUPS).toEqual(['gemini', '3p']);
  });

  test('protocol/markers.ts exports all canonical protocol markers from one module', () => {
    expect(OAR_SESSION_PREFIX).toBe('oar-session:');
    expect(WAKE_PROMPT_PREFIX).toBe('[wake:');
    expect(HAND_BACK_LABELS).toEqual(['HAND_BACK', 'HAND_BACK_FOLLOW_UP', 'HAND_BACK_SCOPE']);
    expect(NEEDS_OWNER_LABEL).toBe('NEEDS_OWNER');
    expect(RUNNER_OFFLINE_NOTICE_PREFIX).toBe('runner-offline-');
    expect(ACTION_PROPOSAL_CARD_MARKER).toBe('action-proposal:');
    expect(WORKER_ARTIFACT_CHECK_HEADER).toBe('[artifact check]');
    expect(QUIET_NOOP_MARKER).toBe('<noop/>');
    expect(BRIEF_MARKER_BEGIN).toContain('BEGIN CAIRN-RUNTIME');
    expect(BRIEF_MARKER_END).toContain('END CAIRN-RUNTIME');
  });
});
