import type { ProjectRepository } from "../api/types";
import { t } from "../i18n";

export const repositoryName = (repo: ProjectRepository) =>
  (repo.repoKind === "github" ? repo.githubRepo : repo.localPath)?.trim() || t("repo.unnamed");

export const repositoryTitle = (repo: ProjectRepository) =>
  repo.repoKind === "github" ? repositoryName(repo) : (repositoryName(repo).split("/").filter(Boolean).at(-1) ?? repositoryName(repo));

export const repositoryKey = (repo: ProjectRepository) =>
  repo.repoKind === "github" ? repositoryName(repo).toLowerCase() : `${repo.localMachineId ?? ""}:${repositoryName(repo)}`;

export function withDefault(repos: readonly ProjectRepository[], key: string): ProjectRepository[] {
  const chosen = repos.filter((r) => repositoryKey(r) === key);
  return [...chosen, ...repos.filter((r) => repositoryKey(r) !== key)];
}

export function withoutRepository(repos: readonly ProjectRepository[], key: string): ProjectRepository[] {
  return repos.filter((r) => repositoryKey(r) !== key);
}
