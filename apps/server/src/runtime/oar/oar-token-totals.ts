export interface OarTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function uncachedTokenTotals(oar: OarTokenTotals): OarTokenTotals {
  return { ...oar, input: Math.max(0, oar.input - oar.cacheRead - oar.cacheWrite) };
}
