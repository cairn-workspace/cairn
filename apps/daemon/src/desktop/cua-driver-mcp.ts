import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { MachineTool } from '@cairn/shared';

export interface CuaDriverToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

const ELEMENT_TARGET_PROPS: Record<string, unknown> = {
  pid: { type: 'integer', description: 'Target application process ID.' },
  window_id: { type: 'integer', description: 'Target window ID from list_windows or launch_app.' },
  element_token: {
    type: 'string',
    description: 'Element handle `<snapshot_id>:<row>` from get_window_state.',
  },
  x: { type: 'number', description: 'Window-local pixel X (prefer element_token when available).' },
  y: { type: 'number', description: 'Window-local pixel Y (prefer element_token when available).' },
  session: { type: 'string', description: 'Optional session label for multi-step workflows.' },
};

export const CUA_DRIVER_TOOL_SPECS: readonly CuaDriverToolSpec[] = [
  {
    name: 'list_apps',
    description:
      'List installed and currently running GUI applications on this computer with pid, running/active flags, and bundle_id or launch_path.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'list_windows',
    description:
      'List top-level application windows on this computer (window_id, pid, app_name, title, bounds). Filter with app or pid.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Case-insensitive app name or bundle_id filter.' },
        pid: { type: 'integer', description: 'Filter windows owned by this process ID.' },
        on_screen_only: {
          type: 'boolean',
          description: 'Only include windows on the current Space.',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'launch_app',
    description:
      'Launch a native GUI app in the background without stealing focus or moving the cursor. Returns pid and open windows.',
    inputSchema: {
      type: 'object',
      properties: {
        bundle_id: {
          type: 'string',
          description: 'macOS bundle identifier, e.g. com.apple.TextEdit (preferred on macOS).',
        },
        name: {
          type: 'string',
          description: 'Application name, command, or .app path (e.g. TextEdit or gnote).',
        },
        launch_path: {
          type: 'string',
          description: 'Exact launch_path from list_apps.',
        },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional file paths or URLs to open in the app.',
        },
        additional_arguments: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional extra CLI arguments.',
        },
        creates_new_application_instance: {
          type: 'boolean',
          description: 'Force a separate app instance on macOS when supported.',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'get_window_state',
    description:
      'Read a window accessibility tree as numbered [N] rows with `<snapshot_id>:N` element_token handles, without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: 'Target process ID.' },
        window_id: { type: 'integer', description: 'Target window ID.' },
        query: {
          type: 'string',
          description: 'Optional case-insensitive text filter (`a|b` for either).',
        },
        since: {
          type: 'string',
          description: 'Pass "latest" or a prior snapshot_id to read only changed rows.',
        },
        max_elements: {
          type: 'integer',
          description: 'Maximum accessibility nodes to walk (default 250).',
        },
        max_depth: { type: 'integer', description: 'Maximum accessibility tree depth.' },
        include_screenshot: {
          type: 'boolean',
          description: 'Include a window screenshot check (default false for fast text reads).',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
      required: ['pid', 'window_id'],
    },
  },
  {
    name: 'get_desktop_state',
    description:
      'Inspect the primary display dimensions, scale factor, and capture metadata without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        max_image_dimension: {
          type: 'integer',
          description: 'Optional long-edge pixel cap for the display capture.',
        },
        screenshot_out_file: {
          type: 'string',
          description:
            'Optional local file path to write the PNG screenshot (omit unless a saved file is needed; if used, write under /tmp, never inside user folders like Documents).',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'click',
    description:
      'Click an element by element_token (preferred) or window-local (x, y) in the background without moving the user cursor or stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ELEMENT_TARGET_PROPS,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', minimum: 1, maximum: 3 },
      },
    },
  },
  {
    name: 'double_click',
    description:
      'Double-click an element by element_token or window-local (x, y) in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: ELEMENT_TARGET_PROPS,
    },
  },
  {
    name: 'right_click',
    description:
      'Right-click an element by element_token or window-local (x, y) in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: ELEMENT_TARGET_PROPS,
    },
  },
  {
    name: 'type_text',
    description:
      'Type or insert text into an element (element_token) or focused element of a window (pid, window_id) in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ELEMENT_TARGET_PROPS,
        text: { type: 'string', description: 'Text to insert or type.' },
        delay_ms: { type: 'integer', minimum: 0, maximum: 200 },
      },
      required: ['text'],
    },
  },
  {
    name: 'set_value',
    description:
      'Replace the value of an accessibility element by element_token in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: 'Target process ID.' },
        window_id: { type: 'integer', description: 'Target window ID.' },
        element_token: {
          type: 'string',
          description: 'Element handle `<snapshot_id>:<row>` from get_window_state.',
        },
        value: { type: 'string', description: 'Replacement value.' },
        session: { type: 'string', description: 'Optional session label.' },
      },
      required: ['element_token', 'value'],
    },
  },
  {
    name: 'press_key',
    description:
      'Press and release one key (e.g. return, tab, escape) on a target element or window in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ELEMENT_TARGET_PROPS,
        key: { type: 'string', description: 'Key name such as return, tab, escape, backspace.' },
      },
      required: ['key'],
    },
  },
  {
    name: 'hotkey',
    description:
      'Send a key combination (e.g. ["cmd", "n"] or ["ctrl", "s"]) to a target window in the background without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ELEMENT_TARGET_PROPS,
        keys: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          description: 'Modifiers first, non-modifier key last, e.g. ["cmd", "s"].',
        },
      },
      required: ['keys'],
    },
  },
  {
    name: 'scroll',
    description:
      'Scroll a target element or window in the background without moving the cursor or stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        ...ELEMENT_TARGET_PROPS,
        delta_x: { type: 'number', description: 'Horizontal scroll delta.' },
        delta_y: { type: 'number', description: 'Vertical scroll delta.' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', description: 'Scroll ticks when using direction.' },
      },
    },
  },
  {
    name: 'drag',
    description:
      'Perform a window-local press-drag-release gesture from (from_x, from_y) to (to_x, to_y) in the background.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer' },
        window_id: { type: 'integer' },
        from_x: { type: 'number' },
        from_y: { type: 'number' },
        to_x: { type: 'number' },
        to_y: { type: 'number' },
        session: { type: 'string' },
      },
      required: ['pid', 'window_id', 'from_x', 'from_y', 'to_x', 'to_y'],
    },
  },
  {
    name: 'invoke_menu',
    description:
      'Invoke an exact native application menu path (e.g. ["File", "New"]) on a window in the background without raising the app.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: 'Target process ID.' },
        window_id: { type: 'integer', description: 'Target window ID.' },
        path: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          description: 'Menu bar path, e.g. ["File", "New"].',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
      required: ['pid', 'path'],
    },
  },
  {
    name: 'set_window_frame',
    description:
      'Move or resize a top-level window by (pid, window_id) without activating it or stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer' },
        window_id: { type: 'integer' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
        session: { type: 'string' },
      },
      required: ['pid', 'window_id', 'x', 'y', 'width', 'height'],
    },
  },
  {
    name: 'run_steps',
    description:
      'Run ordered background GUI actions in one call (click, set_value, type_text, press_key, hotkey, scroll) and optionally observe the resulting window diff (`observe: {}`).',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'Default app name or bundle_id for steps.' },
        pid: { type: 'integer', description: 'Default target pid for steps.' },
        window_id: { type: 'integer', description: 'Default target window_id for steps.' },
        window: { type: 'string', description: 'Default window title substring.' },
        delay_ms: { type: 'integer', minimum: 0, maximum: 2000 },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 64,
          items: { type: 'object' },
          description: 'Ordered action steps, e.g. [{ tool: "type_text", args: { text: "hi" } }].',
        },
        observe: {
          type: 'object',
          description: 'Pass {} to return the changed window state after the steps complete.',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
      required: ['steps'],
    },
  },
  {
    name: 'run_script',
    description:
      'Run a sandboxed async JavaScript program against the `cua` background automation API (`await cua.launch(...)`, `await cua.getApp(...)`, `app.query(...)`, `app.typeText(...)`) in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        script: {
          type: 'string',
          description: 'Body of an async function using `cua`; `return` a JSON-serializable value.',
        },
        timeout_ms: { type: 'integer', minimum: 100, maximum: 120000 },
        max_calls: { type: 'integer', minimum: 1, maximum: 500 },
        session: { type: 'string', description: 'Optional session label.' },
      },
      required: ['script'],
    },
  },
  {
    name: 'verify_state',
    description:
      'Deterministically verify predicates against one window accessibility tree without stealing focus.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer' },
        window_id: { type: 'integer' },
        expect: { type: 'array', items: { type: 'object' } },
        session: { type: 'string' },
      },
      required: ['pid', 'window_id'],
    },
  },
  {
    name: 'get_cursor_position',
    description: 'Read the current mouse cursor position (x, y) in screen points (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
];

const BACKGROUND_ENFORCED_TOOLS: readonly string[] = [
  'click',
  'double_click',
  'right_click',
  'type_text',
  'press_key',
  'hotkey',
  'run_steps',
];

const DESKTOP_SCOPE_GUARDED_TOOLS: readonly string[] = [
  'click',
  'double_click',
  'right_click',
  'type_text',
  'set_value',
  'press_key',
  'hotkey',
  'scroll',
  'drag',
  'run_steps',
];

const FORBIDDEN_TOOLS: readonly string[] = ['bring_to_front', 'move_cursor'];
const MAX_TOOL_OUTPUT_CHARS = 180_000;
const MCP_CALL_TIMEOUT_MS = 110_000;
const MCP_INIT_TIMEOUT_MS = 20_000;

export function isCuaDriverToolName(name: string): boolean {
  return CUA_DRIVER_TOOL_SPECS.some((spec) => spec.name === name);
}

export function listCuaDriverMachineTools(resolution: {
  readonly ready: boolean;
  readonly unavailableReason: string | null;
}): MachineTool[] {
  return CUA_DRIVER_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: structuredClone(spec.inputSchema),
    ready: resolution.ready,
    ...(!resolution.ready && resolution.unavailableReason !== null
      ? { unavailableReason: resolution.unavailableReason.slice(0, 300) }
      : {}),
  }));
}

function sessionLabelOf(scopeKey: string): string {
  return `cairn-${createHash('sha256').update(scopeKey).digest('hex').slice(0, 8)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    } else if (key === 'foreground_fallback') {
      copy[key] = false;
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

interface RemoteSchemaInfo {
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
    }
    if (toolName === 'run_steps') {
      next.foreground_fallback = false;
      if (Array.isArray(next.steps)) {
        next.steps = sanitizeStepTree(next.steps, 0);
      }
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

function formatMcpToolResult(toolName: string, result: unknown): string {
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

export interface CuaDesktopCaptureFrame {
  readonly width: number;
  readonly height: number;
  readonly screenWidth: number;
  readonly screenHeight: number;
  readonly png: Buffer;
}

export interface CuaDriverMcpLaunchSpec {
  readonly binary: string;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly embeddedSocket?: string;
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export class CuaDriverMcpClient {
  private child: ChildProcess | null = null;
  private activeKey: string | null = null;
  private connecting: Promise<void> | null = null;
  private nextId = 1;
  private readBuf = '';
  private readDecoder = new StringDecoder('utf8');
  private initialized = false;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly schemas = new Map<string, RemoteSchemaInfo>();

  private static readonly MAX_READ_BUF_CHARS = 32 * 1024 * 1024;

  private specKey(spec: CuaDriverMcpLaunchSpec): string {
    return `${spec.platform}:${spec.binary}:${spec.embeddedSocket ?? ''}`;
  }

  private mcpArgs(spec: CuaDriverMcpLaunchSpec): string[] {
    // Never launch raw `cua-driver serve` on macOS: `mcp` proxies to CuaDriver.app's com.trycua.driver
    // daemon (or an embedding host's explicit --embedded --socket), preserving TCC attribution.
    if (spec.embeddedSocket !== undefined && spec.embeddedSocket !== '') {
      return ['mcp', '--embedded', '--socket', spec.embeddedSocket];
    }
    return ['mcp'];
  }

  private async ensureConnected(spec: CuaDriverMcpLaunchSpec): Promise<void> {
    const key = this.specKey(spec);
    if (this.child !== null && this.child.exitCode === null && this.activeKey === key) {
      if (this.connecting !== null) {
        await this.connecting;
        if (
          this.initialized &&
          this.child !== null &&
          this.child.exitCode === null &&
          this.activeKey === key
        ) {
          return;
        }
      } else if (this.initialized) {
        return;
      }
    }
    await this.close();
    this.activeKey = key;
    const p = this.startSession(spec);
    this.connecting = p;
    try {
      await p;
    } finally {
      if (this.connecting === p) this.connecting = null;
    }
  }

  private async startSession(spec: CuaDriverMcpLaunchSpec): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...(spec.env ?? process.env),
      DO_NOT_TRACK: '1',
    };
    const child = spawn(spec.binary, this.mcpArgs(spec), {
      env,
      stdio: ['pipe', 'pipe', 'ignore'],
      shell: false,
    });
    this.child = child;
    this.initialized = false;
    this.readBuf = '';
    this.readDecoder = new StringDecoder('utf8');
    this.schemas.clear();
    child.stdin?.on('error', () => {});

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        child.once('error', onError);
        child.once('spawn', () => {
          child.removeListener('error', onError);
          resolve();
        });
      });

      child.stdout?.on('data', (chunk: Buffer) => {
        if (this.child !== child) return;
        this.readBuf += this.readDecoder.write(chunk);
        let idx = this.readBuf.indexOf('\n');
        while (idx >= 0) {
          const line = this.readBuf.slice(0, idx).trim();
          this.readBuf = this.readBuf.slice(idx + 1);
          if (line !== '') this.handleLine(line);
          idx = this.readBuf.indexOf('\n');
        }
        if (this.readBuf.length > CuaDriverMcpClient.MAX_READ_BUF_CHARS) {
          void this.close();
        }
      });

      const onExit = () => {
        if (this.child !== child) return;
        const tail = (this.readBuf + this.readDecoder.end()).trim();
        this.readBuf = '';
        if (tail !== '') this.handleLine(tail);
        this.child = null;
        this.activeKey = null;
        this.initialized = false;
        this.rejectAll(new Error('cua-driver mcp process exited'));
      };
      child.once('close', onExit);
      child.once('error', (err) => {
        if (this.child !== child) return;
        this.child = null;
        this.activeKey = null;
        this.initialized = false;
        this.rejectAll(err instanceof Error ? err : new Error(String(err)));
      });

      await this.sendRpc(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'cairn-runner', version: '0.2.3' },
        },
        MCP_INIT_TIMEOUT_MS,
      );
      this.sendNotification('notifications/initialized', {});

      const listed = await this.sendRpc('tools/list', {}, MCP_INIT_TIMEOUT_MS);
      if (isRecord(listed) && Array.isArray(listed.tools)) {
        for (const item of listed.tools) {
          if (!isRecord(item) || typeof item.name !== 'string') continue;
          const inputSchema = isRecord(item.inputSchema) ? item.inputSchema : null;
          const props =
            inputSchema !== null && isRecord(inputSchema.properties)
              ? new Set(Object.keys(inputSchema.properties))
              : null;
          this.schemas.set(item.name, {
            properties: props,
            strict: inputSchema?.additionalProperties === false,
          });
        }
      }
      if (this.child !== child) {
        throw new Error('cua-driver mcp session replaced during initialization');
      }
      this.initialized = true;
    } catch (err) {
      if (this.child === child) {
        await this.close();
      } else if (child.exitCode === null) {
        try {
          child.stdin?.end();
        } catch {}
        try {
          child.kill('SIGTERM');
        } catch {}
      }
      throw err;
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== 'number') return;
    const entry = this.pending.get(parsed.id);
    if (entry === undefined) return;
    this.pending.delete(parsed.id);
    clearTimeout(entry.timer);
    if (parsed.error !== undefined && parsed.error !== null) {
      const msg = isRecord(parsed.error)
        ? typeof parsed.error.message === 'string'
          ? parsed.error.message
          : 'cua-driver RPC error'
        : String(parsed.error);
      entry.reject(new Error(msg));
      return;
    }
    entry.resolve(parsed.result);
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  private sendRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) {
      return Promise.reject(new Error('cua-driver mcp stdin is not connected'));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new Error('cua-driver tool call aborted'));
    }
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Error('cua-driver tool call aborted'));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`cua-driver ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (err) => {
        if (err) {
          if (this.pending.delete(id)) {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(err);
          }
        }
      });
    });
  }

  private rejectAll(error: Error): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async callTool(
    spec: CuaDriverMcpLaunchSpec,
    toolName: string,
    rawArgs: Readonly<Record<string, unknown>>,
    ctx: { scopeKey: string; signal: AbortSignal; allowDesktopScope?: boolean },
  ): Promise<string> {
    await this.ensureConnected(spec);
    const prepared = prepareCuaToolArguments(toolName, rawArgs, {
      scopeKey: ctx.scopeKey,
      platform: spec.platform,
      ...(ctx.allowDesktopScope !== undefined ? { allowDesktopScope: ctx.allowDesktopScope } : {}),
      ...(this.schemas.has(toolName) ? { remoteSchema: this.schemas.get(toolName) } : {}),
    });
    const rawResult = await this.sendRpc(
      'tools/call',
      { name: toolName, arguments: prepared },
      MCP_CALL_TIMEOUT_MS,
      ctx.signal,
    );
    return formatMcpToolResult(toolName, rawResult);
  }

  async captureDesktopFrame(
    spec: CuaDriverMcpLaunchSpec,
    maxDimension = 1280,
    signal?: AbortSignal,
  ): Promise<CuaDesktopCaptureFrame> {
    await this.ensureConnected(spec);
    const rawResult = await this.sendRpc(
      'tools/call',
      {
        name: 'get_desktop_state',
        arguments: { max_image_dimension: maxDimension, session: 'cairn-rfb-stream' },
      },
      15_000,
      signal,
    );
    if (!isRecord(rawResult) || rawResult.isError === true) {
      throw new Error('cua-driver get_desktop_state failed');
    }
    const structured = isRecord(rawResult.structuredContent) ? rawResult.structuredContent : {};
    let b64 =
      typeof structured.screenshot_png_b64 === 'string' ? structured.screenshot_png_b64 : '';
    if (b64 === '' && Array.isArray(rawResult.content)) {
      const imgPart = rawResult.content.find(
        (p): p is Record<string, unknown> =>
          isRecord(p) && p.type === 'image' && typeof p.data === 'string',
      );
      if (imgPart !== undefined && typeof imgPart.data === 'string') b64 = imgPart.data;
    }
    if (b64 === '') throw new Error('cua-driver get_desktop_state returned no PNG capture');
    const png = Buffer.from(b64, 'base64');
    // Read exact PNG IHDR dimensions (bytes 16..24) as authoritative fallback
    const ihdrW = png.length >= 24 ? png.readUInt32BE(16) : 1280;
    const ihdrH = png.length >= 24 ? png.readUInt32BE(20) : 720;
    const width =
      typeof structured.screenshot_width === 'number' && structured.screenshot_width > 0
        ? structured.screenshot_width
        : ihdrW;
    const height =
      typeof structured.screenshot_height === 'number' && structured.screenshot_height > 0
        ? structured.screenshot_height
        : ihdrH;
    const screenWidth =
      typeof structured.screen_width === 'number' && structured.screen_width > 0
        ? structured.screen_width
        : width;
    const screenHeight =
      typeof structured.screen_height === 'number' && structured.screen_height > 0
        ? structured.screen_height
        : height;
    return { width, height, screenWidth, screenHeight, png };
  }

  async close(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.activeKey = null;
    this.connecting = null;
    this.initialized = false;
    this.readBuf = '';
    this.readDecoder = new StringDecoder('utf8');
    this.schemas.clear();
    this.rejectAll(new Error('cua-driver mcp client closed'));
    if (child !== null && child.exitCode === null) {
      try {
        child.stdin?.end();
      } catch {}
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  }
}
