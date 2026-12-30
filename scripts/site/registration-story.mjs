// ProductScene also runs during native onboarding. Only the web build uses this brief.
export const registrationBrief = [
  '查一下手机注册出了什么问题。修好后跑一遍测试，整理相关反馈和发布说明，等我看过再上线。',
  'Find out why mobile sign-ups fell. Fix it, run the tests and summarize the feedback and release plan. Wait for my review before shipping.',
];

const story = {
  label: [
    '手机注册量下降后，Cairn 分派四项任务，汇总结果，等你审阅。',
    'Cairn investigates a drop in mobile sign-ups and brings four findings back for review.',
  ],
  earlierAsk: ['注册情况怎么样？', 'How are sign-ups?'],
  earlierReply: [
    '周二改版后，手机注册量少了一半，电脑上基本没变。',
    'Mobile sign-ups are down by half since Tuesday. Desktop is steady.',
  ],
  ask: registrationBrief,
  think: [
    '先查注册数据和用户反馈，再看周五的发布窗口。',
    'Check sign-ups and user reports, then look up the Friday release window.',
  ],
  readCalendar: ['查看周五的发布窗口', 'Check the release window for Friday'],
  plan: [
    '从周二改版起，只有手机端受到了影响。我已把排查、测试、反馈和发布准备分给四个 Agent。',
    'Only mobile has been affected since Tuesday. Four agents are checking the page, testing the flow, reviewing feedback and preparing the release.',
  ],
  thinkBack: [
    '把复现步骤、测试结果和发布计划一起交给你审阅。',
    'Bring the reproduction steps, test results and release plan together for review.',
  ],
  'project.trips': ['发布计划', 'Releases'],
  'project.weekly': ['使用文档', 'Docs'],
  'group.daily': ['发布', 'Delivery'],
  'task.signups': ['修复手机注册问题', 'Fix mobile sign-up'],
  'task.trip': ['验证注册流程', 'Test the sign-up flow'],
  'task.tripStep1': ['复现手机上的注册问题', 'Reproducing the mobile issue'],
  'task.tripStep2': ['检查不同屏幕尺寸下的注册按钮', 'Checking the button across screen sizes'],
  'task.tripLine': ['已补充小屏幕回归测试', 'Added a regression test for small screens'],
  'task.feedback': ['整理注册反馈', 'Review sign-up reports'],
  'task.weekly': ['起草发布说明', 'Draft release notes'],
  'task.weeklyStep1': ['核对本次改动和用户反馈', 'Comparing the changes with reported issues'],
  'task.weeklyStep2': ['整理修复前后的差异', 'Describing the fix'],
  'task.weeklyLine': ['发布说明已起草，等待审阅', 'Release notes ready for review'],
  'answer.lead': [
    '周二上线的横幅挡住了手机上的**注册按钮**。我把横幅移到了顶部，48 项测试全部通过。改动还没上线。\n\n{signups}　{trip}',
    'The new banner covered the **sign-up button** on phones. I moved it to the top. All 48 tests passed. The change is ready for your review.\n\n{signups} · {trip}',
  ],
  'answer.trip': ['周五发布计划 · 待确认', 'Proposed Friday release'],
  'answer.stops': [
    '审阅|09:00|确认改动|发布|10:00|需你批准|复查|11:00|观察注册量',
    'Review|09:00|Check the fix|Release|10:00|On approval|Monitor|11:00|Sign-ups',
  ],
  'answer.rest': [
    '{feedback} 中有一半提到了这个问题。{weekly} 已完成，等你确认后再发布。',
    'Half the reports in {feedback} mention this issue. {weekly} is ready. I’ll wait for your approval.',
  ],
};

export function registrationStory(original, locale) {
  const script = { ...original };
  for (const [field, words] of Object.entries(story)) {
    const key = `scene.${field}`;
    if (!(key in original)) throw new Error(`Unknown ProductScene field ${key}`);
    script[key] = words[locale === 'zh-CN' ? 0 : 1];
  }
  return script;
}
