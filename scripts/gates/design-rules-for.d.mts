export interface DesignRuleRow {
  readonly id: string;
  readonly line: string;
  readonly check: string;
}

export interface DesignRuleBlock {
  readonly file: string;
  readonly scope: readonly string[];
  readonly rows: readonly DesignRuleRow[];
}

export interface SelectBlocksOptions {
  readonly all?: boolean;
}

export function loadBlocks(root?: string): DesignRuleBlock[];
export function normalizePath(arg: string): string;
export function selectBlocks(
  paths: readonly string[],
  root?: string,
  options?: SelectBlocksOptions,
): DesignRuleBlock[];
