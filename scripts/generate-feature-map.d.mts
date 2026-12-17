export interface GeneratedFeature {
  id: string;
  checks: { e2e: string[]; eval: string[]; journeys: string[]; vp: string[] };
}

export interface GeneratedFeatureMap {
  features: GeneratedFeature[];
  uncovered: string[];
  stats: Record<string, number>;
}

export declare function generateFeatureMap(cwd: string): GeneratedFeatureMap;
