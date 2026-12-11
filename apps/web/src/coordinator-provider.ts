import { ROUTE_USES, type TeamRoutingSettings } from '@cairn/shared';

export function coordinatorProviderOf(settings: TeamRoutingSettings | undefined): string | null {
  if (settings === undefined) return null;
  const rule = settings.rules.find((entry) => entry.use === 'coordinator');
  return rule?.provider ?? settings.coordinatorDefault?.provider ?? null;
}

// The providers some work goes to: each use's rule, else the default the server reports for it.
export function routedProviders(settings: TeamRoutingSettings | undefined): ReadonlySet<string> {
  if (settings === undefined) return new Set();
  const routed = new Set<string>();
  for (const use of ROUTE_USES) {
    const rule = settings.rules.find((entry) => entry.use === use);
    const fallback =
      use === 'coordinator'
        ? settings.coordinatorDefault?.provider
        : use === 'session'
          ? settings.sessionDefault?.provider
          : undefined;
    const provider = rule?.provider ?? fallback ?? null;
    if (provider !== null) routed.add(provider);
  }
  return routed;
}
