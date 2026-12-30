import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BrowserActionBody,
  type BrowserSecretGrantItem,
  COMPUTER_IMAGE_MAX_BASE64_CHARS,
  type ComputerImage,
  LOGIN_SIGNALS,
  type LoginForm,
  type LoginSignal,
  redactSecrets,
  repairBrowserToolInput,
} from '@cairn/shared';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { childEnv } from '../machine/child-env.js';
import { actOfPageAction, type LiveActKind, showLiveAct } from '../machine/live-acts.js';
import { openAgentBrowserSessions } from './agent-browser-stream.js';
import {
  type BrowserTransferPathsOptions,
  resolveDownloadTarget,
  resolveUploadPaths,
  validateDownloadFileName,
} from './browser-file-transfer.js';
import { isCairnPage } from './cairn-origin.js';
import { ComputerRefusal } from './refusal.js';

export type BrowserToolName = 'browser_navigate' | 'browser_snapshot' | 'browser_act';

export interface BrowserToolResult {
  text: string;
  loginForm?: LoginForm;
  images?: ComputerImage[];
}

export interface AgentBrowserInstall {
  binary: string;
  chrome: string;
  profilesRoot: string;
}

export interface AgentBrowserExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

export type AgentBrowserExec = (
  install: AgentBrowserInstall,
  args: readonly string[],
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<AgentBrowserExecResult>;

export class AgentBrowserUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentBrowserUnavailable';
  }
}

const PAGE_TEXT_MAX_CHARS = 12_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const PAGE_TEXT_SCRIPT = "document.body ? document.body.innerText : ''";
const WHERE_SCRIPT = '({ title: document.title, url: location.href })';
const FOCUSED_SCRIPT =
  '({ tagName: document.activeElement?.tagName || "", type: document.activeElement?.type || "", autocomplete: document.activeElement?.autocomplete || "", disabled: Boolean(document.activeElement?.disabled), readOnly: Boolean(document.activeElement?.readOnly) })';
const PAGE_TEXT_TRUNCATED =
  '\n[page text truncated here; the rest of the page is not shown. Call browser_snapshot with selector (a CSS selector or an @ref) to read one section in full]';
const ELEMENT_TEXT_TRUNCATED = '\n[element text truncated]';

const CHALLENGE_HOSTS = [
  'hcaptcha.com',
  'challenges.cloudflare.com',
  'geetest.com',
  'arkoselabs.com',
  'funcaptcha.com',
  'captcha.qq.com',
  'recaptcha.net',
];

export const LOGIN_DETECTION_SCRIPT = `(() => {
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const tokens = ['current-password', 'new-password', 'one-time-code', 'username'];
  const challengeHosts = ${JSON.stringify(CHALLENGE_HOSTS)};
  const found = new Set();
  for (const input of document.querySelectorAll('input')) {
    if (!shown(input)) continue;
    if (input.type === 'password') found.add('password');
    const autocomplete = (input.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    for (const token of tokens) if (autocomplete.includes(token)) found.add(token);
  }
  for (const frame of document.querySelectorAll('iframe')) {
    if (!shown(frame)) continue;
    let url;
    try { url = new URL(frame.src, location.href); } catch { continue; }
    const host = url.hostname;
    const challenge = challengeHosts.some((known) => host === known || host.endsWith('.' + known))
      || (host.endsWith('google.com') && url.pathname.startsWith('/recaptcha'));
    if (challenge) found.add('challenge');
  }
  return [...found];
})()`;

const SECRET_AUTOCOMPLETE = new Set(['current-password', 'new-password', 'one-time-code']);

export function secretField(type: string, autocomplete: string): boolean {
  if (type.trim().toLowerCase() === 'password') return true;
  return autocomplete
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SECRET_AUTOCOMPLETE.has(token));
}

const INPUT_ROLE_LINE = /^\s*-?\s*(?:textbox|searchbox|spinbutton|slider)\b/;

export function clearInputValues(snapshot: string): string {
  return snapshot
    .split('\n')
    .map((line) =>
      INPUT_ROLE_LINE.test(line) ? line.replace(/(\[[^\]]*\]):.*$/, '$1: [value cleared]') : line,
    )
    .join('\n');
}

const ACT_KINDS = new Set([
  'click',
  'fill',
  'type',
  'press',
  'hover',
  'select',
  'check',
  'uncheck',
  'scrollintoview',
]);

export interface PlannedAction {
  kind: string;
  ref?: string;
  text?: string;
  secret?: string;
  paths?: string[];
  fileName?: string;
  argv?: string[];
}

function normalizeBrowserRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const ab = /^@?(e\d+)$/.exec(trimmed)?.[1];
  if (ab !== undefined) return `@${ab}`;
  return trimmed === '' ? undefined : trimmed;
}

function normalizeExactRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const ab = /^@?(e\d+)$/.exec(raw.trim())?.[1];
  return ab === undefined ? undefined : `@${ab}`;
}

function waitArgvFor(action: Record<string, unknown>): string[] {
  if (typeof action.text === 'string' && action.text !== '') return ['wait', '--text', action.text];
  if (typeof action.url === 'string' && action.url !== '') return ['wait', '--url', action.url];
  if (typeof action.state === 'string' && action.state !== '') {
    const loadState = action.state === 'dom-quiet' ? 'networkidle' : action.state;
    if (loadState === 'load' || loadState === 'domcontentloaded' || loadState === 'networkidle') {
      return ['wait', '--load', loadState];
    }
  }
  const ref = normalizeBrowserRef(action.ref);
  if (ref !== undefined) return ['wait', ref];
  const ms = typeof action.ms === 'number' ? action.ms : action.timeout;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
    return ['wait', String(Math.min(30_000, Math.trunc(ms)))];
  }
  throw new ComputerRefusal('browser_act wait_for needs text, url, state, ref, or ms');
}

export function agentBrowserActionPlan(raw: unknown): PlannedAction[] {
  const actions = Array.isArray(raw) ? raw : [];
  if (actions.length === 0) throw new ComputerRefusal('browser_act needs a non-empty actions list');
  const planned: PlannedAction[] = [];
  for (const item of actions) {
    const action =
      item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const rawKind = typeof action.kind === 'string' ? action.kind : '';
    if (rawKind === 'submit_secret') {
      if (action.text !== undefined || action.value !== undefined) {
        throw new ComputerRefusal(
          'browser_act submit_secret takes secret name, never plaintext text or value',
        );
      }
      const ref = normalizeExactRef(action.ref);
      const secret = typeof action.secret === 'string' ? action.secret.trim() : '';
      if (ref === undefined) {
        throw new ComputerRefusal('browser_act submit_secret needs a snapshot @ref');
      }
      if (secret === '') {
        throw new ComputerRefusal('browser_act submit_secret needs secret');
      }
      planned.push({ kind: 'submit_secret', ref, secret });
      continue;
    }
    if (rawKind === 'fill_fields') {
      const fields = Array.isArray(action.fields) ? action.fields : [];
      if (fields.length === 0) {
        throw new ComputerRefusal('browser_act fill_fields needs a non-empty fields list');
      }
      for (const field of fields) {
        const entry =
          field !== null && typeof field === 'object' ? (field as Record<string, unknown>) : {};
        const ref = normalizeBrowserRef(entry.ref);
        const text = typeof entry.text === 'string' ? entry.text : undefined;
        if (ref === undefined) {
          throw new ComputerRefusal(
            'browser_act fill_fields entry needs a ref from browser_snapshot',
          );
        }
        if (text === undefined) {
          throw new ComputerRefusal('browser_act fill_fields entry needs text');
        }
        planned.push({ kind: 'fill', ref, text });
      }
      continue;
    }
    if (rawKind === 'wait_for' || rawKind === 'wait') {
      planned.push({ kind: 'wait', argv: waitArgvFor(action) });
      continue;
    }
    if (rawKind === 'open') {
      const url = cleanAddress(action.url);
      if (url === null) {
        throw new ComputerRefusal(
          'browser_act open only accepts well-formed http(s) URLs without spaces or control characters',
        );
      }
      planned.push({ kind: 'open', text: url });
      continue;
    }
    if (rawKind === 'upload') {
      const ref = normalizeBrowserRef(action.ref);
      if (ref === undefined) {
        throw new ComputerRefusal('browser_act upload needs a ref or CSS selector');
      }
      const rawPaths = Array.isArray(action.paths)
        ? action.paths
        : typeof action.path === 'string'
          ? [action.path]
          : [];
      const paths = rawPaths.filter(
        (entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
      );
      if (paths.length === 0 || paths.length !== rawPaths.length) {
        throw new ComputerRefusal('browser_act upload needs a non-empty paths list');
      }
      planned.push({ kind: 'upload', ref, paths });
      continue;
    }
    if (rawKind === 'download') {
      const ref = normalizeBrowserRef(action.ref);
      if (ref === undefined) {
        throw new ComputerRefusal('browser_act download needs a ref from browser_snapshot');
      }
      const fileName = validateDownloadFileName(
        action.fileName ?? action.filename ?? action.name ?? action.text,
      );
      planned.push({ kind: 'download', ref, fileName });
      continue;
    }
    const mode = typeof action.mode === 'string' ? action.mode : undefined;
    const kind =
      rawKind === 'type' && mode === 'replace'
        ? 'fill'
        : rawKind === 'fill' && mode === 'append'
          ? 'type'
          : rawKind;
    if (!ACT_KINDS.has(kind)) {
      throw new ComputerRefusal(
        `browser_act does not support ${rawKind === '' ? 'this action' : rawKind}`,
      );
    }
    const ref = normalizeBrowserRef(action.ref);
    const text = typeof action.text === 'string' ? action.text : undefined;
    if (kind !== 'press' && ref === undefined)
      throw new ComputerRefusal(`browser_act ${kind} needs a ref from browser_snapshot`);
    if (['fill', 'type', 'press', 'select'].includes(kind) && text === undefined)
      throw new ComputerRefusal(
        kind === 'press'
          ? 'browser_act press needs text (the key name)'
          : `browser_act ${kind} needs text`,
      );
    planned.push({
      kind,
      ...(ref === undefined ? {} : { ref }),
      ...(text === undefined ? {} : { text }),
    });
  }
  return planned;
}

const NAVIGATE_ADDRESS = /^(https?):\/\/([^\s/?#]+)([/?#].*)?$/i;

export function cleanAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  const spaced = [...trimmed].some((char) => {
    const code = char.charCodeAt(0);
    return code <= 0x20 || code === 0x7f;
  });
  if (spaced || !NAVIGATE_ADDRESS.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

export const execAgentBrowser: AgentBrowserExec = (install, args, options) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      install.binary,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: childEnv({
          AGENT_BROWSER_EXECUTABLE_PATH: install.chrome,
          AGENT_BROWSER_ALLOWED_DOMAINS: undefined,
          AGENT_BROWSER_PROFILE: undefined,
          AGENT_BROWSER_SESSION: undefined,
          AGENT_BROWSER_HEADED: undefined,
        }),
      },
      (error, stdout, stderr) => {
        if (error === null) return resolve({ stdout, stderr, exitCode: 0 });
        const code = (error as { code?: unknown }).code;
        if (code === 'ENOENT' || code === 'EACCES') return reject(error);
        if (options.signal.aborted) return reject(error);
        resolve({ stdout, stderr, exitCode: typeof code === 'number' ? code : null });
      },
    );
    child.stdin?.end();
  });

export interface AgentBrowserRunOptions extends BrowserTransferPathsOptions {
  install: AgentBrowserInstall;
  signal: AbortSignal;
  deadlineAt: number;
  now?: () => number;
  session: string;
  cairnOrigins: readonly string[];
  exec?: AgentBrowserExec;
  browserSecrets?: readonly BrowserSecretGrantItem[];
}

interface CliAnswer {
  ok: boolean;
  data: Record<string, unknown>;
  error: string;
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
}

function capText(text: string, notice: string): string {
  return text.length <= PAGE_TEXT_MAX_CHARS
    ? text
    : text.slice(0, PAGE_TEXT_MAX_CHARS - notice.length) + notice;
}

function loginSignals(value: unknown): LoginSignal[] | null {
  if (!Array.isArray(value)) return null;
  const present = value.filter((item): item is string => typeof item === 'string');
  return LOGIN_SIGNALS.filter((signal) => present.includes(signal));
}

function withLogin(text: string, signals: LoginSignal[] | null): BrowserToolResult {
  if (signals === null) return { text: `[login detection unavailable]\n${clearInputValues(text)}` };
  if (signals.length === 0) return { text: clearInputValues(text) };
  const loginForm: LoginForm = { signals };
  return { text: `[login form: ${signals.join(', ')}]\n${clearInputValues(text)}`, loginForm };
}

function locationOf(value: unknown): { title: string; url: string } | null {
  if (value === null || typeof value !== 'object') return null;
  const { title, url } = value as { title?: unknown; url?: unknown };
  return typeof url === 'string' ? { title: typeof title === 'string' ? title : '', url } : null;
}

const turns = new Map<string, Promise<unknown>>();
const openedSessions = new Map<string, AgentBrowserInstall>();
const sessionSecrets = new Map<string, { values: Set<string>; expiresAt: number }>();
const SESSION_SECRET_TTL_MS = 10 * 60_000;

function rememberSessionSecret(session: string, value: string, now: number): void {
  if (value === '') return;
  for (const [key, entry] of sessionSecrets) {
    if (entry.expiresAt <= now) sessionSecrets.delete(key);
  }
  const existing = sessionSecrets.get(session);
  if (existing !== undefined) {
    existing.values.add(value);
    existing.expiresAt = now + SESSION_SECRET_TTL_MS;
    return;
  }
  sessionSecrets.set(session, { values: new Set([value]), expiresAt: now + SESSION_SECRET_TTL_MS });
}

function knownSessionSecrets(session: string, options: AgentBrowserRunOptions): string[] {
  const now = (options.now ?? Date.now)();
  const values = new Set<string>();
  const stored = sessionSecrets.get(session);
  if (stored !== undefined) {
    if (stored.expiresAt <= now) sessionSecrets.delete(session);
    else for (const val of stored.values) values.add(val);
  }
  for (const item of options.browserSecrets ?? []) values.add(item.value);
  return [...values];
}

function scrubBrowserText(text: string, secrets: readonly string[]): string {
  return String(redactSecrets(text, secrets).value);
}

class Session {
  readonly name: string;

  constructor(private readonly options: AgentBrowserRunOptions) {
    this.name = agentBrowserSessionName(options.session);
    openedSessions.set(this.name, options.install);
  }

  private timeout(): number {
    const clock = this.options.now ?? Date.now;
    return Math.max(1_000, this.options.deadlineAt - clock());
  }

  async call(args: readonly string[], ran: boolean): Promise<CliAnswer> {
    const { install } = this.options;
    const exec = this.options.exec ?? execAgentBrowser;
    const result = await exec(
      install,
      [
        '--session',
        this.name,
        '--profile',
        join(install.profilesRoot, this.name),
        '--json',
        ...args,
      ],
      { timeoutMs: this.timeout(), signal: this.options.signal },
    ).catch((error: unknown) => {
      if (this.options.signal.aborted) throw error;
      throw new AgentBrowserUnavailable(
        error instanceof Error ? error.message.slice(0, 300) : String(error),
      );
    });
    const line = result.stdout
      .split('\n')
      .reverse()
      .find((candidate) => candidate.startsWith('{'));
    if (line === undefined) {
      const failure = tidy(result.stderr).slice(0, 300) || 'The agent browser did not answer';
      if (ran)
        throw new ComputerRefusal(
          `The agent browser stopped answering partway through this call. ${failure}`,
          'unknown',
        );
      throw new AgentBrowserUnavailable(failure);
    }
    try {
      const parsed = JSON.parse(line) as { success?: unknown; data?: unknown; error?: unknown };
      return {
        ok: parsed.success === true,
        data:
          parsed.data !== null && typeof parsed.data === 'object'
            ? (parsed.data as Record<string, unknown>)
            : {},
        error: typeof parsed.error === 'string' ? parsed.error : '',
      };
    } catch {
      throw new AgentBrowserUnavailable('The agent browser answered in an unknown format');
    }
  }

  show(act: LiveActKind, ref?: string): Promise<void> {
    return showLiveAct(this.name, async () => {
      if (ref === undefined) return { act };
      const { data } = await this.call(['get', 'box', ref], true);
      const middle = (from: unknown, size: unknown) => Math.round(Number(from) + Number(size) / 2);
      const place = { x: middle(data.x, data.width), y: middle(data.y, data.height) };
      return Number.isFinite(place.x) && Number.isFinite(place.y) ? { act, ...place } : { act };
    });
  }

  async evaluate(script: string): Promise<unknown> {
    const answer = await this.call(['eval', script], false);
    if (!answer.ok) throw failure(answer.error, false);
    return answer.data.result;
  }
}

function failure(message: string, ran: boolean): ComputerRefusal {
  const stale = /Unknown ref|Stale ref|Could not locate element/.test(message);
  return new ComputerRefusal(
    stale ? `${message}. Take a fresh browser_snapshot and use its refs.` : message.slice(0, 600),
    ran ? 'unknown' : 'not_delivered',
  );
}

async function refuseIfCairn(
  value: unknown,
  options: AgentBrowserRunOptions,
  what: string,
): Promise<{ title: string; url: string }> {
  const page = locationOf(value);
  if (page === null)
    throw new ComputerRefusal(`${what} refused: the page address could not be read`);
  if (options.cairnOrigins.length > 0 && (await isCairnPage(page.url, options.cairnOrigins)))
    throw new ComputerRefusal(
      `${what} refused: ${page.url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
    );
  return page;
}

async function readElement(session: Session, selector: string): Promise<BrowserToolResult> {
  const answer = await session.call(['get', 'text', selector], false);
  if (!answer.ok) throw failure(answer.error, false);
  const element = tidy(typeof answer.data.text === 'string' ? answer.data.text : '');
  return {
    text:
      element === ''
        ? '(element has no text)'
        : capText(clearInputValues(element), ELEMENT_TEXT_TRUNCATED),
  };
}

async function readPage(session: Session): Promise<BrowserToolResult> {
  const tree = await session.call(['snapshot', '-i'], false);
  if (!tree.ok) throw failure(tree.error, false);
  const snapshot = typeof tree.data.snapshot === 'string' ? tree.data.snapshot : '';
  const login = await session.evaluate(LOGIN_DETECTION_SCRIPT);
  const pageText = await session.evaluate(PAGE_TEXT_SCRIPT);
  const detected = withLogin(snapshot === '' ? '(empty snapshot)' : snapshot, loginSignals(login));
  const text = typeof pageText === 'string' ? tidy(pageText) : '';
  return {
    ...detected,
    text:
      detected.text +
      (text === ''
        ? ''
        : `\n\n[page text]\n${capText(clearInputValues(text), PAGE_TEXT_TRUNCATED)}`),
  };
}

async function withScreenshot(
  session: Session,
  selector: string,
  read: BrowserToolResult,
): Promise<BrowserToolResult> {
  const dir = await mkdtemp(join(tmpdir(), 'cairn-browser-shot-'));
  try {
    const path = join(dir, 'screenshot.jpg');
    const shot = await session.call(
      [
        'screenshot',
        '--screenshot-format',
        'jpeg',
        '--screenshot-quality',
        '80',
        ...(selector !== '' ? [selector] : []),
        path,
      ],
      false,
    );
    if (!shot.ok)
      return { ...read, text: `${read.text}\n[screenshot failed: ${shot.error.slice(0, 300)}]` };
    const data = (await readFile(path)).toString('base64');
    if (data.length > COMPUTER_IMAGE_MAX_BASE64_CHARS)
      return {
        ...read,
        text: `${read.text}\n[screenshot omitted: larger than the image size cap]`,
      };
    return { ...read, images: [{ data, mimeType: 'image/jpeg' }] };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function ensureAgentBrowserSession(
  options: Pick<AgentBrowserRunOptions, 'session' | 'install' | 'signal' | 'exec'> & {
    socketDir?: string;
  },
): Promise<{ ok: true; session: string } | { ok: false; error: string }> {
  const next = async (): Promise<{ ok: true; session: string } | { ok: false; error: string }> => {
    options.signal.throwIfAborted();
    const session = agentBrowserSessionName(options.session);
    openedSessions.set(session, options.install);
    const open = await openAgentBrowserSessions(options.socketDir);
    if (open.includes(session)) return { ok: true, session };
    const exec = options.exec ?? execAgentBrowser;
    const res = await exec(
      options.install,
      [
        '--session',
        session,
        '--profile',
        join(options.install.profilesRoot, session),
        '--json',
        'open',
        'about:blank',
      ],
      { timeoutMs: 25_000, signal: options.signal },
    );
    return res.exitCode === 0
      ? { ok: true, session }
      : { ok: false, error: res.stderr.trim() || 'failed to start app browser' };
  };
  const mine = (turns.get(options.session) ?? Promise.resolve()).then(next, next);
  turns.set(options.session, mine);
  const leave = () => {
    if (turns.get(options.session) === mine) turns.delete(options.session);
  };
  mine.then(leave, leave);
  return mine;
}

export async function runAgentBrowserAction(
  action: BrowserActionBody,
  options: Pick<AgentBrowserRunOptions, 'session' | 'install' | 'cairnOrigins' | 'signal' | 'exec'>,
): Promise<{ ok: boolean; error?: string }> {
  const next = async (): Promise<{ ok: boolean; error?: string }> => {
    options.signal.throwIfAborted();
    const session = agentBrowserSessionName(options.session);
    const exec = options.exec ?? execAgentBrowser;
    const args: string[] = ['--session', session];
    switch (action.action) {
      case 'open': {
        const url = cleanAddress(action.url);
        if (url === null) return { ok: false, error: 'invalid url' };
        if (options.cairnOrigins && (await isCairnPage(url, options.cairnOrigins))) {
          return { ok: false, error: 'refused cairn origin' };
        }
        args.push('open', url);
        break;
      }
      case 'back':
        args.push('back');
        break;
      case 'forward':
        args.push('forward');
        break;
      case 'reload':
        args.push('reload');
        break;
      case 'tab_new': {
        args.push('tab', 'new');
        const url = cleanAddress(action.url);
        if (
          url !== null &&
          (!options.cairnOrigins || !(await isCairnPage(url, options.cairnOrigins)))
        ) {
          args.push(url);
        }
        break;
      }
      case 'tab_select':
        if (!action.target) return { ok: false, error: 'missing tab target' };
        args.push('tab', action.target);
        break;
      case 'tab_close':
        args.push('tab', 'close');
        if (action.target) args.push(action.target);
        break;
    }
    const res = await exec(options.install, args, {
      timeoutMs: 15_000,
      signal: options.signal,
    });
    return res.exitCode === 0
      ? { ok: true }
      : { ok: false, error: res.stderr.trim() || 'browser action failed' };
  };
  const mine = (turns.get(options.session) ?? Promise.resolve()).then(next, next);
  turns.set(options.session, mine);
  const leave = () => {
    if (turns.get(options.session) === mine) turns.delete(options.session);
  };
  mine.then(leave, leave);
  return mine;
}

export function runAgentBrowserTool(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: AgentBrowserRunOptions,
): Promise<BrowserToolResult> {
  const next = () => {
    options.signal.throwIfAborted();
    return runTool(tool, params, options);
  };
  const mine = (turns.get(options.session) ?? Promise.resolve()).then(next, next);
  turns.set(options.session, mine);
  const leave = () => {
    if (turns.get(options.session) === mine) turns.delete(options.session);
  };
  mine.then(leave, leave);
  return mine;
}

async function runTool(
  tool: BrowserToolName,
  rawParams: Record<string, unknown>,
  options: AgentBrowserRunOptions,
): Promise<BrowserToolResult> {
  const repaired = repairBrowserToolInput(tool, rawParams).value;
  const params =
    repaired !== null && typeof repaired === 'object' && !Array.isArray(repaired)
      ? (repaired as Record<string, unknown>)
      : rawParams;
  const session = new Session(options);
  const secretsForScrub = () => knownSessionSecrets(options.session, options);
  try {
    return await executeBrowserTool(tool, params, options, session);
  } catch (error) {
    const activeSecrets = secretsForScrub();
    if (activeSecrets.length > 0 && error instanceof ComputerRefusal) {
      throw new ComputerRefusal(scrubBrowserText(error.message, activeSecrets), error.delivery);
    }
    throw error;
  }
}

async function executeBrowserTool(
  tool: BrowserToolName,
  params: Record<string, unknown>,
  options: AgentBrowserRunOptions,
  session: Session,
): Promise<BrowserToolResult> {
  const scrubResult = (result: BrowserToolResult): BrowserToolResult => {
    const activeSecrets = knownSessionSecrets(options.session, options);
    if (activeSecrets.length === 0) return result;
    return { ...result, text: scrubBrowserText(result.text, activeSecrets) };
  };

  if (tool === 'browser_navigate') {
    const url = cleanAddress(params.url);
    if (url === null)
      throw new ComputerRefusal(
        'browser_navigate only accepts well-formed http(s) URLs without spaces or control characters',
      );
    if (options.cairnOrigins.length > 0 && (await isCairnPage(url, options.cairnOrigins)))
      throw new ComputerRefusal(
        `browser_navigate refused: ${url} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
      );
    await session.show('navigate');
    const opened = await session.call(['open', url], false);
    if (!opened.ok) throw failure(opened.error, false);
    const page = await refuseIfCairn(
      await session.evaluate(WHERE_SCRIPT),
      options,
      'browser_navigate',
    );
    const login = await session.evaluate(LOGIN_DETECTION_SCRIPT);
    return scrubResult(
      withLogin(
        `✓ ${page.title === '' ? page.url : page.title}\n  ${page.url}`,
        loginSignals(login),
      ),
    );
  }

  if (tool === 'browser_snapshot') {
    const selector = typeof params.selector === 'string' ? params.selector.trim() : '';
    await session.show('observe');
    await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_snapshot');
    const read = selector !== '' ? await readElement(session, selector) : await readPage(session);
    return scrubResult(
      params.screenshot === true ? await withScreenshot(session, selector, read) : read,
    );
  }

  const actions = agentBrowserActionPlan(params.actions);
  await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_act');
  let ran = 0;
  const downloaded: string[] = [];
  for (const action of actions) {
    if (action.kind === 'upload') {
      const resolvedPaths = await resolveUploadPaths(
        action.paths ?? [],
        options,
        ran > 0 ? 'unknown' : 'not_delivered',
      );
      await session.show(actOfPageAction(action.kind), action.ref);
      const done = await session.call(['upload', action.ref ?? '', ...resolvedPaths], ran > 0);
      if (!done.ok) throw failure(done.error, ran > 0);
      ran += 1;
      continue;
    }
    if (action.kind === 'download') {
      const targetPath = await resolveDownloadTarget(action.fileName ?? '', options);
      await session.show(actOfPageAction(action.kind), action.ref);
      const done = await session.call(['download', action.ref ?? '', targetPath], ran > 0);
      if (!done.ok) throw failure(done.error, ran > 0);
      downloaded.push(targetPath);
      ran += 1;
      continue;
    }
    await session.show(actOfPageAction(action.kind), action.ref);
    if (action.kind === 'submit_secret') {
      const grant = (options.browserSecrets ?? []).find(
        (item) => item.secretName === action.secret,
      );
      if (grant === undefined) {
        throw new ComputerRefusal(
          `submit_secret refused: no server secret grant for ${action.secret}`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
      }
      const current = await refuseIfCairn(
        await session.evaluate(WHERE_SCRIPT),
        options,
        'browser_act',
      );
      let actualOrigin: string;
      try {
        actualOrigin = new URL(current.url).origin;
      } catch {
        throw new ComputerRefusal(
          'submit_secret refused: current page origin could not be verified',
          ran > 0 ? 'unknown' : 'not_delivered',
        );
      }
      if (actualOrigin !== grant.approvedOrigin) {
        throw new ComputerRefusal(
          `submit_secret refused: page origin ${actualOrigin} does not match approved origin ${grant.approvedOrigin}`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
      }
      const targetRef = action.ref ?? '';
      const focused = await session.call(['focus', targetRef], ran > 0);
      if (!focused.ok) throw failure(focused.error, ran > 0);
      const targetInfo = (await session.evaluate(FOCUSED_SCRIPT)) as {
        tagName?: string;
        type?: string;
        autocomplete?: string;
        disabled?: boolean;
        readOnly?: boolean;
      };
      const tag = (targetInfo?.tagName ?? '').toUpperCase();
      if ((tag !== 'INPUT' && tag !== 'TEXTAREA') || targetInfo?.disabled || targetInfo?.readOnly) {
        throw new ComputerRefusal(
          `submit_secret refused: ${targetRef} is not an editable input field`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
      }
      rememberSessionSecret(options.session, grant.value, (options.now ?? Date.now)());
      const done = await session.call(['fill', targetRef, grant.value], ran > 0);
      if (!done.ok) throw failure(done.error, ran > 0);
      ran += 1;
      continue;
    }
    if (action.kind === 'open') {
      const targetUrl = action.text ?? '';
      if (
        targetUrl !== '' &&
        options.cairnOrigins.length > 0 &&
        (await isCairnPage(targetUrl, options.cairnOrigins))
      ) {
        throw new ComputerRefusal(
          `browser_act open refused: ${targetUrl} is Cairn itself; the agent browser never opens or operates Cairn, so approvals stay with the owner`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
      }
      const done = await session.call(['open', targetUrl], ran > 0);
      if (!done.ok) throw failure(done.error, ran > 0);
      ran += 1;
      continue;
    }
    if (action.kind === 'wait') {
      const done = await session.call(action.argv ?? [], ran > 0);
      if (!done.ok) throw failure(done.error, ran > 0);
      ran += 1;
      continue;
    }
    if ((action.kind === 'fill' || action.kind === 'type') && action.ref !== undefined) {
      const focused = await session.call(['focus', action.ref], ran > 0);
      if (!focused.ok) throw failure(focused.error, ran > 0);
      const kind = (await session.evaluate(FOCUSED_SCRIPT)) as {
        type?: string;
        autocomplete?: string;
      };
      if (secretField(kind?.type ?? '', kind?.autocomplete ?? ''))
        throw new ComputerRefusal(
          `browser_act refused: ${action.ref} is a password or one-time code field; tell the owner which site needs them to sign in from the live view, and stop`,
          ran > 0 ? 'unknown' : 'not_delivered',
        );
    }
    const argv = [
      action.kind,
      ...(action.ref === undefined ? [] : [action.ref]),
      ...(action.text === undefined ? [] : [action.text]),
    ];
    const done = await session.call(argv, ran > 0);
    if (!done.ok) throw failure(done.error, ran > 0);
    ran += 1;
  }
  const page = await refuseIfCairn(await session.evaluate(WHERE_SCRIPT), options, 'browser_act');
  const dlLines = downloaded.map((file) => `\n  downloaded: ${file}`).join('');
  return scrubResult({
    text: `✓ ${ran} action${ran === 1 ? '' : 's'} done\n  ${page.url}${dlLines}`,
  });
}
