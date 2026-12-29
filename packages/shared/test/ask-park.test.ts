import { describe, expect, test } from 'vitest';
import {
  ACP_TOOL_CALL_TIMEOUT_MS,
  ASK_PARK_MARGIN_MS,
  ASK_PARK_MS,
  acpToolCallBudgetMs,
  askParkMsForRuntime,
} from '../src/protocol/ask-park.js';

describe('ask park budget against runtime tool timeouts', () => {
  test('devin parks before its measured 60s tool-call timeout', () => {
    const park = askParkMsForRuntime('devin');
    expect(ACP_TOOL_CALL_TIMEOUT_MS.devin).toBe(60_000);
    expect(park + ASK_PARK_MARGIN_MS).toBeLessThanOrEqual(ACP_TOOL_CALL_TIMEOUT_MS.devin ?? 0);
  });

  test('devin is held to the same conservative budget until a larger limit is measured', () => {
    expect(askParkMsForRuntime('devin')).toBeLessThan(60_000);
  });

  test('runtimes without a per-call ACP timeout keep the designed 70s park', () => {
    expect(askParkMsForRuntime('claude-code')).toBe(ASK_PARK_MS);
    expect(askParkMsForRuntime(null)).toBe(ASK_PARK_MS);
  });

  test('every runtime with a longer tool timeout keeps the 70s park', () => {
    expect(ACP_TOOL_CALL_TIMEOUT_MS.antigravity ?? 0).toBeGreaterThan(ASK_PARK_MS);
    expect(askParkMsForRuntime('antigravity')).toBe(ASK_PARK_MS);
  });
});

describe('ACP tool-call budget used for deferred handoff', () => {
  test('devin leaves a 10s margin below a 60s tool call', () => {
    expect(acpToolCallBudgetMs('devin')).toBe(50_000);
  });

  test('the handoff budget stays above the ask card park so a parked card keeps its turn', () => {
    expect(acpToolCallBudgetMs('devin') ?? 0).toBeGreaterThan(askParkMsForRuntime('devin'));
  });

  test('longer ACP runtimes derive their budget from the same margin', () => {
    expect(acpToolCallBudgetMs('antigravity')).toBe(170_000);
  });

  test('runtimes without a per-call ACP timeout never defer a tool call', () => {
    expect(acpToolCallBudgetMs('claude-code')).toBeNull();
    expect(acpToolCallBudgetMs(null)).toBeNull();
  });
});
