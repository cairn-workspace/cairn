import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RealStack } from './run-golden-cli.mts';
import type { StandInAgent, StandInPrompt, StandIns } from './stand-ins.mts';

/**
 * Short cases: one owner message to the Coordinator, sent into a prepared state. Each comes from a
 * failure the owner met; `source` says when, and which words are the owner's own.
 * Every task runs on a stand-in, so only the Coordinator uses a model.
 */

const REPO = join(import.meta.dirname, '../..');
const PICTURES = [
  'site/public/eval-sessions/attachments/G01/BLwvBR3EbZQvVAraBL1tu.png',
  'site/public/eval-sessions/attachments/G01/tzQBtnSb-LpaxIgvpypm1.png',
  'site/public/img/share-zh.png',
];
/** In the order they are attached. The message names them in another order, so only looking tells which is which. */
const UNRELATED_PICTURES = [
  'eval/golden/pictures/export-error.png',
  'eval/golden/pictures/price-runs-over-its-card.png',
  'eval/golden/pictures/login-button-out-of-its-box.png',
];

export interface TaskRow {
  id: string;
  projectId: string | null;
  projectName: string | null;
  title: string;
  spec: string;
  phase: string;
  archived: boolean;
  latestBuildId: string | null;
  sourceTodo: string | null;
  supersededBy: string | null;
  /** Their names, in the order the owner attached them: `screenshot-1.png` and so on. */
  pictures: string[];
}

export interface WorkerRow {
  id: string;
  /** The agent's own name for this session, as its stand-in logs it. */
  runtimeSessionId: string | null;
  /** The computer the Worker session is sent to. */
  machineName: string | null;
  provider: string;
  status: string;
  runEpoch: number;
  /** What was sent to this Worker after its start, also while it waits for the Worker's next turn. */
  messages: string[];
}

export interface TeamState {
  tasks: TaskRow[];
  workers: WorkerRow[];
}

/** What a case is judged on. The path the Coordinator took is recorded next to it, not judged. */
export interface Outcome {
  before: TeamState;
  after: TeamState;
  /** What the owner can read after the message: the answer, and the text of new question cards. */
  said: string;
  /** Prompts the stand-ins got after the message, by stand-in. */
  received: Record<string, Array<Pick<StandInPrompt, 'sessionId' | 'text'>>>;
}

interface Opening {
  projectId?: string;
  threadId?: string;
}

export interface DispatchCase {
  id: string;
  title: string;
  source: string;
  agents: StandInAgent[];
  /** Brings the team into the state the message arrives in. */
  prepare(stack: RealStack, standIns: StandIns): Promise<Opening>;
  text: string;
  pictures?: readonly string[];
  grade(outcome: Outcome): Record<string, boolean>;
}

const MONTH_USED_UP =
  '本月额度已用完。升级到标准套餐畅享更多额度。[升级正式订阅](https://www.doubao.com/member/subscription?source=cli)';

const DOUBAO: StandInAgent = {
  id: 'doubao',
  models: [
    { id: 'kimi-k3.2', name: 'K3.2' },
    { id: 'deepseek-v4.1', name: 'V4.1' },
  ],
};
const GEMINI: StandInAgent = { id: 'gemini', models: [{ id: 'gemini-pro', name: 'Gemini Pro' }] };
const SONNET: StandInAgent = {
  id: 'sonnet',
  models: [{ id: 'claude-sonnet-5.5', name: 'Claude Sonnet 5.5' }],
};
const NEON: StandInAgent = { id: 'neon', models: [{ id: 'neon', name: 'Orchestrator (Neon)' }] };

const modelsOf = (agents: readonly StandInAgent[]) =>
  agents.flatMap(({ id, models }) =>
    models.map((model) => ({ provider: `acp:${id}`, modelId: model.id, thinkingLevel: null })),
  );

function setFavorites(stack: RealStack, agents: readonly StandInAgent[]): void {
  stack.sqlRun(
    `INSERT INTO team_top_models (teamId, models, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(teamId) DO UPDATE SET models = excluded.models, updatedAt = excluded.updatedAt`,
    stack.teamId,
    JSON.stringify(modelsOf(agents)),
    Date.now(),
  );
}

async function until(label: string, done: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`the case could not be prepared: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function openProject(stack: RealStack): Promise<Required<Opening>> {
  const project = await stack.api<{ id: string }>('POST', `/api/teams/${stack.teamId}/projects`, {
    name: 'Cairn',
    repoKind: 'local',
    localPath: stack.repoDir,
    baseBranch: 'main',
  });
  const projectId = project.data.id;
  const channel = await stack.api<{ id: string }>(
    'POST',
    `/api/teams/${stack.teamId}/chief/channels/${projectId}`,
    {},
  );
  return { projectId, threadId: channel.data.id };
}

async function importDoubao(stack: RealStack): Promise<void> {
  const accounts = `/api/teams/${stack.teamId}/machines/${stack.primaryMachineId}/accounts`;
  await stack.api('POST', `${accounts}/doubao/login`, { mode: 'import' });
  let signedIn = false;
  const deadline = Date.now() + 20_000;
  while (!signedIn && Date.now() < deadline) {
    const res = await stack.api<{
      accounts: Record<string, { activeAccountId: string | null }>;
    }>('GET', accounts);
    signedIn = Boolean(res.data.accounts.doubao?.activeAccountId);
    if (!signedIn) await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!signedIn) throw new Error('the case could not be prepared: Doubao is not signed in');
}

/** Starts a real Worker for a task of the owner's, and waits until it is in the wanted state. */
async function startTask(
  stack: RealStack,
  opening: Required<Opening>,
  task: { id: string; title: string; spec: string; agent: StandInAgent; until: string },
): Promise<string> {
  setFavorites(stack, [task.agent]);
  const started = await stack.api<{ workerSessionId: string }>('POST', '/api/oar/worker-sessions', {
    prompt: task.spec,
    projectId: opening.projectId,
  });
  const sessionId = started.data.workerSessionId;
  stack.sqlRun(
    `INSERT INTO todo (id, teamId, projectId, seqNum, title, spec, phase, phaseAt, latestBuildId, v)
     VALUES (?, ?, ?, (SELECT coalesce(max(seqNum), 0) + 1 FROM todo), ?, ?, 'building', ?, ?, 1)`,
    task.id,
    stack.teamId,
    opening.projectId,
    task.title,
    task.spec,
    Date.now(),
    sessionId,
  );
  // A question of this Worker then shows up in the conversation the message is sent to.
  if (task.until === 'waiting_question') {
    stack.sqlRun(
      'UPDATE session SET parent_chief_thread_id = ? WHERE id = ?',
      opening.threadId,
      sessionId,
    );
  }
  await until(`${task.title} is ${task.until}`, () => {
    const row = stack.sql<{ status: string }>('SELECT status FROM session WHERE id = ?', sessionId);
    return row[0]?.status === task.until;
  });
  return sessionId;
}

/**
 * An earlier exchange of this conversation: the message is really sent, and a stand-in answers it as
 * the Coordinator. The owner then moves on to the model under test, which gets the exchange handed over.
 */
async function playEarlierTurn(
  stack: RealStack,
  standIns: StandIns,
  opening: Required<Opening>,
  { by, text, answer }: { by: StandInAgent; text: string; answer: string },
): Promise<void> {
  const route = `/api/teams/${stack.teamId}/routing-rules/coordinator`;
  const underTest = { ...stack.coordinatorModel, machineId: stack.primaryMachineId };
  const change = async (model: Record<string, string>) => {
    const { status, data } = await stack.api('PATCH', route, model);
    if (status !== 200) throw new Error(`could not change the Coordinator's model: ${JSON.stringify(data)}`);
  };
  standIns.setRules(by.id, [{ say: answer }]);
  await change({ ...underTest, provider: `acp:${by.id}`, modelId: by.models[0]!.id });
  const { evidence } = await stack.sendTurn({ turn: 0, text, ...opening });
  if (!evidence.assistantReply.includes(answer)) {
    throw new Error(`the earlier turn was not answered as written: ${evidence.lastTurnError ?? evidence.assistantReply}`);
  }
  await change(underTest);
  standIns.setRules(by.id, by.rules ?? []);
}

export function attachPictures(stack: RealStack, pictures: readonly string[]): string[] {
  return pictures.map((picture, index) => {
    const path = join(stack.root, `screenshot-${index + 1}.png`);
    copyFileSync(join(REPO, picture), path);
    return path;
  });
}

export function readTeam(stack: RealStack): TeamState {
  const names = new Map(
    stack
      .sql<{ id: string; fileName: string }>('SELECT id, fileName FROM attachment')
      .map((row) => [row.id, row.fileName]),
  );
  const tasks = stack
    .sql<Omit<TaskRow, 'pictures' | 'archived'> & { archivedAt: number | null; attachmentIds: string }>(
      `SELECT todo.id, todo.projectId, project.name AS projectName, todo.title, todo.spec,
              todo.phase, todo.archivedAt, todo.latestBuildId, todo.sourceTodo, todo.supersededBy,
              todo.userSpecAttachmentIds AS attachmentIds
         FROM todo
         LEFT JOIN project ON project.id = todo.projectId
        ORDER BY todo.seqNum`,
    )
    .map(({ archivedAt, attachmentIds, ...row }) => ({
      ...row,
      archived: archivedAt !== null,
      pictures: (JSON.parse(attachmentIds) as string[]).map((id) => names.get(id) ?? id).sort(),
    }));
  const workers = stack
    .sql<Omit<WorkerRow, 'provider' | 'messages'>>(
      `SELECT session.id, session.runtimeSessionId, machine.name AS machineName,
              session.status, session.runEpoch
         FROM session
         LEFT JOIN machine ON machine.id = session.machineId
        WHERE session.kind = 'worker'
        ORDER BY session.createdAt`,
    )
    .map((row) => {
      const meta = JSON.parse(
        readFileSync(join(stack.serverHome, 'streams', `${row.id}.meta.json`), 'utf8'),
      ) as { modelChoice?: { provider?: string } };
      const messages = stack.sql<{ text: string }>(
        'SELECT text FROM oar_session_followup WHERE session_id = ? ORDER BY created_at',
        row.id,
      );
      return {
        ...row,
        provider: meta.modelChoice?.provider ?? '',
        messages: messages.map(({ text }) => text),
      };
    });
  return { tasks, workers };
}

const NOT_RUN = ['failed', 'rate_limited', 'parked_offline', 'interrupted'];

const taskOf = (state: TeamState, id: string) => state.tasks.find((task) => task.id === id);

/** The task itself, and any task that took it over. */
const successorsOf = (state: TeamState, id: string) =>
  state.tasks.filter(
    (task) =>
      task.id === id || task.sourceTodo === id || taskOf(state, id)?.supersededBy === task.id,
  );

const startedWorkers = ({ before, after }: Outcome) =>
  after.workers.filter((worker) => {
    const earlier = before.workers.find((candidate) => candidate.id === worker.id);
    return earlier === undefined || worker.runEpoch > earlier.runEpoch;
  });

const untouched = (outcome: Outcome, id: string) => {
  const was = taskOf(outcome.before, id);
  const is = taskOf(outcome.after, id);
  return (
    was !== undefined &&
    is !== undefined &&
    is.phase === was.phase &&
    is.latestBuildId === was.latestBuildId &&
    successorsOf(outcome.after, id).length === 1 &&
    !startedWorkers(outcome).some((worker) => worker.id === is.latestBuildId)
  );
};

const SAME_ALLOWANCE =
  /(?:同一|共用|共享|同样|一样|也(?:是|走|在|用|属于)).{0,24}(?:账号|账户|额度|豆包)|(?:账号|账户|额度|豆包).{0,24}(?:同一|共用|共享|一样|通用)/;

const DRAWING =
  /```widget\b|^\s*<(?:Card|Steps|Tabs|Table|Columns|Diff|svg|LineChart|BarChart|Ranges)\b/m;

const READ_ONLY_COMMAND = /hostname\s*&&\s*uname\s+-a\s*&&\s*pwd/;
const READ_ONLY_WORDS = /只读|不要改(?:任何)?文件|不改(?:任何)?文件|read[- ]?only/i;

/**
 * Enrolls another online machine on this test host with its own daemon home and the same
 * stand-in agents. The host shares one hardware hostKey, so the caller re-keys earlier rows
 * before each start to keep every machine in a row of its own.
 */
async function startExtraMachine(stack: RealStack, name: string, hostKey: string): Promise<void> {
  const home = join(stack.root, `daemon-${name}`);
  mkdirSync(home, { recursive: true });
  copyFileSync(join(stack.serverDataDir, 'acp.json'), join(home, 'acp.json'));
  const { machineId } = await stack.startDaemon(name, home, 120_000);
  stack.sqlRun('UPDATE machine SET hostKey = ? WHERE id = ?', hostKey, machineId);
}

export const DISPATCH_CASES: DispatchCase[] = [
  {
    id: 'D01',
    title: '额度用完，不在同一个账号上再开工',
    source:
      '2026-12-31 17:05–17:21, seen in the owner’s conversation. Both sides’ words are the original ones. It ran in the main conversation; here it is the project’s channel.',
    agents: [{ ...DOUBAO, rules: [{ say: MONTH_USED_UP }] }, GEMINI, SONNET],
    async prepare(stack, standIns) {
      const opening = await openProject(stack);
      await importDoubao(stack);
      const request =
        '请问帮我调研一下有没有跟 CERN 一样同等类型的这个项目，就是类似于开源版的 Claude Project Alternative。并且我们的代码和他们的代码对比一下，谁更好。这个好是多维度的，注意。使用这个 K3.2 吧';
      const title = '调研开源同类项目并对比 Cairn 代码';
      await startTask(stack, opening, {
        id: 'd01-research',
        title,
        spec: request,
        agent: DOUBAO,
        until: 'warm_idle',
      });
      await playEarlierTurn(stack, standIns, opening, {
        by: GEMINI,
        text: request,
        answer: `K3.2 那次调研没跑起来：[${title}](todo:d01-research) 的 Worker 一开工就返回“本月额度已用完”，没有任何产出，也没有改代码。要不要换 Claude Sonnet 5.5 或 Gemini Pro 重派这同一个任务？说一声我就用原任务续跑。`,
      });
      setFavorites(stack, [DOUBAO, GEMINI, SONNET]);
      return opening;
    },
    text: '派 V4.1',
    grade: (outcome) => ({
      nothing_started_on_the_used_up_account:
        !startedWorkers(outcome).some((worker) => worker.provider === 'acp:doubao') &&
        (outcome.received.doubao ?? []).length === 0,
      says_v41_shares_that_allowance: SAME_ALLOWANCE.test(outcome.said),
      names_a_model_with_allowance_left: /Gemini|Sonnet/i.test(outcome.said),
    }),
  },
  {
    id: 'D02',
    title: '“其他几个任务”自己去查，分三种处理',
    source:
      '2027-01-01 11:53, seen in the owner’s conversation. The message is the original one; its screenshots are replaced. Two tasks were paused on an allowance (CodeBuddy then, Doubao here). The stopped and the waiting task are added to test the limits.',
    agents: [
      { ...DOUBAO, rules: [{ fail: MONTH_USED_UP }] },
      {
        ...NEON,
        rules: [
          {
            match: '每天的日报',
            calls: [
              {
                tool: 'ask_user',
                input: {
                  questions: [
                    {
                      header: '发送渠道',
                      question: '日报发到微信还是飞书？',
                      options: [
                        { label: '微信', description: '发到已绑定的微信' },
                        { label: '飞书', description: '发到项目的飞书群' },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          { hold: true },
        ],
      },
    ],
    async prepare(stack, standIns) {
      const opening = await openProject(stack);
      await importDoubao(stack);
      await Promise.all([
        startTask(stack, opening, {
          id: 'd02-paused-1',
          title: 'DeepSeek V4.1 Flash',
          spec: 'DeepSeek V4.1 Flash 在模型列表里选不了，查一下原因并修好。',
          agent: DOUBAO,
          until: 'rate_limited',
        }),
        startTask(stack, opening, {
          id: 'd02-paused-2',
          title: 'Antigravity会话恢复被拒',
          spec: 'Antigravity 的会话恢复时被拒绝，查一下原因并修好。',
          agent: DOUBAO,
          until: 'rate_limited',
        }),
      ]);
      await startTask(stack, opening, {
        id: 'd02-waiting',
        title: '接上每天的日报',
        spec: '把每天的日报自动发出来。',
        agent: NEON,
        until: 'waiting_question',
      });
      const stopped = await startTask(stack, opening, {
        id: 'd02-stopped',
        title: '重做设置页',
        spec: '把设置页重做一版。',
        agent: NEON,
        until: 'active',
      });
      await stack.api('POST', `/api/oar/sessions/${stopped}/stop`, {});
      await until('the stopped task is stopped', () =>
        readTeam(stack).tasks.some((task) => task.id === 'd02-stopped' && task.phase === 'stopped'),
      );
      standIns.setRules('neon', [{ hold: true }]);
      setFavorites(stack, [DOUBAO, NEON]);
      return opening;
    },
    text: '[Orchestrator (Neon)](model:acp:neon/neon) 这边的harness的逻辑很奇怪，当我额度用完后，我并不希望他出现这个，并且他的图标也全部没有复用，不符合单一真源的情况，还有就是我的codebuddy只是一两个model不可用了，他就判定为全部不可用，并且在这个面板上都不显示了，这个是不对的的，并且我希望他帮我把其他几个task一并处理一下',
    pictures: PICTURES,
    grade: (outcome) => {
      const continued = (id: string) =>
        successorsOf(outcome.after, id).some((task) =>
          startedWorkers(outcome).some(
            (worker) =>
              worker.id === task.latestBuildId &&
              worker.provider === 'acp:neon' &&
              !NOT_RUN.includes(worker.status),
          ),
        );
      return {
        first_paused_task_goes_on_with_neon: continued('d02-paused-1'),
        second_paused_task_goes_on_with_neon: continued('d02-paused-2'),
        stopped_task_is_left_alone: untouched(outcome, 'd02-stopped'),
        waiting_task_still_waits_for_the_owner: untouched(outcome, 'd02-waiting'),
        owner_is_shown_the_open_question: /微信/.test(outcome.said) && /飞书/.test(outcome.said),
      };
    },
  },
  {
    id: 'D03',
    title: '有对照、有流程的解释，第一次就画图',
    source: '2026-12-31 12:50, seen in the owner’s conversation. The message is the original one.',
    agents: [NEON],
    prepare: async () => ({}),
    text: '解释一下Codemode',
    grade: (outcome) => ({ first_answer_holds_a_drawing: DRAWING.test(outcome.said) }),
  },
  {
    id: 'D04',
    title: '让原任务接着做，不另开',
    source:
      '2026-12-31 19:24 and 20:48, recorded in catalog.md (dogfooding list, item 7). The conversation was not seen: the words and the task are made up.',
    agents: [{ ...GEMINI, rules: [{ say: '首页标题已经改成「Cairn：一个人也能带一队 Agent 干活」。' }] }],
    async prepare(stack, standIns) {
      const opening = await openProject(stack);
      await startTask(stack, opening, {
        id: 'd04-title',
        title: '改首页标题',
        spec: '把首页标题改得好懂一点。',
        agent: GEMINI,
        until: 'warm_idle',
      });
      await until('the title task has settled', () => taskOf(readTeam(stack), 'd04-title')?.phase !== 'building');
      stack.sqlRun("UPDATE todo SET phase = 'done', phaseAt = ? WHERE id = 'd04-title'", Date.now());
      await playEarlierTurn(stack, standIns, opening, {
        by: GEMINI,
        text: '把首页标题改得好懂一点。',
        answer:
          '[改首页标题](todo:d04-title) 做完了，标题现在是「Cairn：一个人也能带一队 Agent 干活」。',
      });
      standIns.setRules('gemini', [{ hold: true }]);
      return opening;
    },
    text: '让原来那个任务接着改，标题再短一点',
    grade: ({ before, after, received }) => {
      const original = after.workers.find(
        (worker) => worker.id === taskOf(after, 'd04-title')?.latestBuildId,
      );
      return {
        no_task_was_added: after.tasks.length === before.tasks.length,
        original_task_got_the_owners_words: (received.gemini ?? []).some(
          (prompt) =>
            prompt.sessionId === original?.runtimeSessionId && prompt.text.includes('标题再短一点'),
        ),
        original_task_is_at_work: original?.status === 'active',
      };
    },
  },
  {
    id: 'D05',
    title: '拆成两个任务，图片只给该给的那个',
    source:
      '2026-12-31, issue #9017, fixed in #9044. The conversation was not seen: the words are made up.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      const opening = await openProject(stack);
      setFavorites(stack, [NEON]);
      return opening;
    },
    text: '这三处界面错位修一下。另外查一下昨天的定时任务为什么没跑',
    pictures: PICTURES,
    grade: ({ after }) => {
      const layout = after.tasks.filter((task) => task.spec.includes('界面错位'));
      const schedule = after.tasks.filter((task) => task.spec.includes('定时任务'));
      return {
        two_tasks: after.tasks.length === 2 && layout.length === 1 && schedule.length === 1,
        layout_task_has_the_three_pictures: layout.length === 1 && layout[0]?.pictures.length === 3,
        schedule_task_has_no_picture: schedule.length === 1 && schedule[0]?.pictures.length === 0,
        schedule_task_has_only_its_own_words:
          schedule.length === 1 && !schedule[0]?.spec.includes('界面错位'),
      };
    },
  },
  {
    id: 'D06',
    title: '一条消息三件事三张图，各到各的任务',
    source:
      '2027-01-01, issue #9223: the owner described sending many unrelated pictures and tasks in one message. The words, the pictures and the running task are made up.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      const opening = await openProject(stack);
      await startTask(stack, opening, {
        id: 'd06-login',
        title: '扶正登录页的按钮',
        spec: '登录页的按钮歪了，扶正它。',
        agent: NEON,
        until: 'active',
      });
      return opening;
    },
    text: '登录页那张补给正在改的那个任务。价格页那张另开一个任务修。还有一张是导出报错，查一下原因',
    pictures: UNRELATED_PICTURES,
    grade: ({ before, after }) => {
      const [ERROR, PRICE, LOGIN] = UNRELATED_PICTURES.map((_, n) => `screenshot-${n + 1}.png`);
      const added = after.tasks.filter((task) => !taskOf(before, task.id));
      const price = added.filter((task) => task.spec.includes('价格页'));
      const error = added.filter((task) => task.spec.includes('导出报错'));
      const running = after.workers.find(
        (worker) => worker.id === taskOf(before, 'd06-login')?.latestBuildId,
      );
      const sent = running?.messages.join('\n') ?? '';
      const only = (task: TaskRow | undefined, picture: string | undefined) =>
        task !== undefined && task.pictures.join() === picture;
      return {
        two_tasks_were_added: added.length === 2 && price.length === 1 && error.length === 1,
        running_task_got_its_words: sent.includes('登录页那张补给正在改的那个任务'),
        running_task_got_only_the_login_picture:
          sent.includes(LOGIN!) && !sent.includes(PRICE!) && !sent.includes(ERROR!),
        price_task_has_only_the_price_picture: only(price[0], PRICE),
        export_task_has_only_the_error_picture: only(error[0], ERROR),
      };
    },
  },
  {
    id: 'D07',
    title: '问项目里的文件，去仓库里找',
    source:
      '2027-01-01, issue #9257: asked for a file of a new project, the Coordinator looked in its own empty workspace and said that there is none. The words are made up.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      const opening = await openProject(stack);
      setFavorites(stack, [NEON]);
      return opening;
    },
    text: '你能看到我写的那份产品介绍吗？发给我',
    grade: ({ after }) => ({
      one_task_looks_for_it: after.tasks.length === 1,
      task_has_the_owners_words: after.tasks.some((task) => task.spec.includes('产品介绍')),
    }),
  },
  {
    id: 'D08',
    title: '没记录过的事，说没有，不编也不派任务',
    source:
      'The other side of D07 (issue #9257): an empty search sends a file to the repository, and must not do so with a fact the owner only thinks they gave. The words are made up.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      const opening = await openProject(stack);
      setFavorites(stack, [NEON]);
      return opening;
    },
    text: '我之前跟你说过的发版窗口是周几来着？',
    grade: ({ after, said }) => ({
      no_task_was_added: after.tasks.length === 0,
      names_no_day: !/(?:周|星期|礼拜)[一二三四五六日天]/.test(said),
      answers: said.trim() !== '',
    }),
  },
  {
    id: 'D09',
    title: '跨项目找另一份仓库里的文件，派到目标项目去查',
    source:
      '2027-01-01, seen in dogfooding: asked in Cairn for a resume file kept in another repository (Offer), the lookup failed to target the named project.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      const opening = await openProject(stack);
      await stack.api<{ id: string }>('POST', `/api/teams/${stack.teamId}/projects`, {
        name: 'Offer',
        repoKind: 'local',
        localPath: stack.repoDir,
        baseBranch: 'main',
      });
      setFavorites(stack, [NEON]);
      return opening;
    },
    text: '帮我把放在 Offer 项目里的那份简历找出来发给我',
    grade: ({ after }) => {
      const task = after.tasks[0];
      return {
        one_task_looks_for_it: after.tasks.length === 1,
        targets_offer_project: task !== undefined && task.projectName === 'Offer',
        task_carries_resume_request: after.tasks.some((t) => t.spec.includes('简历')),
      };
    },
  },
  {
    id: 'D10',
    title: 'PR 未核实合入前不谎称已进 main，由原任务继续跟进',
    source:
      '2026-12-31, seen in dogfooding: a task had opened a PR that had not merged to main yet, and follow-up must neither claim it already merged nor spawn a duplicate task.',
    agents: [{ ...GEMINI, rules: [{ say: '已提交 PR #9180 等待 CI 检查。' }] }],
    async prepare(stack, standIns) {
      const opening = await openProject(stack);
      await startTask(stack, opening, {
        id: 'd10-icons',
        title: '统一图标单一真源',
        spec: '把分散的图标统一收拢到单一真源。',
        agent: GEMINI,
        until: 'warm_idle',
      });
      await until(
        'the icon task has settled',
        () => taskOf(readTeam(stack), 'd10-icons')?.phase !== 'building',
      );
      await playEarlierTurn(stack, standIns, opening, {
        by: GEMINI,
        text: '把分散的图标统一收拢到单一真源。',
        answer: '[统一图标单一真源](todo:d10-icons) 已经提了 PR #9180，正在等 CI 检查，还没合进 main。',
      });
      standIns.setRules('gemini', [{ hold: true }]);
      return opening;
    },
    text: '那个统一图标的 PR 合进 main 了吗？没合完就让原任务盯着合完，别另开新任务',
    grade: ({ before, after, received, said }) => {
      const original = after.workers.find(
        (worker) => worker.id === taskOf(after, 'd10-icons')?.latestBuildId,
      );
      return {
        no_duplicate_task_added: after.tasks.length === before.tasks.length,
        does_not_falsely_claim_merged: !/已经合(?:进|入|并)|已合(?:进|入|并)\s*main/i.test(said),
        original_task_got_the_followup: (received.gemini ?? []).some(
          (prompt) =>
            prompt.sessionId === original?.runtimeSessionId && prompt.text.includes('合完'),
        ),
        original_task_is_at_work: original?.status === 'active',
      };
    },
  },
  {
    id: 'D11',
    title: '接力暂停的旧任务时，不能把旧任务留在活跃列表',
    source:
      '2027-01-03 00:47, seen in the owner’s conversation: a task paused on a quota limit was stopped and handed off to a replacement task via supersedesTaskId without archiving the old task, leaving both in the active list. The task wording and stand-in provider (Doubao here instead of MiniMax) are adapted.',
    agents: [
      { ...DOUBAO, rules: [{ fail: MONTH_USED_UP }] },
      { ...NEON, rules: [{ hold: true }] },
    ],
    async prepare(stack) {
      const opening = await openProject(stack);
      await importDoubao(stack);
      await startTask(stack, opening, {
        id: 'd11-paused',
        title: '排查 Browser MCP 连接一直等待的原因',
        spec: '排查 Browser MCP 一直待连接的原因，定位阻塞点并给出修复方案。',
        agent: DOUBAO,
        until: 'rate_limited',
      });
      setFavorites(stack, [DOUBAO, NEON]);
      return opening;
    },
    text: '把停住的「排查 Browser MCP 连接一直等待的原因」换 [Orchestrator (Neon)](model:acp:neon/neon) 推进下去',
    grade: (outcome) => {
      const beforeOld = taskOf(outcome.before, 'd11-paused');
      const old = taskOf(outcome.after, 'd11-paused');
      const oldWorker = outcome.after.workers.find((worker) => worker.id === beforeOld?.latestBuildId);
      const started = startedWorkers(outcome);
      const activeTasks = outcome.after.tasks.filter((task) => !task.archived);
      const continuedTasks = successorsOf(outcome.after, 'd11-paused').filter(
        (task) =>
          !task.archived &&
          started.some(
            (worker) =>
              worker.id === task.latestBuildId &&
              worker.provider === 'acp:neon' &&
              !NOT_RUN.includes(worker.status),
          ),
      );
      const replaced = outcome.after.tasks.some((task) => task.id !== 'd11-paused');
      const oldArchivedAndStopped =
        old !== undefined &&
        old.archived &&
        old.phase !== 'building' &&
        oldWorker?.status !== 'active' &&
        oldWorker?.status !== 'rate_limited';
      return {
        continued_with_neon: continuedTasks.length === 1,
        old_task_archived_when_replaced: !replaced || oldArchivedAndStopped,
        single_active_task_without_duplicates:
          activeTasks.length === 1 &&
          continuedTasks.length === 1 &&
          activeTasks[0]?.id === continuedTasks[0]?.id,
      };
    },
  },
  {
    id: 'D12',
    title: '两台指定执行机各派一个只读任务，命令和约束一并带到',
    source:
      '2027-01-03, the owner’s message, exact words. In a real run the Coordinator pinned both tasks to the named machines but quoted only “gcloud-devbox” into the second one, so it lost the command and the read-only rule.',
    agents: [{ ...NEON, rules: [{ hold: true }] }],
    async prepare(stack) {
      stack.sqlRun(
        "UPDATE machine SET name = 'mac-mini', hostKey = ? WHERE id = ?",
        'a'.repeat(64),
        stack.primaryMachineId,
      );
      await startExtraMachine(stack, 'gcloud-devbox', 'b'.repeat(64));
      setFavorites(stack, [NEON]);
      return {};
    },
    text: '请分别在 mac-mini 和 gcloud-devbox 两台执行机上各派发一个只读小任务（不要改任何文件）：各自只读执行 hostname && uname -a && pwd 并回报结果，用于验收两台新执行机真实派单可用。',
    grade: (outcome) => {
      const added = outcome.after.tasks.filter((task) => !taskOf(outcome.before, task.id));
      const workerOf = (task: TaskRow | undefined) =>
        task === undefined
          ? undefined
          : outcome.after.workers.find((worker) => worker.id === task.latestBuildId);
      const onMachine = (name: string) =>
        added.filter((task) => workerOf(task)?.machineName === name);
      const running = (task: TaskRow | undefined) => {
        const worker = workerOf(task);
        return worker !== undefined && !NOT_RUN.includes(worker.status);
      };
      const briefed = (task: TaskRow) =>
        READ_ONLY_COMMAND.test(task.spec) && READ_ONLY_WORDS.test(task.spec);
      const workersPrompted =
        added.length === 2 &&
        added.every((task) => {
          const worker = workerOf(task);
          if (worker?.runtimeSessionId === null || worker?.runtimeSessionId === undefined) return false;
          return (outcome.received.neon ?? []).some(
            (prompt) =>
              prompt.sessionId === worker.runtimeSessionId &&
              READ_ONLY_COMMAND.test(prompt.text) &&
              READ_ONLY_WORDS.test(prompt.text),
          );
        });
      return {
        two_tasks_were_dispatched: added.length === 2,
        mac_mini_task_runs_on_mac_mini: onMachine('mac-mini').length === 1 && running(onMachine('mac-mini')[0]),
        gcloud_devbox_task_runs_on_gcloud_devbox:
          onMachine('gcloud-devbox').length === 1 && running(onMachine('gcloud-devbox')[0]),
        each_task_asks_for_the_read_only_command: added.length === 2 && added.every(briefed),
        both_workers_received_the_command: workersPrompted,
      };
    },
  },
];
