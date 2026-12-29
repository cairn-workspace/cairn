import { and, asc, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, project } from '../../db/schema.js';
import { listedProjects } from '../projects/project-scope.js';
import { extractText } from './helpers.js';

interface ActiveProject {
  readonly id: string;
  readonly name: string;
  readonly repositories: readonly { readonly owner?: string; readonly name?: string }[] | null;
}

const BROAD_REFACTOR_RE =
  /重构|重写|大改|改造|重新设计|架构调整|\b(?:refactor|redesign|rewrite|overhaul|re-?architect)\b/i;

const TASK_CONTROL_RE =
  /停掉|停止|取消|终止|中止|删掉|删除|合并|批准|查看|进展|进度|状态|\b(?:stop|cancel|abort|kill|delete|merge|ship|status|inspect)\b/i;

const CONCRETE_SCOPE_RE =
  /(?:^|[\s"'`(（])[\w.-]+(?:\/[\w.-]+)+|\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|md|json|ya?ml|toml|sql|css|scss|html)\b|`[^`]+`|#\d+/i;

function escapeRegex(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function projectAliases(entry: ActiveProject): string[] {
  const aliases = new Set<string>();
  const name = entry.name.trim();
  if (name.length >= 2) aliases.add(name);
  if (entry.id.trim().length >= 4) aliases.add(entry.id.trim());
  for (const repo of entry.repositories ?? []) {
    const repoName = repo.name?.trim();
    const repoOwner = repo.owner?.trim();
    if (repoName && repoName.length >= 2) aliases.add(repoName);
    if (repoOwner && repoName) aliases.add(`${repoOwner}/${repoName}`);
  }
  return [...aliases];
}

function textMentionsProject(text: string, entry: ActiveProject): boolean {
  if (text.includes(`(project:${entry.id})`)) return true;
  const lower = text.toLowerCase();
  for (const alias of projectAliases(entry)) {
    const aliasLower = alias.toLowerCase();
    if (/^[a-z0-9._/-]+$/.test(aliasLower)) {
      const pattern = new RegExp(`(?<![a-z0-9_-])${escapeRegex(aliasLower)}(?![a-z0-9_-])`, 'i');
      if (pattern.test(lower)) return true;
    } else if (lower.includes(aliasLower)) {
      return true;
    }
  }
  return false;
}

function mentionedProjectsInText(
  text: string,
  projects: readonly ActiveProject[],
): ActiveProject[] {
  return projects.filter((entry) => textMentionsProject(text, entry));
}

function recentThreadMentionsAnyProject(
  db: Db,
  threadId: string,
  projects: readonly ActiveProject[],
): boolean {
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, threadId))
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(12)
    .all();
  for (const row of rows) {
    const text = extractText(row.content);
    if (text && mentionedProjectsInText(text, projects).length > 0) {
      return true;
    }
  }
  return false;
}

function isBroadUnderspecifiedRefactor(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (trimmed === '' || trimmed.length > 160) return false;
  if (!BROAD_REFACTOR_RE.test(trimmed)) return false;
  if (TASK_CONTROL_RE.test(trimmed)) return false;
  if (CONCRETE_SCOPE_RE.test(trimmed)) return false;
  return true;
}

export function renderUserTurnRoutingContext(
  db: Db,
  prompt: string,
  opts: {
    readonly teamId: string;
    readonly threadId: string;
    readonly projectId: string | null;
  },
): string {
  const trimmed = prompt.trim();
  if (trimmed === '') return prompt;

  const projects = db
    .select({
      id: project.id,
      name: project.name,
      repositories: project.repositories,
    })
    .from(project)
    .where(and(listedProjects(opts.teamId), isNull(project.archivedAt)))
    .orderBy(asc(project.id))
    .all() as ActiveProject[];

  if (projects.length === 0) return prompt;

  const mentionedInPrompt = mentionedProjectsInText(trimmed, projects);

  if (
    opts.projectId === null &&
    projects.length >= 2 &&
    mentionedInPrompt.length === 0 &&
    !recentThreadMentionsAnyProject(db, opts.threadId, projects)
  ) {
    const candidateNames = projects.map((entry) => entry.name).join(', ');
    const block = [
      '[workspace_routing_state]',
      'scope=global_thread',
      `candidate_projects=${candidateNames}`,
      'project_mentioned_in_request=false',
      `If this request requires repository or code work and neither Team Memory (MEMORY.md), prior conversation history, nor an existing task already uniquely identifies the target project, do NOT guess or call dispatch_task—call ask_user once listing the candidate projects (${candidateNames}) so the owner picks the target project.`,
    ].join('\n');
    return `${prompt}\n\n${block}`;
  }

  const targetProject =
    opts.projectId !== null
      ? projects.find((entry) => entry.id === opts.projectId)
      : projects.length === 1
        ? projects[0]
        : mentionedInPrompt.length === 1
          ? mentionedInPrompt[0]
          : undefined;

  if (targetProject !== undefined && isBroadUnderspecifiedRefactor(trimmed)) {
    const block = [
      '[request_scope_state]',
      'scope=broad_underspecified_refactor',
      `target_project=${targetProject.name}`,
      `This request asks for a broad refactor/redesign without concrete files or acceptance criteria. Do NOT ask the owner blind clarifying questions (you have 0 repo reads) and do NOT dispatch a blind code-modification task yet. Call dispatch_task once for ${targetProject.name} framed explicitly as a read-only research/audit/scoping task (include 只读调研/摸底/梳理/评估方案 or read-only research/audit/scope/plan in title and briefing) so the Worker inspects the codebase first and reports concrete options before modifying code.`,
    ].join('\n');
    return `${prompt}\n\n${block}`;
  }

  return prompt;
}
