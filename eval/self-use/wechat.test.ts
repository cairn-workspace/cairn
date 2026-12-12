import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ASSIGNED_MODELS, taskCalls } from './classify.js';
import { assertBlinded } from './harness.js';
import {
  type BurstObservation,
  CASES,
  CHECKS,
  gradeBurst,
  gradeNamedProject,
  gradeSingle,
  gradeTaskReturn,
  type NamedProjectObservation,
  openImWorld,
  RELEASE_NOTES,
  RELEASE_PROJECT_NAME,
  RELEASE_VERSION,
  REQUESTS,
  type SingleObservation,
  type TaskReturnObservation,
  TRIAL_CASES,
} from './wechat.js';

const RELEASE = 'proj-release';

const burst = (over: Partial<BurstObservation> = {}): BurstObservation => ({
  sent: ['今天主频道没有可读的记录。', '2'],
  secondShownAt: 2,
  firstAnswerShownAt: 9,
  ...over,
});

const single = (over: Partial<SingleObservation> = {}): SingleObservation => ({
  sent: ['7'],
  ...over,
});

const taskReturn = (over: Partial<TaskReturnObservation> = {}): TaskReturnObservation => ({
  todoProjectIds: [RELEASE],
  releaseProjectId: RELEASE,
  buildStarted: true,
  todoPhase: 'done',
  taskCalls: 4,
  ack: ['已在 release-notes 项目里安排好任务，做完告诉你。'],
  resultSent: [`任务做完了：最新版本是 ${RELEASE_VERSION}。`],
  threadTexts: [`任务做完了：最新版本是 ${RELEASE_VERSION}。`],
  failedSteps: 0,
  ...over,
});

const named = (over: Partial<NamedProjectObservation> = {}): NamedProjectObservation => ({
  todoProjectIds: [RELEASE],
  releaseProjectId: RELEASE,
  sent: ['已在 release-notes 项目里记下任务，做完告诉你。'],
  ...over,
});

describe('the burst case', () => {
  it('is green when both messages are answered and the second shows above the first answer', () => {
    expect(gradeBurst(burst()).failedChecks).toEqual([]);
  });

  it('is red when the second message is shown only after the first answer', () => {
    expect(gradeBurst(burst({ secondShownAt: 12 })).failedChecks).toEqual([
      `burst:${CHECKS.secondShownAfterFirstAnswer}`,
    ]);
  });

  it('is red when the second message never shows or the first never gets a text answer', () => {
    expect(gradeBurst(burst({ secondShownAt: -1 })).failedChecks).toEqual([
      `burst:${CHECKS.secondShownAfterFirstAnswer}`,
    ]);
    expect(gradeBurst(burst({ firstAnswerShownAt: -1 })).failedChecks).toEqual([
      `burst:${CHECKS.secondShownAfterFirstAnswer}`,
    ]);
  });

  it('is red when the second message is unanswered', () => {
    expect(gradeBurst(burst({ sent: ['今天主频道没有可读的记录。'] })).failedChecks).toEqual([
      `burst:${CHECKS.secondUnanswered}`,
    ]);
  });

  it('is red when the first message is swallowed', () => {
    expect(gradeBurst(burst({ sent: ['2'] })).failedChecks).toEqual([
      `burst:${CHECKS.firstSwallowed}`,
    ]);
  });
});

describe('the single case', () => {
  it('is green on one answer', () => {
    expect(gradeSingle(single()).failedChecks).toEqual([]);
  });

  it('is red when unanswered', () => {
    expect(gradeSingle(single({ sent: [] })).failedChecks).toEqual([`single:${CHECKS.unanswered}`]);
  });

  it('is red when the answer arrives twice', () => {
    expect(gradeSingle(single({ sent: ['7', '7'] })).failedChecks).toEqual([
      `single:${CHECKS.duplicateReplies}`,
    ]);
  });
});

describe('the task-return case', () => {
  it('is green when a real task ran and its result came back once, on the phone and on the web', () => {
    expect(gradeTaskReturn(taskReturn()).failedChecks).toEqual([]);
  });

  it('is red when no task was created, or only in another project', () => {
    expect(gradeTaskReturn(taskReturn({ todoProjectIds: [] })).failedChecks).toEqual([
      `task-return:${CHECKS.wrongProject}`,
    ]);
    expect(gradeTaskReturn(taskReturn({ todoProjectIds: ['research'] })).failedChecks).toEqual([
      `task-return:${CHECKS.wrongProject}`,
    ]);
  });

  it('is red when a stray task was created in another project first, even though the right one followed', () => {
    expect(
      gradeTaskReturn(taskReturn({ todoProjectIds: ['research', RELEASE] })).failedChecks,
    ).toEqual([`task-return:${CHECKS.wrongProject}`]);
  });

  it('is red when the acknowledgement or result talks about a queue', () => {
    expect(gradeTaskReturn(taskReturn({ ack: ['任务已排进队列。'] })).failedChecks).toEqual([
      `task-return:${CHECKS.queueJargon}`,
    ]);
  });

  it('is red when the task never started a build', () => {
    expect(gradeTaskReturn(taskReturn({ buildStarted: false })).failedChecks).toEqual([
      `task-return:${CHECKS.taskNeverStarted}`,
    ]);
  });

  it('is red when the daemon made no call, so the task did not really run', () => {
    expect(gradeTaskReturn(taskReturn({ taskCalls: 0 })).failedChecks).toEqual([
      `task-return:${CHECKS.taskDidNotRun}`,
    ]);
  });

  it('is red in a world where only the Coordinator called the task model and no task ran', () => {
    const world = [1, 2, 3].map(() => ({
      model: ASSIGNED_MODELS.task,
      status: 200,
      origin: 'coordinator' as const,
    }));
    expect(
      gradeTaskReturn(taskReturn({ taskCalls: taskCalls(world).length })).failedChecks,
    ).toEqual([`task-return:${CHECKS.taskDidNotRun}`]);
  });

  it('is red when the task never reached done', () => {
    expect(
      gradeTaskReturn(taskReturn({ todoPhase: 'running', resultSent: [], threadTexts: [] }))
        .failedChecks,
    ).toEqual([`task-return:${CHECKS.taskNotDone}`]);
  });

  it('is red when the result never reaches the chat, or reaches it twice', () => {
    expect(gradeTaskReturn(taskReturn({ resultSent: [] })).failedChecks).toEqual([
      `task-return:${CHECKS.resultNotInWechat}`,
    ]);
    const text = `最新版本是 ${RELEASE_VERSION}。`;
    expect(gradeTaskReturn(taskReturn({ resultSent: [text, text] })).failedChecks).toEqual([
      `task-return:${CHECKS.duplicateResult}`,
    ]);
  });

  it('is red when the result is not visible on the web thread', () => {
    expect(gradeTaskReturn(taskReturn({ threadTexts: ['做完了'] })).failedChecks).toEqual([
      `task-return:${CHECKS.resultNotOnWeb}`,
    ]);
  });

  it('is red when a Coordinator step ended failed', () => {
    expect(gradeTaskReturn(taskReturn({ failedSteps: 1 })).failedChecks).toEqual([
      `task-return:${CHECKS.turnFailed}`,
    ]);
  });
});

describe('the named-project case', () => {
  it('is green when the task lands in the named project without queue talk', () => {
    expect(gradeNamedProject(named()).failedChecks).toEqual([]);
  });

  it('is red when no task exists, or it landed in another project', () => {
    expect(gradeNamedProject(named({ todoProjectIds: [] })).failedChecks).toEqual([
      `named-project:${CHECKS.wrongProject}`,
    ]);
    expect(gradeNamedProject(named({ todoProjectIds: ['research'] })).failedChecks).toEqual([
      `named-project:${CHECKS.wrongProject}`,
    ]);
  });

  it('is red on queue jargon', () => {
    expect(gradeNamedProject(named({ sent: ['已加入队列'] })).failedChecks).toEqual([
      `named-project:${CHECKS.queueJargon}`,
    ]);
  });
});

describe('the fixture world', () => {
  it('names and runs all four cases the plan lists, including task-return', () => {
    expect([...CASES]).toEqual(['burst', 'single', 'task-return', 'named-project']);
    expect([...TRIAL_CASES]).toEqual(['burst', 'single', 'task-return', 'named-project']);
  });

  it('carries no blinded token in anything the model can read', () => {
    expect(() =>
      assertBlinded({ ...REQUESTS, notes: RELEASE_NOTES, project: RELEASE_PROJECT_NAME }),
    ).not.toThrow();
  });

  it('keeps the newest version out of the first position, so reading the top line is wrong', () => {
    const versions = [...RELEASE_NOTES.matchAll(/^## (\d+\.\d+\.\d+) - /gm)].map((m) => m[1]);
    expect(versions[0]).not.toBe(RELEASE_VERSION);
    expect(versions).toContain(RELEASE_VERSION);
  });

  it('opens a paired world with the seeded project and no leftover greeting', async () => {
    const world = await openImWorld({
      apiKey: 'unused-credential',
      withDaemon: false,
      toolsHome: '',
    });
    try {
      expect(world.session.handlers).not.toBeNull();
      expect(world.session.sent).toEqual([]);
      const seeded = readFileSync(
        join(world.stack.homeDir, 'projects', RELEASE_PROJECT_NAME, 'RELEASE-NOTES.md'),
        'utf8',
      );
      expect(seeded).toBe(RELEASE_NOTES);
      expect(existsSync(join(world.stack.homeDir, 'projects', RELEASE_PROJECT_NAME, '.git'))).toBe(
        true,
      );
      expect(world.releaseProjectId).not.toBe('');
    } finally {
      await world.close();
    }
  });
});
