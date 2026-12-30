import { describe, expect, it } from 'vitest';
import { artifactScopeOf } from '../src/protocol/artifact.js';

describe('artifactScopeOf', () => {
  it('prefers non-empty scopeKey over todoId', () => {
    expect(artifactScopeOf({ todoId: '', scopeKey: 'thread:t-1' })).toBe('thread:t-1');
    expect(artifactScopeOf({ todoId: 'td-1', scopeKey: 'todo:td-1' })).toBe('todo:td-1');
  });

  it('falls back to todoId when scopeKey is absent or empty', () => {
    expect(artifactScopeOf({ todoId: 'td-1' })).toBe('td-1');
    expect(artifactScopeOf({ todoId: 'td-1', scopeKey: '' })).toBe('td-1');
    expect(artifactScopeOf({ todoId: '', scopeKey: '' })).toBe('');
  });
});
