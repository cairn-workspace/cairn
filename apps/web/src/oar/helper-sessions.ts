export interface NativeSubagentSummary {
  readonly id: string;
  readonly agentPath: readonly string[];
  readonly label: string;
}

export function nativeSubagentsOf(paths: readonly (readonly string[])[]): NativeSubagentSummary[] {
  return paths.map((agentPath) => {
    const id = agentPath.join(' / ');
    return { id, agentPath, label: agentPath[agentPath.length - 1] ?? id };
  });
}
