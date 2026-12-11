import type { MemoryRecord } from '@cairn/shared';
import type { Db } from '../db/client.js';
import { listAllMemoryFiles, type MemoryDiskFile, type MemoryScope } from './memory-file-layout.js';
import { legacyRowFile, migrateUnmigratedMemoryRows } from './memory-migrate-files.js';
import { reconcileMemoryFts } from './memory-index.js';
import { memoryDocumentStableId } from './memory-tools-vnext.js';

export function memoryFileRecord(file: MemoryDiskFile): MemoryRecord {
  return {
    id: memoryDocumentStableId(file, file.relPath),
    agentId: file.agentId ?? file.teamId,
    teamId: file.teamId,
    title: file.title,
    content: file.content,
    projectId: file.scope === 'team' ? null : file.projectId,
    sourceTodoId: null,
    sourceBuildId: null,
    source: 'markdown',
    layer: file.kind === 'index' ? 'core' : 'searchable',
    createdAt: file.updatedAt,
    updatedAt: file.updatedAt,
    invalidAt: null,
    supersededBy: null,
    lastInjectedAt: null,
    history: [],
  };
}

export function listProjectedMemoryFiles(db: Db, dataDir: string, teamId: string): MemoryRecord[] {
  migrateUnmigratedMemoryRows({ db, dataDir }, teamId);
  reconcileMemoryFts(db, dataDir, { teamId });
  return listAllMemoryFiles(dataDir, teamId)
    .filter((file) => file.scope !== 'agent' && file.kind !== 'journal')
    .sort((a, b) => b.updatedAt - a.updatedAt || a.relPath.localeCompare(b.relPath))
    .map(memoryFileRecord);
}

export function decodeProjectedMemoryId(
  db: Db,
  dataDir: string,
  teamId: string,
  id: string,
): { scope: MemoryScope; file: MemoryDiskFile } | null {
  migrateUnmigratedMemoryRows({ db, dataDir }, teamId);
  reconcileMemoryFts(db, dataDir, { teamId });
  const legacy = legacyRowFile(dataDir, teamId, id);
  for (const file of listAllMemoryFiles(dataDir, teamId)) {
    if (file.scope === 'agent' || file.kind === 'journal') continue;
    if (memoryDocumentStableId(file, file.relPath) === id) return { scope: file, file };
    if (
      legacy !== null &&
      file.relPath === legacy.relPath &&
      (file.projectId ?? null) === (legacy.scope.projectId ?? null) &&
      file.scope !== 'agent'
    )
      return { scope: file, file };
  }
  return null;
}
