import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  assertSelfContainedBundle,
  createBundlerCompatPlugin,
  findBundleIntegrityIssues,
  patchJitiBabelRequire,
  unwrapTypeScriptUmd,
} from '../../../scripts/release/esbuild-bundle-guard.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DAEMON_DIR = resolve(THIS_DIR, '..');

const BANNER = [
  "import { createRequire as __cairnCreateRequire } from 'node:module';",
  'const require = __cairnCreateRequire(import.meta.url);',
].join('\n');

describe('esbuild-bundle-guard', () => {
  it('unwraps TypeScript UMD headers so esbuild statically bundles nested relative requires', () => {
    const sample = [
      '(function (factory) {',
      '    if (typeof module === "object" && typeof module.exports === "object") {',
      '        var v = factory(require, exports);',
      '        if (v !== undefined) module.exports = v;',
      '    }',
      '    else if (typeof define === "function" && define.amd) {',
      '        define(["require", "exports", "./impl/format"], factory);',
      '    }',
      '})(function (require, exports) {',
      '    const formatter = require("./impl/format");',
      '    exports.formatter = formatter;',
      '});',
    ].join('\r\n');

    const unwrapped = unwrapTypeScriptUmd(sample);
    expect(unwrapped).not.toBeNull();
    expect(unwrapped?.includes('factory(require, exports)')).toBe(false);
    expect(unwrapped?.includes('function (require, exports)')).toBe(false);
    expect(unwrapped?.includes('factory(exports)')).toBe(true);
    expect(unwrapped?.includes('function (exports)')).toBe(true);
    expect(unwrapped?.includes('require("./impl/format")')).toBe(true);
    expect(unwrapTypeScriptUmd('export const plain = 1;\n')).toBeNull();
  });

  it('rewrites jiti/lib/jiti.mjs babel require to sibling ./jiti-babel.cjs on POSIX and Windows paths', () => {
    const src = 'const t = createRequire(import.meta.url)("../dist/babel.cjs");\n';
    const win = patchJitiBabelRequire('C:\\repo\\node_modules\\jiti\\lib\\jiti.mjs', src);
    const posix = patchJitiBabelRequire('/repo/node_modules/jiti/lib/jiti.mjs', src);
    const other = patchJitiBabelRequire('/repo/node_modules/other/lib/jiti.mjs', src);

    expect(win).toBe('const t = createRequire(import.meta.url)("./jiti-babel.cjs");\n');
    expect(posix).toBe('const t = createRequire(import.meta.url)("./jiti-babel.cjs");\n');
    expect(other).toBeNull();
  });

  it('reproduces Cannot find module ./impl/format without the compat plugin and fixes it with the plugin', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'cairn-umd-bundle-test-'));
    try {
      const entry = join(tempDir, 'entry.mjs');
      const unfixedOut = join(tempDir, 'unfixed', 'bundle.mjs');
      const fixedOut = join(tempDir, 'fixed', 'bundle.mjs');
      mkdirSync(dirname(unfixedOut), { recursive: true });
      mkdirSync(dirname(fixedOut), { recursive: true });
      writeFileSync(
        entry,
        [
          `import { parseTree } from ${JSON.stringify(join(DAEMON_DIR, 'node_modules', 'jsonc-parser', 'lib', 'umd', 'main.js'))};`,
          'const node = parseTree(\'{"ok": true}\');',
          'console.log(JSON.stringify({ type: node?.type, count: node?.children?.length ?? 0 }));',
        ].join('\n'),
      );

      await build({
        entryPoints: [entry],
        outfile: unfixedOut,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        banner: { js: BANNER },
      });

      const unfixedIssues = findBundleIntegrityIssues(unfixedOut);
      expect(unfixedIssues.some((issue) => issue.specifier === './impl/format')).toBe(true);
      expect(unfixedIssues.some((issue) => issue.kind === 'umd-runtime-require')).toBe(true);
      expect(() => assertSelfContainedBundle(unfixedOut)).toThrow(/\.\/impl\/format/);
      expect(() =>
        execFileSync(process.execPath, [unfixedOut], { encoding: 'utf8', stdio: 'pipe' }),
      ).toThrow(/Cannot find module '\.\/impl\/format'/);

      await build({
        entryPoints: [entry],
        outfile: fixedOut,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        plugins: [createBundlerCompatPlugin()],
        banner: { js: BANNER },
      });

      expect(findBundleIntegrityIssues(fixedOut)).toEqual([]);
      expect(() => assertSelfContainedBundle(fixedOut)).not.toThrow();
      const output = execFileSync(process.execPath, [fixedOut], { encoding: 'utf8' }).trim();
      expect(output).toBe('{"type":"object","count":1}');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('allows relative require only when the sibling file exists beside the bundle', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'cairn-rel-guard-'));
    try {
      const bundle = join(tempDir, 'cli.mjs');
      writeFileSync(bundle, 'const b = createRequire(import.meta.url)("./jiti-babel.cjs");\n');
      expect(() => assertSelfContainedBundle(bundle)).toThrow(/\.\/jiti-babel\.cjs/);
      writeFileSync(join(tempDir, 'jiti-babel.cjs'), 'module.exports = () => {};\n');
      expect(() => assertSelfContainedBundle(bundle)).not.toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('bundles @botiverse/oar opencode inline-prompt-config cleanly with zero node_modules', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'cairn-oar-opencode-bundle-'));
    try {
      const entry = join(tempDir, 'entry.mjs');
      const unfixedOut = join(tempDir, 'unfixed', 'opencode.mjs');
      const fixedOut = join(tempDir, 'fixed', 'opencode.mjs');
      mkdirSync(dirname(unfixedOut), { recursive: true });
      mkdirSync(dirname(fixedOut), { recursive: true });
      const inlinePromptConfig = join(
        DAEMON_DIR,
        'node_modules',
        '@botiverse',
        'oar',
        'dist',
        'runtimes',
        'opencode',
        'inline-prompt-config.js',
      );
      writeFileSync(
        entry,
        [
          `import { validateOpenCodePrompts } from ${JSON.stringify(inlinePromptConfig)};`,
          'validateOpenCodePrompts({ systemPrompt: "hi", env: { OPENCODE_CONFIG_CONTENT: "{}" } });',
          'console.log("opencode-ok");',
        ].join('\n'),
      );

      await build({
        entryPoints: [entry],
        outfile: unfixedOut,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        banner: { js: BANNER },
      });
      expect(() =>
        execFileSync(process.execPath, [unfixedOut], { encoding: 'utf8', stdio: 'pipe' }),
      ).toThrow(/Cannot find module '\.\/impl\/format'/);

      await build({
        entryPoints: [entry],
        outfile: fixedOut,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        plugins: [createBundlerCompatPlugin()],
        banner: { js: BANNER },
      });
      expect(() => assertSelfContainedBundle(fixedOut)).not.toThrow();
      const output = execFileSync(process.execPath, [fixedOut], { encoding: 'utf8' }).trim();
      expect(output).toBe('opencode-ok');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('handles repeated leading comments in linear time without regex backtracking', () => {
    const repeatedComments = '  /* comment */\n// line\n'.repeat(200);
    const nonUmd = `${repeatedComments}const factory = () => exports;\nexport const x = factory;\n`;
    const started = performance.now();
    expect(unwrapTypeScriptUmd(nonUmd)).toBeNull();
    expect(performance.now() - started).toBeLessThan(100);

    const umdWithComments = [
      repeatedComments,
      '(function (factory) {',
      '    if (typeof module === "object" && typeof module.exports === "object") {',
      '        var v = factory(require, exports);',
      '        if (v !== undefined) module.exports = v;',
      '    }',
      '    else if (typeof define === "function" && define.amd) {',
      '        define(["require", "exports"], factory);',
      '    }',
      '})(function (require, exports) {',
      '    exports.ok = true;',
      '});',
    ].join('\n');
    const unwrapped = unwrapTypeScriptUmd(umdWithComments);
    expect(unwrapped?.includes('factory(exports)')).toBe(true);
  });

  it('ignores non-file virtual namespaces in esbuild plugins', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'cairn-virtual-ns-'));
    try {
      const entry = join(tempDir, 'entry.mjs');
      const outfile = join(tempDir, 'out.mjs');
      writeFileSync(entry, 'import { value } from "virtual:mod.js";\nconsole.log(value);\n');

      const virtualPlugin: Plugin = {
        name: 'test-virtual-ns',
        setup(b) {
          b.onResolve({ filter: /^virtual:/ }, (args) => ({
            path: args.path.slice('virtual:'.length),
            namespace: 'virt',
          }));
          b.onLoad({ filter: /.*/, namespace: 'virt' }, () => ({
            contents: 'export const value = "virtual-ok";\n',
            loader: 'js',
          }));
        },
      };

      await build({
        entryPoints: [entry],
        outfile,
        bundle: true,
        platform: 'node',
        target: 'node22',
        format: 'esm',
        plugins: [createBundlerCompatPlugin(), virtualPlugin],
      });

      const output = execFileSync(process.execPath, [outfile], { encoding: 'utf8' }).trim();
      expect(output).toBe('virtual-ok');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
