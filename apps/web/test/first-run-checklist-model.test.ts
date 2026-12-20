import { expect, test } from 'vitest';
import {
  canSelectSetupStep,
  coordinatorCanAnswer,
  firstRunSteps,
  holdFirstRunFrame,
  modelSides,
  modelSourceCount,
  modelsConfirmed,
  nextOpenStep,
  resolvedSetupStep,
  projectCreationBlocked,
  resolveLiveSetupStep,
  setupOpenStep,
  setupShown,
} from '../src/board/first-run-checklist-model.js';

const both = { coordinator: true, tasks: true };
const tasksOnly = { coordinator: false, tasks: true };
const none = { coordinator: false, tasks: false };

test('the models step needs a model on both sides, not just any model source', () => {
  expect(firstRunSteps({ models: tasksOnly, machinesReady: 1 })?.map((s) => [s.id, s.done])).toEqual([
    ['models', false],
    ['machine', true],
  ]);
  expect(firstRunSteps({ models: both, machinesReady: 1 })?.every((s) => s.done)).toBe(true);
});

test('a Coordinator that can answer needs no model notice, even with no 常用模型 set', () => {
  const coordinatorOnly = { coordinator: true, tasks: false };
  expect(
    firstRunSteps({ models: coordinatorOnly, machinesReady: 1 })?.map((s) => [s.id, s.done]),
  ).toEqual([
    ['models', true],
    ['machine', true],
  ]);
  expect(
    resolveLiveSetupStep({
      live: true,
      connected: true,
      anyError: false,
      models: coordinatorOnly,
      machinesReady: 1,
    }),
  ).toBeNull();
});

test('the composer chip names models before an offline Runner', () => {
  expect(nextOpenStep(firstRunSteps({ models: tasksOnly, machinesReady: 0 }))).toBe('models');
  expect(nextOpenStep(firstRunSteps({ models: both, machinesReady: 0 }))).toBe('machine');
  expect(nextOpenStep(firstRunSteps({ models: both, machinesReady: 1 }))).toBeNull();
});

test('while any fact is still loading nothing is named', () => {
  expect(firstRunSteps({ models: undefined, machinesReady: 1 })).toBeNull();
  expect(firstRunSteps({ models: both, machinesReady: undefined })).toBeNull();
});

test('model sides come from whether the Coordinator can answer and whether any source exists', () => {
  expect(modelSides(false, 1)).toEqual(tasksOnly);
  expect(modelSides(true, 0)).toEqual({ coordinator: true, tasks: false });
  expect(modelSides(undefined, 1)).toBeUndefined();
  expect(modelSides(true, undefined)).toBeUndefined();
});

test('the Coordinator needs a routing facade with a model to answer', () => {
  expect(coordinatorCanAnswer(undefined)).toBeUndefined();
  const base = { chief: {}, watches: [], wakes: [], context: null };
  expect(coordinatorCanAnswer({ ...base, agentActor: null } as never)).toBe(false);
  expect(coordinatorCanAnswer({ ...base, agentActor: { modelId: null } } as never)).toBe(false);
  expect(coordinatorCanAnswer({ ...base, agentActor: { modelId: 'm' } } as never)).toBe(true);
});

test('every runnable model source counts, a runner ACP agent such as Doubao included', () => {
  const models = [{ id: 'm', name: 'm' }];
  const doubao = { runtime: 'acp', provider: 'acp:doubao', runnable: true, models };
  expect(modelSourceCount([doubao])).toBe(1);
  const apiKey = { runtime: 'pi', provider: 'p1', runnable: true, models };
  expect(modelSourceCount([apiKey])).toBe(1);
  expect(modelSourceCount([{ ...doubao, runnable: false }])).toBe(0);
  expect(modelSourceCount([{ ...doubao, models: [] }])).toBe(0);
  expect(modelSourceCount(undefined)).toBeUndefined();
});

test('models are confirmed once the coordinator rule is stored; tasks follow it', () => {
  const rule = (use: string) => ({ use }) as never;
  expect(modelsConfirmed({ rules: [], policies: [] })).toBe(false);
  expect(modelsConfirmed({ rules: [rule('session'), rule('review')], policies: [] })).toBe(false);
  expect(modelsConfirmed({ rules: [rule('coordinator')], policies: [] })).toBe(true);
});

test('the setup page opens the models step first, then confirm, then nothing', () => {
  expect(setupOpenStep({ models: tasksOnly, confirmed: true })).toBe('models');
  expect(setupOpenStep({ models: both, confirmed: false })).toBe('confirm');
  expect(setupOpenStep({ models: both, confirmed: true })).toBeNull();
});

test('the setup page shows for a team with no projects until both steps are done or skipped', () => {
  const progress = { models: none, confirmed: false };
  const base = { projects: 0, progress };
  expect(setupShown(base)).toBe(true);
  expect(setupShown({ ...base, skipped: true })).toBe(false);
  expect(setupShown({ ...base, skipped: true, macPending: true })).toBe(true);
  expect(
    holdFirstRunFrame({
      setupHome: true,
      decision: undefined,
      projects: 0,
      remembered: true,
      failed: false,
      skipped: true,
    }),
  ).toBe(false);
  expect(setupShown({ ...base, projects: 1 })).toBe(false);
  expect(setupShown({ ...base, projects: undefined })).toBeUndefined();
  expect(setupShown({ ...base, progress: undefined })).toBeUndefined();
  const done = { models: both, confirmed: true };
  expect(setupShown({ ...base, progress: { models: both, confirmed: false } })).toBe(true);
  expect(setupShown({ ...base, progress: done })).toBe(false);
});

test('creating the first project is blocked until both steps are done; later projects never are', () => {
  const open = { models: both, confirmed: false };
  const done = { models: both, confirmed: true };
  expect(projectCreationBlocked({ projects: 0, progress: open })).toBe(true);
  expect(projectCreationBlocked({ projects: 0, progress: done })).toBe(false);
  expect(projectCreationBlocked({ projects: 2, progress: open })).toBe(false);
  expect(projectCreationBlocked({ projects: undefined, progress: open })).toBe(false);
  expect(projectCreationBlocked({ projects: 0, progress: undefined })).toBe(false);
});

test('skipping first-run setup unblocks creating the first project', () => {
  const step1 = { models: none, confirmed: false };
  const step2 = { models: both, confirmed: false };
  expect(projectCreationBlocked({ projects: 0, progress: step1, skipped: true })).toBe(false);
  expect(projectCreationBlocked({ projects: 0, progress: step2, skipped: true })).toBe(false);
  expect(projectCreationBlocked({ projects: 0, progress: step2, skipped: false })).toBe(true);
});

test('never reports a missing-model setup step while disconnected or when setup queries failed', () => {
  expect(
    resolveLiveSetupStep({
      live: true,
      connected: false,
      anyError: false,
      models: none,
      machinesReady: 0,
    }),
  ).toBeNull();
  expect(
    resolveLiveSetupStep({
      live: true,
      connected: true,
      anyError: true,
      models: none,
      machinesReady: 0,
    }),
  ).toBeNull();
  expect(
    resolveLiveSetupStep({
      live: true,
      connected: true,
      anyError: false,
      models: none,
      machinesReady: 1,
    }),
  ).toEqual({ next: 'models', models: none });
});

test('a Mac that still lacks a permission gets a third step after the model steps, and never blocks the first project', () => {
  const done = { models: both, confirmed: true, macPending: true };
  expect(resolvedSetupStep(done)).toBe('mac');
  expect(resolvedSetupStep({ ...done, macPending: false })).toBeNull();
  expect(resolvedSetupStep({ ...done, confirmed: false })).toBe('confirm');
  expect(setupShown({ projects: 0, progress: done })).toBe(true);
  expect(projectCreationBlocked({ projects: 0, progress: done })).toBe(false);
  expect(canSelectSetupStep('mac', 'confirm', { ...done, confirmed: false }, false)).toBe(false);
  expect(canSelectSetupStep('models', 'mac', done, false)).toBe(false);
});

test('a second Mac joining a set-up team sees the permission step alone, an updated install does not', () => {
  expect(setupShown({ projects: 3, progress: undefined, macPending: true })).toBe(true);
  expect(setupShown({ projects: 3, progress: undefined, macPending: false })).toBe(false);
  expect(setupShown({ projects: 3, progress: undefined })).toBe(false);
});
