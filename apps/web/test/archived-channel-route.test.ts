import { describe, expect, test } from 'vitest';
import { type ChiefRouteTarget, chiefRouteTarget } from '../src/coordinator/route-target.js';

const base = {
  live: true,
  channelId: null as string | null,
  channelThread: null,
  channelProjectArchived: false,
  channelOpening: false,
  channelOpenFailed: false,
  channelProjectMissing: false,
  pinnedThread: null,
  pinnedPending: false,
  pinnedMissing: false,
};

const channel = { id: 'chief-channel', projectId: 'proj-1', archived: false };
const archivedChannel = { id: 'chief-old', projectId: 'proj-old', archived: true };
const mainChannel = { id: 'chief-main', projectId: null, archived: false };

describe('a named channel never becomes the main Coordinator conversation', () => {
  test('a project route with its channel thread resolves to that channel', () => {
    expect(
      chiefRouteTarget({ ...base, channelId: 'proj-1', channelThread: channel }),
    ).toEqual<ChiefRouteTarget>({
      kind: 'channel',
      threadId: 'chief-channel',
      projectId: 'proj-1',
      archived: false,
    });
  });

  test('a project route whose project is archived and whose thread is gone stays that channel', () => {
    expect(
      chiefRouteTarget({
        ...base,
        channelId: 'proj-old',
        channelProjectArchived: true,
      }),
    ).toEqual<ChiefRouteTarget>({ kind: 'channel-archived', projectId: 'proj-old' });
  });

  test('a project route waiting for its channel shows loading, not main', () => {
    expect(
      chiefRouteTarget({ ...base, channelId: 'proj-1', channelOpening: true }).kind,
    ).toBe('pending');
  });

  test('a project route whose project is gone is unavailable, not main', () => {
    expect(
      chiefRouteTarget({
        ...base,
        channelId: 'proj-1',
        channelProjectMissing: true,
      }).kind,
    ).toBe('missing');
  });

  test('a project route whose channel failed to open offers a retry instead of saying it does not exist', () => {
    expect(
      chiefRouteTarget({
        ...base,
        channelId: 'proj-1',
        channelOpenFailed: true,
      }).kind,
    ).toBe('failed');
  });

  test('no project route and no resolved thread is the main conversation', () => {
    expect(chiefRouteTarget({ ...base })).toEqual<ChiefRouteTarget>({ kind: 'main' });
    expect(
      chiefRouteTarget({ ...base, pinnedThread: mainChannel }),
    ).toEqual<ChiefRouteTarget>({
      kind: 'channel',
      threadId: 'chief-main',
      projectId: null,
      archived: false,
    });
  });

  test('a pinned channel deep link resolves to that channel, archived or not', () => {
    expect(chiefRouteTarget({ ...base, pinnedThread: channel })).toEqual<ChiefRouteTarget>({
      kind: 'channel',
      threadId: 'chief-channel',
      projectId: 'proj-1',
      archived: false,
    });
    expect(
      chiefRouteTarget({ ...base, pinnedThread: archivedChannel, pinnedMissing: false }),
    ).toEqual<ChiefRouteTarget>({
      kind: 'channel',
      threadId: 'chief-old',
      projectId: 'proj-old',
      archived: true,
    });
  });

  test('a pinned deep link still resolving is loading, and a dead one is unavailable', () => {
    expect(chiefRouteTarget({ ...base, pinnedPending: true }).kind).toBe('pending');
    expect(chiefRouteTarget({ ...base, pinnedMissing: true }).kind).toBe('missing');
  });

  test('every named-channel state is never main', () => {
    for (const channelId of ['proj-1', 'proj-old']) {
      for (const channelThread of [null, channel, archivedChannel]) {
        for (const channelProjectArchived of [false, true]) {
          for (const channelOpening of [false, true]) {
            for (const channelOpenFailed of [false, true]) {
              for (const channelProjectMissing of [false, true]) {
                const target = chiefRouteTarget({
                  ...base,
                  channelId,
                  channelThread,
                  channelProjectArchived,
                  channelOpening,
                  channelOpenFailed,
                  channelProjectMissing,
                });
                expect(target.kind, `${channelId} ${JSON.stringify(channelThread)}`).not.toBe('main');
              }
            }
          }
        }
      }
    }
  });
});
