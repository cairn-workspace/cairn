import { basename } from 'node:path';
import { PasteParseError } from './mcp-paste-types.js';

const DIRECT_COMMAND_EXECUTABLES = new Set([
  'npx',
  'uvx',
  'docker',
  'node',
  'python',
  'python3',
  'bunx',
  'pnpm',
  'iphone-use-mcp',
]);

const CAIRN_MANAGED_MCP_PROGRAMS = new Set(['cua-driver']);

export function isStdioLaunchProgram(command: string): boolean {
  const key = executableKey(command);
  return DIRECT_COMMAND_EXECUTABLES.has(key) || CAIRN_MANAGED_MCP_PROGRAMS.has(key);
}

const FORBIDDEN_SHELL_EXECUTABLES = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'ash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'eval',
  'exec',
  'osascript',
]);

const FORBIDDEN_SHELL_FLAGS = new Set(['-c', '/c', '-command', '--command']);

const FORBIDDEN_INLINE_EXEC_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-pe', '-ep']);

function executableKey(command: string): string {
  return basename(command)
    .toLowerCase()
    .replace(/\.(exe|cmd|bat)$/, '');
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if ((code >= 0 && code <= 8) || (code >= 10 && code <= 31) || code === 127) {
      return true;
    }
  }
  return false;
}

const UNQUOTED_SHELL_META_RE = /[;&|`<>]/;

const COMMAND_SUBST_RE = /\$\(|`/;

export function assertNoControlChars(text: string, label: string): void {
  if (hasControlChars(text)) {
    throw new PasteParseError(`${label} contains forbidden control characters or newlines`);
  }
}

function normalizeLineContinuations(raw: string): string {
  return raw.replace(/\\\r?\n/g, ' ').trim();
}

export function tokenizeShellCommand(rawInput: string): string[] {
  const input = normalizeLineContinuations(rawInput);
  assertNoControlChars(input, 'command');
  if (input === '') {
    throw new PasteParseError('command cannot be empty');
  }

  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (quote === '"') {
      if (ch === '`') {
        throw new PasteParseError('command contains forbidden backtick command substitution');
      }
      if (ch === '$' && input[i + 1] === '(') {
        throw new PasteParseError('command contains forbidden $() command substitution');
      }
      if (ch === '\\') {
        const next = input[i + 1];
        if (next === undefined) {
          throw new PasteParseError('unterminated escape in double-quoted string');
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '$' && input[i + 1] === '(') {
      throw new PasteParseError('command contains forbidden $() command substitution');
    }
    if (UNQUOTED_SHELL_META_RE.test(ch)) {
      throw new PasteParseError(`command contains forbidden shell metacharacter "${ch}"`);
    }
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined) {
        throw new PasteParseError('trailing backslash in command');
      }
      current += next;
      i += 1;
      hasToken = true;
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote !== null) {
    throw new PasteParseError('unterminated quote in command');
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

export function assertSafeStdioCommand(
  command: string,
  args: readonly string[],
): { command: string; args: string[] } {
  const trimmedCmd = command.trim();
  if (trimmedCmd === '') {
    throw new PasteParseError('stdio command cannot be empty');
  }
  assertNoControlChars(trimmedCmd, 'command');
  if (COMMAND_SUBST_RE.test(trimmedCmd) || UNQUOTED_SHELL_META_RE.test(trimmedCmd)) {
    throw new PasteParseError('stdio command contains forbidden shell metacharacters');
  }

  const exe = basename(trimmedCmd).toLowerCase();
  if (FORBIDDEN_SHELL_EXECUTABLES.has(exe)) {
    throw new PasteParseError(`shell wrapper "${exe}" is not allowed`);
  }
  if (!isStdioLaunchProgram(trimmedCmd)) {
    throw new PasteParseError(`stdio command "${exe}" is not an allowed launcher`);
  }

  const cleanArgs: string[] = [];
  for (const arg of args) {
    assertNoControlChars(arg, 'command argument');
    if (COMMAND_SUBST_RE.test(arg)) {
      throw new PasteParseError('command argument contains forbidden command substitution');
    }
    if (FORBIDDEN_SHELL_FLAGS.has(arg.toLowerCase())) {
      throw new PasteParseError(`shell execution flag "${arg}" is not allowed`);
    }
    const flag = arg.toLowerCase().split('=')[0] ?? '';
    if (FORBIDDEN_INLINE_EXEC_FLAGS.has(flag)) {
      throw new PasteParseError(`inline code flag "${arg}" is not allowed`);
    }
    cleanArgs.push(arg);
  }

  const managed = CAIRN_MANAGED_MCP_PROGRAMS.has(executableKey(trimmedCmd));
  return { command: managed ? executableKey(trimmedCmd) : trimmedCmd, args: cleanArgs };
}
