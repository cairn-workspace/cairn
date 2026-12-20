import { describe, expect, test } from 'vitest';
import * as shared from '../src/index.js';

describe('conversationAppHref', () => {
  test('routes chief conversation IDs to /app?chief= and encodes special characters', () => {
    expect(shared.conversationAppHref('chief-019abc')).toBe('/app?chief=chief-019abc');
    expect(shared.conversationAppHref('chief-a/b?c&d=1')).toBe(
      '/app?chief=chief-a%2Fb%3Fc%26d%3D1',
    );
  });

  test('routes non-chief thread IDs to /app?thread= and encodes special characters', () => {
    expect(shared.conversationAppHref('todo-123')).toBe('/app?thread=todo-123');
    expect(shared.conversationAppHref('todo a+b&c')).toBe('/app?thread=todo%20a%2Bb%26c');
    expect(shared.conversationAppHref('todo-123', 'proj-1')).toBe(
      '/app?project=proj-1&thread=todo-123',
    );
    expect(shared.conversationAppHref('chief-019abc', 'proj-1')).toBe('/app?chief=chief-019abc');
  });
});

describe('conversationPublicUrl', () => {
  test('joins normalized baseUrl with conversationAppHref', () => {
    expect(shared.conversationPublicUrl('https://cairn.example.com', 'chief-123')).toBe(
      'https://cairn.example.com/app?chief=chief-123',
    );
    expect(shared.conversationPublicUrl('https://cairn.example.com///', 'chief-123')).toBe(
      'https://cairn.example.com/app?chief=chief-123',
    );
    expect(shared.conversationPublicUrl('  https://cairn.example.com/subpath/  ', 'todo-42')).toBe(
      'https://cairn.example.com/subpath/app?thread=todo-42',
    );
  });

  test('returns empty string when baseUrl or entityId is blank or root-only slash', () => {
    expect(shared.conversationPublicUrl('', 'chief-123')).toBe('');
    expect(shared.conversationPublicUrl('   ', 'chief-123')).toBe('');
    expect(shared.conversationPublicUrl(undefined, 'chief-123')).toBe('');
    expect(shared.conversationPublicUrl('/', 'chief-123')).toBe('');
    expect(shared.conversationPublicUrl('https://cairn.example.com', '')).toBe('');
  });
});
