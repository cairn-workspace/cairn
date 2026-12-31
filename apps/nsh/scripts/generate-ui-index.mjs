#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const NSH_DIR = path.resolve(SCRIPT_DIR, "..");
const OUTPUT_PATH = path.join(NSH_DIR, "ui-index.json");

function extractTokens(filePath) {
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const sections = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      sections[key] = Object.keys(value).sort();
    }
  }
  return sections;
}

function extractFeaturePages(filePath) {
  const source = readFileSync(filePath, "utf8");
  const pages = [];
  const blockRe = /\{\s*id:\s*"([^"]+)"[\s\S]*?(?:name|title|label):\s*"([^"]+)"/g;
  const seen = new Set();
  for (const match of source.matchAll(blockRe)) {
    const id = match[1];
    const name = match[2];
    if (!seen.has(id)) {
      seen.add(id);
      pages.push({ id, name });
    }
  }
  return pages.sort((a, b) => a.id.localeCompare(b.id));
}

function extractUiExports(uiDir) {
  const files = readdirSync(uiDir)
    .filter((f) => f.endsWith(".tsx") || f.endsWith(".ts"))
    .sort();
  const components = {};
  const exportRe = /^export\s+(?:async\s+)?(?:function|const|class)\s+([A-Z][A-Za-z0-9_]*)\b/gm;
  for (const file of files) {
    const source = readFileSync(path.join(uiDir, file), "utf8");
    const names = [];
    for (const match of source.matchAll(exportRe)) {
      names.push(match[1]);
    }
    if (names.length > 0) {
      components[`src/ui/${file}`] = [...new Set(names)].sort();
    }
  }
  return components;
}

function extractRuleSections(filePath) {
  const source = readFileSync(filePath, "utf8");
  const sections = [];
  for (const line of source.split(/\r?\n/)) {
    const match = /^##\s+(.+)$/.exec(line.trim());
    if (match) sections.push(match[1].trim());
  }
  return sections;
}

function collectTsx(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsx(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out.sort();
}

function extractSurfaces(featuresDir) {
  if (!existsSync(featuresDir)) return [];
  const placeRe = /testID="([a-z0-9-]+-(?:sheet|popover|page|palette|overlay))"/g;
  const seen = new Set();
  const surfaces = [];
  for (const full of collectTsx(featuresDir)) {
    const rel = path.relative(NSH_DIR, full).replace(/\\/g, "/");
    const source = readFileSync(full, "utf8");
    for (const match of source.matchAll(placeRe)) {
      const testId = match[1];
      const key = `${testId}:${rel}`;
      if (!seen.has(key)) {
        seen.add(key);
        surfaces.push({ testId, file: rel });
      }
    }
  }
  return surfaces.sort((a, b) => a.testId.localeCompare(b.testId) || a.file.localeCompare(b.file));
}

export function buildUiIndex() {
  return {
    schemaVersion: 1,
    sources: [
      "apps/nsh/tokens.json",
      "apps/nsh/feature-map/map.ts",
      "apps/nsh/src/ui/*.{ts,tsx}",
      "apps/nsh/src/features/**/*.tsx",
      "AGENTS.md",
    ],
    tokens: extractTokens(path.join(NSH_DIR, "tokens.json")),
    pages: extractFeaturePages(path.join(NSH_DIR, "feature-map", "map.ts")),
    surfaces: extractSurfaces(path.join(NSH_DIR, "src", "features")),
    uiComponents: extractUiExports(path.join(NSH_DIR, "src", "ui")),
    ruleSections: extractRuleSections(path.join(NSH_DIR, "..", "..", "AGENTS.md")),
  };
}

function main() {
  const checkMode = process.argv.includes("--check");
  const rendered = `${JSON.stringify(buildUiIndex(), null, 2)}\n`;
  if (checkMode) {
    if (!existsSync(OUTPUT_PATH)) {
      console.error(`nsh-ui-index: missing ${OUTPUT_PATH}; run node apps/nsh/scripts/generate-ui-index.mjs`);
      process.exit(1);
    }
    const current = readFileSync(OUTPUT_PATH, "utf8");
    if (current !== rendered) {
      console.error("nsh-ui-index: apps/nsh/ui-index.json is stale; run node apps/nsh/scripts/generate-ui-index.mjs");
      process.exit(1);
    }
    console.log("nsh-ui-index: up to date");
    return;
  }
  writeFileSync(OUTPUT_PATH, rendered, "utf8");
  console.log(`nsh-ui-index: wrote ${OUTPUT_PATH}`);
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) main();
