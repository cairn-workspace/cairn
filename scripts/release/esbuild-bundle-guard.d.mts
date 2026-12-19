import type { Plugin } from 'esbuild';

export interface BundleIntegrityIssue {
  kind: 'umd-runtime-require' | 'missing-relative-require';
  line: number;
  specifier: string | null;
  text: string;
}

export interface BundlerCompatPluginOptions {
  jitiBabelFile?: string;
}

export function unwrapTypeScriptUmd(source: string): string | null;
export function patchJitiBabelRequire(
  filePath: string,
  source: string,
  jitiBabelFile?: string,
): string | null;
export function createBundlerCompatPlugin(options?: BundlerCompatPluginOptions): Plugin;
export function findBundleIntegrityIssues(
  bundlePath: string,
  code?: string,
): BundleIntegrityIssue[];
export function assertSelfContainedBundle(bundlePath: string): void;
