import { describe, expect, test } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import { actionProposal, team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  refuseRestrictedTurnTool,
  restrictedTurnKind,
  turnForcesOutboundApproval,
} from '../src/services/coordinator/report-turn.js';

const MAIL_PROMPT = '[wake:mail] provenance=mail:msg-1\nnew mail';
const MEMORY_EDIT_PROMPT = '[wake:wake] provenance=memory-edit:edit-42\nedit note';
describe('report-turn restricted turn classification and tool guards', () => {
  test('classifies mail, memory-edit and user turns', () => {
    const db = openMemoryDb();

    expect(restrictedTurnKind(db, null)).toBeNull();
    expect(restrictedTurnKind(db, 'hello coordinator')).toBeNull();
    expect(restrictedTurnKind(db, MAIL_PROMPT)).toBe('mail');
    expect(restrictedTurnKind(db, MEMORY_EDIT_PROMPT)).toBe('memory-edit');
  });

  test('enforces allowed and disallowed tools per restricted turn kind including mail secrets, shell, and browser_act', () => {
    const db = openMemoryDb();

    expect(() => refuseRestrictedTurnTool(db, null, 'dispatch_task')).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, 'regular message', 'dispatch_task')).not.toThrow();

    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'memory_search', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'inspect_task', {})).not.toThrow();
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'connector_gmail', {})).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'memory_search', {
        actions: [{ kind: 'submit_secret' }],
      }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'browser_act', {
        actions: [null, 'noop', { kind: 'click' }],
      }),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MAIL_PROMPT, 'browser_act', {
        actions: [null, { kind: 'submit_secret' }],
      }),
    ).toThrowError(new HttpError(403, 'mail turn cannot call browser_act'));
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'secrets', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call secrets'),
    );
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'shell', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call shell'),
    );
    expect(() => refuseRestrictedTurnTool(db, MAIL_PROMPT, 'dispatch_task', {})).toThrowError(
      new HttpError(403, 'mail turn cannot call dispatch_task'),
    );

    expect(() =>
      refuseRestrictedTurnTool(db, MEMORY_EDIT_PROMPT, 'memory_write', {}),
    ).not.toThrow();
    expect(() =>
      refuseRestrictedTurnTool(db, MEMORY_EDIT_PROMPT, 'dispatch_task', {}),
    ).toThrowError(new HttpError(403, 'memory-edit turn cannot call dispatch_task'));
  });

  test('turnForcesOutboundApproval checks action-proposal provenance and untrustedTurn flags', () => {
    const db = openMemoryDb();
    db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: 1000 }).run();
    db.insert(actionProposal)
      .values([
        {
          id: 'prop-untrusted',
          teamId: 'team-1',
          actionId: 'a1',
          targetId: 't1',
          inputJson: JSON.stringify({ untrustedTurn: true }),
          inputHash: 'h1',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
        {
          id: 'prop-trusted',
          teamId: 'team-1',
          actionId: 'a2',
          targetId: 't2',
          inputJson: JSON.stringify({ untrustedTurn: false }),
          inputHash: 'h2',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
        {
          id: 'prop-bad-json',
          teamId: 'team-1',
          actionId: 'a3',
          targetId: 't3',
          inputJson: '{not-valid-json',
          inputHash: 'h3',
          status: 'pending',
          expiresAt: 9999,
          createdAt: 1000,
        },
      ])
      .run();

    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-untrusted\nhi'),
    ).toBe(true);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-trusted\nhi'),
    ).toBe(false);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:prop-bad-json\nhi'),
    ).toBe(true);
    expect(
      turnForcesOutboundApproval(db, '[wake:wake] provenance=action-proposal:missing-prop\nhi'),
    ).toBe(false);
    expect(turnForcesOutboundApproval(db, '[wake:wake] provenance=other:prop-untrusted\nhi')).toBe(
      false,
    );
  });
});
