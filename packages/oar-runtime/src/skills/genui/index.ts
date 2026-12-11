import { createHash } from 'node:crypto';
import type { HostResourceDefinition } from '../../mcp.js';
import { SKILL_CREATOR_SKILL_MD } from '../skill-creator/index.js';
import { GENUI_REF_CONTROLS_MD } from './ref-controls.js';
import { GENUI_REF_EXPRESSIONS_MD } from './ref-expressions.js';
import { GENUI_REF_LAYOUT_TEXT_MD } from './ref-layout-text.js';
import { GENUI_REF_SVG_MD } from './ref-svg.js';
import { GENUI_SKILL_MD } from './skill-md.js';

export const CAIRN_MCP_SERVER_NAME = 'cairn';

export const CAIRN_BUILTIN_SKILL_INSTRUCTIONS =
  'Skills are available as MCP resources on this cairn MCP server: read skill://genui/SKILL.md when a reply benefits from interactive parameter calculators, multi-option wireframes or architecture schematics (Mock), inline status chips, or configurable prompt dispatchers (cairn.sendPrompt), and read skill://genui/references/*.md only for the component families you use. Team skills added by the owner are also available as MCP resources via resources/list and resources/read (for example skill://<id>/SKILL.md). Read skill://skill-creator/SKILL.md only when the owner explicitly asks to create a reusable skill.';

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

const GENUI_REFERENCE_PATHS = [
  'references/controls.md',
  'references/expressions.md',
  'references/layout-text.md',
  'references/svg.md',
] as const;

export const BUILTIN_MCP_SKILLS: Readonly<Record<string, BuiltinSkillDefinition>> = {
  genui: {
    name: 'genui',
    description:
      'Author `genui` fenced blocks (interactive controls, `Mock` schematics, confined `<svg>`) and inline `<Badge>` / `<Icon>` tags in Markdown.',
    entryPath: 'SKILL.md',
    referencePaths: GENUI_REFERENCE_PATHS,
    docs: {
      'SKILL.md': GENUI_SKILL_MD,
      'references/controls.md': GENUI_REF_CONTROLS_MD,
      'references/expressions.md': GENUI_REF_EXPRESSIONS_MD,
      'references/layout-text.md': GENUI_REF_LAYOUT_TEXT_MD,
      'references/svg.md': GENUI_REF_SVG_MD,
    },
  },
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

export const CAIRN_BUILTIN_SKILL_RESOURCES: readonly HostResourceDefinition[] = Object.values(
  BUILTIN_MCP_SKILLS,
).flatMap((skill) =>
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
