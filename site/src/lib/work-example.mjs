// Ordered like the first three seats in the native agent directory.
export const assignments = [
  {
    id: 'claude',
    task: ['Redesign the homepage', '改版官网'],
    request: ['Redesign the site', '改版官网'],
    answer: ['The mobile layout and pricing table are ready. Preview the page before publishing.', '手机布局和价格表都改好了。你可以先看预览，再决定是否发布。'],
    artifact: ['Homepage preview · mobile and desktop', '官网预览 · 手机和桌面'],
  },
  {
    id: 'codex',
    task: ['Add offline search', '给客户端加离线搜索'],
    request: ['Build offline search', '给客户端加离线搜索'],
    answer: ['Search now works in airplane mode. The changes and tests are ready for review.', '断网也能搜索本机的历史对话了。代码和测试都在这次改动里，等你审阅。'],
    artifact: ['App · changes ready for review', '客户端 · 改动待审阅'],
  },
  {
    id: 'opencode',
    task: ['Draft the weekly report', '起草团队周报'],
    request: ['Draft a report', '写周报'],
    answer: ['I grouped the week’s work by project. Two release dates still need your confirmation.', '我按项目整理了本周进展。还有两个上线日期需要你确认，草稿留在这里。'],
    artifact: ['Weekly report · draft', '团队周报 · 草稿'],
  },
];
