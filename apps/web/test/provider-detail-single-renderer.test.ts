import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const srcRoot = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const sources = walk(srcRoot)
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => ({ rel: relative(srcRoot, path), text: readFileSync(path, 'utf8') }));

const holders = (pattern: RegExp, files = sources) =>
  files
    .filter((file) => pattern.test(file.text))
    .map((file) => file.rel)
    .sort();

function openingTagEnd(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at += 1) {
    const char = text[at];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
    else if (char === '>' && depth === 0 && text[at - 1] !== '=') return at;
  }
  throw new Error('Unclosed JSX tag');
}

function childrenOf(text: string, tag: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(new RegExp(`^\\s*<${tag}\\b`, 'gm'))) {
    const at = (match.index ?? 0) + match[0].indexOf('<');
    const end = openingTagEnd(text, at + tag.length + 1);
    if (text[end - 1] === '/') {
      found.push('');
      continue;
    }
    found.push(text.slice(end + 1, text.indexOf(`</${tag}>`, end)));
  }
  return found;
}

describe('every provider opens in one detail, drawn by one frame', () => {
  test('only the subscription and the API-key bodies draw the shared frame', () => {
    expect(holders(/<ProviderDetailFrame\b/)).toEqual([
      'components/accounts/accounts-vendor-panel.tsx',
      'resources/provider-editors.tsx',
    ]);
  });

  test('a provider body is reached only through ProviderDetail', () => {
    expect(holders(/<(AccountVendorDetail|TeamProviderEditor)\b/)).toEqual([
      'resources/provider-detail.tsx',
    ]);
  });

  test('a provider panel holds a ProviderDetail and nothing else', () => {
    const panels = sources.flatMap((file) =>
      childrenOf(file.text, 'ProviderPanel').map((children) => ({ rel: file.rel, children })),
    );
    expect(panels.map((panel) => panel.rel).sort()).toEqual([
      'design/product-accounts.tsx',
      'resources/providers-page.tsx',
    ]);
    for (const { rel, children } of panels) {
      const tags = [...children.matchAll(/<([A-Za-z][\w.]*)/g)].map((match) => match[1]);
      expect(tags, rel).toEqual(['ProviderDetail']);
    }
  });

  test('the providers page carries no per-vendor pane of its own', () => {
    const page = sources.find((file) => file.rel === 'resources/providers-page.tsx')?.text ?? '';
    for (const bespoke of [
      'thinkingLevelLabel',
      'SettingsCard',
      'ModelIdentity',
      'DOUBAO',
      'acp:doubao',
    ]) {
      expect(page.includes(bespoke), bespoke).toBe(false);
    }
  });
});

describe('every provider lists its models through one model section', () => {
  test('subscriptions and API keys both draw their 模型 section with the shared hook', () => {
    expect(holders(/\buseModelListSection\(/)).toEqual([
      'components/accounts/accounts-vendor-panel.tsx',
      'resources/provider-editors.tsx',
    ]);
  });

  test('the model list, 从上游选择, per-model test, 全部测试 and the result report live only in that section', () => {
    for (const marker of [
      /<UpstreamModelPicker\b/,
      /<ModelTestReport\b/,
      /\buseModelTests\(/,
      /t\('从上游选择'\)/,
      /t\('全部测试'\)/,
      /data-testid="provider-test-all"/,
    ]) {
      expect(holders(marker), String(marker)).toEqual(['resources/provider-editors.tsx']);
    }
    expect(holders(/<ModelChip\b/)).toEqual(['components/providers/provider-detail-frame.tsx']);
  });

  test('no second upstream picker, model section or account row is defined', () => {
    const defined = (name: RegExp) =>
      sources.flatMap((file) =>
        [...file.text.matchAll(/(?:function|const|class)\s+(\w+)/g)]
          .map((match) => match[1] ?? '')
          .filter((id) => name.test(id))
          .map((id) => `${file.rel}:${id}`),
      );
    expect(defined(/UpstreamModelPicker$|ModelListSection$|ModelSection$/)).toEqual([
      'resources/provider-editors.tsx:useModelListSection',
      'resources/upstream-model-picker.tsx:UpstreamModelPicker',
    ]);
    expect(defined(/AccountRow$/)).toEqual(['components/accounts/accounts-vendor-panel.tsx:AccountRow']);
    expect(holders(/data-testid="account-sync-open"/)).toEqual([
      'components/accounts/accounts-vendor-panel.tsx',
    ]);
  });
});

describe('every account renders through one account row', () => {
  test("an account's plan, state word and identity note are worded only by the row", () => {
    expect(holders(/\b(planBadgeLabel|accountIdentityNote)\(/)).toEqual([
      'components/accounts/account-row.tsx',
      'components/accounts/account-vendors.ts',
    ]);
    expect(
      holders(/\baccountStateWord\(/).filter(
        (rel) => rel !== 'components/accounts/account-usage.tsx',
      ),
    ).toEqual(['components/accounts/account-row.tsx']);
  });

  test("an account's plan is read only to word it in the row", () => {
    expect(holders(/\.plan\b/).filter((rel) => rel.startsWith('components/'))).toEqual([
      'components/accounts/account-row.tsx',
    ]);
  });

  test('the current account is marked only by the row', () => {
    expect(holders(/data-testid="account-current"/)).toEqual([
      'components/accounts/account-row.tsx',
    ]);
  });
});

describe('the provider list names each provider and nothing else', () => {
  test('a list row carries only an id, a name and a mark', () => {
    const panel = sources.find((file) => file.rel === 'components/providers/provider-panel.tsx');
    const body = /export interface ProviderItem \{([^}]*)\}/.exec(panel?.text ?? '')?.[1] ?? '';
    const fields = [...body.matchAll(/^\s*(\w+)\??:/gm)].map((match) => match[1]);
    expect(fields).toEqual(['id', 'name', 'Mark']);
  });
});

describe('添加服务商 is the onboarding page’s three directories everywhere', () => {
  test('one dialog draws the picker, reached only through the add flow', () => {
    expect(holders(/<CreateProviderDialog\b/)).toEqual(['resources/add-provider-flow.tsx']);
    expect(holders(/<AddProviderFlow\b/)).toEqual([
      'board/first-run-setup.tsx',
      'resources/providers-page.tsx',
    ]);
  });

  test('the dialog has no second, flat picker to fall back to', () => {
    const dialog = sources.find((file) => file.rel === 'resources/create-provider-dialog.tsx');
    for (const bespoke of [/\bdirectories\s*(\?:|=|&&)/, /PROVIDER_PICKER_SECTIONS/, /GroupLegend/]) {
      expect(bespoke.test(dialog?.text ?? ''), String(bespoke)).toBe(false);
    }
  });
});
