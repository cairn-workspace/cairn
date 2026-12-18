import { createHash } from 'node:crypto';
import { SKILL_CREATOR_SKILL_MD } from './skill-creator/index.js';

export const CAIRN_MCP_SERVER_NAME = 'cairn';

export const CAIRN_BUILTIN_SKILL_INSTRUCTIONS =
  'Team skills added by the owner are available as MCP resources on this cairn MCP server via resources/list and resources/read (for example skill://<id>/SKILL.md). Read skill://skill-creator/SKILL.md only when the owner explicitly asks to create a reusable skill.';

export interface BuiltinSkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly entryPath: 'SKILL.md';
  readonly referencePaths: readonly string[];
  readonly docs: Readonly<Record<string, string>>;
}

export interface BuiltinSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly entryPath: 'SKILL.md';
  readonly referencePaths: readonly string[];
}

export interface BuiltinSkillResource {
  readonly uri: string;
  readonly skill: string;
  readonly path: string;
  readonly mimeType: 'text/markdown';
  readonly text: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface BuiltinHostResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly text: string;
}

export const BUILTIN_MCP_SKILLS: Readonly<Record<string, BuiltinSkillDefinition>> = {
  'skill-creator': {
    name: 'skill-creator',
    description:
      'Create a reusable local skill when the owner explicitly asks for one (owner-requested trusted turn only).',
    entryPath: 'SKILL.md',
    referencePaths: [],
    docs: {
      'SKILL.md': SKILL_CREATOR_SKILL_MD,
    },
  },
};

export const CAIRN_BUILTIN_SKILL_RESOURCES: readonly BuiltinHostResourceDefinition[] =
  Object.values(BUILTIN_MCP_SKILLS).flatMap((skill) =>
    Object.entries(skill.docs).map(([docPath, text]) => {
      const uri = `skill://${skill.name}/${docPath}`;
      return {
        uri,
        name: docPath === skill.entryPath ? skill.name : uri,
        ...(docPath === skill.entryPath ? { description: skill.description } : {}),
        mimeType: 'text/markdown',
        text,
      };
    }),
  );

export function listBuiltinSkills(): BuiltinSkillSummary[] {
  return Object.values(BUILTIN_MCP_SKILLS).map((entry) => ({
    name: entry.name,
    description: entry.description,
    entryPath: entry.entryPath,
    referencePaths: [...entry.referencePaths],
  }));
}

export function readBuiltinSkillResource(uri: string): BuiltinSkillResource | undefined {
  const trimmed = uri.trim();
  if (!trimmed.startsWith('skill://')) return undefined;
  const rest = trimmed.slice('skill://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return undefined;
  const skillName = rest.slice(0, slash);
  const docPath = rest.slice(slash + 1);
  const entry = Object.hasOwn(BUILTIN_MCP_SKILLS, skillName)
    ? BUILTIN_MCP_SKILLS[skillName]
    : undefined;
  if (entry === undefined) return undefined;
  const text = Object.hasOwn(entry.docs, docPath) ? entry.docs[docPath] : undefined;
  if (text === undefined) return undefined;
  return {
    uri: trimmed,
    skill: entry.name,
    path: docPath,
    mimeType: 'text/markdown',
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}
