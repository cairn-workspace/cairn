import { afterEach, describe, expect, test } from 'vitest';
import { HttpError } from '../src/lib/errors.js';
import { refuseRestrictedTurnTool, restrictedTurnKind } from '../src/services/report-turn.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

const MAIL_PROMPT = '[wake:mail] provenance=mail:msg-1\nnew mail';
const MEMORY_EDIT_PROMPT = '[wake:wake] provenance=memory-edit:edit-42\nedit note';
const REPORT_PROMPT =
  '[wake:settle] provenance=report:todo-7\nReport todo=todo-7 build=build-1 attachment=att-1 thread=thread-1 origin=none\nGate todo=todo-7 build=build-1 phase=done attempt=0';

describe('report-turn restricted turn classification and tool guards', () => {
  test('classifies mail, memory-edit, report, mixed-person report, and user turns', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    expect(restrictedTurnKind(s.db, null)).toBeNull();
    expect(restrictedTurnKind(s.db, 'hello coordinator')).toBeNull();
    expect(restrictedTurnKind(s.db, MAIL_PROMPT)).toBe('mail');
    expect(restrictedTurnKind(s.db, MEMORY_EDIT_PROMPT)).toBe('memory-edit');
    expect(restrictedTurnKind(s.db, REPORT_PROMPT)).toBe('report');
    expect(restrictedTurnKind(s.db, REPORT_PROMPT, ['owner-msg-1'])).toBeNull();
  });

  test('enforces allowed and disallowed tools per restricted turn kind', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    expect(() => refuseRestrictedTurnTool(s.db, null, 'dispatch_task')).not.toThrow();
    expect(() => refuseRestrictedTurnTool(s.db, 'regular message', 'dispatch_task')).not.toThrow();

    expect(() => refuseRestrictedTurnTool(s.db, MAIL_PROMPT, 'memory_search', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(s.db, MAIL_PROMPT, 'dispatch_task', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call dispatch_task'),
    );

    expect(() =>
      refuseRestrictedTurnTool(s.db, MEMORY_EDIT_PROMPT, 'memory_write', {}),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(s.db, MEMORY_EDIT_PROMPT, 'dispatch_task', {}),
    ).toThrowError(new HttpError(403, 'memory-edit turn cannot call dispatch_task'));

    expect(() => refuseRestrictedTurnTool(s.db, REPORT_PROMPT, 'todos', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(s.db, REPORT_PROMPT, 'dispatch_task', {})).toThrowError(
      new HttpError(403, 'report turn cannot call dispatch_task'),
    );
    expect(() =>
      refuseRestrictedTurnTool(s.db, REPORT_PROMPT, 'dispatch_task', {}, ['owner-msg-1']),
    ).not.toThrow();
  });
});
