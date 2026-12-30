import { matchesInOrderWithinSegment, replaceDelimitedSpans } from '../tools/linear-text.js';
import type { RemoteToolDef } from './chief-tools.js';
import { OWN_BROWSER_TOOL, OWN_BROWSER_TOOL_DEF } from './own-browser.js';
import { toolObjectSchema as obj, toolStringSchema as str } from './tool-parameters.js';
import { WORKSPACE_FILE_CWD } from './workspace-file.js';

export * from './own-computer-names.js';

const RM_TARGET = String.raw`(?:\/|\/\*|~|~\/|~\/\*|\$HOME|\$HOME\/|\$HOME\/\*|\$\{HOME\}|\$\{HOME\}\/|\$\{HOME\}\/\*|\/Users|\/Users\/|\/Users\/\*|\/Users\/[^\/\s;&|]+\/?\*?|\/System|\/System\/|\/Library|\/Library\/|\/Applications\/?)`;

const PHONE_COMMANDS =
  'adb|afcclient|cfgutil|devicectl|fb-idb|gidevice|idb|idevice\\w*|ifuse|instruments|ios-deploy|iproxy|irecovery|mobiledevice|pymobiledevice3|simctl|tidevice|xcodebuild|xcrun|xctrace';

const SHELL_SEGMENT_BREAK = /[;&|]/;

type CommandCheck = { test(text: string): boolean };

const NO_SEGMENT_BREAK = /(?!)/;

function inOrder(parts: readonly RegExp[]): CommandCheck {
  return matchesInOrderWithinSegment(NO_SEGMENT_BREAK, parts);
}

function inShellSegment(parts: readonly RegExp[]): CommandCheck {
  return matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, parts);
}

function eitherOf(checks: readonly CommandCheck[]): CommandCheck {
  return { test: (text) => checks.some((check) => check.test(text)) };
}

function phoneWord(extra?: string): RegExp {
  const words = extra === undefined ? PHONE_COMMANDS : `${PHONE_COMMANDS}|${extra}`;
  return new RegExp(String.raw`\b(?:${words})\b`, 'i');
}

function afterFirst(text: string, pattern: RegExp): string | null {
  const match = pattern.exec(text);
  return match === null ? null : text.slice(match.index + match[0].length);
}

function osascriptReachesOutside(phoneCommands: string): CommandCheck {
  const scripting =
    /\b(?:do shell script|doShellScript|doScript|do script|includeStandardAdditions|NSTask)\b|\$\s*(?:\.\s*system\b|\[\s*['"]\s*system\b)/i;
  const reach = new RegExp(String.raw`\b(?:${phoneCommands})\b|system attribute|getenv`, 'i');
  return {
    test: (text) =>
      text.split(/[;|]/).some((chunk) => {
        const pieces = chunk.split('&');
        return pieces.some((piece, at) => {
          const rest = afterFirst(piece, /\bosascript\b/i);
          if (rest === null || !scripting.test(rest)) return false;
          return at < pieces.length - 1 || reach.test(rest);
        });
      }),
  };
}

function substitutionAfterAssignment(tail: RegExp): CommandCheck {
  return {
    test(text) {
      let assigned = false;
      let marked = false;
      for (const [part] of text.matchAll(/\s+|[;&|]|[^\s;&|]+/g)) {
        if (/^\s/.test(part)) assigned = false;
        else if (SHELL_SEGMENT_BREAK.test(part)) marked = false;
        else if (marked && tail.test(part)) return true;
        else {
          let rest: string | null = part;
          if (!assigned) {
            rest = afterFirst(part, /\b[A-Za-z_]\w*=/);
            assigned = rest !== null;
          }
          const afterMarker = rest === null || marked ? null : afterFirst(rest, /\$\(|\x60/);
          if (afterMarker === null) continue;
          marked = true;
          if (tail.test(afterMarker)) return true;
        }
      }
      return false;
    },
  };
}

function assignedThenExpanded(command: RegExp): CommandCheck {
  const head = inOrder([/\b\w+=/, command]);
  return {
    test: (text) =>
      text.split(/[&|]/).some((chunk) => {
        const statements = chunk.split(';');
        return statements.some(
          (statement, at) => head.test(statement) && /\$[\w({]/.test(statements[at + 1] ?? ''),
        );
      }),
  };
}

const COMMAND_OPENER = /[;&|({`]/;

function commandStarts(text: string): number[] {
  const words = new Set<number>();
  const sudo = /sudo\s+/iy;
  const flag = /-\S+\s+/y;
  for (let at = 0; at <= text.length; at++) {
    if (at !== 0 && !COMMAND_OPENER.test(text.charAt(at - 1))) continue;
    let word = at;
    while (/\s/.test(text.charAt(word))) word++;
    words.add(word);
    let next = endOfMatchAt(sudo, text, word);
    while (next !== null && !words.has(next)) {
      words.add(next);
      next = endOfMatchAt(flag, text, next);
    }
  }
  const starts: number[] = [];
  let inPath = false;
  for (let at = 0; at <= text.length; at++) {
    const afterDirectory = inPath && text.charAt(at - 1) === '/';
    if (words.has(at) || afterDirectory) starts.push(at);
    if (words.has(at)) inPath = true;
    if (/\s/.test(text.charAt(at))) inPath = false;
  }
  return starts;
}

function endOfMatchAt(sticky: RegExp, text: string, at: number): number | null {
  sticky.lastIndex = at;
  return sticky.test(text) ? sticky.lastIndex : null;
}

function commandNamed(name: string): CommandCheck {
  const sticky = new RegExp(name, 'iy');
  return {
    test: (text) => commandStarts(text).some((at) => endOfMatchAt(sticky, text, at) !== null),
  };
}

function removesProtectedFolder(): CommandCheck {
  const command = /rm\s+/iy;
  const target = new RegExp(String.raw`(?<=\s)${RM_TARGET}(?=$|[\s;&|)])`, 'gi');
  return {
    test(text) {
      for (const at of commandStarts(text)) {
        const operands = endOfMatchAt(command, text, at);
        if (operands === null) continue;
        target.lastIndex = operands;
        return target.test(text);
      }
      return false;
    },
  };
}

function drivesAdb(): CommandCheck {
  const command = /adb\s+/iy;
  const flag = /-\S+\s+/y;
  const operand = /(?!devices\b|version\b|mdns\b|help\b|--help\b|start-server\b|kill-server\b)\S/iy;
  return {
    test(text) {
      const seen = new Set<number>();
      return commandStarts(text).some((at) => {
        let word = endOfMatchAt(command, text, at);
        while (word !== null && !seen.has(word)) {
          seen.add(word);
          if (endOfMatchAt(operand, text, word) !== null) return true;
          word = endOfMatchAt(flag, text, word);
        }
        return false;
      });
    },
  };
}

type NameSuffixes = { earliestBody: number; longer: Map<string, NameSuffixes> };

function definesAndForksItself(body: string): boolean {
  const defined: NameSuffixes = { earliestBody: 0, longer: new Map() };
  for (const header of body.matchAll(/((?<!\w)\w+|:)\s*\(\s*\)\s*\{/g)) {
    const name = header[1] ?? '';
    let node = defined;
    for (let at = name.length - 1; at >= 0; at--) {
      let next = node.longer.get(name.charAt(at));
      if (next === undefined) {
        next = { earliestBody: header.index + header[0].length, longer: new Map() };
        node.longer.set(name.charAt(at), next);
      }
      node = next;
    }
  }
  for (const fork of body.matchAll(/\|(?=\s*(\w+|:)\s*&)/g)) {
    const name = fork[1] ?? '';
    let end = fork.index;
    while (/\s/.test(body.charAt(end - 1))) end--;
    const start = end - name.length;
    if (start < 0 || !body.startsWith(name, start)) continue;
    let node: NameSuffixes | undefined = defined;
    for (let at = name.length - 1; at >= 0 && node !== undefined; at--) {
      node = node.longer.get(name.charAt(at));
    }
    if (node !== undefined && node.earliestBody <= start) return true;
  }
  return false;
}

const FORK_BOMB: CommandCheck = {
  test: (text) => text.split('}').some(definesAndForksItself),
};

const HARDLINE: readonly { pattern: CommandCheck; reason: string }[] = [
  {
    pattern: removesProtectedFolder(),
    reason: 'it deletes the home folder, a system folder or the root of the disk',
  },
  { pattern: /\b(?:mkfs(?:\.\w+)?|newfs_\w+)\b/i, reason: 'it formats a disk' },
  {
    pattern:
      /\bdiskutil\s(?:(?!\bdiskutil\s)[\s\S])*?(?<=\s)(?:erase\w*|zerodisk|randomdisk|secureerase|reformat|partitiondisk|deletecontainer|deletevolume)\b/i,
    reason: 'it erases or repartitions a disk',
  },
  {
    pattern: matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, [
      /\bdd\b/i,
      /\bof=\/dev\/(?!(?:null|zero|stdout|stderr|tty)\b|fd\/)/i,
    ]),
    reason: 'it writes raw bytes to a disk device',
  },
  { pattern: />\s*\/dev\/r?disk\d/i, reason: 'it writes raw bytes to a disk device' },
  {
    pattern: FORK_BOMB,
    reason: 'it is a fork bomb',
  },
  {
    pattern: commandNamed(String.raw`(?:shutdown|reboot|halt|poweroff)\b`),
    reason: 'it shuts down or restarts the Mac',
  },
  {
    pattern: /\b(?:launchctl\s+reboot|systemctl\s+(?:poweroff|reboot|halt))\b/i,
    reason: 'it shuts down or restarts the Mac',
  },
  {
    pattern: matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, [
      /\bcsrutil\b/i,
      /\b(?:disable|clear)\b/i,
    ]),
    reason: 'it turns off System Integrity Protection',
  },
  {
    pattern: drivesAdb(),
    reason: 'it controls a phone from user_computer_shell',
  },
  {
    pattern: matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, [
      /\bxcrun\b/i,
      /\bdevicectl\b/i,
      /\b(?:install|uninstall|launch|terminate|pair|unpair|erase|reset|manage|copy)\b/i,
    ]),
    reason: 'it controls a phone from user_computer_shell',
  },
  {
    pattern: matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, [
      /\bxcodebuild\b/i,
      /\b(?:WebDriverAgent|platform=(?:iOS|watchOS|tvOS|visionOS)(?! Simulator)\b)/i,
    ]),
    reason: 'it drives a phone through WebDriverAgent from user_computer_shell',
  },
  {
    pattern: eitherOf([
      commandNamed(String.raw`simctl\b`),
      inShellSegment([/\bxcrun\b/i, /\bsimctl\b/i]),
    ]),
    reason: 'it controls a phone simulator from user_computer_shell',
  },
  {
    pattern: commandNamed(
      String.raw`(?:afcclient|cfgutil|devicectl|fb-idb|gidevice|idb|idevice\w*|ifuse|instruments|ios-deploy|iproxy|irecovery|mobiledevice|pymobiledevice3|tidevice|xctrace)\b`,
    ),
    reason: 'it talks to a phone from user_computer_shell',
  },
  {
    pattern: osascriptReachesOutside(PHONE_COMMANDS),
    reason: 'it controls a phone from user_computer_shell',
  },
  {
    pattern: matchesInOrderWithinSegment(/\s/, [
      /\b(?:BASH_ENV|BROWSER|CVSEDITOR|CVS_RSH|DIFFPROG|EDITOR|ENV|GIT_ASKPASS|GIT_CONFIG_\w*|GIT_EDITOR|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_PROXY_COMMAND|GIT_SEQUENCE_EDITOR|GIT_SSH|GIT_SSH_COMMAND|HGEDITOR|LESSCLOSE|LESSOPEN|MANPAGER|MAILER|P4DIFF|P4EDITOR|P4MERGE|PAGER|PROMPT_COMMAND|PS4|RSYNC_RSH|SSH_ASKPASS|SUDO_ASKPASS|SVN_EDITOR|SVN_SSH|SYSTEMD_PAGER|TERMINAL|VISUAL)\+?=/i,
      phoneWord(),
    ]),
    reason: 'it hides phone control inside an environment variable a program runs as a command',
  },
  {
    pattern: inShellSegment([/\bGIT_CONFIG_\w*\+?=/i, phoneWord()]),
    reason: 'it hides phone control inside git config injected through the environment',
  },
  {
    pattern: substitutionAfterAssignment(phoneWord()),
    reason: 'it hides phone control inside a command substitution the checker cannot resolve',
  },
  {
    pattern: inShellSegment([/\btrap\s/i, phoneWord()]),
    reason: 'it defers phone control to a shell trap',
  },
  {
    pattern: inShellSegment([
      /\b(?:test|\[|declare|let|local|mapfile|printf|read|readonly|typeset|unset|export)\b/i,
      /\$\(|\x60/,
      phoneWord(),
    ]),
    reason: 'it hides phone control inside a shell builtin the checker cannot resolve',
  },
  {
    pattern: inShellSegment([/\bhash\b/i, phoneWord('osascript')]),
    reason: 'it aliases a phone-control binary',
  },
  {
    pattern: matchesInOrderWithinSegment(SHELL_SEGMENT_BREAK, [
      /\b(?:pythonw?[\d.]*|uvx?|pipx)\b/i,
      /pymobiledevice3\b/i,
    ]),
    reason: 'it controls a phone from user_computer_shell',
  },
  {
    pattern: assignedThenExpanded(
      phoneWord('rm|dd|mkfs|diskutil|newfs_\\w+|shutdown|reboot|halt|poweroff|csrutil|launchctl'),
    ),
    reason: 'it hides a gated command behind a variable expansion the checker cannot resolve',
  },
  {
    pattern: inShellSegment([/\balias\s+\w+=/i, phoneWord()]),
    reason: 'it aliases a phone-control binary',
  },
];

export function ownComputerHardlineRefusal(command: string): string | null {
  const folded = command
    .replace(/["'\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const spliced = replaceDelimitedSpans(
    folded.replace(/\$\([^()]*\)/g, '').replace(/`[^`]*`/g, ''),
    { open: /\$\{/, close: () => '}' },
    () => '',
  )
    .replace(/\$[A-Za-z0-9_]+/g, '')
    .replace(/\$[^\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const hit = HARDLINE.find(
    (rule) => rule.pattern.test(folded) || (spliced !== folded && rule.pattern.test(spliced)),
  );
  return hit === undefined
    ? null
    : `This command was not run because ${hit.reason}. The agent never runs it on the user's Mac; if the user really wants it, they run it themselves in Terminal.`;
}

export function ownComputerCallSummary(tool: string, params: Record<string, unknown>): string {
  if (tool === OWN_BROWSER_TOOL)
    return typeof params.commands === 'string' ? (params.commands.trim().split('\n')[0] ?? '') : '';
  if (tool === 'user_computer_shell') {
    if (typeof params.command === 'string') return params.command;
    if (typeof params.cancelCallId === 'string' && params.cancelCallId.trim() !== '') {
      return `cancel ${params.cancelCallId.trim()}`;
    }
    return '';
  }
  const app = typeof params.app === 'string' ? params.app.trim() : '';
  if (tool !== 'user_computer_act' || !Array.isArray(params.actions)) return app;
  const kinds = params.actions
    .map((action) => (action as { kind?: unknown } | null)?.kind)
    .filter((kind): kind is string => typeof kind === 'string');
  return kinds.length === 0 ? app : `${app}: ${kinds.join(', ')}`;
}

export const OWN_COMPUTER_NOT_OWNER =
  "Only the user's own conversations can use the user's Mac; this conversation belongs to someone else. Nothing ran.";
export const OWN_COMPUTER_NO_MAC =
  'No Mac with the Cairn app is connected, so the agent cannot use one now. Nothing ran.';
export const OWN_COMPUTER_NO_ACCESSIBILITY = (mac: string) =>
  `Cairn lacks the macOS Accessibility permission on ${mac}; the user grants it in Settings, Computers. Nothing ran.`;

const OWN_MAC_SCOPE =
  "The user's own Mac, not the Coordinator computer desktop. Use it when the work lives on their Mac (their apps, files, projects or signed-in sessions). Every call is logged and shown to the user in the conversation.";

const OWN_BROWSER_NOTE =
  " Web pages are never driven here: the agent browser (browser_navigate, browser_snapshot, browser_act) is the default, and the user's own signed-in Chrome is reached only through user_computer_browser. Actions run in the background and never take the user's keyboard or pointer; when one cannot, the call fails with nothing sent, so ask the user before repeating it with allowForeground true.";

export const OWN_COMPUTER_TOOLS: readonly RemoteToolDef[] = [
  {
    name: 'user_computer_observe',
    description: `${OWN_MAC_SCOPE} Read one app's front window as numbered accessibility elements, with a screenshot when the user granted Screen Recording.${OWN_BROWSER_NOTE}`,
    parameters: obj(
      {
        app: str('The app name exactly as macOS shows it, for example Finder or Notes.'),
        query: str('Optional text to find instead of reading the whole window.'),
      },
      ['app'],
    ),
    replaySafe: true,
  },
  {
    name: 'user_computer_act',
    description: `${OWN_MAC_SCOPE} Act on one app with element numbers from the latest user_computer_observe of that app, then return a fresh observation. Ask the user before an action that cannot be undone or that reaches other people.${OWN_BROWSER_NOTE}`,
    parameters: obj(
      {
        app: str('The app name exactly as macOS shows it.'),
        allowForeground: {
          type: 'boolean',
          description:
            'Set true only after the user agreed to bring the app to the front; it then may take their keyboard and pointer for actions the app refuses in the background.',
        },
        actions: {
          type: 'array',
          description:
            'Ordered actions, at most 24: click {element}, type {element,text}, set {element,value}, key {key,modifiers,element}, scroll {direction,amount,element}, menu {path}, wait {ms}.',
          items: obj({ kind: str('One of click, type, set, key, scroll, menu, wait.') }, ['kind']),
        },
      },
      ['app', 'actions'],
    ),
  },
  {
    name: 'user_computer_shell',
    description: `${OWN_MAC_SCOPE} Run one bash command line as the user on their Mac, or pass cancelCallId to stop a command previously detached to the background. A slow command the user interrupts returns status "running_in_background" and keeps running; it wakes you when it finishes or fails, and if the user asks to stop it, pass its backgroundCallId as cancelCallId. Web pages are never opened or scripted from here (no osascript or open -a on a browser): the agent browser tools are the default, and the user's own signed-in Chrome goes through user_computer_browser. A short list of destructive commands (erasing disks, deleting the home folder or the disk root, shutting down, turning off System Integrity Protection) is always refused. Ask the user before anything else that cannot be undone.`,
    parameters: obj({
      command: str('The command line to run with bash -lc (omit when passing cancelCallId).'),
      cwd: str('Optional working folder inside the home folder; defaults to the home folder.'),
      timeoutMs: {
        type: 'integer',
        description:
          'Optional foreground wait in milliseconds before the command continues in the background; it does not kill the command.',
      },
      cancelCallId: str(
        'Optional backgroundCallId from a running_in_background result to cancel that background command.',
      ),
    }),
  },
];

const OWN_COMPUTER_WORKSPACE_CWD_NOTE = ` Pass ${WORKSPACE_FILE_CWD} as cwd to run in this step's own managed workspace folder (every call of the step with that value shares it); do that when you create a file that you name in your reply so the user can open it.`;

/**
 * The own-computer tools. `workspaceCwd` advertises the `:step-workspace` cwd and must be set only
 * when the exact host runner that will run the call supports it; an older runner keeps the plain
 * working-folder wording and never sees the sentinel.
 */
export function ownComputerTools(
  options: { workspaceCwd?: boolean; browser?: boolean } = {},
): readonly RemoteToolDef[] {
  const tools =
    options.browser === true ? [...OWN_COMPUTER_TOOLS, OWN_BROWSER_TOOL_DEF] : OWN_COMPUTER_TOOLS;
  if (options.workspaceCwd !== true) return tools;
  return tools.map((def) => {
    if (def.name !== 'user_computer_shell') return def;
    const parameters = def.parameters as {
      properties: Record<string, { description?: string }>;
    };
    const properties = parameters.properties;
    return {
      ...def,
      parameters: {
        ...parameters,
        properties: {
          ...properties,
          cwd: {
            ...properties.cwd,
            description: `${properties.cwd?.description ?? ''}${OWN_COMPUTER_WORKSPACE_CWD_NOTE}`,
          },
        },
      },
    };
  });
}

export const COORDINATOR_ATTACH_FILE_TOOL: RemoteToolDef = {
  name: 'attach_file',
  description:
    "Show the user a file or image in your reply; the user never sees tool results, so this is the only way an image you captured reaches them. Pass exactly one of: image, the id a tool result printed as [image img-…] (a screenshot from user_computer_browser, browser_snapshot, a screen tool, or a picture read with read); or path, a file on the user's own computer (up to 10 MiB; PNG, JPEG, GIF, WebP, PDF, or UTF-8 text/JSON/XML, for example a PNG exported with user_computer_shell; credential directories are refused). The attachment is added to your reply automatically; do not repeat the attachment markdown token in your text.",
  parameters: obj({
    image: str(
      'Image id from an earlier tool result in this conversation, for example img-3f9a0c2b71de-1.',
    ),
    path: str("Path to the file on the user's computer."),
    caption: str('Optional caption or display name for the attachment.'),
  }),
};
