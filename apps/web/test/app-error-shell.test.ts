import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const APP_SOURCE = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
const PROVIDER_SOURCE = readFileSync(new URL('../src/api/provider.tsx', import.meta.url), 'utf8');

describe('the app shell owns render failures inside the router', () => {
  test('the outermost route element renders through the app subtree error boundary', () => {
    expect(APP_SOURCE).toMatch(
      /element:\s*\(\s*<RouteBoundary>\s*<LiveDataBridge\b[^>]*\/>\s*<\/RouteBoundary>\s*\)/,
    );
  });

  test('that boundary shows the app error state and retries when the route changes', () => {
    expect(APP_SOURCE).toMatch(
      /<SubtreeErrorBoundary resetKey=\{`\$\{pathname\}\$\{search\}`\}>/,
    );
  });

  test('route elements below the bridge render inside it, so the boundary covers them', () => {
    expect(PROVIDER_SOURCE).toMatch(/<Outlet \/>/);
  });
});
