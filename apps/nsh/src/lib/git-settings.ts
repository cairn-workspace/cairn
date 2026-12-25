import type { CairnProject, CairnThreadPr } from "../api/types";
import { t } from "../i18n";
import type { Tone } from "../ui/primitives";

const GITHUB_REPO_REF = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/;
const GITHUB_REPO_URL =
  /^(?:(?:https?|ssh):\/\/)?(?:www\.|git@)?github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;

export const LANDING_MODE_OPTIONS: readonly { id: "branch" | "main"; label: string }[] = [
  {
    id: "branch",
    get label() {
      return t("gitSettings.landing.branch");
    },
  },
  {
    id: "main",
    get label() {
      return t("gitSettings.landing.main");
    },
  },
];

export function presentLandingMode(mode?: "branch" | "main" | null): string {
  return mode === "main" ? t("gitSettings.landing.main") : t("gitSettings.landing.branch");
}

export function presentRepoKind(kind?: string | null): string {
  if (kind === "github") return t("gitSettings.repo.github");
  if (kind === "local") return t("gitSettings.repo.local");
  if (kind === "hosted") return t("gitSettings.repo.hosted");
  return t("gitSettings.repo.none");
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

export function presentCheckSummary(checks: CairnThreadPr["checks"]): string {
  if (checks.total === 0) return t("gitSettings.checks.none");
  const parts = [t("gitSettings.checks.passed", { passed: checks.passed, total: checks.total })];
  if (checks.failed > 0) parts.push(t("gitSettings.checks.failed", { failed: checks.failed }));
  if (checks.running > 0) parts.push(t("gitSettings.checks.running", { running: checks.running }));
  return parts.join(" · ");
}

export function presentAutoFixStatus(pr: CairnThreadPr): {
  label: string;
  tone: Tone;
  detail: string;
} {
  if (pr.state === "merged") {
    return { label: t("gitSettings.autofix.mergedLabel"), tone: "done", detail: t("gitSettings.autofix.mergedDetail") };
  }
  if (pr.state === "closed") {
    return { label: t("gitSettings.autofix.closedLabel"), tone: "neutral", detail: t("gitSettings.autofix.closedDetail") };
  }
  if (!pr.autoFix) {
    if (pr.wakeRounds > 0) {
      return {
        label: t("gitSettings.autofix.capLabel"),
        tone: "waiting",
        detail: t("gitSettings.autofix.capDetail", { rounds: pr.wakeRounds }),
      };
    }
    return { label: t("gitSettings.autofix.pausedLabel"), tone: "neutral", detail: t("gitSettings.autofix.pausedDetail") };
  }
  if (pr.checks.failed > 0) {
    const failedText =
      pr.checks.failedNames.length > 0 ? pr.checks.failedNames.slice(0, 3).join(", ") : t("gitSettings.autofix.failedCount", { count: pr.checks.failed });
    return {
      label: t("gitSettings.autofix.fixingLabel"),
      tone: "waiting",
      detail:
        pr.wakeRounds > 0
          ? t("gitSettings.autofix.fixingRoundDetail", { rounds: pr.wakeRounds, failed: failedText })
          : t("gitSettings.autofix.fixingDetectedDetail", { failed: failedText }),
    };
  }
  if (pr.checks.running > 0) {
    return {
      label: t("gitSettings.autofix.waitingLabel"),
      tone: "running",
      detail: t("gitSettings.autofix.waitingDetail", { running: pr.checks.running }),
    };
  }
  return {
    label: t("gitSettings.autofix.watchingLabel"),
    tone: "running",
    detail: pr.checks.total > 0 ? t("gitSettings.autofix.watchingPassed") : t("gitSettings.autofix.watchingPending"),
  };
}

export function matchesGitQuery(query: string, fields: readonly (string | null | undefined)[]): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return fields.some((field) => (field ?? "").toLowerCase().includes(needle));
}
