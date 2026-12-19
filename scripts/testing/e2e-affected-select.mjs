import { posix } from 'node:path';
import { createScanner, LanguageVariant, SyntaxKind } from 'typescript/unstable/ast';
import { parseAllDocuments } from 'yaml';
import {
  DEPENDENCY_FILES,
  DIR_RULES,
  E2E_PREFIX,
  FILE_RULES,
  I18N_EN_PATH,
  isTestOnly,
  LIVE_SERVER,
  listSpecs,
  narrowPreflightFallbackSelection,
  SHARED_SURFACE_ONLY,
  selectSpecs,
} from './e2e-affected-rules.mjs';

export {
  DEPENDENCY_FILES,
  DIR_RULES,
  E2E_PREFIX,
  FILE_RULES,
  I18N_EN_PATH,
  isTestOnly,
  LIVE_SERVER,
  listSpecs,
  narrowPreflightFallbackSelection,
  SHARED_SURFACE_ONLY,
  selectSpecs,
};

function scanEnTokens(text) {
  const scanner = createScanner(true, LanguageVariant.Standard, text);
  const tokens = [];
  let braceDepth = 0;
  const templateStack = [];
  let lastTok = SyntaxKind.Unknown;
  for (;;) {
    const prevEnd = scanner.getTokenEnd();
    let tok = scanner.scan();
    if (
      tok === SyntaxKind.CloseBraceToken &&
      templateStack.length > 0 &&
      templateStack[templateStack.length - 1] === braceDepth
    ) {
      templateStack.pop();
      braceDepth -= 1;
      tok = scanner.reScanTemplateToken(false);
    } else if (
      (tok === SyntaxKind.SlashToken || tok === SyntaxKind.SlashEqualsToken) &&
      lastTok !== SyntaxKind.Identifier &&
      lastTok !== SyntaxKind.NumericLiteral &&
      lastTok !== SyntaxKind.StringLiteral &&
      lastTok !== SyntaxKind.NoSubstitutionTemplateLiteral &&
      lastTok !== SyntaxKind.TemplateTail &&
      lastTok !== SyntaxKind.CloseParenToken &&
      lastTok !== SyntaxKind.CloseBracketToken &&
      lastTok !== SyntaxKind.CloseBraceToken
    ) {
      tok = scanner.reScanSlashToken();
    }
    if (tok === SyntaxKind.EndOfFile) break;
    if (scanner.getTokenEnd() <= prevEnd || tok === SyntaxKind.Unknown) return null;
    let sig;
    if (tok === SyntaxKind.StringLiteral || tok === SyntaxKind.NoSubstitutionTemplateLiteral) {
      sig = `S:${scanner.getTokenValue()}`;
    } else if (
      tok === SyntaxKind.TemplateHead ||
      tok === SyntaxKind.TemplateMiddle ||
      tok === SyntaxKind.TemplateTail
    ) {
      sig = `T:${scanner.getTokenText()}`;
    } else {
      sig = `K:${tok}:${scanner.getTokenText()}`;
    }
    tokens.push({ tok, sig, text: scanner.getTokenText(), value: scanner.getTokenValue() });
    if (tok === SyntaxKind.TemplateHead || tok === SyntaxKind.TemplateMiddle) {
      braceDepth += 1;
      templateStack.push(braceDepth);
    } else if (tok === SyntaxKind.OpenBraceToken) {
      braceDepth += 1;
    } else if (tok === SyntaxKind.CloseBraceToken) {
      braceDepth -= 1;
      if (braceDepth < 0) return null;
    }
    lastTok = tok;
  }
  if (braceDepth !== 0 || templateStack.length !== 0) return null;
  return tokens;
}

function parseEnDictionary(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const tokens = scanEnTokens(text);
  if (tokens === null) return null;
  const exportIdx = tokens.findIndex(
    (t, i) =>
      t.tok === SyntaxKind.ExportKeyword &&
      tokens[i + 1]?.tok === SyntaxKind.ConstKeyword &&
      tokens[i + 2]?.tok === SyntaxKind.Identifier &&
      tokens[i + 2]?.text === 'EN',
  );
  if (exportIdx === -1) return null;
  let equalsIdx = -1;
  let typeDepth = 0;
  for (let i = exportIdx + 3; i < tokens.length; i++) {
    const t = tokens[i].tok;
    if (
      t === SyntaxKind.LessThanToken ||
      t === SyntaxKind.OpenBraceToken ||
      t === SyntaxKind.OpenParenToken ||
      t === SyntaxKind.OpenBracketToken
    ) {
      typeDepth += 1;
    } else if (
      t === SyntaxKind.GreaterThanToken ||
      t === SyntaxKind.CloseBraceToken ||
      t === SyntaxKind.CloseParenToken ||
      t === SyntaxKind.CloseBracketToken
    ) {
      typeDepth = Math.max(0, typeDepth - 1);
    } else if (t === SyntaxKind.EqualsToken && typeDepth === 0) {
      equalsIdx = i;
      break;
    }
  }
  if (equalsIdx === -1 || tokens[equalsIdx + 1]?.tok !== SyntaxKind.OpenBraceToken) return null;
  const openBrace = equalsIdx + 1;
  let closeBrace = -1;
  let depth = 0;
  for (let i = openBrace; i < tokens.length; i++) {
    const t = tokens[i].tok;
    if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) depth += 1;
    else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) {
      depth -= 1;
      if (depth === 0) {
        closeBrace = i;
        break;
      }
    }
  }
  if (closeBrace === -1) return null;
  const epilogue = tokens.slice(closeBrace + 1);
  if (
    epilogue.length > 1 ||
    (epilogue.length === 1 && epilogue[0].tok !== SyntaxKind.SemicolonToken)
  ) {
    return null;
  }
  const preamble = tokens.slice(0, openBrace).map((t) => t.sig);
  const body = tokens.slice(openBrace + 1, closeBrace);
  const rawEntries = [];
  let start = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  for (let i = 0; i < body.length; i++) {
    const t = body[i].tok;
    if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) brace += 1;
    else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) brace -= 1;
    else if (t === SyntaxKind.OpenParenToken) paren += 1;
    else if (t === SyntaxKind.CloseParenToken) paren -= 1;
    else if (t === SyntaxKind.OpenBracketToken) bracket += 1;
    else if (t === SyntaxKind.CloseBracketToken) bracket -= 1;
    else if (t === SyntaxKind.CommaToken && brace === 0 && paren === 0 && bracket === 0) {
      rawEntries.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) rawEntries.push(body.slice(start));
  const entries = new Map();
  for (const item of rawEntries) {
    if (item.length === 0) continue;
    if (item[0].tok === SyntaxKind.DotDotDotToken) return null;
    let colonIdx = -1;
    let dBrace = 0;
    let dParen = 0;
    let dBracket = 0;
    for (let i = 0; i < item.length; i++) {
      const t = item[i].tok;
      if (t === SyntaxKind.OpenBraceToken || t === SyntaxKind.TemplateHead) dBrace += 1;
      else if (t === SyntaxKind.CloseBraceToken || t === SyntaxKind.TemplateTail) dBrace -= 1;
      else if (t === SyntaxKind.OpenParenToken) dParen += 1;
      else if (t === SyntaxKind.CloseParenToken) dParen -= 1;
      else if (t === SyntaxKind.OpenBracketToken) dBracket += 1;
      else if (t === SyntaxKind.CloseBracketToken) dBracket -= 1;
      else if (t === SyntaxKind.ColonToken && dBrace === 0 && dParen === 0 && dBracket === 0) {
        colonIdx = i;
        break;
      }
    }
    if (colonIdx <= 0 || colonIdx === item.length - 1) return null;
    const keyTokens = item.slice(0, colonIdx);
    const valTokens = item.slice(colonIdx + 1);
    let keySig;
    if (
      keyTokens.length === 1 &&
      (keyTokens[0].tok === SyntaxKind.Identifier ||
        keyTokens[0].tok === SyntaxKind.StringLiteral ||
        keyTokens[0].tok === SyntaxKind.NoSubstitutionTemplateLiteral ||
        keyTokens[0].tok === SyntaxKind.NumericLiteral)
    ) {
      keySig = `P:${keyTokens[0].tok === SyntaxKind.Identifier || keyTokens[0].tok === SyntaxKind.NumericLiteral ? keyTokens[0].text : keyTokens[0].value}`;
    } else if (
      keyTokens.length >= 3 &&
      keyTokens[0].tok === SyntaxKind.OpenBracketToken &&
      keyTokens[keyTokens.length - 1].tok === SyntaxKind.CloseBracketToken
    ) {
      keySig = `C:${keyTokens.map((t) => t.sig).join('\0')}`;
    } else {
      return null;
    }
    if (entries.has(keySig)) return null;
    entries.set(keySig, valTokens.map((t) => t.sig).join('\0'));
  }
  return { preamble: preamble.join('\0'), entries };
}

export function i18nImpact({ base, head }) {
  const before = parseEnDictionary(base);
  const after = parseEnDictionary(head);
  if (before === null || after === null) {
    return { specs: null, why: 'cannot compare i18n/en.ts' };
  }
  if (before.preamble !== after.preamble) {
    return { specs: null, why: 'i18n/en.ts preamble or exports changed' };
  }
  for (const [key, val] of before.entries) {
    if (!after.entries.has(key)) {
      return { specs: null, why: 'i18n/en.ts removed an existing translation key' };
    }
    if (after.entries.get(key) !== val) {
      return { specs: null, why: 'i18n/en.ts modified an existing translation value' };
    }
  }
  return {
    specs: [],
    why: 'additive-only i18n/en.ts entries (existing copy unchanged)',
  };
}

const WEB_IMPORTERS = ['.', 'apps/web'];
const SERVER_IMPORTERS = ['apps/server'];
const IMPORTER_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'];
const SNAPSHOT_SECTIONS = ['dependencies', 'optionalDependencies'];
const CLOSURE_KEYS = new Set(['lockfileVersion', 'catalogs', 'importers', 'packages', 'snapshots']);
const LOCKFILE_RESOLVED_SETTINGS = new Set([
  'packages',
  'catalog',
  'catalogs',
  'overrides',
  'packageExtensions',
  'patchedDependencies',
  'peerDependencyRules',
  'allowedDeprecatedVersions',
  'minimumReleaseAge',
  'minimumReleaseAgeExclude',
]);
const BUILD_SETTINGS = new Set([
  'allowBuilds',
  'onlyBuiltDependencies',
  'ignoredBuiltDependencies',
  'neverBuiltDependencies',
]);

export function parseYamlDocuments(text) {
  return parseAllDocuments(text).flatMap((document) => {
    const [error] = document.errors;
    if (error !== undefined) throw new Error(error.message);
    const value = document.toJS();
    return value !== null && typeof value === 'object' ? [value] : [];
  });
}

function lockfileDocument(text) {
  const document = parseYamlDocuments(text).find((doc) => doc.importers?.['apps/web'] != null);
  if (document == null) throw new Error('pnpm-lock.yaml has no apps/web importer');
  return document;
}

function packageName(snapshotKey) {
  return snapshotKey.slice(0, snapshotKey.indexOf('@', 1));
}

function closure(lock, roots) {
  const importers = new Map();
  const snapshots = new Map();
  const visitSnapshot = (name, version) => {
    const key = [`${name}@${version}`, version].find((k) => lock.snapshots?.[k] !== undefined);
    if (key === undefined) throw new Error(`pnpm-lock.yaml has no snapshot for ${name}@${version}`);
    if (snapshots.has(key)) return;
    const snapshot = lock.snapshots[key];
    snapshots.set(key, [snapshot, lock.packages?.[key.replace(/\(.*$/, '')]]);
    for (const section of SNAPSHOT_SECTIONS) {
      for (const [dep, depVersion] of Object.entries(snapshot[section] ?? {})) {
        visitSnapshot(dep, depVersion);
      }
    }
  };
  const visitImporter = (path) => {
    if (importers.has(path)) return;
    const importer = lock.importers[path];
    if (importer == null) throw new Error(`pnpm-lock.yaml has no importer ${path}`);
    importers.set(path, importer);
    for (const section of IMPORTER_SECTIONS) {
      for (const [name, entry] of Object.entries(importer[section] ?? {})) {
        if (typeof entry?.version !== 'string')
          throw new Error(`${path} lists ${name} without a version`);
        if (entry.version.startsWith('link:'))
          visitImporter(posix.join(path, entry.version.slice(5)));
        else visitSnapshot(name, entry.version);
      }
    }
  };
  for (const root of roots) visitImporter(root);
  const sorted = (map) => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    fingerprint: JSON.stringify([sorted(importers), sorted(snapshots)]),
    importers: new Set(importers.keys()),
    names: new Set([...snapshots.keys()].map(packageName)),
  };
}

function changedBuildPackages(before, after) {
  const names = new Set();
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    if (LOCKFILE_RESOLVED_SETTINGS.has(key)) continue;
    if (!BUILD_SETTINGS.has(key)) throw new Error(`pnpm-workspace.yaml changes ${key}`);
    const [was, now] = [before[key], after[key]].map((value) => {
      if (value === undefined || value === null) return {};
      if (Array.isArray(value)) return Object.fromEntries(value.map((name) => [name, true]));
      if (typeof value === 'object') return value;
      throw new Error(`pnpm-workspace.yaml writes ${key} inline`);
    });
    for (const entry of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[entry] === now[entry]) continue;
      names.add(entry.replace(/(?<=.)@.*$/, ''));
    }
  }
  return names;
}

export function dependencyImpact({ base, head }) {
  try {
    if (base.lockfile == null) throw new Error('the base pnpm-lock.yaml is unreadable');
    if (head.lockfile == null) throw new Error('pnpm-lock.yaml is missing');
    const was = lockfileDocument(base.lockfile);
    const now = lockfileDocument(head.lockfile);
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (!CLOSURE_KEYS.has(key) && JSON.stringify(was[key]) !== JSON.stringify(now[key])) {
        throw new Error(`pnpm-lock.yaml changes ${key}`);
      }
    }
    const builds = changedBuildPackages(
      parseYamlDocuments(base.workspace ?? '')[0] ?? {},
      parseYamlDocuments(head.workspace ?? '')[0] ?? {},
    );
    const touches = (roots) => {
      const [before, after] = [closure(was, roots), closure(now, roots)];
      if (before.fingerprint !== after.fingerprint) return 'resolves different packages';
      const built = [...builds].find((name) => after.names.has(name));
      return built === undefined ? null : `installs ${built}, whose build permission changed`;
    };
    const web = touches(WEB_IMPORTERS);
    if (web !== null) return { specs: null, why: `the web app or the root toolchain ${web}` };
    const server = touches(SERVER_IMPORTERS);
    if (server !== null) return { specs: LIVE_SERVER, why: `the live server ${server}` };
    return { specs: [], why: 'no package the web app or the live server installs changed' };
  } catch (error) {
    return { specs: null, why: `cannot compare dependencies: ${error.message}` };
  }
}

export function workspacePackages(lockfile) {
  try {
    if (lockfile == null) throw new Error('pnpm-lock.yaml is missing');
    const lock = lockfileDocument(lockfile);
    const packages = Object.keys(lock.importers)
      .filter((dir) => dir !== '.')
      .sort((a, b) => b.length - a.length);
    const web = closure(lock, WEB_IMPORTERS).importers;
    const server = closure(lock, SERVER_IMPORTERS).importers;
    return (path) => {
      const owner = packages.find((dir) => path.startsWith(`${dir}/`));
      if (owner === undefined) return null;
      if (web.has(owner)) {
        return {
          specs: null,
          why: `workspace package ${owner}, linked by the web app or the root`,
        };
      }
      if (server.has(owner)) {
        return { specs: LIVE_SERVER, why: `workspace package ${owner}, linked by the live server` };
      }
      return { specs: [], why: `workspace package ${owner}, which neither app links` };
    };
  } catch (error) {
    return () => ({ specs: null, why: `cannot read the workspace links: ${error.message}` });
  }
}
