import { z } from 'zod';

export const WORKSPACE_FILE_LIMIT = 256 * 1024;
export const WORKSPACE_FILE_RAW_LIMIT = 200 * 1024 * 1024;
export const WORKSPACE_FILE_RAW_CHUNK_BYTES = 256 * 1024;
export const WORKSPACE_FILE_CWD = ':step-workspace';

const namedFiles = new Set(['Dockerfile', 'Gemfile', 'LICENSE', 'Makefile', 'README', 'Rakefile']);
const pathExtension = /\.[a-z0-9]{1,16}$/i;
const referenceExtension = /\.[a-z][a-z0-9]{0,15}$/i;
const segment = /^[\p{L}\p{M}\p{N}_-][\p{L}\p{M}\p{N}_.-]*$/u;
const windowsDevice = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const privateName =
  /^(?:id_(?:rsa|ecdsa|ed25519|dsa)(?:\.|$)|(?:credentials?|secrets?)(?:\.|$)|.*\.(?:key|p12|pfx|pem)$)/i;

function hasValidSegments(parts: readonly string[]): boolean {
  return parts.every(
    (part) =>
      segment.test(part) &&
      !part.endsWith('.') &&
      !windowsDevice.test(part) &&
      !privateName.test(part),
  );
}

function isWorkspaceFilePath(value: string): boolean {
  const parts = value.split('/');
  const name = parts.at(-1) ?? '';
  return (
    hasValidSegments(parts) &&
    (parts.length > 1 || pathExtension.test(name) || namedFiles.has(name))
  );
}

export function isWorkspaceFileReference(value: string): boolean {
  if (value.length === 0 || value.length > 1024) return false;
  const parts = value.split('/');
  const name = parts.at(-1) ?? '';
  return hasValidSegments(parts) && (referenceExtension.test(name) || namedFiles.has(name));
}

export const workspaceFilePathSchema = z.string().min(1).max(1024).refine(isWorkspaceFilePath);
export const workspaceFileInstanceSchema = z
  .string()
  .min(32)
  .max(8192)
  .regex(/^[A-Za-z0-9_-]+$/);

export function workspaceFileReferences(
  text: string,
): { path: string; start: number; end: number }[] {
  const references: { path: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/[\p{L}\p{M}\p{N}_./%:#?=@\\~+-]+/gu)) {
    const raw = match[0].replace(/\.+$/, '');
    const path = raw.replace(/\\([_./-])/g, '$1');
    if (isWorkspaceFileReference(path)) {
      references.push({ path, start: match.index, end: match.index + raw.length });
    }
  }
  return references;
}

export const workspaceFileReadEventSchema = z.strictObject({
  type: z.literal('workspace.file.read'),
  requestId: z.uuid(),
  path: workspaceFilePathSchema,
  workspace: workspaceFileInstanceSchema,
});
export type WorkspaceFileReadEvent = z.infer<typeof workspaceFileReadEventSchema>;

function containsBinaryControls(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if ((unit < 32 && unit !== 9 && unit !== 10 && unit !== 13) || (unit >= 127 && unit <= 159)) {
      return true;
    }
  }
  return false;
}

export const workspaceFileResultSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    text: z
      .string()
      .max(WORKSPACE_FILE_LIMIT)
      .refine(
        (text) =>
          new TextEncoder().encode(text).byteLength <= WORKSPACE_FILE_LIMIT &&
          !containsBinaryControls(text),
      ),
  }),
  z.strictObject({ status: z.enum(['gone', 'unsupported', 'unavailable']) }),
]);
export type WorkspaceFileResult = z.infer<typeof workspaceFileResultSchema>;

export const machineWorkspaceFileReplySchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: workspaceFileResultSchema,
});
export type MachineWorkspaceFileReply = z.infer<typeof machineWorkspaceFileReplySchema>;

export const workspaceFileRawReadEventSchema = z.strictObject({
  type: z.literal('workspace.file.raw'),
  requestId: z.uuid(),
  path: workspaceFilePathSchema,
  workspace: workspaceFileInstanceSchema,
  rangeStart: z.number().int().nonnegative().optional(),
  rangeEnd: z.number().int().nonnegative().optional(),
  rangeSuffix: z.number().int().positive().optional(),
});
export type WorkspaceFileRawReadEvent = z.infer<typeof workspaceFileRawReadEventSchema>;

export const workspaceFileRawErrorResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['gone', 'unsupported', 'unavailable']) }),
  z.strictObject({
    status: z.literal('range-not-satisfiable'),
    totalSize: z.number().int().nonnegative(),
  }),
]);
export type WorkspaceFileRawErrorResult = z.infer<typeof workspaceFileRawErrorResultSchema>;

export const machineWorkspaceFileRawErrorSchema = z.strictObject({
  connectionId: z.string().min(1).max(64),
  result: workspaceFileRawErrorResultSchema,
});
export type MachineWorkspaceFileRawError = z.infer<typeof machineWorkspaceFileRawErrorSchema>;
