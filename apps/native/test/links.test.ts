import { describe, expect, it } from 'vitest';
import { routeForDeepLink } from '../src/core/deeplink.js';
import { classifyLink } from '../src/core/links.js';

const context = {
  hostOrigin: 'https://cairn.example.com',
  isNativeRoute: (p: string) => p.startsWith('/native/'),
};

describe('links from the web view', () => {
  it('keeps pages of the connected host inside', () => {
    expect(classifyLink('/app/threads/1', context)).toEqual({ kind: 'inside' });
    expect(classifyLink('https://cairn.example.com/app', context)).toEqual({ kind: 'inside' });
  });

  it('opens other hosts and mail links in the system browser', () => {
    expect(classifyLink('https://github.com/x', context)).toEqual({
      kind: 'system-browser',
      url: 'https://github.com/x',
    });
    expect(classifyLink('mailto:a@b.c', context).kind).toBe('system-browser');
  });

  it('keeps the query of a same-origin link, so only native screens open natively', () => {
    const coordinator = {
      hostOrigin: 'https://cairn.example.com',
      isNativeRoute: (p: string) => p === '/app' || p.startsWith('/app?project='),
    };
    expect(classifyLink('/app?project=p1&chat=1', coordinator)).toEqual({
      kind: 'native',
      route: '/app?project=p1&chat=1',
    });
    expect(classifyLink('/app?task=t1', coordinator)).toEqual({ kind: 'inside' });
  });

  it('routes cairn: links to native screens and refuses unknown schemes', () => {
    expect(classifyLink('cairn://native/hosts', context)).toEqual({
      kind: 'native',
      route: '/native/hosts',
    });
    expect(classifyLink('javascript:alert(1)', context)).toEqual({ kind: 'refuse' });
    expect(classifyLink('file:///etc/passwd', context)).toEqual({ kind: 'refuse' });
  });
});

describe('deep links', () => {
  it('accepts app routes and refuses everything else', () => {
    expect(routeForDeepLink('cairn://app/threads/9?x=1')).toBe('/app/threads/9?x=1');
    expect(routeForDeepLink('cairn://native/hosts')).toBe('/native/hosts');
    expect(routeForDeepLink('cairn://evil/path')).toBeNull();
    expect(routeForDeepLink('https://cairn.example.com/app')).toBeNull();
    expect(routeForDeepLink('nonsense')).toBeNull();
  });
});
