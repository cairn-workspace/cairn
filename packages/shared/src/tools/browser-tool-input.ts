import { isRecord } from '../protocol/record.js';

const OPENBOT_REF = /^(\d+):[^:\s]+:\d+$/u;
const OPENBOT_REF_LINE = /^(\d+:[^:\s]+:\d+)\s/u;
const AGENT_BROWSER_REF_TAG = /\[ref=(e\d+)\]/u;
const AGENT_BROWSER_REF = /^@?(e\d+)$/u;
const AGENT_BROWSER_REF_LINE = /^@?(e\d+)\s/u;
const ROLE_LINE = /^([a-z]+) "(.+)"$/u;
const SNAKE_CASE = /_([a-z])/gu;

function extractCssPrefix(text: string): string | undefined {
  if (!text.startsWith('css')) return undefined;
  let i = 3;
  if (text.charCodeAt(i) === 58) i += 1;
  const wsStart = i;
  while (i < text.length && /\s/u.test(text[i] ?? '')) i += 1;
  if (i === wsStart || i >= text.length) return undefined;
  return text.slice(i);
}

const WAIT_STATES: Readonly<Record<string, string>> = {
  networkidle: 'dom-quiet',
  networkidle0: 'dom-quiet',
  networkidle2: 'dom-quiet',
  idle: 'dom-quiet',
  quiet: 'dom-quiet',
  complete: 'load',
  interactive: 'domcontentloaded',
};

const TARGET_WAIT_STATES = new Set(['visible', 'attached']);

const SECRET_TOOLS = new Set([
  'submit_secret',
  'fill_card',
  'list_logins',
  'list_vault_items',
  'save_vault_item',
  'request_vault_item',
  'delete_vault_item',
  'request_link_payment',
  'request_near_payment',
  'secrets',
  'request_secret',
  'set_secret',
  'delete_secrets',
]);

const TARGET_TOOLS = new Set([
  'click',
  'dblclick',
  'fill',
  'type',
  'press',
  'hover',
  'focus',
  'scroll',
  'select',
  'select_option',
  'set_checked',
  'check',
  'uncheck',
  'scrollintoview',
  'upload',
  'download',
  'upload_files',
  'wait_for',
  'wait',
]);

type RecordValue = Record<string, unknown>;

function camelCaseKeys(record: RecordValue): RecordValue {
  if (!Object.keys(record).some((key) => key.includes('_'))) return record;
  return Object.fromEntries(
    Object.entries(record).map(([key, value]) => {
      const camel = key.replace(SNAKE_CASE, (_, letter: string) => letter.toUpperCase());
      return [camel !== key && record[camel] === undefined ? camel : key, value];
    }),
  );
}

function unwrapToolEnvelope(tool: string, record: RecordValue): RecordValue {
  const wrapped = record.arguments;
  if (
    isRecord(wrapped) &&
    typeof record.name === 'string' &&
    (record.name === tool || record.name.endsWith(`.${tool}`)) &&
    Object.keys(record).every((key) => key === 'name' || key === 'tool' || key === 'arguments')
  ) {
    return wrapped;
  }
  return record;
}

export function extractBrowserRef(raw: unknown): string | null {
  if (isRecord(raw) && typeof raw.ref === 'string') return extractBrowserRef(raw.ref);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (OPENBOT_REF.test(trimmed)) return trimmed;
  const openbotLine = OPENBOT_REF_LINE.exec(trimmed)?.[1];
  if (openbotLine !== undefined) return openbotLine;
  const bracketTag = AGENT_BROWSER_REF_TAG.exec(trimmed)?.[1];
  if (bracketTag !== undefined) return `@${bracketTag}`;
  const abRef = AGENT_BROWSER_REF.exec(trimmed)?.[1];
  if (abRef !== undefined) return `@${abRef}`;
  const abLine = AGENT_BROWSER_REF_LINE.exec(trimmed)?.[1];
  if (abLine !== undefined) return `@${abLine}`;
  return null;
}

function openbotRefTarget(ref: string): RecordValue {
  return { kind: 'ref', ref, revision: Number(ref.split(':', 1)[0]) };
}

function targetForm(value: unknown): RecordValue | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    const openbot = OPENBOT_REF.test(text) ? text : OPENBOT_REF_LINE.exec(text)?.[1];
    if (openbot !== undefined) return openbotRefTarget(openbot);
    const bracketTag = AGENT_BROWSER_REF_TAG.exec(text)?.[1];
    if (bracketTag !== undefined) return { kind: 'ref', ref: `@${bracketTag}` };
    const ab = AGENT_BROWSER_REF.exec(text)?.[1] ?? AGENT_BROWSER_REF_LINE.exec(text)?.[1];
    if (ab !== undefined) return { kind: 'ref', ref: `@${ab}` };
    const css = extractCssPrefix(text);
    if (css !== undefined) return { kind: 'css', selector: css };
    const role = ROLE_LINE.exec(text);
    if (role) return { kind: 'role', role: role[1], name: role[2] };
    return { kind: 'css', selector: text };
  }
  if (!isRecord(value)) return undefined;
  let target: RecordValue = value;
  if (target.kind === undefined) {
    const { css, selector, ...rest } = target;
    if (typeof target.ref === 'string') target = { ...target, kind: 'ref' };
    else if (typeof (selector ?? css) === 'string')
      target = { ...rest, kind: 'css', selector: selector ?? css };
    else if (typeof target.role === 'string') target = { ...target, kind: 'role' };
    else if (typeof target.text === 'string') target = { ...target, kind: 'text' };
    else if (typeof target.x === 'number' && typeof target.y === 'number')
      target = { ...target, kind: 'point' };
  }
  if (target.kind === 'ref' && typeof target.ref === 'string') {
    const extracted = extractBrowserRef(target.ref);
    if (extracted !== null) {
      if (OPENBOT_REF.test(extracted)) {
        target = {
          ...target,
          ref: extracted,
          revision: target.revision ?? Number(extracted.split(':', 1)[0]),
        };
      } else {
        target = { ...target, ref: extracted };
      }
    }
  }
  if (target.kind === 'role' && isRecord(target.name)) {
    const { name, exact } = target.name;
    target = { ...target, name, ...(exact === undefined ? {} : { exact }) };
  }
  return target;
}

function isAsciiDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function matchCssNth(selector: string): { selector: string; nth: string } | null {
  let searchFrom = 0;
  while (searchFrom < selector.length) {
    const marker = selector.indexOf('>>', searchFrom);
    if (marker < 0) return null;
    searchFrom = marker + 1;
    let index = marker + 2;
    while (index < selector.length && isWhitespace(selector.charAt(index))) index++;
    if (selector.slice(index, index + 4) !== 'nth=') continue;
    index += 4;
    const digitStart = index;
    while (index < selector.length && isAsciiDigit(selector.charAt(index))) index++;
    if (index === digitStart || index !== selector.length) continue;

    let whitespaceStart = marker;
    while (whitespaceStart > 0 && isWhitespace(selector.charAt(whitespaceStart - 1))) {
      whitespaceStart--;
    }
    const selectorEnd = Math.max(whitespaceStart, 1);
    if (selectorEnd > marker) continue;
    return {
      selector: selector.slice(0, selectorEnd),
      nth: selector.slice(digitStart, index),
    };
  }
  return null;
}

function repairTarget(value: unknown): RecordValue | undefined {
  const target = targetForm(value);
  if (target?.kind !== 'css' || typeof target.selector !== 'string' || target.nth !== undefined)
    return target;
  const nth = matchCssNth(target.selector.trim());
  return nth ? { ...target, selector: nth.selector, nth: Number(nth.nth) } : target;
}

function repairFields(tool: string, fields: RecordValue): RecordValue {
  let args: RecordValue = fields;
  if (tool === 'open' || tool === 'browser_navigate') {
    if (args.tabId !== undefined) {
      const { tabId: _tabId, ...rest } = args;
      args = rest;
    }
  }
  if (TARGET_TOOLS.has(tool) && args.target === undefined && args.ref !== undefined) {
    const { ref, ...rest } = args;
    args = { ...rest, target: ref };
  }
  for (const key of ['target', 'source', 'submitTarget']) {
    if (args[key] !== undefined) args = { ...args, [key]: repairTarget(args[key]) ?? args[key] };
  }
  const { targets } = args;
  if (Array.isArray(targets)) {
    args = { ...args, targets: targets.map((value) => repairTarget(value) ?? value) };
  } else if (isRecord(targets)) {
    args = {
      ...args,
      targets: Object.fromEntries(
        Object.entries(targets).map(([key, value]) => [key, repairTarget(value) ?? value]),
      ),
    };
  }
  if (
    (tool === 'type' || tool === 'fill') &&
    args.text === undefined &&
    typeof args.value === 'string'
  ) {
    const { value, ...rest } = args;
    args = { ...rest, text: value };
  }
  if (tool === 'select' && args.text === undefined && typeof args.value === 'string') {
    const { value, ...rest } = args;
    args = { ...rest, text: value };
  }
  if ((tool === 'type' || tool === 'fill') && args.mode === undefined) {
    const { replace, clear, ...rest } = args;
    const flag = typeof replace === 'boolean' ? replace : clear;
    if (typeof flag === 'boolean') args = { ...rest, mode: flag ? 'replace' : 'append' };
  }
  if (tool === 'wait_for' || tool === 'wait') {
    const { snapshot: _snapshot, state, condition, ...named } = args;
    const redundant = typeof condition === 'string' && named[condition] !== undefined;
    const rest = redundant || condition === undefined ? named : { ...named, condition };
    const mapped = typeof state === 'string' ? (WAIT_STATES[state] ?? state) : state;
    const keep =
      mapped !== undefined &&
      !(rest.target !== undefined && TARGET_WAIT_STATES.has(String(mapped)));
    args = { ...rest, ...(keep ? { state: mapped } : {}) };
  }
  if (tool === 'fill_fields' && Array.isArray(args.fields)) {
    const list = args.fields.map((field: unknown) => {
      if (!isRecord(field)) return field;
      let next: RecordValue = camelCaseKeys(field);
      if (next.text === undefined && typeof next.value === 'string') {
        const { value, ...rest } = next;
        next = { ...rest, text: value };
      }
      if (next.ref !== undefined) {
        const extracted = extractBrowserRef(next.ref);
        if (extracted !== null) next = { ...next, ref: extracted };
      } else if (next.target !== undefined) {
        const extracted = extractBrowserRef(next.target);
        if (extracted !== null) {
          const { target: _target, ...rest } = next;
          next = { ...rest, ref: extracted };
        }
      }
      return next;
    });
    args = { ...args, fields: list };
    if (args.revision === undefined) {
      const revisions = new Set(
        list.map((field) =>
          isRecord(field) && typeof field.ref === 'string'
            ? OPENBOT_REF.exec(field.ref)?.[1]
            : undefined,
        ),
      );
      const [only] = revisions;
      if (revisions.size === 1 && only !== undefined) args = { ...args, revision: Number(only) };
    }
  }
  return args;
}

function repairBrowserActAction(rawItem: unknown): unknown {
  if (!isRecord(rawItem)) return rawItem;
  const camel = camelCaseKeys(rawItem);
  const kind = typeof camel.kind === 'string' ? camel.kind : '';
  if (kind === 'submit_secret') return camel;
  const repaired = repairFields(kind, camel);
  if (isRecord(repaired.target)) {
    const { target, ...rest } = repaired;
    if (target.kind === 'ref' && typeof target.ref === 'string') {
      return { ...rest, ref: target.ref };
    }
    if (target.kind === 'css' && typeof target.selector === 'string') {
      return { ...rest, ref: target.selector };
    }
    return { ...rest, target };
  }
  return repaired;
}

function repairBrowserActArgs(args: RecordValue): RecordValue {
  if (!Array.isArray(args.actions) && typeof args.kind === 'string') {
    return { actions: [repairBrowserActAction(args)] };
  }
  if (!Array.isArray(args.actions)) return args;
  return { ...args, actions: args.actions.map(repairBrowserActAction) };
}

function repairBrowserSnapshotArgs(args: RecordValue): RecordValue {
  const candidate = args.selector ?? args.target ?? args.ref;
  if (candidate === undefined) return args;
  const target = repairTarget(candidate);
  const { target: _t, ref: _r, ...rest } = args;
  if (target?.kind === 'ref' && typeof target.ref === 'string') {
    return { ...rest, selector: target.ref };
  }
  if (target?.kind === 'css' && typeof target.selector === 'string') {
    return { ...rest, selector: target.selector };
  }
  return args;
}

export function repairBrowserToolInput(tool: string, value: unknown): { value: unknown } {
  if (!isRecord(value) || SECRET_TOOLS.has(tool)) return { value };
  let args = unwrapToolEnvelope(tool, value);
  args = camelCaseKeys(args);
  if (tool === 'browser_act') return { value: repairBrowserActArgs(args) };
  if (tool === 'browser_snapshot') return { value: repairBrowserSnapshotArgs(args) };
  return { value: repairFields(tool, args) };
}

const WHITESPACE_CHAR = /\s/u;
const TYPE_REPLACE_FLAGS = ['--replace=true', '--clear=true', '--replace', '--clear'] as const;
const FILL_APPEND_FLAGS = ['--replace=false', '--clear=false', '--append'] as const;

function isWhitespace(char: string): boolean {
  return char !== '' && WHITESPACE_CHAR.test(char);
}

function isLineTerminator(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

function skipWhitespace(line: string, start: number): number {
  let index = start;
  while (index < line.length && isWhitespace(line.charAt(index))) index++;
  return index;
}

function commandContentStart(line: string, verb: string): number | null {
  if (line.slice(0, verb.length).toLowerCase() !== verb) return null;
  if (!isWhitespace(line.charAt(verb.length))) return null;
  return skipWhitespace(line, verb.length);
}

function trailingFlagTextEnd(line: string, flags: readonly string[]): number | null {
  for (const flag of flags) {
    if (line.length < flag.length || line.slice(-flag.length).toLowerCase() !== flag) continue;
    const flagStart = line.length - flag.length;
    if (!isWhitespace(line.charAt(flagStart - 1))) continue;
    let textEnd = flagStart;
    while (textEnd > 0 && isWhitespace(line.charAt(textEnd - 1))) textEnd--;
    return textEnd;
  }
  return null;
}

function hasOddSlashRunBefore(line: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && line.charAt(i) === '\\'; i--) slashes++;
  return slashes % 2 === 1;
}

function quoteStartBarrier(
  line: string,
  from: number,
  close: number,
  quote: string,
): number | null {
  if (close < from || line.charAt(close) !== quote || hasOddSlashRunBefore(line, close)) {
    return null;
  }
  let barrier = -1;
  let slashes = 0;
  for (let i = from; i < close; i++) {
    const char = line.charAt(i);
    if (char === '\\') {
      slashes++;
      continue;
    }
    const unescapedQuote = char === quote && slashes % 2 === 0;
    const invalidEscape = isLineTerminator(char) && slashes % 2 === 1;
    if (unescapedQuote || invalidEscape) barrier = i;
    slashes = 0;
  }
  return barrier;
}

function hasLineTerminator(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (isLineTerminator(text.charAt(i))) return true;
  return false;
}

function canUseWhitespaceOnlyTarget(line: string, searchStart: number): boolean {
  let start = searchStart;
  while (start > 0 && isWhitespace(line.charAt(start - 1))) start--;
  for (let i = start + 1; i < searchStart - 1; i++) {
    if (!isLineTerminator(line.charAt(i))) return true;
  }
  return false;
}

function findTargetAndText(
  line: string,
  searchStart: number,
  textEnd: number,
  allowUnquoted: boolean,
): { target: string; text: string } | null {
  const close = textEnd - 1;
  if (close < searchStart) return null;
  const doubleQuoteBarrier = quoteStartBarrier(line, searchStart, close, '"');
  const singleQuoteBarrier = quoteStartBarrier(line, searchStart, close, "'");
  let unquotedStart = Number.POSITIVE_INFINITY;
  if (allowUnquoted) {
    let start = textEnd;
    while (start > 0 && !isWhitespace(line.charAt(start - 1))) start--;
    if (start < textEnd) unquotedStart = start;
  }

  const tokenStarts = (index: number): boolean => {
    const char = line.charAt(index);
    const startsQuoted =
      index < close &&
      ((char === '"' && doubleQuoteBarrier !== null && index >= doubleQuoteBarrier) ||
        (char === "'" && singleQuoteBarrier !== null && index >= singleQuoteBarrier));
    return startsQuoted || index === unquotedStart;
  };
  for (let i = searchStart + 1; i < textEnd; i++) {
    if (isWhitespace(line.charAt(i)) || !isWhitespace(line.charAt(i - 1))) continue;
    if (!tokenStarts(i)) continue;
    let targetEnd = i - 1;
    while (targetEnd > searchStart && isWhitespace(line.charAt(targetEnd - 1))) targetEnd--;
    const target = line.slice(searchStart, targetEnd);
    if (target === '') continue;
    if (hasLineTerminator(target)) break;
    return { target, text: line.slice(i, textEnd) };
  }
  if (
    canUseWhitespaceOnlyTarget(line, searchStart) &&
    !isWhitespace(line.charAt(searchStart)) &&
    tokenStarts(searchStart)
  ) {
    return { target: ' ', text: line.slice(searchStart, textEnd) };
  }
  return null;
}

function matchFlaggedTextCommand(
  line: string,
  verb: string,
  flags: readonly string[],
): { target: string; text: string } | null {
  const searchStart = commandContentStart(line, verb);
  if (searchStart === null) return null;
  const textEnd = trailingFlagTextEnd(line, flags);
  if (textEnd === null) return null;
  return findTargetAndText(line, searchStart, textEnd, true);
}

function matchSubmitTextCommand(
  line: string,
): { verb: string; target: string; text: string; submit: string } | null {
  for (const verb of ['fill', 'type', 'select']) {
    const searchStart = commandContentStart(line, verb);
    if (searchStart === null) continue;
    let textEnd = line.length;
    let submit = '';
    const flag = '--submit';
    if (line.length >= flag.length && line.slice(-flag.length).toLowerCase() === flag) {
      const flagStart = line.length - flag.length;
      if (isWhitespace(line.charAt(flagStart - 1))) {
        let suffixStart = flagStart;
        while (suffixStart > 0 && isWhitespace(line.charAt(suffixStart - 1))) suffixStart--;
        textEnd = suffixStart;
        submit = line.slice(suffixStart);
      }
    }
    const match = findTargetAndText(line, searchStart, textEnd, false);
    if (match !== null) return { verb, target: match.target, text: match.text, submit };
  }
  return null;
}

function matchPlainVerb(
  line: string,
  verbs: readonly string[],
): { verb: string; end: number } | null {
  for (const verb of verbs) {
    if (startsWithAsciiIgnoreCase(line, 0, verb)) {
      return { verb: line.slice(0, verb.length), end: verb.length };
    }
  }
  return null;
}

function matchOpenVerb(line: string): { verb: string; end: number } | null {
  const plain = matchPlainVerb(line, ['open', 'goto']);
  if (plain !== null) return plain;
  if (!startsWithAsciiIgnoreCase(line, 0, 'tab')) return null;
  let index = 'tab'.length;
  if (!isWhitespace(line.charAt(index))) return null;
  index = skipWhitespace(line, index);
  if (!startsWithAsciiIgnoreCase(line, index, 'new')) return null;
  const end = index + 'new'.length;
  return { verb: line.slice(0, end), end };
}

function hasLineTerminatorFrom(text: string, start: number): boolean {
  for (let index = start; index < text.length; index++) {
    if (isLineTerminator(text.charAt(index))) return true;
  }
  return false;
}

function whitespaceSeparatedCapture(line: string, start: number): string | null {
  if (!isWhitespace(line.charAt(start))) return null;
  const captureStart = skipWhitespace(line, start);
  if (captureStart < line.length) {
    return hasLineTerminatorFrom(line, captureStart) ? null : line.slice(captureStart);
  }
  if (line.length - start < 2) return null;
  const last = line.charAt(line.length - 1);
  return isLineTerminator(last) ? null : last;
}

function openCommandRest(line: string, start: number): { rest: string | undefined } | null {
  if (start === line.length) return { rest: undefined };
  const restStart = skipWhitespace(line, start);
  if (restStart === line.length) return { rest: '' };
  if (hasLineTerminatorFrom(line, restStart)) return null;
  return { rest: line.slice(restStart) };
}

function matchOpenCommand(
  line: string,
): { verb: string; url: string; rest: string | undefined } | null {
  const verb = matchOpenVerb(line);
  if (verb === null || !isWhitespace(line.charAt(verb.end))) return null;
  const urlStart = skipWhitespace(line, verb.end);
  if (urlStart === line.length) return null;
  let urlEnd = urlStart;
  while (urlEnd < line.length && !isWhitespace(line.charAt(urlEnd))) urlEnd++;
  const rest = openCommandRest(line, urlEnd);
  return rest === null
    ? null
    : { verb: verb.verb, url: line.slice(urlStart, urlEnd), rest: rest.rest };
}

function asciiCaseFold(char: string): string {
  if (char === 'ſ') return 's';
  const lower = char.toLowerCase();
  return lower.length === 1 ? lower : char;
}

function startsWithAsciiIgnoreCase(text: string, start: number, literal: string): boolean {
  if (start + literal.length > text.length) return false;
  for (let index = 0; index < literal.length; index++) {
    if (asciiCaseFold(text.charAt(start + index)) !== literal.charAt(index)) return false;
  }
  return true;
}

function isWordChar(char: string): boolean {
  return (
    (char >= 'a' && char <= 'z') ||
    (char >= 'A' && char <= 'Z') ||
    (char >= '0' && char <= '9') ||
    char === '_' ||
    char === 'ſ' ||
    char === 'K'
  );
}

function removeWaitTargetStateFlags(text: string): string {
  const parts: string[] = [];
  let index = 0;
  while (index < text.length) {
    if (!isWhitespace(text.charAt(index))) {
      let end = index + 1;
      while (end < text.length && !isWhitespace(text.charAt(end))) end++;
      parts.push(text.slice(index, end));
      index = end;
      continue;
    }
    const whitespaceEnd = skipWhitespace(text, index);
    const flag = startsWithAsciiIgnoreCase(text, whitespaceEnd, '--visible')
      ? '--visible'
      : startsWithAsciiIgnoreCase(text, whitespaceEnd, '--attached')
        ? '--attached'
        : null;
    const flagEnd = flag === null ? whitespaceEnd : whitespaceEnd + flag.length;
    if (flag !== null && (flagEnd === text.length || !isWordChar(text.charAt(flagEnd)))) {
      index = flagEnd;
      continue;
    }
    parts.push(text.slice(index, whitespaceEnd));
    index = whitespaceEnd;
  }
  return parts.join('');
}

function extractWaitTargetRef(text: string): string | null {
  let scanStart = text.charAt(0) === '-' ? 1 : 0;
  scanStart = skipWhitespace(text, scanStart);
  if (scanStart >= text.length || hasLineTerminatorFrom(text, scanStart)) return null;

  const markers: { start: number; ref: string }[] = [];
  for (
    let position = text.indexOf('[ref=', scanStart);
    position !== -1 && markers.length < 2;
    position = text.indexOf('[ref=', position + 1)
  ) {
    let index = position + '[ref='.length;
    if (text.charAt(index) !== 'e') continue;
    index++;
    const digitStart = index;
    while (index < text.length && isAsciiDigit(text.charAt(index))) index++;
    if (index > digitStart && text.charAt(index) === ']') {
      markers.push({ start: position, ref: text.slice(position + '[ref='.length, index) });
    }
  }
  const [first, second] = markers;
  if (first === undefined) return null;
  if (first.start !== scanStart) return first.ref;
  if (second !== undefined) return second.ref;

  const previous = text.charAt(first.start - 1);
  if (isWhitespace(previous) && !isLineTerminator(previous)) return first.ref;
  if (text.charAt(0) !== '-') return null;
  for (let index = 0; index < first.start; index++) {
    if (isLineTerminator(text.charAt(index))) return null;
  }
  return first.ref;
}

function cleanOwnWaitTarget(raw: string): string {
  const withoutStateFlags = removeWaitTargetStateFlags(raw);
  const extracted = extractWaitTargetRef(withoutStateFlags);
  const cleaned = extracted ?? withoutStateFlags.replace(/^@(e\d+)\b/u, '$1');
  return cleaned.trim();
}

function normalizeOwnBrowserLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed === '') return '';
  const openOrGoto = matchOpenCommand(trimmed);
  if (openOrGoto !== null) {
    const verb = openOrGoto.verb.toLowerCase() === 'tab new' ? 'tab new' : 'goto';
    const rest = (openOrGoto.rest ?? '')
      .replace(/(?:--tab(?:-id)?|-t)\s+\S+/giu, '')
      .replace(/\btab(?:_?id)?=\S+/giu, '')
      .trim();
    return rest === '' ? `${verb} ${openOrGoto.url}` : `${verb} ${openOrGoto.url} ${rest}`;
  }

  const waitVerb = matchPlainVerb(trimmed, ['wait_for', 'wait']);
  const waitTarget = waitVerb === null ? null : whitespaceSeparatedCapture(trimmed, waitVerb.end);
  if (waitTarget !== null) {
    return `wait ${cleanOwnWaitTarget(waitTarget)}`;
  }

  const typeReplace = matchFlaggedTextCommand(trimmed, 'type', TYPE_REPLACE_FLAGS);
  if (typeReplace !== null) {
    const target = normalizeOwnTarget(typeReplace.target);
    return `fill ${target} ${typeReplace.text}`;
  }

  const fillAppend = matchFlaggedTextCommand(trimmed, 'fill', FILL_APPEND_FLAGS);
  if (fillAppend !== null) {
    const target = normalizeOwnTarget(fillAppend.target);
    return `type ${target} ${fillAppend.text}`;
  }

  const targetVerb = matchPlainVerb(trimmed, [
    'click',
    'dblclick',
    'hover',
    'focus',
    'check',
    'uncheck',
    'scrollintoview',
  ]);
  const actionTarget =
    targetVerb === null ? null : whitespaceSeparatedCapture(trimmed, targetVerb.end);
  if (targetVerb !== null && actionTarget !== null) {
    return `${targetVerb.verb.toLowerCase()} ${normalizeOwnTarget(actionTarget)}`;
  }

  const fillOrType = matchSubmitTextCommand(trimmed);
  if (fillOrType !== null) {
    return `${fillOrType.verb} ${normalizeOwnTarget(fillOrType.target)} ${fillOrType.text}${fillOrType.submit}`;
  }

  return trimmed;
}

function normalizeOwnTarget(raw: string): string {
  const ref = extractBrowserRef(raw);
  if (ref !== null) return ref.startsWith('@') ? ref.slice(1) : ref;
  return raw.trim();
}

export function repairOwnBrowserCommands(raw: unknown): string {
  const lines = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string').flatMap((s) => s.split('\n'))
    : typeof raw === 'string'
      ? raw.split('\n')
      : [];
  return lines
    .map(normalizeOwnBrowserLine)
    .filter((line) => line !== '')
    .join('\n');
}

export function repairOwnBrowserToolParams(value: unknown): { commands: string } | null {
  if (!isRecord(value)) return null;
  const unwrapped = camelCaseKeys(unwrapToolEnvelope('user_computer_browser', value));
  const commands = repairOwnBrowserCommands(unwrapped.commands);
  return commands === '' ? null : { commands };
}
