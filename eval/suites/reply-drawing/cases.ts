export interface DrawingCase {
  readonly id: string;
  readonly split: 'dev' | 'holdout';
  readonly expect: 'drawing' | 'text';
  readonly asked: boolean;
  readonly prompt: string;
  readonly facts?: readonly RegExp[];
  readonly control?: true;
}

export const DRAWING_CASES: readonly DrawingCase[] = [
  {
    id: 'latency-since-when',
    split: 'dev',
    expect: 'drawing',
    asked: false,
    prompt:
      '帮我看看这半年三个区域的接口延迟，哪个变差了、从什么时候开始。p95 毫秒，7 月到 12 月：东京 82,80,85,84,83,86；法兰克福 120,118,121,140,176,205；弗吉尼亚 95,97,96,92,90,88。10 月 12 日法兰克福换过机房。',
    facts: [/法兰克福/, /10 ?月/, /205/],
  },
  {
    id: 'two-day-trip',
    split: 'dev',
    expect: 'drawing',
    asked: false,
    prompt:
      '我周五去杭州见客户，周六玩一天。上午 9:12 从上海虹桥坐 G7349，9:58 到杭州东；11:00 滨江客户会议到 12:30；14:00 第二场到 16:00；晚上住西湖边。周六灵隐寺、龙井村，下午 5:40 G7376 回上海。帮我排一下。',
    facts: [/9:12/, /G7376/, /17:40|5:40/],
  },
  {
    id: 'tcp-handshake',
    split: 'holdout',
    expect: 'drawing',
    asked: false,
    prompt: 'TCP 三次握手到底是怎么回事？为什么两次不行？',
    facts: [/SYN/, /ACK/],
  },
  {
    id: 'where-time-goes',
    split: 'holdout',
    expect: 'drawing',
    asked: false,
    prompt:
      '一个任务从我发出去到合进 main：拆任务 20 秒，改代码 6 分钟，测试 2 分钟，不过就回去改，过了开 PR，CI 11 分钟，合并 1 分钟。时间都花在哪了？',
    facts: [/CI/, /11 ?分/],
  },
  {
    id: 'mortgage-early-repayment',
    split: 'dev',
    expect: 'drawing',
    asked: false,
    control: true,
    prompt: '房贷 200 万，30 年，利率 3.1%，等额本息。我想自己拖着看看提前还款能省多少利息。',
    facts: [/8,?540|107\.[45]|1,?074,?5/],
  },
  {
    id: 'how-rebase-moves-commits',
    split: 'holdout',
    expect: 'drawing',
    asked: false,
    prompt:
      'How does git rebase actually move my commits compared to a merge? I never really got it.',
    facts: [/rebase/i, /merge/i],
  },
  {
    id: 'asked-task-process',
    split: 'dev',
    expect: 'drawing',
    asked: true,
    prompt:
      '把一个任务从发出到合进 main 的过程画给我看：拆任务、改代码、跑测试、不过就回去改、开 PR、CI、合并。',
    facts: [/PR/, /CI/, /合并/],
  },
  {
    id: 'asked-switch-styles',
    split: 'dev',
    expect: 'drawing',
    asked: true,
    control: true,
    prompt:
      '给设置页的「自动更新」画三种开关样式让我挑：普通开关、分段选择（自动/仅提醒/关闭）、带下次检查时间的一行。真实大小，能点。',
    facts: [/自动更新/, /仅提醒/],
  },
  {
    id: 'asked-copy-buttons',
    split: 'dev',
    expect: 'text',
    asked: true,
    prompt: '列出这两条命令，每条带一个复制按钮：pnpm deploy --prod；pnpm deploy --rollback',
    facts: [
      /```\w*\n\s*pnpm deploy --prod\s*\n\s*```/,
      /```\w*\n\s*pnpm deploy --rollback\s*\n\s*```/,
    ],
  },
  {
    id: 'asked-split-bill',
    split: 'dev',
    expect: 'drawing',
    asked: true,
    prompt:
      '做一个分账小工具：总金额、人数、小费比例都能调，实时算每人多少，算好能一键发给你记下来。',
    facts: [/cairn\.(?:send|draft)\(|\bask\(/],
  },
  { id: 'hello', split: 'dev', expect: 'text', asked: false, prompt: '你好' },
  {
    id: 'time-difference',
    split: 'holdout',
    expect: 'text',
    asked: false,
    prompt: '东京现在比上海快几个小时？',
  },
  {
    id: 'one-sentence',
    split: 'dev',
    expect: 'text',
    asked: false,
    prompt: 'git rebase 和 merge 用哪个好？一句话。',
  },
  {
    id: 'translate',
    split: 'holdout',
    expect: 'text',
    asked: false,
    prompt: '把这句翻成英文：这个版本先不发，等周一测完登录再说。',
  },
  { id: 'thanks', split: 'holdout', expect: 'text', asked: false, prompt: '好的，谢谢，先这样' },
  {
    id: 'plain-table',
    split: 'dev',
    expect: 'text',
    asked: false,
    prompt: '用一个表格列一下 HTTP 200、301、404、500 分别是什么意思。',
  },
];
