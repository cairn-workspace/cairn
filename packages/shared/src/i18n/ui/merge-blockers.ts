import type { UiText } from './types.js';

export const UI_MERGE_BLOCKERS = {
  'merge.blocker.separator': { zh: '；', en: '; ' },
  'merge.blocker.not-applicable': {
    zh: '不是 GitHub PR 形态的构建',
    en: 'This build is not a GitHub PR',
  },
  'merge.blocker.not-current-build': {
    zh: '不是任务的当前构建',
    en: "This is not the task's current build",
  },
  'merge.blocker.phase-not-review': {
    zh: '任务不在审核关口',
    en: 'The task is not at the review gate',
  },
  'merge.blocker.work-in-flight': { zh: '仍有步骤正在运行', en: 'A step is still running' },
  'merge.blocker.pr-unreadable': {
    zh: '读不到 PR 或仓库默认分支，或 PR 的 head 不是可用的 SHA',
    en: 'The PR or the default branch cannot be read, or the PR head is not a usable SHA',
  },
  'merge.blocker.pr-not-open': { zh: 'PR 已合并或已关闭', en: 'The PR is merged or closed' },
  'merge.blocker.pr-draft': { zh: 'PR 是草稿', en: 'The PR is a draft' },
  'merge.blocker.pr-from-fork': { zh: 'PR 来自 fork', en: 'The PR comes from a fork' },
  'merge.blocker.base-not-default': {
    zh: 'PR 的目标分支不是默认分支',
    en: "The PR's base is not the default branch",
  },
  'merge.blocker.mergeable-state': {
    zh: 'GitHub 判定暂不可合并',
    en: 'GitHub reports the PR as not mergeable yet',
  },
  'merge.blocker.self-required': {
    zh: 'cairn/merge-gate 被设成了必需检查',
    en: 'cairn/merge-gate is set as a required check',
  },
  'merge.blocker.required-checks-unreadable': {
    zh: '读不到当前 head 的检查或必需检查清单',
    en: 'The checks or required-check list for the current head cannot be read',
  },
  'merge.blocker.required-checks-none': {
    zh: '默认分支没有必需检查',
    en: 'The default branch has no required checks',
  },
  'merge.blocker.required-check-missing': {
    zh: '必需检查在当前 head 上缺席',
    en: 'A required check is missing on the current head',
  },
  'merge.blocker.required-check-pending': {
    zh: '必需检查仍在运行',
    en: 'A required check is still running',
  },
  'merge.blocker.required-check-failed': {
    zh: '必需检查未通过',
    en: 'A required check did not pass',
  },
  'merge.blocker.pr-evidence-not-green': {
    zh: 'pr-evidence 未通过',
    en: 'pr-evidence did not pass',
  },
  'merge.blocker.patch-unavailable': {
    zh: '读不到当前 head 的 compare，补丁摘要暂不可得',
    en: 'The compare for the current head cannot be read, so the patch digest is unavailable',
  },
  'merge.blocker.compare-malformed': {
    zh: 'compare 的响应形状有误，或它的 SHA（请求的 head、提交、父提交）有误',
    en: 'The compare response has the wrong shape, or its SHAs (requested head, commit, parent) are wrong',
  },
  'merge.blocker.compare-truncated': {
    zh: 'compare 文件列表被截断',
    en: 'The compare file list is truncated',
  },
  'merge.blocker.patch-unbindable': {
    zh: '补丁无法取摘要（证据之外没有文件，或有文件缺 blob sha）',
    en: 'The patch cannot be digested (no files outside evidence, or a file lacks a blob sha)',
  },
  'merge.blocker.size-cap': {
    zh: '本地补丁超过 800 行或 40 个文件',
    en: 'The local patch exceeds 800 lines or 40 files',
  },
  'merge.blocker.independent-review-missing': {
    zh: '受保护的改动需要一次绑定的独立审核',
    en: 'Protected changes require a bound independent review',
  },
  'merge.blocker.outside-auto-merge': {
    zh: '改动在可自动合并集之外',
    en: 'outside the auto-merge set',
  },
  'merge.blocker.opaque-file': {
    zh: '证据目录外有看不到 diff 的文件（二进制、diff 过大或纯改名）',
    en: 'A file outside the evidence directory has an invisible diff (binary, too large, or a pure rename)',
  },
  'merge.blocker.evidence-outside-ticket': {
    zh: '改动了别的票的证据目录',
    en: 'The evidence directory of another ticket was changed',
  },
  'merge.blocker.evidence-executable': {
    zh: '证据目录里新增或改动了可执行文件',
    en: 'An executable file was added or changed in the evidence directory',
  },
  'merge.blocker.issue-ref-missing': {
    zh: '任务来源解不出 issue 号',
    en: 'The task source does not resolve to an issue number',
  },
  'merge.blocker.verify-missing': {
    zh: '当前补丁没有验证判定',
    en: 'The current patch has no verification verdict',
  },
  'merge.blocker.verify-failed': { zh: '验证未通过', en: 'Verification did not pass' },
  'merge.blocker.verify-extraction-failed': {
    zh: '验证判定提取失败',
    en: 'The verification verdict could not be extracted',
  },
  'merge.blocker.verify-evidence-invalid': {
    zh: '验证证据不在本票目录',
    en: "The verification evidence is not in this ticket's directory",
  },
  'merge.blocker.verify-tampered': {
    zh: '验证者改了代码',
    en: 'The verifier changed the code',
  },
  'merge.blocker.review-missing': {
    zh: '有视角尚未给出审核判定',
    en: 'A review perspective has not returned a verdict',
  },
  'merge.blocker.review-blocking': {
    zh: '审核有 blocking 发现',
    en: 'The review has blocking findings',
  },
  'merge.blocker.review-extraction-failed': {
    zh: '审核判定提取失败',
    en: 'The review verdict could not be extracted',
  },
  'merge.blocker.perspective-timed-out': {
    zh: '审核视角超时',
    en: 'A review perspective timed out',
  },
  'merge.blocker.decision-missing': {
    zh: 'Coordinator 尚未给出 go/no-go',
    en: 'The Coordinator has not given go/no-go yet',
  },
  'merge.blocker.decision-no-go': { zh: 'chief 判 no-go', en: 'The chief decided no-go' },
  'merge.blocker.decision-extraction-failed': {
    zh: 'chief 判定提取失败',
    en: "The chief's decision could not be extracted",
  },
  'merge.blocker.fix-rounds-exhausted': {
    zh: '修复轮用完',
    en: 'Fix rounds are used up',
  },
  'merge.blocker.fix-no-change': {
    zh: '修复轮没有改动补丁',
    en: 'A fix round did not change the patch',
  },
  'merge.blocker.gate-rounds-exhausted': {
    zh: '闸轮次用完',
    en: 'Gate rounds are used up',
  },
  'merge.blocker.no-reviewers': {
    zh: '团队没有可派的审核视角',
    en: 'The team has no review perspective to dispatch',
  },
  'merge.blocker.no-verifier': {
    zh: '团队没有可派的验证者',
    en: 'The team has no verifier to dispatch',
  },
  'merge.blocker.no-decider': {
    zh: 'chief 没有可用的 agent',
    en: 'The chief has no available agent',
  },
} as const satisfies Record<string, UiText>;
