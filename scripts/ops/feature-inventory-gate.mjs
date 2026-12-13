#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const DEFAULT_FEATURE_MAP_REL_PATH = '.agents/skills/verify-cairn/feature-map.json';
const CODE_FILE_PATTERN = /\.(?:[cm]?[jt]sx?|rs)$/;
const TEST_PATH_PATTERN =
  /(?:^|\/)(?:test|tests|__tests__|e2e|fixtures?|mocks?|__mocks__)(?:\/|$)|\.(?:test|spec|e2e)\./i;
const ROUTER_FILE_PATTERN = /(?:^|\/)(?:App|router|routes)\.[jt]sx?$/;

const INVENTORY_DIMENSIONS = [
  { inventoryKey: 'webRoutes', featureKeys: ['webRoutes', 'routes.web'] },
  { inventoryKey: 'settingsSections', featureKeys: ['settingsSections'] },
  { inventoryKey: 'coordinatorTools', featureKeys: ['coordinatorTools', 'tools'] },
  { inventoryKey: 'desktopItems', featureKeys: ['desktopItems', 'trayItems', 'hostTools'] },
  { inventoryKey: 'runtimes', featureKeys: ['runtimes'] },
  { inventoryKey: 'connectors', featureKeys: ['connectors', 'imChannels', 'channels'] },
];

function toPosixPath(value) {
  return String(value).trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function normalizeRoute(route) {
  const trimmed = String(route).trim();
  if (!trimmed.startsWith('/')) {
    return trimmed;
  }
  if (trimmed === '/') {
    return '/';
  }
  return trimmed.replace(/\/+$/, '');
}

function walkFiles(dirPath) {
  if (!fs.existsSync(dirPath)) {
    return [];
  }
  const collected = [];
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'target') {
        continue;
      }
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && CODE_FILE_PATTERN.test(entry.name)) {
        collected.push(fullPath);
      }
    }
  }

  return collected.sort();
}

function recordSource(sourcesMap, dimension, item, relFile) {
  if (!sourcesMap[dimension]) {
    sourcesMap[dimension] = {};
  }
  if (!sourcesMap[dimension][item]) {
    sourcesMap[dimension][item] = [];
  }
  if (!sourcesMap[dimension][item].includes(relFile)) {
    sourcesMap[dimension][item].push(relFile);
  }
}

function extractStringLiterals(listSource) {
  const results = [];
  const literalRegex = /['"]([a-zA-Z0-9_./:-]+)['"]/g;
  for (const match of listSource.matchAll(literalRegex)) {
    results.push(match[1]);
  }
  return results;
}

function extractBalancedArrayAfterIdentifier(content, identifierRegex) {
  const results = [];
  for (const match of content.matchAll(identifierRegex)) {
    const openBracketIdx = content.indexOf('[', match.index);
    if (openBracketIdx === -1) {
      continue;
    }
    let depth = 0;
    let endIdx = -1;
    for (let idx = openBracketIdx; idx < content.length; idx += 1) {
      const ch = content[idx];
      if (ch === '[') {
        depth += 1;
      } else if (ch === ']') {
        depth -= 1;
        if (depth === 0) {
          endIdx = idx;
          break;
        }
      }
    }
    if (endIdx !== -1) {
      results.push(content.slice(openBracketIdx + 1, endIdx));
    }
  }
  return results;
}

export function deriveCodeInventory(repoRoot) {
  const rootDir = path.resolve(repoRoot);
  const webRoutes = new Set();
  const settingsSections = new Set();
  const coordinatorTools = new Set();
  const desktopItems = new Set();
  const runtimes = new Set();
  const connectors = new Set();
  const sources = {
    webRoutes: {},
    settingsSections: {},
    coordinatorTools: {},
    desktopItems: {},
    runtimes: {},
    connectors: {},
  };

  // 1 & 2. Web routes + settings sections from apps/web/src/
  const webSrcDir = path.join(rootDir, 'apps/web/src');
  for (const absFile of walkFiles(webSrcDir)) {
    const relFile = toPosixPath(path.relative(rootDir, absFile));
    if (TEST_PATH_PATTERN.test(relFile)) {
      continue;
    }
    const content = fs.readFileSync(absFile, 'utf8');

    if (ROUTER_FILE_PATTERN.test(relFile)) {
      for (const match of content.matchAll(/\bpath\s*:\s*['"`](\/[^'"`\s]*)['"`]/g)) {
        const route = normalizeRoute(match[1]);
        webRoutes.add(route);
        recordSource(sources, 'webRoutes', route, relFile);
      }
    }

    for (const match of content.matchAll(/<Route\b[^>]*?\bpath\s*=\s*['"`](\/[^'"`\s]*)['"`]/g)) {
      const route = normalizeRoute(match[1]);
      webRoutes.add(route);
      recordSource(sources, 'webRoutes', route, relFile);
    }

    if (/settings/i.test(relFile)) {
      const sectionBlocks = extractBalancedArrayAfterIdentifier(
        content,
        /(?:export\s+)?const\s+(?:SETTINGS_SECTIONS|settingsSections|SETTINGS_TABS|settingsTabs)\b[^=;]*=/g,
      );
      for (const block of sectionBlocks) {
        for (const idMatch of block.matchAll(
          /\b(?:id|key|section)\s*:\s*['"]([a-zA-Z0-9_-]+)['"]/g,
        )) {
          settingsSections.add(idMatch[1]);
          recordSource(sources, 'settingsSections', idMatch[1], relFile);
        }
      }
      for (const attrMatch of content.matchAll(
        /data-settings-section\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/g,
      )) {
        settingsSections.add(attrMatch[1]);
        recordSource(sources, 'settingsSections', attrMatch[1], relFile);
      }
      for (const subRouteMatch of content.matchAll(
        /['"`]\/app\/settings\/([a-zA-Z0-9_-]+)['"`]/g,
      )) {
        settingsSections.add(subRouteMatch[1]);
        recordSource(sources, 'settingsSections', subRouteMatch[1], relFile);
      }
    }
  }

  // 3. Coordinator tools from apps/server/src/services/oar-coordinator-mcp.ts
  const coordinatorPath = path.join(rootDir, 'apps/server/src/services/oar-coordinator-mcp.ts');
  if (fs.existsSync(coordinatorPath)) {
    const relFile = toPosixPath(path.relative(rootDir, coordinatorPath));
    const content = fs.readFileSync(coordinatorPath, 'utf8');
    const toolBlocks = extractBalancedArrayAfterIdentifier(
      content,
      /\b(?:coreTools|coordinatorTools|TOOLS|toolDefinitions)\b[^=]*=/g,
    );
    if (toolBlocks.length > 0) {
      for (const block of toolBlocks) {
        for (const match of block.matchAll(/\bname\s*:\s*['"]([a-zA-Z0-9_.:-]+)['"]/g)) {
          coordinatorTools.add(match[1]);
          recordSource(sources, 'coordinatorTools', match[1], relFile);
        }
      }
    }
  }

  // 4. Desktop menu/tray items from apps/tauri/src-tauri/src/
  const tauriSrcDir = path.join(rootDir, 'apps/tauri/src-tauri/src');
  for (const absFile of walkFiles(tauriSrcDir)) {
    const relFile = toPosixPath(path.relative(rootDir, absFile));
    const content = fs.readFileSync(absFile, 'utf8');
    for (const match of content.matchAll(
      /\b(?:MenuItem|Submenu|CheckMenuItem|IconMenuItem)::with_id\s*\([^,]+,\s*"([^"]+)"/g,
    )) {
      desktopItems.add(match[1]);
      recordSource(sources, 'desktopItems', match[1], relFile);
    }
    for (const match of content.matchAll(
      /\b(?:MenuItemBuilder|SubmenuBuilder|CheckMenuItemBuilder|TrayIconBuilder)::with_id\s*\(\s*"([^"]+)"/g,
    )) {
      desktopItems.add(match[1]);
      recordSource(sources, 'desktopItems', match[1], relFile);
    }
  }

  // 5. Runtimes from packages/shared/src/records/stream.ts
  const streamRecordPath = path.join(rootDir, 'packages/shared/src/records/stream.ts');
  if (fs.existsSync(streamRecordPath)) {
    const relFile = toPosixPath(path.relative(rootDir, streamRecordPath));
    const content = fs.readFileSync(streamRecordPath, 'utf8');
    const runtimeArrays = extractBalancedArrayAfterIdentifier(
      content,
      /(?:export\s+)?const\s+(?:HARNESS_RUNTIMES|harnessRuntimeSchema)\b[^=;]*=/g,
    );
    for (const block of runtimeArrays) {
      for (const literal of extractStringLiterals(block)) {
        runtimes.add(literal);
        recordSource(sources, 'runtimes', literal, relFile);
      }
    }
  }

  // 6. Connectors / IM channels
  const connectorScanDirs = [
    path.join(rootDir, 'packages/shared/src'),
    path.join(rootDir, 'apps/server/src'),
  ];
  for (const scanDir of connectorScanDirs) {
    for (const absFile of walkFiles(scanDir)) {
      const relFile = toPosixPath(path.relative(rootDir, absFile));
      if (TEST_PATH_PATTERN.test(relFile) || !/(?:connector|channel|im[-_/])/i.test(relFile)) {
        continue;
      }
      const content = fs.readFileSync(absFile, 'utf8');
      const connectorBlocks = extractBalancedArrayAfterIdentifier(
        content,
        /\b(?:CONNECTOR_TYPES|CONNECTOR_KINDS|CONNECTOR_PROVIDERS|IM_CHANNELS|CHANNEL_TYPES|CHANNEL_PROVIDERS|connectorTypeSchema|imChannelSchema)\b[^=]*=/g,
      );
      for (const block of connectorBlocks) {
        for (const literal of extractStringLiterals(block)) {
          connectors.add(literal);
          recordSource(sources, 'connectors', literal, relFile);
        }
      }
    }
  }

  return {
    repoRoot: rootDir,
    webRoutes: [...webRoutes].sort(),
    settingsSections: [...settingsSections].sort(),
    coordinatorTools: [...coordinatorTools].sort(),
    desktopItems: [...desktopItems].sort(),
    runtimes: [...runtimes].sort(),
    connectors: [...connectors].sort(),
    sources,
  };
}

function matchesPattern(declaredValue, inventoryValue, dimension) {
  const declared =
    dimension === 'webRoutes' ? normalizeRoute(declaredValue) : String(declaredValue).trim();
  const actual =
    dimension === 'webRoutes' ? normalizeRoute(inventoryValue) : String(inventoryValue).trim();

  if (declared === actual) return true;
  if (declared.endsWith('/*')) {
    const prefix = declared.slice(0, -1);
    return actual.startsWith(prefix) || actual === declared.slice(0, -2);
  }
  if (declared.endsWith('*')) {
    return actual.startsWith(declared.slice(0, -1));
  }
  if (dimension === 'webRoutes' && (declared.includes(':') || actual.includes(':'))) {
    const declaredParts = declared.split('/').filter(Boolean);
    const actualParts = actual.split('/').filter(Boolean);
    if (declaredParts.length === actualParts.length) {
      return declaredParts.every(
        (part, idx) =>
          part === actualParts[idx] || part.startsWith(':') || actualParts[idx].startsWith(':'),
      );
    }
  }
  return false;
}

function readFeatureArray(feature, dottedKey) {
  const parts = dottedKey.split('.');
  let cur = feature;
  for (const part of parts) {
    if (cur == null || typeof cur !== 'object') return [];
    cur = cur[part];
  }
  return Array.isArray(cur) ? cur : [];
}

function featureMatchesInventoryItem(feature, dimension, itemValue) {
  const spec = INVENTORY_DIMENSIONS.find((entry) => entry.inventoryKey === dimension);
  if (!spec) return false;

  for (const key of spec.featureKeys) {
    const values = readFeatureArray(feature, key);
    if (values.some((declared) => matchesPattern(declared, itemValue, dimension))) {
      return true;
    }
  }

  if (dimension === 'settingsSections') {
    const webRoutes = [
      ...readFeatureArray(feature, 'webRoutes'),
      ...readFeatureArray(feature, 'routes.web'),
    ];
    const syntheticRoute = `/settings/${itemValue}`;
    const syntheticAppRoute = `/app/settings/${itemValue}`;
    if (
      webRoutes.some(
        (declared) =>
          matchesPattern(declared, syntheticRoute, 'webRoutes') ||
          matchesPattern(declared, syntheticAppRoute, 'webRoutes'),
      )
    ) {
      return true;
    }
  }

  return false;
}

export function countFeatureChecks(feature) {
  const checks = feature?.checks ?? {};
  const e2e = Array.isArray(checks.e2e) ? checks.e2e.length : 0;
  const evalCount = Array.isArray(checks.eval) ? checks.eval.length : 0;
  const journeys = Array.isArray(checks.journeys) ? checks.journeys.length : 0;
  const vp = Array.isArray(checks.vp) ? checks.vp.length : 0;
  const unit = Array.isArray(checks.unit) ? checks.unit.length : 0;
  return e2e + evalCount + journeys + vp + unit;
}

function getDeclaredAnchorFiles(feature) {
  const anchorLists = [feature.files, feature.codePaths, feature.anchors];
  const out = [];
  for (const list of anchorLists) {
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) {
          out.push(toPosixPath(item));
        }
      }
    }
  }
  return out;
}

function hasExistingCodeAnchor(feature, { repoRoot, existingFiles, fileExistsFn }) {
  const anchors = getDeclaredAnchorFiles(feature);
  if (anchors.length === 0) return false;
  for (const anchor of anchors) {
    if (typeof fileExistsFn === 'function' && fileExistsFn(anchor)) return true;
    if (existingFiles instanceof Set && existingFiles.has(anchor)) return true;
    if (Array.isArray(existingFiles) && existingFiles.includes(anchor)) return true;
    if (repoRoot && fs.existsSync(path.resolve(repoRoot, anchor))) return true;
  }
  return false;
}

function hasNonEmptyCodeSurface(feature) {
  for (const key of [
    'apiRoutes',
    'routes.api',
    'hostTools',
    'desktopItems',
    'trayItems',
    'webRoutes',
    'routes.web',
    'coordinatorTools',
    'tools',
    'runtimes',
    'connectors',
    'imChannels',
    'channels',
    'reach',
    'files',
    'codePaths',
    'anchors',
  ]) {
    if (readFeatureArray(feature, key).length > 0) return true;
  }
  return false;
}

function isFeatureTouched(feature, normalizedChangedFiles, matchedInventoryRefs, inventorySources) {
  if (normalizedChangedFiles.length === 0) return false;
  const anchorFiles = getDeclaredAnchorFiles(feature);
  for (const changed of normalizedChangedFiles) {
    for (const anchor of anchorFiles) {
      if (
        changed === anchor ||
        (anchor.endsWith('/') && changed.startsWith(anchor)) ||
        (anchor.endsWith('/*') && changed.startsWith(anchor.slice(0, -1)))
      ) {
        return true;
      }
    }
  }
  for (const { kind, value } of matchedInventoryRefs) {
    const itemFiles = inventorySources?.[kind]?.[value] ?? [];
    if (itemFiles.some((src) => normalizedChangedFiles.includes(toPosixPath(src)))) {
      return true;
    }
  }
  for (const changed of normalizedChangedFiles) {
    if (feature.id && changed.toLowerCase().includes(String(feature.id).toLowerCase())) {
      return true;
    }
    if (Array.isArray(feature.webRoutes) && changed.startsWith('apps/web/')) {
      for (const route of feature.webRoutes) {
        const cleanSegment = normalizeRoute(route).replace(/^\/+/, '').split('/')[0];
        if (
          cleanSegment &&
          cleanSegment !== '*' &&
          !cleanSegment.startsWith(':') &&
          changed.includes(cleanSegment)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function evaluateFeatureInventory({
  featureMap,
  inventory,
  changedFiles = [],
  repoRoot = inventory?.repoRoot,
  existingFiles = inventory?.existingFiles,
  fileExistsFn,
} = {}) {
  const features = Array.isArray(featureMap?.features) ? featureMap.features : [];
  const normalizedChanged = changedFiles.map(toPosixPath).filter(Boolean);

  const unmappedItems = [];
  const featureMatchedRefs = new Map(features.map((feature) => [feature.id, []]));

  // (a) Every code-derived inventory item must map to >= 1 feature row
  for (const { inventoryKey } of INVENTORY_DIMENSIONS) {
    const items = Array.isArray(inventory?.[inventoryKey]) ? inventory[inventoryKey] : [];
    for (const itemValue of items) {
      let mapped = false;
      for (const feature of features) {
        if (featureMatchesInventoryItem(feature, inventoryKey, itemValue)) {
          mapped = true;
          featureMatchedRefs.get(feature.id)?.push({ kind: inventoryKey, value: itemValue });
        }
      }
      if (!mapped) {
        unmappedItems.push({
          kind: inventoryKey,
          value: itemValue,
          sources: inventory?.sources?.[inventoryKey]?.[itemValue] ?? [],
        });
      }
    }
  }

  const orphanRows = [];
  const uncoveredRows = [];
  const uncoveredTouchedFeatures = [];

  for (const feature of features) {
    const matchedRefs = featureMatchedRefs.get(feature.id) ?? [];
    const hasApiRoutes =
      readFeatureArray(feature, 'apiRoutes').length > 0 ||
      readFeatureArray(feature, 'routes.api').length > 0;
    const hasHostOrTools =
      readFeatureArray(feature, 'hostTools').length > 0 ||
      readFeatureArray(feature, 'tools').length > 0;
    const hasReach = readFeatureArray(feature, 'reach').length > 0;
    const anchored =
      matchedRefs.length > 0 ||
      hasExistingCodeAnchor(feature, { repoRoot, existingFiles, fileExistsFn }) ||
      hasApiRoutes ||
      hasHostOrTools ||
      hasReach;

    // (b) Orphan row: maps to nothing in derived inventory and has no valid code anchor
    if (!anchored || !hasNonEmptyCodeSurface(feature)) {
      orphanRows.push({
        id: feature.id,
        name: feature.name ?? feature.id,
        reason: 'maps to no derived code inventory item or existing code anchor',
      });
    }

    // (c) Coverage check: every row must have >= 1 check; touched uncovered row is flagged explicitly
    const checkCount = countFeatureChecks(feature);
    if (checkCount === 0) {
      uncoveredRows.push({ id: feature.id, name: feature.name ?? feature.id });
      if (isFeatureTouched(feature, normalizedChanged, matchedRefs, inventory?.sources)) {
        uncoveredTouchedFeatures.push({ id: feature.id, name: feature.name ?? feature.id });
      }
    }
  }

  const ok =
    unmappedItems.length === 0 &&
    orphanRows.length === 0 &&
    uncoveredRows.length === 0 &&
    uncoveredTouchedFeatures.length === 0;

  return {
    ok,
    totalFeatures: features.length,
    coveredFeatures: features.length - uncoveredRows.length,
    unmappedItems,
    orphanRows,
    uncoveredRows,
    uncoveredTouchedFeatures,
  };
}

function resolveChangedFiles(baseRef, cwd) {
  if (!baseRef) return [];
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function runFeatureInventoryGateCli(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), logger = console } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'feature-map': { type: 'string', default: DEFAULT_FEATURE_MAP_REL_PATH },
      base: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const featureMapPath = path.resolve(cwd, values['feature-map']);
  const featureMap = JSON.parse(fs.readFileSync(featureMapPath, 'utf8'));
  const inventory = deriveCodeInventory(cwd);
  const changedFiles = resolveChangedFiles(values.base, cwd);
  const result = evaluateFeatureInventory({
    featureMap,
    inventory,
    changedFiles,
    repoRoot: cwd,
  });

  if (values.json) {
    logger.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    logger.log(
      `[feature-inventory-gate] PASS (${result.coveredFeatures}/${result.totalFeatures} features covered, 0 unmapped, 0 orphan)`,
    );
  } else {
    logger.error(
      `[feature-inventory-gate] FAIL: unmapped=${result.unmappedItems.length}, orphan=${result.orphanRows.length}, uncovered=${result.uncoveredRows.length}, touchedUncovered=${result.uncoveredTouchedFeatures.length}`,
    );
    for (const item of result.unmappedItems.slice(0, 20)) {
      logger.error(`  unmapped ${item.kind}: ${item.value}`);
    }
    for (const row of result.orphanRows.slice(0, 20)) {
      logger.error(`  orphan feature row: ${row.id}`);
    }
    for (const row of result.uncoveredRows.slice(0, 20)) {
      logger.error(`  uncovered feature row: ${row.id}`);
    }
  }

  return result.ok ? 0 : 1;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    process.exitCode = runFeatureInventoryGateCli();
  } catch (error) {
    console.error(
      `[feature-inventory-gate] ERROR: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
