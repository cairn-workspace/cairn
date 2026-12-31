export function renderDefaultShipPrompt(input: {
  readonly repoKind: 'github' | 'local';
  readonly taskBranch: string;
  readonly baseBranch: string;
}): string {
  if (input.repoKind === 'local') {
    return [
      `Land branch \`${input.taskBranch}\` into local base branch \`${input.baseBranch}\`:`,
      '1. Commit pending changes with a descriptive subject stating what changed and the configured git identity.',
      `2. Fetch and rebase onto \`origin/${input.baseBranch}\` if it moved ahead, resolving conflicts and rerunning affected tests.`,
      `3. Leave the worktree clean on \`${input.taskBranch}\` without touching the owner checkout or force-pushing; report merge readiness.`,
    ].join('\n');
  }
  return [
    `Land owner-approved branch \`${input.taskBranch}\` into \`${input.baseBranch}\`:`,
    '1. Commit pending changes with a descriptive subject stating what changed and the configured git identity.',
    `2. Fetch and rebase onto \`origin/${input.baseBranch}\` if it moved ahead, resolving conflicts and rerunning affected tests.`,
    `3. Follow the repository's own landing script or workflow; otherwise push \`${input.taskBranch}\` without force, open or update a PR targeting \`${input.baseBranch}\`, and merge via its merge queue or standard PR merge.`,
    '4. If drift, conflicts, or required CI block landing, report the exact failure and leave the task ready for follow-up. Never force-push.',
  ].join('\n');
}
