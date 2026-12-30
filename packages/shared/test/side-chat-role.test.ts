import { describe, expect, it } from 'vitest';
import { SIDE_CHAT_ROLE_PROFILE } from '../src/roles/side-chat.js';

describe('SIDE_CHAT_ROLE_PROFILE', () => {
  it('defines a frozen read-only bounded side-chat role profile', () => {
    expect(Object.isFrozen(SIDE_CHAT_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(SIDE_CHAT_ROLE_PROFILE.allowedTrustTiers)).toBe(true);
    expect(SIDE_CHAT_ROLE_PROFILE.role).toBe('side_chat');
    expect(SIDE_CHAT_ROLE_PROFILE.label).toBe('Side Chat (/btw)');
    expect(SIDE_CHAT_ROLE_PROFILE.canWriteWorkspace).toBe(false);
    expect(SIDE_CHAT_ROLE_PROFILE.canDispatchTasks).toBe(false);
    expect(SIDE_CHAT_ROLE_PROFILE.canAskOwner).toBe(false);
    expect(SIDE_CHAT_ROLE_PROFILE.canMutateDurableState).toBe(false);
    expect(SIDE_CHAT_ROLE_PROFILE.allowedTrustTiers).toEqual(['read_only']);
    expect(SIDE_CHAT_ROLE_PROFILE.maxTurns).toBe(4);
  });
});
