import { describe, expect, it } from 'vitest';
import { slugFromLabel } from '../src/resources/create-provider-dialog.js';

describe('slugFromLabel', () => {
  it('returns empty string for empty or whitespace-only labels', () => {
    expect(slugFromLabel('')).toBe('');
    expect(slugFromLabel('   \t\n  ')).toBe('');
  });

  it('keeps standard ASCII and mixed-script slugs unchanged', () => {
    expect(slugFromLabel('My Relay')).toBe('my-relay');
    expect(slugFromLabel('  Fake Local OpenAI!  ')).toBe('fake-local-openai');
    expect(slugFromLabel('本地 Ollama 2')).toBe('ollama-2');
  });

  it('derives a valid deterministic ASCII slug for non-ASCII labels like Chinese', () => {
    const first = slugFromLabel('本地网关');
    const same = slugFromLabel('  本地网关  ');
    const other = slugFromLabel('公司中转');
    const jp = slugFromLabel('社内リレー');

    expect(first).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(same).toBe(first);
    expect(other).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(other).not.toBe(first);
    expect(jp).toMatch(/^custom-[0-9a-f]{8}$/);
    expect(jp).not.toBe(first);
  });
});
