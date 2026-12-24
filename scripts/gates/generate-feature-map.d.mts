export interface GeneratedFeature {
  id: string;
  checks: { eval: string[]; vp: string[]; unit: string[] };
}

export interface GeneratedFeatureMap {
  features: GeneratedFeature[];
  uncovered: string[];
  stats: Record<string, number>;
}

export declare function generateFeatureMap(cwd: string): GeneratedFeatureMap;
