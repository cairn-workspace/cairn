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
  foreground_fallback: {
    type: 'boolean',
    description:
      'Allow falling back to foreground delivery if background input fails or is ignored by the target app.',
  },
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
        foreground_fallback: {
          type: 'boolean',
          description:
            'Allow falling back to foreground delivery if background input fails or is ignored by the target app.',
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
  {
    name: 'start_recording',
    description:
      'Start desktop trajectory recording for this session into a runner-chosen folder. Pass record_video: true to also record the main display to recording.mp4.',
    inputSchema: {
      type: 'object',
      properties: {
        record_video: {
          type: 'boolean',
          description:
            'Capture the main display to recording.mp4 in addition to per-turn screenshots and state (default false).',
        },
        include_accessibility_tree: {
          type: 'boolean',
          description: 'Capture before/after accessibility trees per turn (default true).',
        },
        state_timeout_ms: {
          type: 'integer',
          minimum: 100,
          maximum: 120000,
          description: 'Per-turn accessibility walk timeout in milliseconds (default 1000).',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'bring_to_front',
    description:
      'Bring a target application window to the foreground as a fallback when background input delivery fails or is ignored by the app.',
    inputSchema: {
      type: 'object',
      properties: {
        pid: { type: 'integer', description: 'Target application process ID.' },
        window_id: {
          type: 'integer',
          description: 'Target window ID from list_windows or launch_app.',
        },
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
  {
    name: 'stop_recording',
    description:
      'Stop the active desktop trajectory recording and finalize the video file if video recording was enabled.',
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: 'Optional session label.' },
      },
    },
  },
];

export const BACKGROUND_ENFORCED_TOOLS: readonly string[] = [
  'click',
  'double_click',
  'right_click',
  'type_text',
  'press_key',
  'hotkey',
  'run_steps',
];

export const DESKTOP_SCOPE_GUARDED_TOOLS: readonly string[] = [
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

export const FORBIDDEN_TOOLS: readonly string[] = ['move_cursor'];
export const MAX_TOOL_OUTPUT_CHARS = 180_000;
export const MCP_CALL_TIMEOUT_MS = 110_000;
export const MCP_INIT_TIMEOUT_MS = 20_000;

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
