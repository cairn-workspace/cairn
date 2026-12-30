export type RoutingVendor = 'anthropic' | 'openai' | 'antigravity' | 'devin';

export interface RoutingConnection {
  id: string;
  vendor: RoutingVendor;
  kind: 'subscription' | 'api-key';
  models: readonly string[];
  available?: boolean;
}
