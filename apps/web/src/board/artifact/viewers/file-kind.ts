// SPDX-License-Identifier: Apache-2.0. Modified by Cairn from nexu-io/open-design@07258801 apps/daemon/src/projects.ts
import { isAudioExt, isImageAttachmentExt, isVideoExt } from '@cairn/shared';

export type DocumentPreviewKind = 'document' | 'presentation' | 'spreadsheet';

export interface DocumentPreview {
  kind: DocumentPreviewKind;
  title: string;
  sections: { title: string; lines: string[] }[];
}

export type FileViewerKind =
  | 'markdown'
  | 'text'
  | 'image'
  | 'svg'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'document'
  | 'binary';

const TEXT_EXTS = new Set([
  'txt',
  'rst',
  'adoc',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'csv',
  'tsv',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'js',
  'jsx',
  'ts',
  'tsx',
  'mjs',
  'cjs',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'm',
  'mm',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'sql',
  'graphql',
  'proto',
  'log',
  'diff',
  'patch',
  'mmd',
  'mermaid',
  'excalidraw',
]);

const DOCUMENT_EXTS = new Set(['docx', 'pptx', 'xlsx']);

export function fileExtOf(name: string): string {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  return dot <= slash ? '' : name.slice(dot + 1).toLowerCase();
}

export function kindFor(name: string): FileViewerKind {
  const ext = fileExtOf(name);
  if (ext === 'md' || ext === 'markdown') return 'markdown';
  if (ext === 'svg') return 'svg';
  if (isImageAttachmentExt(ext)) return 'image';
  if (isVideoExt(ext)) return 'video';
  if (isAudioExt(ext)) return 'audio';
  if (ext === 'pdf') return 'pdf';
  if (DOCUMENT_EXTS.has(ext)) return 'document';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'binary';
}
