import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, test } from 'vitest';

const SHARED_SRC = join(import.meta.dirname, '../src');

function browserSafeFiles(dir = SHARED_SRC, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (full === join(SHARED_SRC, 'node')) continue;
      browserSafeFiles(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('@cairn/shared browser-safe boundary', () => {
  test('non-node shared modules import zero node builtins, otel/langfuse packages, or ./node/ modules', () => {
    const violations: string[] = [];
    const importRe = /from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (const file of browserSafeFiles()) {
      const rel = relative(SHARED_SRC, file).replaceAll('\\', '/');
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(importRe)) {
        const spec = match[1] ?? match[2] ?? '';
        if (
          spec.startsWith('node:') ||
          spec.startsWith('@opentelemetry/') ||
          spec.startsWith('@langfuse/') ||
          spec === './node' ||
          spec.startsWith('./node/') ||
          spec.includes('/node/')
        ) {
          violations.push(`${rel} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('non-node shared modules guard process.* reads with typeof process !== undefined', () => {
    const violations: string[] = [];
    for (const file of browserSafeFiles()) {
      const rel = relative(SHARED_SRC, file).replaceAll('\\', '/');
      const lines = readFileSync(file, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        if (/\bprocess\./.test(line) && !/typeof\s+process\s*!==\s*['"]undefined['"]/.test(line)) {
          violations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test('root index barrel excludes genai-conventions', () => {
    const indexSource = readFileSync(join(SHARED_SRC, 'index.ts'), 'utf8');
    expect(indexSource).not.toContain('genai-conventions');
  });
});
