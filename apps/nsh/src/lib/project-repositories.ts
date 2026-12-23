import type { ProjectRepository } from "../api/types";

export const repositoryName = (repo: ProjectRepository) =>
  (repo.repoKind === "github" ? repo.githubRepo : repo.localPath)?.trim() || "未命名仓库";

export const repositoryKey = (repo: ProjectRepository) => `${repo.localMachineId ?? ""}:${repositoryName(repo).toLowerCase()}`;

export function withDefault(repos: readonly ProjectRepository[], key: string): ProjectRepository[] {
  const chosen = repos.filter((r) => repositoryKey(r) === key);
  return [...chosen, ...repos.filter((r) => repositoryKey(r) !== key)];
}

export function withoutRepository(repos: readonly ProjectRepository[], key: string): ProjectRepository[] {
  return repos.filter((r) => repositoryKey(r) !== key);
}
