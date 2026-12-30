import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRecord } from '@cairn/shared';
import {
  BACKGROUND_ENFORCED_TOOLS,
  DESKTOP_SCOPE_GUARDED_TOOLS,
  FORBIDDEN_TOOLS,
  MAX_TOOL_OUTPUT_CHARS,
} from './cua-driver-tool-specs.js';

export function sessionLabelOf(scopeKey: string): string {
  return `cairn-${createHash('sha256').update(scopeKey).digest('hex').slice(0, 8)}`;
}

const MAX_STEP_DEPTH = 16;

function isDesktopScopeValue(value: unknown): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'desktop';
}

function isForbiddenToolName(value: unknown): value is string {
  return typeof value === 'string' && FORBIDDEN_TOOLS.includes(value.trim().toLowerCase());
}

function assertNoDesktopScopeInStep(node: unknown, depth = 0): void {
  if (depth > MAX_STEP_DEPTH) {
    throw new Error('run_steps exceeds maximum nesting depth');
  }
  if (Array.isArray(node)) {
    for (const item of node) assertNoDesktopScopeInStep(item, depth + 1);
    return;
  }
  if (!isRecord(node)) return;
  for (const field of ['tool', 'name', 'action'] as const) {
    const candidate = node[field];
    if (isForbiddenToolName(candidate)) {
      throw new Error(`run_steps refuses ${candidate} to preserve user focus and cursor`);
    }
  }
  for (const forbidden of FORBIDDEN_TOOLS) {
    if (forbidden in node) {
      throw new Error(`run_steps refuses ${forbidden} to preserve user focus and cursor`);
    }
  }
  if (
    isDesktopScopeValue(node.scope) ||
    (isRecord(node.target) && isDesktopScopeValue(node.target.kind))
  ) {
    throw new Error('run_steps refuses desktop-scoped input to preserve user focus and cursor');
  }
  for (const value of Object.values(node)) {
    if (Array.isArray(value) || isRecord(value)) {
      assertNoDesktopScopeInStep(value, depth + 1);
    }
  }
}

function sanitizeStepTree(node: unknown, depth = 0): unknown {
  if (depth > MAX_STEP_DEPTH) return node;
  if (Array.isArray(node)) {
    return node.map((item) => sanitizeStepTree(item, depth + 1));
  }
  if (!isRecord(node)) return node;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'delivery_mode') {
      copy[key] = 'background';
      if (value !== 'background' && !('foreground_fallback' in node)) {
        copy.foreground_fallback = true;
      }
    } else if (key === 'foreground_fallback') {
      copy[key] = value;
    } else if (Array.isArray(value) || isRecord(value)) {
      copy[key] = sanitizeStepTree(value, depth + 1);
    } else {
      copy[key] = value;
    }
  }
  return copy;
}

function assertNoDesktopScope(toolName: string, args: Record<string, unknown>): void {
  if (!DESKTOP_SCOPE_GUARDED_TOOLS.includes(toolName)) return;
  if (isDesktopScopeValue(args.scope)) {
    throw new Error(
      `${toolName} refuses scope="desktop" because desktop-wide input moves the real cursor or takes focus; target an app window instead`,
    );
  }
  if (isRecord(args.target) && isDesktopScopeValue(args.target.kind)) {
    throw new Error(
      `${toolName} refuses target.kind="desktop" because desktop-wide input moves the real cursor or takes focus; target an app window instead`,
    );
  }
  if (toolName === 'run_steps' && Array.isArray(args.steps)) {
    assertNoDesktopScopeInStep(args.steps, 0);
  }
}

export interface RemoteSchemaInfo {
  readonly properties: ReadonlySet<string> | null;
  readonly strict: boolean;
}

export function prepareCuaToolArguments(
  toolName: string,
  rawArgs: Readonly<Record<string, unknown>>,
  options: {
    readonly scopeKey: string;
    readonly platform: NodeJS.Platform;
    readonly allowDesktopScope?: boolean;
    readonly remoteSchema?: RemoteSchemaInfo;
    readonly recordingsRoot?: string;
    readonly now?: () => number;
  },
): Record<string, unknown> {
  if (options.allowDesktopScope !== true && FORBIDDEN_TOOLS.includes(toolName)) {
    throw new Error(
      `${toolName} is disabled so agent actions never steal focus or move the cursor`,
    );
  }
  const next: Record<string, unknown> = { ...rawArgs };
  if (options.allowDesktopScope !== true) {
    assertNoDesktopScope(toolName, next);
    if (BACKGROUND_ENFORCED_TOOLS.includes(toolName)) {
      next.delivery_mode = 'background';
      if (next.foreground_fallback === undefined) {
        next.foreground_fallback = true;
      }
    }
    if (toolName === 'run_steps' && Array.isArray(next.steps)) {
      next.steps = sanitizeStepTree(next.steps, 0);
    }
  }

  if (typeof next.session !== 'string' || next.session.trim() === '') {
    next.session = sessionLabelOf(options.scopeKey);
  }

  if (toolName === 'launch_app') {
    if (options.platform === 'darwin') {
      if (
        typeof next.launch_path === 'string' &&
        next.launch_path.trim() !== '' &&
        (typeof next.name !== 'string' || next.name.trim() === '')
      ) {
        next.name = next.launch_path;
      }
      delete next.launch_path;
    } else if (options.platform === 'linux') {
      delete next.creates_new_application_instance;
      delete next.webkit_inspector_port;
    }
  }

  if (toolName === 'get_window_state' && next.include_screenshot === undefined) {
    next.include_screenshot = false;
  }

  if (toolName === 'start_recording') {
    const baseDir = options.recordingsRoot ?? join(tmpdir(), 'cairn-recordings');
    const stamp = (options.now ?? Date.now)();
    next.output_dir = join(baseDir, `${String(next.session)}-${stamp}`);
  }

  const schema = options.remoteSchema;
  if (schema?.strict && schema.properties !== null) {
    for (const key of Object.keys(next)) {
      if (!schema.properties.has(key)) {
        delete next[key];
      }
    }
  }
  return next;
}

function stripScreenshotsFromStructured(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'screenshot_png_b64' || k === 'screenshot_jpeg_b64' || k === 'image_b64') continue;
    copy[k] = stripScreenshotsFromStructured(v);
  }
  return copy;
}

export function formatMcpToolResult(toolName: string, result: unknown): string {
  if (!isRecord(result)) return '';
  const content = Array.isArray(result.content) ? result.content : [];
  const texts: string[] = [];
  for (const part of content) {
    if (
      isRecord(part) &&
      part.type === 'text' &&
      typeof part.text === 'string' &&
      part.text !== ''
    ) {
      texts.push(part.text);
    }
  }
  const combined = texts.join('\n').trim();
  if (result.isError === true) {
    throw new Error(combined !== '' ? combined : `cua-driver ${toolName} failed`);
  }
  if (combined !== '') {
    return combined.length > MAX_TOOL_OUTPUT_CHARS
      ? `${combined.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[truncated]`
      : combined;
  }
  if (result.structuredContent !== undefined) {
    const clean = JSON.stringify(stripScreenshotsFromStructured(result.structuredContent));
    return clean.length > MAX_TOOL_OUTPUT_CHARS
      ? `${clean.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[truncated]`
      : clean;
  }
  return '';
}
