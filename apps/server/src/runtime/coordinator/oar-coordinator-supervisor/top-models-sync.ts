import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  formatTopModelsPromptSection,
  listAvailableTopModels,
} from '../../../accounts/providers/top-models.js';
import type { Db } from '../../../db/client.js';

export interface TopModelsPromptSnapshot {
  readonly section: string;
  readonly refs: readonly string[];
}

const TOP_MODELS_HEADING = '## 常用模型 (Team Top Models)';
const NUMBERED_REF_RE = /^\d+\.\s+`([^`]+)`/gm;

export function currentTopModelsSnapshot(db: Db, teamId: string): TopModelsPromptSnapshot {
  const models = listAvailableTopModels(db, teamId);
  const refs = models.map((m) => `${m.provider}/${m.modelId}`);
  const section = formatTopModelsPromptSection(db, teamId, { includeRoleMetadata: true });
  return { section, refs };
}

export function extractTopModelsSnapshotFromSystemPrompt(
  systemPrompt: string | null,
): TopModelsPromptSnapshot {
  if (!systemPrompt) return { section: '', refs: [] };
  const start = systemPrompt.indexOf(TOP_MODELS_HEADING);
  if (start === -1) return { section: '', refs: [] };
  const rest = systemPrompt.slice(start);
  const nextHeading = rest.indexOf('\n## ', TOP_MODELS_HEADING.length);
  const section = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
  const refs: string[] = [];
  for (const match of section.matchAll(NUMBERED_REF_RE)) {
    const ref = match[1]?.trim();
    if (ref) refs.push(ref);
  }
  return { section, refs };
}

export function topModelsSnapshotPath(streamsDir: string, sessionId: string): string {
  return join(streamsDir, `${sessionId}.top-models.json`);
}

export function readTopModelsSnapshot(filePath: string): TopModelsPromptSnapshot | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      section?: unknown;
      refs?: unknown;
    };
    if (
      typeof parsed.section !== 'string' ||
      !Array.isArray(parsed.refs) ||
      !parsed.refs.every((entry): entry is string => typeof entry === 'string')
    ) {
      return null;
    }
    return { section: parsed.section, refs: [...parsed.refs] };
  } catch {
    return null;
  }
}

export function writeTopModelsSnapshot(filePath: string, snapshot: TopModelsPromptSnapshot): void {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPath, `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
  } catch {}
}

export function formatTopModelsChangedNotice(
  previous: TopModelsPromptSnapshot,
  current: TopModelsPromptSnapshot,
): string | null {
  if (previous.section === current.section) return null;
  const currentSet = new Set(current.refs);
  const removedRefs = previous.refs.filter((ref) => !currentSet.has(ref));
  const lines = [
    '[Team Top Models (常用模型) updated — the session-start list is stale; use ONLY this current list]',
  ];
  if (removedRefs.length > 0) {
    lines.push(
      `Removed from 常用模型 (do NOT pass to \`dispatch_task\` unless the owner explicitly names one in this message): ${removedRefs.map((ref) => `\`${ref}\``).join(', ')}`,
    );
  }
  if (current.section !== '') {
    lines.push(current.section);
  } else {
    lines.push(
      'Current 常用模型: (empty — the owner removed all 常用模型; omit `model` on `dispatch_task` unless the owner explicitly names a model so Cairn uses the Coordinator default model).',
    );
  }
  lines.push('[End Team Top Models update]');
  return lines.join('\n');
}
