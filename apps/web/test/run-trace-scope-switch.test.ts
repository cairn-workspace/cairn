import { describe, expect, test } from 'vitest';
import { traceConversationSearch } from '../src/board/panel-state-params.js';

describe('switching conversation inside a run log', () => {
  test('the drawer run log stays in the drawer of the chosen conversation', () => {
    const search = traceConversationSearch(new URLSearchParams('pane=trace&scenario=demo'), 'p-1', 'drawer');
    expect(search.get('project')).toBe('p-1');
    expect(search.get('chat')).toBe('1');
    expect(search.get('pane')).toBe('trace');
    expect(search.get('trace')).toBeNull();
    expect(search.get('scenario')).toBe('demo');
    expect(traceConversationSearch(new URLSearchParams('pane=trace'), null, 'drawer').toString()).toBe('pane=trace');
  });

  test('the full-screen run log stays full screen', () => {
    const search = traceConversationSearch(new URLSearchParams('trace=1'), 'p-1', 'dialog');
    expect(search.get('trace')).toBe('1');
    expect(search.get('pane')).toBeNull();
    expect(search.get('project')).toBe('p-1');
  });
});
