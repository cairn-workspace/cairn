import type { JSX } from 'nsh';

export interface NativeRoute {
  pattern: string;
  matches?: (path: string) => boolean;
  render?: () => JSX.Element;
}

const registry = new Map<string, NativeRoute>();

export function registerNativeRoute(route: NativeRoute): void {
  registry.set(route.pattern, route);
}

export function matchNativeRoute(path: string): NativeRoute | null {
  for (const route of registry.values()) {
    if (route.pattern === path || route.matches?.(path) === true) return route;
    if (route.pattern.endsWith('/*') && path.startsWith(route.pattern.slice(0, -1))) return route;
  }
  return null;
}

export function isNativeRoute(path: string): boolean {
  return matchNativeRoute(path) !== null;
}

export function clearNativeRoutes(): void {
  registry.clear();
}
