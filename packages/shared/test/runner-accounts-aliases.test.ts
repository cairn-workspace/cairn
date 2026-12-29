import { describe, expect, it } from 'vitest';
import {
  accountVendorOfProvider,
  providerAliasesOf,
  providerSourceOfVendor,
} from '../src/records/runner-accounts.js';

describe('runner-accounts canonical provider alias & vendor selectors', () => {
  it('resolves provider source keys, sold-by keys, and runtime aliases to canonical AccountVendor', () => {
    expect(accountVendorOfProvider('claude')).toBe('claude');
    expect(accountVendorOfProvider('claude-code')).toBe('claude');
    expect(accountVendorOfProvider('openai-codex')).toBe('codex');
    expect(accountVendorOfProvider('acp:doubao')).toBe('doubao');
    expect(accountVendorOfProvider('github-copilot')).toBe('copilot');
    expect(accountVendorOfProvider('grok')).toBe('xai');
    expect(accountVendorOfProvider('opencode-go')).toBe('opencode');
    expect(accountVendorOfProvider('kimi-coding')).toBe('kimi');
    expect(accountVendorOfProvider('qwen-token-plan-cn')).toBe('qwen');
    expect(accountVendorOfProvider('z-ai-coding-cn')).toBe('z-ai');
    expect(accountVendorOfProvider('  CLAUDE-CODE  ')).toBe('claude');
    expect(accountVendorOfProvider('unknown-provider')).toBeNull();
    expect(accountVendorOfProvider(null)).toBeNull();
    expect(accountVendorOfProvider('')).toBeNull();
  });

  it('maps canonical AccountVendor back to its provider source key', () => {
    expect(providerSourceOfVendor('doubao')).toBe('acp:doubao');
    expect(providerSourceOfVendor('xai')).toBe('grok');
    expect(providerSourceOfVendor('copilot')).toBe('github-copilot');
    expect(providerSourceOfVendor('claude')).toBe('claude');
    expect(providerSourceOfVendor('codex')).toBe('codex');
    expect(providerSourceOfVendor('custom')).toBe('custom');
  });

  it('returns canonical alias groups across client model catalog and account selectors', () => {
    expect(providerAliasesOf('claude')).toEqual(['claude', 'claude-code', 'anthropic']);
    expect(providerAliasesOf('claude-code')).toEqual(['claude', 'claude-code', 'anthropic']);
    expect(providerAliasesOf('codex')).toEqual(['codex', 'openai-codex', 'openai']);
    expect(providerAliasesOf('openai-codex')).toEqual(['codex', 'openai-codex', 'openai']);
    expect(providerAliasesOf('antigravity')).toEqual(['antigravity', 'google']);
    expect(providerAliasesOf('doubao')).toEqual(['doubao', 'acp:doubao']);
    expect(providerAliasesOf('acp:doubao')).toEqual(['doubao', 'acp:doubao']);
    expect(providerAliasesOf('copilot')).toEqual(['copilot', 'github-copilot']);
    expect(providerAliasesOf('xai')).toEqual(['xai', 'grok']);
    expect(providerAliasesOf('  Kimi  ')).toEqual(['kimi']);
    expect(providerAliasesOf('   ')).toEqual([]);
  });
});
