import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_ROUTER_TOOLS,
  COMPUTER_REMOTE_TOOLS,
  MEMORY_VERIFY_NOTE,
  MEMORY_WRITE_CRITERION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { composeChiefSystemPrompt, coordinatorTurnState } from '../src/services/chief.js';
import { H, registerChiefHarness, relay } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

describe('chief envelope; PATCH /chief is gone', () => {
  test('memory tab = the team shared storage (GET teams/{id}/memories)', async () => {
    await relay('save_memory', {
      scope: 'team',
      file: '共用记忆',
      content: 'chief 与 thread 同源',
    });
    const res = await req(H.s.app, 'GET', `/api/teams/${H.teamId}/memories`);
    expect(res.status).toBe(200);
    const mems = (await res.json()) as { title: string }[];
    expect(mems.some((m) => m.title === '共用记忆.md')).toBe(true);
  });

  const promptDeps = () => ({
    db: H.s.db,
    hub: H.s.hub,
    machineHub: H.s.machineHub,
    user: H.s.user,
    skillsDir: H.s.skillsDir,
  });

  test('systemPrompt is one English text in a fixed tag order with the preferences snapshot last', () => {
    const prompt = composeChiefSystemPrompt(promptDeps(), H.teamId);
    expect(prompt.startsWith('You are the Coordinator')).toBe(true);
    const tags = [
      '<talking>',
      '<work>',
      '<interjections>',
      '<asking>',
      '<truth>',
      '<tools>',
      '<preferences>',
    ];
    const at = tags.map((tag) => prompt.indexOf(tag));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(prompt).toContain("Write every line in the language of the user's latest message");
    expect(prompt).not.toMatch(/[\u4e00-\u9fff]/);
    expect(prompt).not.toContain('## 章程');
    expect(prompt).toContain(MEMORY_VERIFY_NOTE);
  });

  test('systemPrompt carries no live data: tasks and the model go in the turn notes, projects in the projects tool', () => {
    H.s.db
      .update(projectTable)
      .set({ description: 'static site for the homepage' })
      .where(eq(projectTable.id, H.projectId))
      .run();
    const prompt = composeChiefSystemPrompt(promptDeps(), H.teamId);
    expect(prompt).not.toContain(H.projectId);
    expect(prompt).not.toContain('static site for the homepage');
    expect(prompt).not.toContain('Your model');
    const state = coordinatorTurnState(promptDeps(), H.teamId);
    expect(state).not.toContain('static site for the homepage');
    expect(state).toContain('Your model:');
    expect(state).toContain('Running tasks: none');
  });

  test('the old prompt rules live in the descriptions of the tools they govern', () => {
    const definition = (name: string) =>
      [...CHIEF_REMOTE_TOOLS, ...CHIEF_ROUTER_TOOLS, ...COMPUTER_REMOTE_TOOLS].find(
        (t) => t.name === name,
      )!;
    const tool = (name: string) => definition(name).description;
    expect(tool('create_todo')).toContain('You write no task text');
    expect(tool('create_todo')).toContain('search todos with query');
    expect(JSON.stringify(definition('create_todo').parameters)).toContain(
      'Any enabled model is accepted',
    );
    expect(tool('models')).toContain('any model on this list is valid for a task');
    expect(tool('create_todo')).toContain(
      'One message about several projects becomes one todo per project',
    );
    expect(tool('merge_builds')).toContain('only when the user explicitly instructed you to merge');
    expect(tool('archive_todos')).toContain('This is the only way to end a todo');
    expect(tool('delete_todos')).toContain(
      'only when the owner explicitly asks for permanent deletion',
    );
    expect(tool('notify_user')).toContain('[wake:settle]');
    expect(tool('message_thread')).toContain('in their own words');
    expect(tool('browser_act')).toContain('at most 3 retries in a turn');
    expect(tool('update_memory')).toContain(MEMORY_WRITE_CRITERION);
    const prompt = composeChiefSystemPrompt(promptDeps(), H.teamId);
    for (const moved of ['merge_builds', 'archive_todos', 'stealth', 'supersededBy']) {
      expect(prompt, moved).not.toContain(moved);
    }
  });

  test('systemPrompt is byte-identical when projects, tasks and the model change', () => {
    const before = composeChiefSystemPrompt(promptDeps(), H.teamId);
    H.s.db
      .update(projectTable)
      .set({ name: 'renamed', description: 'changed' })
      .where(eq(projectTable.id, H.projectId))
      .run();
    expect(composeChiefSystemPrompt(promptDeps(), H.teamId)).toBe(before);
  });
});
