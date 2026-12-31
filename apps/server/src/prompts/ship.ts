export function renderApprovedPrMergeWorkflowSteps(baseBranch: string): string {
  return [
    `Approved PR landing workflow (target \`${baseBranch}\`):`,
    '1. If the PR is still Draft, mark it ready (`gh pr ready <pr>`).',
    '2. If protected-surface gates require owner approval, ensure the `approved` label is present (the server attempts this automatically; otherwise add it with `gh pr edit <pr> --add-label approved`) and re-run required checks.',
    `3. Follow the repository's own landing script or workflow when present; otherwise enqueue the PR into its merge queue / auto-merge targeting \`${baseBranch}\` (never force-push and never pass \`--admin\`).`,
    `4. Poll until the PR is merged into \`${baseBranch}\` and required CI checks on \`${baseBranch}\` pass green, then report the merged PR URL, merge commit SHA, and CI status. If drift, conflicts, or CI block landing, report the exact failure honestly.`,
  ].join('\n');
}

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
    `3. Push \`${input.taskBranch}\` without force and open or update a PR targeting \`${input.baseBranch}\`.`,
    '',
    renderApprovedPrMergeWorkflowSteps(input.baseBranch),
  ].join('\n');
}
