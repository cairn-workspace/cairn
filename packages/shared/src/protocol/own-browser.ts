import { z } from 'zod';
import type { RemoteToolDef } from './chief-tools.js';
import { TOOL_NAMES } from './tool-names.js';
import { toolObjectSchema as obj, toolStringSchema as str } from './tool-parameters.js';

export const OWN_BROWSER_TOOL = TOOL_NAMES.userComputerBrowser;

export const OWN_BROWSER_EXTENSION_URL =
  'https://chromewebstore.google.com/detail/bjfgambnhccakkhmkepdoekmckoijdlc';

export const OWN_BROWSER_COMMANDS_MAX_CHARS = 20_000;

export const OWN_BROWSER_STATES = [
  'connected',
  'pairing',
  'paused',
  'disconnected',
  'not_installed',
  'unknown',
] as const;
export const ownBrowserStateSchema = z.enum(OWN_BROWSER_STATES);
export type OwnBrowserState = z.infer<typeof ownBrowserStateSchema>;

export const ownBrowserStatusSchema = z.object({
  state: ownBrowserStateSchema,
  pairingCode: z
    .string()
    .regex(/^\d{3} \d{3}$/)
    .optional(),
  detail: z.string().max(240).optional(),
  checkedAt: z.number().int().nonnegative().optional(),
});
export type OwnBrowserStatus = z.infer<typeof ownBrowserStatusSchema>;

export type OwnBrowserSetup =
  { state: 'not-connected' } | { state: 'pairing'; code: string | null } | { state: 'paused' };

const SETUP_MARKER = /\[own-browser-setup: (not-connected|pairing|paused)(?: (\d{3} \d{3}))?\]/;

const SETUP_GUIDANCE: Record<OwnBrowserSetup['state'], string> = {
  'not-connected':
    "The user's Chrome is not connected: the Browser MCP extension is not installed, is turned off, or Chrome is not running. Nothing ran. Tell the user in one sentence that the card above installs the extension; once it is installed and Chrome is open, call this tool again.",
  pairing:
    "The Browser MCP extension is asking the user to allow Cairn. Nothing ran. Tell the user to click Allow in the extension's popup after checking that it shows the code on the card above, then call this tool again.",
  paused:
    'The user paused Browser MCP in its popup. Nothing ran. Ask the user to click Resume in the extension popup, then call this tool again.',
};

export function formatOwnBrowserSetup(setup: OwnBrowserSetup): string {
  const code = setup.state === 'pairing' && setup.code !== null ? ` ${setup.code}` : '';
  return `[own-browser-setup: ${setup.state}${code}]\n${SETUP_GUIDANCE[setup.state]}`;
}

export function ownBrowserSetupOf(text: string): OwnBrowserSetup | null {
  const match = SETUP_MARKER.exec(text);
  if (match === null) return null;
  if (match[1] === 'pairing') return { state: 'pairing', code: match[2] ?? null };
  return match[1] === 'paused' ? { state: 'paused' } : { state: 'not-connected' };
}

export const OWN_BROWSER_TOOL_DEF: RemoteToolDef = {
  name: OWN_BROWSER_TOOL,
  description:
    "The user's own Chrome on their computer, with their signed-in sessions, driven through the Browser MCP extension. Use it whenever the user asks for their own browser, their Chrome, a page they are signed in to, or a tab they have open; the agent browser (browser_navigate, browser_snapshot, browser_act) stays the default for every other web page. Pages open in background tabs inside a Browser MCP tab group, so the user's keyboard, pointer and front window are never taken. Never script Chrome through user_computer_shell, osascript or user_computer_act. When Chrome is not connected the call returns setup guidance and the user sees a setup card; relay it in one sentence and call again after they finish. Every call is logged and shown to the user. Ask the user before submitting a form that sends, buys, deletes or posts.",
  parameters: obj(
    {
      commands: str(
        'Command lines, one per line, run in order; actions print one ✓ line, reads print their output, and the run stops at the first error. Do many steps per call. Commands: goto <url> | back | forward | reload; click <target>; fill <target> "<text>" [--submit]; type "<text>"; press <key>; select <target> "<value>"; check <target> | uncheck <target>; wait <ms> | wait --text "<text>" | wait <target>; tab list | tab new [<url>] | tab select <id> | tab close; snapshot [<target>] [-i]; find "<text>"; get text|value|count|url|title [<target>]; screenshot [<target>]. More (help <command>): scroll, hover, drag, upload, download, pdf, dialog, console, requests, request. Targets: e12 (a ref from the latest snapshot), getByRole(\'button\', { name: \'Go\' }), getByLabel/getByText/getByPlaceholder(\'…\'), or CSS. Quote text with spaces. Snapshot again after navigating.',
      ),
    },
    ['commands'],
  ),
};
