export interface DesignRuleRow {
  readonly rule: string;
  readonly check: string;
}

export interface DesignRuleBlock {
  readonly file: string;
  readonly scope: readonly string[];
  readonly rows: readonly DesignRuleRow[];
}

export function loadBlocks(root?: string): DesignRuleBlock[];
export function normalizePath(arg: string): string;
export function selectBlocks(paths: readonly string[], root?: string): DesignRuleBlock[];
