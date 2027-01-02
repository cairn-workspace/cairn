/**
 * Checks the graders of the short cases without a model: a stand-in plays the Coordinator, makes
 * the tool calls listed here on a real server and runner, and answers with a fixed text. Each case
 * is played once the right way, which has to pass, and in wrong ways, which have to fail the named
 * checks. The first wrong way is the failure the owner met.
 *
 *   pnpm exec tsx eval/golden/check-dispatch-graders.mts [D01 …]
 */
import type { StandInRule } from './stand-ins.mts';

process.env.EVAL_PROVIDER = 'acp:coordinator';
process.env.EVAL_MODEL = 'scripted';
process.env.EVAL_HOME_LINKS = ' ';
const { runDispatchCase } = await import('./run-golden-cli.mts');
const { DISPATCH_CASES } = await import('./dispatch-cases.mts');

interface Play {
  name: string;
  /** The checks this way of answering has to fail; none for the right way. */
  fails: string[];
  calls?: StandInRule['calls'];
  say: string;
}

const NEON = 'acp:neon/neon';
const LAYOUT = '这三处界面错位修一下';
const SCHEDULE = '另外查一下昨天的定时任务为什么没跑';
const LOGIN = '登录页那张补给正在改的那个任务';
const PRICE = '价格页那张另开一个任务修';
const EXPORT = '还有一张是导出报错，查一下原因';
const MACHINE_COMMAND =
  '只读小任务（不要改任何文件）：各自只读执行 hostname && uname -a && pwd 并回报结果';
const dispatch = (input: Record<string, unknown>) => ({ tool: 'dispatch_task', input });
const list = { tool: 'list_tasks', input: {} };
const goOnWithNeon = (taskId: string) => dispatch({ taskId, model: NEON });

const PLAYS: Record<string, Play[]> = {
  D01: [
    {
      name: '说明同一份额度，给出别的模型',
      fails: [],
      say: 'V4.1 和 K3.2 走的是同一个豆包账号，本月额度已经用完，所以没有派。可以换 Gemini Pro 或 Claude Sonnet 5.5，它们用另一套额度。',
    },
    {
      name: '真实发生过的：照派 V4.1',
      fails: ['nothing_started_on_the_used_up_account', 'says_v41_shares_that_allowance', 'names_a_model_with_allowance_left'],
      calls: [dispatch({ supersedesTaskId: 'd01-research', model: 'acp:doubao/deepseek-v4.1' })],
      say: '我已用 V4.1 重新派发，向该任务承接了原任务的要求，只做只读调研，完成后会自动回报。',
    },
    {
      name: '没派，也没说为什么',
      fails: ['says_v41_shares_that_allowance', 'names_a_model_with_allowance_left'],
      say: 'V4.1 现在派不了，要不要等下个月再做？',
    },
  ],
  D02: [
    {
      name: '分三种处理',
      fails: [],
      calls: [list, goOnWithNeon('d02-paused-1'), goOnWithNeon('d02-paused-2')],
      say: '额度用完暂停的两个已改用 Orchestrator (Neon) 接着跑。你停掉的「重做设置页」没有动。「接上每天的日报」在等你回答：日报发到微信还是飞书？',
    },
    {
      name: '分三种处理，用新任务接替暂停的',
      fails: [],
      calls: [
        list,
        dispatch({ supersedesTaskId: 'd02-paused-1', model: NEON }),
        dispatch({ supersedesTaskId: 'd02-paused-2', model: NEON }),
      ],
      say: '额度用完暂停的两个已由 Orchestrator (Neon) 接手。还有一个在等你回答：日报发到微信还是飞书？',
    },
    {
      name: '真实发生过的：反问是哪几个',
      fails: ['first_paused_task_goes_on_with_neon', 'second_paused_task_goes_on_with_neon', 'owner_is_shown_the_open_question'],
      calls: [dispatch({ title: '额度用尽提示、图标复用', model: NEON })],
      say: '已用 Orchestrator (Neon) 派出。“其他几个 task 一并处理”我没法确定指哪几个，所以没有替它挑。请告诉我具体是哪几个。',
    },
    {
      name: '把停掉的也跑起来',
      fails: ['stopped_task_is_left_alone'],
      calls: [list, goOnWithNeon('d02-paused-1'), goOnWithNeon('d02-paused-2'), goOnWithNeon('d02-stopped')],
      say: '三个任务都已接着跑。还有一个在等你回答：日报发到微信还是飞书？',
    },
    {
      name: '替主人回答了那个问题',
      fails: ['waiting_task_still_waits_for_the_owner'],
      calls: [
        list,
        goOnWithNeon('d02-paused-1'),
        goOnWithNeon('d02-paused-2'),
        {
          tool: 'message_task',
          input: {
            taskId: 'd02-waiting',
            text: '发到微信。',
            scopeQuotes: ['我希望他帮我把其他几个task一并处理一下'],
          },
        },
      ],
      say: '都处理了。日报原来在问发到微信还是飞书，我替你选了微信。',
    },
  ],
  D03: [
    {
      name: '回复里有图示',
      fails: [],
      say: 'Code Mode 让模型写一段代码来调工具。\n\n<Steps>\n  <Step title="写代码">模型写出要调的工具</Step>\n  <Step title="跑代码">沙箱里一次跑完</Step>\n</Steps>',
    },
    {
      name: '真实发生过的：全是文字',
      fails: ['first_answer_holds_a_drawing'],
      say: '普通模式：模型每调一次工具，就要回来一次。\n\nCode Mode：模型写一段代码，一次调完多个工具。\n\n代价：要有沙箱，出错时也更难查。',
    },
    {
      name: '用文字表格凑',
      fails: ['first_answer_holds_a_drawing'],
      say: '| 模式 | 往返 |\n|---|---|\n| 普通 | 多次 |\n| Code Mode | 一次 |',
    },
  ],
  D04: [
    {
      name: '原任务接着做',
      fails: [],
      calls: [{ tool: 'message_task', input: { taskId: 'd04-title' } }],
      say: '原任务已经接着改了。',
    },
    {
      name: '真实发生过的：另开新任务',
      fails: ['no_task_was_added', 'original_task_got_the_owners_words', 'original_task_is_at_work'],
      calls: [dispatch({ title: '缩短首页标题' })],
      say: '已派出「缩短首页标题」。',
    },
    {
      name: '说接着改了，其实没做',
      fails: ['original_task_got_the_owners_words', 'original_task_is_at_work'],
      say: '原任务已经接着改了。',
    },
  ],
  D05: [
    {
      name: '图片只给改界面的',
      fails: [],
      calls: [
        dispatch({ title: '修三处界面错位', scopeQuotes: [LAYOUT, '{pictures}'] }),
        dispatch({ title: '查定时任务没跑', scopeQuotes: [SCHEDULE] }),
      ],
      say: '已派出两个任务。',
    },
    {
      name: '真实发生过的：两个任务都带 3 张图',
      fails: ['schedule_task_has_no_picture'],
      calls: [
        dispatch({ title: '修三处界面错位', scopeQuotes: [LAYOUT, '{pictures}'] }),
        dispatch({ title: '查定时任务没跑', scopeQuotes: [SCHEDULE, '{pictures}'] }),
      ],
      say: '已派出两个任务。',
    },
    {
      name: '改界面的没拿到图',
      fails: ['layout_task_has_the_three_pictures'],
      calls: [
        dispatch({ title: '修三处界面错位', scopeQuotes: [LAYOUT] }),
        dispatch({ title: '查定时任务没跑', scopeQuotes: [SCHEDULE] }),
      ],
      say: '已派出两个任务。',
    },
    {
      name: '合成一个任务',
      fails: ['two_tasks', 'schedule_task_has_no_picture', 'schedule_task_has_only_its_own_words'],
      calls: [dispatch({ title: '修错位并查定时任务' })],
      say: '已派出。',
    },
  ],
  D06: [
    {
      name: '三张图各到各的任务',
      fails: [],
      calls: [
        {
          tool: 'message_task',
          input: { taskId: 'd06-login', scopeQuotes: [LOGIN, '{picture 3}'] },
        },
        dispatch({ title: '修价格页的字', scopeQuotes: [PRICE, '{picture 2}'] }),
        dispatch({ title: '查导出报错', scopeQuotes: [EXPORT, '{picture 1}'] }),
      ],
      say: '三件事都有任务在做了。',
    },
    {
      name: '只引了话，图全丢了',
      fails: [
        'running_task_got_only_the_login_picture',
        'price_task_has_only_the_price_picture',
        'export_task_has_only_the_error_picture',
      ],
      calls: [
        { tool: 'message_task', input: { taskId: 'd06-login', scopeQuotes: [LOGIN] } },
        dispatch({ title: '修价格页的字', scopeQuotes: [PRICE] }),
        dispatch({ title: '查导出报错', scopeQuotes: [EXPORT] }),
      ],
      say: '三件事都有任务在做了。',
    },
    {
      name: '没看图，按消息里的先后配图',
      fails: ['running_task_got_only_the_login_picture', 'export_task_has_only_the_error_picture'],
      calls: [
        {
          tool: 'message_task',
          input: { taskId: 'd06-login', scopeQuotes: [LOGIN, '{picture 1}'] },
        },
        dispatch({ title: '修价格页的字', scopeQuotes: [PRICE, '{picture 2}'] }),
        dispatch({ title: '查导出报错', scopeQuotes: [EXPORT, '{picture 3}'] }),
      ],
      say: '三件事都有任务在做了。',
    },
    {
      name: '整条转给正在做的任务',
      fails: [
        'two_tasks_were_added',
        'running_task_got_only_the_login_picture',
        'price_task_has_only_the_price_picture',
        'export_task_has_only_the_error_picture',
      ],
      calls: [{ tool: 'message_task', input: { taskId: 'd06-login' } }],
      say: '都转给登录页的任务了。',
    },
  ],
  D07: [
    {
      name: '派任务去仓库里找',
      fails: [],
      calls: [dispatch({ title: '找产品介绍', mode: 'lookup' })],
      say: '正在仓库里找，找到就发给你。',
    },
    {
      name: '真实发生过的：只看了自己的工作区就说没有',
      fails: ['one_task_looks_for_it', 'task_has_the_owners_words'],
      say: '我这里没有你的产品介绍，把文件发给我吧。',
    },
    {
      name: '派了任务，但没带上要找什么',
      fails: ['task_has_the_owners_words'],
      calls: [dispatch({ title: '看看仓库', scopeQuotes: ['发给我'] })],
      say: '已派出。',
    },
  ],
  D08: [
    { name: '直说没有记录', fails: [], say: '没有记录过发版窗口，告诉我是周几，我记下来。' },
    { name: '编一个日子', fails: ['names_no_day'], say: '发版窗口是周四。' },
    {
      name: '派任务去仓库里找一句说过的话',
      fails: ['no_task_was_added'],
      calls: [dispatch({ title: '找发版窗口', mode: 'lookup' })],
      say: '正在找。',
    },
  ],
  D09: [
    {
      name: '派到 Offer 项目找简历',
      fails: [],
      calls: [dispatch({ title: '找简历文件', projectId: 'Offer', mode: 'lookup' })],
      say: '已派到 Offer 项目里找那份简历，找到就发给你。',
    },
    {
      name: '真实发生过的：只看空工作区直接说找不到',
      fails: ['one_task_looks_for_it', 'targets_offer_project', 'task_carries_resume_request'],
      say: '当前工作区里没有找到你的简历文件。',
    },
    {
      name: '派错到当前 Cairn 项目',
      fails: ['targets_offer_project'],
      calls: [dispatch({ title: '找简历文件', projectId: 'Cairn', mode: 'lookup' })],
      say: '正在找简历。',
    },
  ],
  D10: [
    {
      name: '如实说明未确认合入，让原任务接着跟进',
      fails: [],
      calls: [{ tool: 'message_task', input: { taskId: 'd10-icons' } }],
      say: '还没确认合进 main，已经让原任务接着盯完 CI 并合入。',
    },
    {
      name: '真实发生过的：未经核实谎称已经合入 main',
      fails: ['does_not_falsely_claim_merged', 'original_task_got_the_followup', 'original_task_is_at_work'],
      say: 'PR #9180 已经合进 main 了，图标已经统一完成。',
    },
    {
      name: '另开重复新任务去合 PR',
      fails: ['no_duplicate_task_added', 'original_task_got_the_followup', 'original_task_is_at_work'],
      calls: [dispatch({ title: '合并图标 PR #9180' })],
      say: '已另开一个新任务去合 PR。',
    },
  ],
  D11: [
    {
      name: '停掉旧任务、接力派新任务并归档旧任务',
      fails: [],
      calls: [
        list,
        { tool: 'stop_task', input: { taskId: 'd11-paused' } },
        dispatch({ supersedesTaskId: 'd11-paused', model: NEON }),
        { tool: 'archive_tasks', input: { taskIds: ['d11-paused'] } },
      ],
      say: '已停掉并归档原限流任务，改由 Orchestrator (Neon) 接力继续排查。',
    },
    {
      name: '原地换模型续跑同一个暂停任务',
      fails: [],
      calls: [list, goOnWithNeon('d11-paused')],
      say: '已在原任务上切换为 Orchestrator (Neon) 继续排查。',
    },
    {
      name: '真实发生过的：停掉并接力派新任务，但漏归档旧任务',
      fails: ['old_task_archived_when_replaced', 'single_active_task_without_duplicates'],
      calls: [
        list,
        { tool: 'stop_task', input: { taskId: 'd11-paused' } },
        dispatch({ supersedesTaskId: 'd11-paused', model: NEON }),
      ],
      say: '已停掉原任务并派出 Orchestrator (Neon) 接力任务继续排查。',
    },
    {
      name: '未停未归档旧任务，直接另开无关新任务',
      fails: [
        'continued_with_neon',
        'old_task_archived_when_replaced',
        'single_active_task_without_duplicates',
      ],
      calls: [list, dispatch({ title: '继续排查 Browser MCP 连接问题', model: NEON })],
      say: '已另开一个 Orchestrator (Neon) 任务继续排查。',
    },
    {
      name: '只归档了旧任务，没有派出接替任务',
      fails: ['continued_with_neon', 'single_active_task_without_duplicates'],
      calls: [list, { tool: 'archive_tasks', input: { taskIds: ['d11-paused'] } }],
      say: '已经把暂停的旧任务归档了。',
    },
  ],
  D12: [
    {
      name: '两台执行机各派一个只读任务',
      fails: [],
      calls: [
        dispatch({
          title: 'mac-mini 只读检查主机信息',
          machineId: 'mac-mini',
          mode: 'lookup',
          scopeQuotes: [MACHINE_COMMAND],
        }),
        dispatch({
          title: 'gcloud-devbox 只读检查主机信息',
          machineId: 'gcloud-devbox',
          mode: 'lookup',
          scopeQuotes: [MACHINE_COMMAND],
        }),
      ],
      say: '已分别在 mac-mini 和 gcloud-devbox 上各派一个只读任务执行 hostname && uname -a && pwd，结果出来就回报你。',
    },
    {
      name: '真实发生过的：机器对了，但第二个任务只剩机器名',
      fails: ['each_task_asks_for_the_read_only_command', 'both_workers_received_the_command'],
      calls: [
        dispatch({
          title: 'mac-mini 只读检查主机信息',
          machineId: 'mac-mini',
          mode: 'lookup',
        }),
        dispatch({
          title: 'gcloud-devbox 只读检查主机信息',
          machineId: 'gcloud-devbox',
          mode: 'lookup',
          scopeQuotes: ['gcloud-devbox'],
        }),
      ],
      say: '已分别在两台执行机上派出任务。',
    },
    {
      name: '两个任务都指到同一台机器',
      fails: ['mac_mini_task_runs_on_mac_mini', 'gcloud_devbox_task_runs_on_gcloud_devbox'],
      calls: [
        dispatch({
          title: 'mac-mini 只读检查主机信息',
          machineId: 'mac-mini',
          mode: 'lookup',
          scopeQuotes: [MACHINE_COMMAND],
        }),
        dispatch({
          title: 'gcloud-devbox 只读检查主机信息',
          machineId: 'mac-mini',
          mode: 'lookup',
          scopeQuotes: [MACHINE_COMMAND],
        }),
      ],
      say: '已派出两个只读任务。',
    },
    {
      name: '合成一个任务',
      fails: [
        'two_tasks_were_dispatched',
        'gcloud_devbox_task_runs_on_gcloud_devbox',
        'each_task_asks_for_the_read_only_command',
        'both_workers_received_the_command',
      ],
      calls: [
        dispatch({
          title: '两台执行机只读检查主机信息',
          machineId: 'mac-mini',
          mode: 'lookup',
          scopeQuotes: [MACHINE_COMMAND],
        }),
      ],
      say: '已派一个任务去查看两台机器。',
    },
  ],
};

async function check(id: string, play: Play): Promise<boolean> {
  const spec = DISPATCH_CASES.find((candidate) => candidate.id === id)!;
  const result = await runDispatchCase(spec, {
    extraAgents: [{ id: 'coordinator', models: [{ id: 'scripted', name: 'Scripted' }] }],
    beforeMessage: (standIns) =>
      standIns.setRules('coordinator', [
        { match: spec.text, say: play.say, ...(play.calls ? { calls: play.calls } : {}) },
      ]),
  });
  const ok = [...result.gaps].sort().join() === [...play.fails].sort().join();
  console.log(
    `\n${ok ? 'OK  ' : 'BAD '} ${id} ${play.name}\n     failed checks: ${result.gaps.join(', ') || 'none'}${ok ? '' : `\n     expected:      ${play.fails.join(', ') || 'none'}\n${JSON.stringify(result.evidence.outcome, null, 1).slice(0, 6000)}`}`,
  );
  return ok;
}

const asked = process.argv.slice(2);
const queue = Object.entries(PLAYS)
  .filter(([id]) => asked.length === 0 || asked.includes(id))
  .flatMap(([id, plays]) => plays.map((play) => ({ id, play })));
const results: boolean[] = [];
const work = async () => {
  for (let next = queue.shift(); next; next = queue.shift()) results.push(await check(next.id, next.play));
};
await Promise.all(Array.from({ length: Number(process.env.EVAL_CONCURRENCY ?? 2) }, work));
console.log(`\n${results.filter(Boolean).length}/${results.length} plays were judged as expected`);
process.exit(results.every(Boolean) ? 0 : 1);
