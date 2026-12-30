export type FileChangeCategory = "core" | "tests" | "docs" | "other";

export interface ChangedFileEntry {
  path: string;
  name: string;
  dir: string;
  category: FileChangeCategory;
  additions: number;
  deletions: number;
  diffLines: string[];
}

export interface TurnOutputEntry {
  id: string;
  title: string;
  subtitle: string;
  kind: "video" | "markdown" | "html" | "file";
}

export interface TurnSummaryStepInput {
  key: string;
  kind: "thinking" | "tool" | "note";
  title: string;
  tool?: string;
  command?: string;
  input?: string;
  detail: string;
}

const CATEGORY_ORDER: Record<FileChangeCategory, number> = {
  core: 0,
  tests: 1,
  docs: 2,
  other: 3,
};

export function classifyChangedFile(path: string): FileChangeCategory {
  if (/(?:\.test\.|\.spec\.|\/test\/|\/tests\/|__tests__)/i.test(path)) return "tests";
  if (/(?:\.md$|\.mdx$|^docs\/|\/docs\/)/i.test(path)) return "docs";
  if (/(?:\.tsx?$|\.jsx?$|\.rs$|\.py$|\.go$|\.css$|\.sql$)/i.test(path)) return "core";
  return "other";
}

function splitPath(raw: string): { path: string; name: string; dir: string } {
  const path = raw.trim().replace(/\\/g, "/");
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { path, name: path, dir: "" };
  return { path, name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

export function extractChangedFiles(steps: readonly TurnSummaryStepInput[]): ChangedFileEntry[] {
  const byPath = new Map<string, ChangedFileEntry>();
  for (const step of steps) {
    if (step.kind !== "tool" || (step.tool !== "edit" && step.tool !== "write")) continue;
    const lines = (step.input ?? "").split("\n");
    const rawPath = (step.command ?? lines[0] ?? "").trim();
    if (!rawPath) continue;
    const { path, name, dir } = splitPath(rawPath);
    const bodyLines = lines.length > 0 && lines[0]?.trim() === rawPath ? lines.slice(1) : lines;

    let additions = 0;
    let deletions = 0;
    const diffLines: string[] = [];

    if (step.tool === "edit") {
      for (const line of bodyLines) {
        if (line.startsWith("+ ")) {
          additions += 1;
          diffLines.push(line);
        } else if (line.startsWith("- ")) {
          deletions += 1;
          diffLines.push(line);
        } else if (line.trim()) {
          diffLines.push(line);
        }
      }
      if (additions === 0 && deletions === 0 && bodyLines.some((l) => l.trim().length > 0)) {
        additions = 1;
      }
    } else {
      for (const line of bodyLines) {
        if (!line.trim()) continue;
        additions += 1;
        diffLines.push(`+ ${line}`);
      }
      if (additions === 0) additions = 1;
    }

    const existing = byPath.get(path);
    if (existing) {
      existing.additions += additions;
      existing.deletions += deletions;
      existing.diffLines.push(...diffLines);
    } else {
      byPath.set(path, {
        path,
        name,
        dir,
        category: classifyChangedFile(path),
        additions,
        deletions,
        diffLines,
      });
    }
  }

  return [...byPath.values()].sort((a, b) => CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category]);
}

function classifyOutputKind(path: string): TurnOutputEntry["kind"] {
  if (/\.(?:mp4|mov|webm)$/i.test(path)) return "video";
  if (/\.mdx?$/i.test(path)) return "markdown";
  if (/\.html?$/i.test(path)) return "html";
  return "file";
}

export function extractTurnOutputs(steps: readonly TurnSummaryStepInput[]): TurnOutputEntry[] {
  const out: TurnOutputEntry[] = [];
  for (const step of steps) {
    if (step.kind !== "tool" || step.tool !== "attachFile") continue;
    const firstInputLine = (step.input ?? "")
      .split("\n")
      .map((line) => line.replace(/^[a-zA-Z_]+:\s*/, "").trim())
      .find(Boolean);
    const rawPath = (step.command ?? firstInputLine ?? "").trim();
    const { name, dir } = splitPath(rawPath || step.key);
    const subtitle = step.detail.trim() || dir;
    out.push({
      id: step.key,
      title: name || rawPath || step.title,
      subtitle,
      kind: classifyOutputKind(rawPath || name),
    });
  }
  return out;
}
