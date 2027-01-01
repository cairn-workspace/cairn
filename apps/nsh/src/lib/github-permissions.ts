import { t } from "../i18n";

const SUBJECTS = {
  actions: () => t("githubPermission.actions"),
  checks: () => t("githubPermission.checks"),
  contents: () => t("githubPermission.contents"),
  issue_fields: () => t("githubPermission.issueFields"),
  issues: () => t("githubPermission.issues"),
  metadata: () => t("githubPermission.metadata"),
  pull_requests: () => t("githubPermission.pullRequests"),
  statuses: () => t("githubPermission.statuses"),
  workflows: () => t("githubPermission.workflows"),
};

function permissionText(raw: string): string {
  const [name = "", level = ""] = raw.split(":").map((part) => part.trim().toLowerCase());
  const key = name.replace(/[\s-]+/g, "_");
  if (!(key in SUBJECTS)) return raw;
  const subject = SUBJECTS[key as keyof typeof SUBJECTS]();
  return level === "write" ? t("githubPermission.write", { subject }) : t("githubPermission.read", { subject });
}

export function githubPermissionsText(permissions: readonly string[]): string {
  return permissions.map(permissionText).join(t("githubPermission.separator"));
}
