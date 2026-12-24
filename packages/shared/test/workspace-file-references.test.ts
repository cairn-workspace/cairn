import { describe, expect, test } from 'vitest';
import {
  workspaceFilePathSchema,
  workspaceFileReferences,
} from '../src/protocol/workspace-file.js';

describe('workspaceFileReferences', () => {
  test('ignores slash-separated Chinese and English prose without a file extension', () => {
    const reply =
      '「排查并修复“需要你回答”里误出现不该出现的卡片/跳过问题」已修好：图片/原型会先出现在主对话，提问框只保留简洁选项；久等不答会保持待回答不再误显示“已跳过”，附件也不会重复重发，已补自动化测试并做了浅色/深色实测截图。要我现在合并到 main、提个 PR，还是继续调整？';
    expect(workspaceFileReferences(reply)).toEqual([]);

    const englishAndMeta =
      'Switch light/dark, yes/no, UI/UX, A/B, GET/POST, HTTP/2, origin/main, cairn/task-123, antigravity/gemini-4-neon, 2026/12/17, 3/4, 1440/390.';
    expect(workspaceFileReferences(englishAndMeta)).toEqual([]);
  });

  test('ignores numeric decimals and version strings', () => {
    const text = 'Upgraded from v1.2 to 0.1.0, GPT-5.2, v4.1, v1.0rc1, 3.14 on 2026.12.17.';
    expect(workspaceFileReferences(text)).toEqual([]);
  });

  test('extracts genuine file paths with extensions, named files, and CJK filenames', () => {
    const text =
      'Check report.md, notes/summary.md, docs/q3\\_report.md, clip.mp4, font.woff2, Dockerfile, apps/server/Dockerfile, 报告.md, and docs/设计稿.html (not 浅色/深色).';
    expect(workspaceFileReferences(text).map((ref) => ref.path)).toEqual([
      'report.md',
      'notes/summary.md',
      'docs/q3_report.md',
      'clip.mp4',
      'font.woff2',
      'Dockerfile',
      'apps/server/Dockerfile',
      '报告.md',
      'docs/设计稿.html',
    ]);
  });

  test('workspaceFilePathSchema still allows explicit nested extensionless and digit-extension paths while rejecting unsafe paths', () => {
    expect(workspaceFilePathSchema.safeParse('scripts/deploy').success).toBe(true);
    expect(workspaceFilePathSchema.safeParse('archive.7z').success).toBe(true);
    expect(workspaceFilePathSchema.safeParse('out.001').success).toBe(true);
    expect(workspaceFilePathSchema.safeParse('apps/server/src/index.ts').success).toBe(true);
    expect(workspaceFilePathSchema.safeParse('../escape.md').success).toBe(false);
    expect(workspaceFilePathSchema.safeParse('/etc/hosts.md').success).toBe(false);
    expect(workspaceFilePathSchema.safeParse('secret.pem').success).toBe(false);
  });
});
