import type { CairnProject, CairnProjectBranchesResponse, CairnThreadPr } from "../api/types";
import type { Tone } from "../ui/primitives";

const GITHUB_REPO_REF = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const GITHUB_REPO_URL =
  /^(?:(?:https?|ssh):\/\/)?(?:www\.|git@)?github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;

export const LANDING_MODE_OPTIONS: readonly { id: "branch" | "main"; label: string }[] = [
  { id: "branch", label: "任务分支（推荐）" },
  { id: "main", label: "目标分支" },
];

export function presentLandingMode(mode?: "branch" | "main" | null): string {
  return mode === "main" ? "目标分支" : "任务分支（推荐）";
}

export function presentRepoKind(kind?: string | null): string {
  if (kind === "github") return "GitHub 仓库";
  if (kind === "local") return "本地仓库";
  if (kind === "hosted") return "托管仓库";
  return "未关联仓库";
}

export function projectRepoTarget(project: CairnProject): string {
  if (project.repoKind === "github") return project.githubRepo?.trim() || project.repoName?.trim() || "";
  if (project.repoKind === "local") return project.localPath?.trim() || project.repoName?.trim() || "";
  return project.repoName?.trim() || "";
}

export function normalizeGithubRepoInput(raw: string): string | null {
  const trimmed = raw.trim();
  const direct = GITHUB_REPO_REF.exec(trimmed);
  const match = direct ?? GITHUB_REPO_URL.exec(trimmed);
  const owner = match?.[1];
  const repo = match?.[2];
  if (!owner || !repo) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return `${owner}/${repo}`;
}

export function mergeBranchOptions(
  current: string | null | undefined,
  loaded?: CairnProjectBranchesResponse | null,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (value: string | null | undefined) => {
    const clean = (value ?? "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ordered.push(clean);
  };
  add(current);
  add(loaded?.defaultBranch);
  for (const branch of loaded?.branches ?? []) add(branch);
  if (ordered.length === 0) add("main");
  return ordered;
}

export function presentCheckSummary(checks: CairnThreadPr["checks"]): string {
  if (checks.total === 0) return "暂无检查记录";
  const parts = [`${checks.passed}/${checks.total} 通过`];
  if (checks.failed > 0) parts.push(`${checks.failed} 失败`);
  if (checks.running > 0) parts.push(`${checks.running} 运行中`);
  return parts.join(" · ");
}

export function presentAutoFixStatus(pr: CairnThreadPr): {
  label: string;
  tone: Tone;
  detail: string;
} {
  if (pr.state === "merged") {
    return { label: "已合并", tone: "done", detail: "PR 已合并" };
  }
  if (pr.state === "closed") {
    return { label: "已关闭", tone: "neutral", detail: "PR 已关闭" };
  }
  if (!pr.autoFix) {
    if (pr.wakeRounds > 0) {
      return {
        label: "已达上限暂停",
        tone: "waiting",
        detail: `已自动尝试修复 ${pr.wakeRounds} 轮后自动暂停`,
      };
    }
    return { label: "已暂停", tone: "neutral", detail: "AutoFix 当前未监听此 PR" };
  }
  if (pr.checks.failed > 0) {
    const failedText =
      pr.checks.failedNames.length > 0 ? pr.checks.failedNames.slice(0, 3).join(", ") : `${pr.checks.failed} 项失败`;
    return {
      label: "自动修复中",
      tone: "waiting",
      detail:
        pr.wakeRounds > 0
          ? `第 ${pr.wakeRounds} 轮修复 · 失败项：${failedText}`
          : `检测到失败项：${failedText}`,
    };
  }
  if (pr.checks.running > 0) {
    return {
      label: "等待检查",
      tone: "running",
      detail: `${pr.checks.running} 项检查运行中，完成后自动判断`,
    };
  }
  return {
    label: "AutoFix 监听中",
    tone: "running",
    detail: pr.checks.total > 0 ? "检查通过，持续监听新提交" : "默认开启，等待 CI 检查结果",
  };
}

export function matchesGitQuery(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => (field ?? "").toLowerCase().includes(needle));
}
