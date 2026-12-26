import type { OarStreamRecord } from "../api/types";
import { nbUnit } from "./format";
import { describeTool, groupOarRecords, obj, str, type WorkStep } from "./work-trace";

export type TraceLocale = "zh" | "en";

export function resolveTraceLocale(chosen: string | null | undefined): TraceLocale {
  return (chosen ?? "").trim().toLowerCase().startsWith("en") ? "en" : "zh";
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const en = {
  thinking: "Thinking",
  thinkingAbout: (headline: string) => `Thinking: ${headline}`,
  thought: "Thought",
  thoughtFor: (time: string) => `Thought for ${time}`,
  minutes: (min: number, sec: number) => [min ? `${min}m` : "", sec ? `${sec}s` : ""].filter(Boolean).join(" "),
  working: "Working",
  worked: "Worked",
  workedFor: (time: string) => `Worked for ${time}`,
  workFailed: "Work failed",
  attempted: "Attempted to run commands",
  stopped: "Command stopped",
  failure: "Failure",
  waitingOutput: "Waiting for output",
  noOutput: "No output",
  expand: "Expand",
  collapse: "Collapse",
  copyInput: "Copy input",
  copyReply: "Copy reply",
  copyMessage: "Copy message",
  copied: "Copied",
  exitCode: (code: number) => `exit code ${code}`,
  reconnecting: "Live updates interrupted, reconnecting…",
  approval: "Waiting for approval",
  question: "Waiting for an answer",
  runningOne: "Running command",
  running: (n: number) => (n === 1 ? "Running command" : `Running ${n} commands`),
  ran: (n: number) => (n === 1 ? "Ran a command" : `Ran ${n} commands`),
  searching: (n: number) => `Searching ${plural(n, "location")}`,
  searched: (n: number) => `Searched ${plural(n, "time")}`,
  reading: (n: number) => `Reading ${plural(n, "file")}`,
  read: (n: number) => `Read ${plural(n, "file")}`,
  counted: (names: string, n: number) => `${names} (${n})`,
  fromConversation: (name: string) => `From ${name}`,
  workingDirCreated: "Working directory created",
  loadEarlier: "Load earlier records",
  loadingEarlier: "Loading earlier records…",
  rememberedUndo: "Undo",
  rememberedUndoing: "Undoing…",
  rememberedUndone: "Undone",
  viewImage: (name: string) => `View ${name}`,
  viewedImages: (total: number) => `Viewed ${plural(total, "image")}`,
  viewedImagesDeduped: (total: number, hidden: number) => `Viewed ${plural(total, "image")} (${hidden} not shown inline)`,
  tools: {} as Record<string, string>,
  activity: {
    dispatch_task: "Dispatching a task",
    inspect_task: "Checking task progress",
    call_helper: "Starting a helper",
    read_repo_file: "Reading a file",
    memory_search: "Searching memory",
    memory_write: "Saving memory",
    save_memory: "Saving memory",
    list_repo_tree: "Looking through the project",
    preparing: "Preparing the workspace",
    starting: "Connecting to the model",
    awaiting_model: "Waiting for the model",
    compacting: "Compacting context",
  } as Record<string, string>,
  retrying: (n: string) => `Retrying · ${n}`,
  helperBack: "Back to worker",
  helper: "Helper",
  helperStates: {
    opening: "Starting",
    active: "Working",
    warm_idle: "Done",
    completed: "Done",
    needs_attention: "Failed",
    failed: "Failed",
    interrupted: "Stopped",
    disposed: "Stopped",
    parked_offline: "Computer offline",
  } as Record<string, string>,
};

const zh: typeof en = {
  thinking: "思考中",
  thinkingAbout: (headline) => `思考中：${headline}`,
  thought: "已思考",
  thoughtFor: (time) => `思考了 ${time}`,
  minutes: (min, sec) => [min ? nbUnit(min, "分") : "", sec ? nbUnit(sec, "秒") : ""].filter(Boolean).join(" "),
  working: "处理中",
  worked: "已处理",
  workedFor: (time) => `用时 ${time}`,
  workFailed: "处理失败",
  attempted: "尝试运行命令",
  stopped: "命令已停止",
  failure: "失败",
  waitingOutput: "等待输出",
  noOutput: "暂无可用输出",
  expand: "展开",
  collapse: "收起",
  copyInput: "复制输入",
  copyReply: "复制回复",
  copyMessage: "复制消息",
  copied: "已复制",
  exitCode: (code) => `退出码 ${code}`,
  reconnecting: "实时更新已中断，正在重连…",
  approval: "等待审批",
  question: "等待答复",
  runningOne: "正在运行命令",
  running: (n) => `正在运行 ${n} 条命令`,
  ran: (n) => `运行了 ${n} 条命令`,
  searching: (n) => `正在搜索 ${n} 处`,
  searched: (n) => `搜索 ${n} 次`,
  reading: (n) => `正在读 ${n} 个文件`,
  read: (n) => `读了 ${n} 个文件`,
  counted: (names, n) => `${names}（${n}）`,
  fromConversation: (name) => `来自 ${name}`,
  workingDirCreated: "已创建工作目录",
  loadEarlier: "查看更早的记录",
  loadingEarlier: "正在读取更早的记录…",
  rememberedUndo: "撤销",
  rememberedUndoing: "正在撤销…",
  rememberedUndone: "已撤销",
  viewImage: (name) => `查看 ${name}`,
  viewedImages: (total) => `查看了 ${total} 张图片`,
  viewedImagesDeduped: (total, hidden) => `查看了 ${total} 张图片（另有 ${hidden} 张未在正文展示）`,
  tools: {
    "Run Command": "运行命令",
    Search: "搜索",
    "Find Files": "查找文件",
    Read: "读取",
    Write: "写入",
    Edit: "编辑",
    "Open Web Page": "打开网页",
    "Search the Web": "搜索网页",
    "Attach File": "上传附件",
    "Ask a Question": "向你提问",
    "Request a Key": "向你要密钥",
    "Request Code": "请你关联代码",
    "Request Approval": "请求批准",
    "Inspect Task": "查看任务",
    "List Tasks": "列出任务",
    "Search Memory": "搜索记忆",
    Remembered: "记住了",
    "Find Tools": "查找工具",
    "Archive Tasks": "归档任务",
    "Dispatch Worker": "派发 Worker",
    "Read Result": "查看结果",
    "Create Project": "新建项目",
    "Update Project": "修改项目",
    "Call Helper": "调用助手",
    "Wait for Helpers": "等待助手",
    "Search History": "搜索历史消息",
    "Read History": "查看历史消息",
    "Find Thread": "查找对话",
    "Read Thread": "查看对话",
    "Read Channel": "查看频道消息",
    "Inspect Run": "查看运行记录",
    "Read Attachment": "查看附件",
    "Search Docs": "搜索文档",
    "List Models": "查看模型",
    "List Machines": "查看电脑",
    "Check Runtime": "查看运行环境",
    "Steer Task": "调整任务",
    "Ship Task": "交付任务",
    "Stop Task": "停止任务",
    "Update Task": "更新任务",
    "Move Task": "移动任务",
    "Delete Tasks": "删除任务",
    "Restore Tasks": "恢复任务",
    "Complete Tasks": "完成任务",
    "Connect Repo": "关联代码库",
    "Create Skill": "新建技能",
    "Update Skill": "更新技能",
    "Save Key": "保存密钥",
    "Delete Keys": "删除密钥",
    "Cancel Builds": "取消构建",
    "Merge Builds": "合并构建",
    "Notify User": "通知用户",
    "Watch Tasks": "关注任务",
    "Unwatch Tasks": "取消关注",
    "Open Thread": "开启对话",
    "Message Thread": "发送消息",
    "Stop Thread": "停止对话",
    "Answer Question": "回答问题",
    "Update Task Details": "更新任务信息",
    "Show Diff": "展示改动",
    "Show Chart": "展示图表",
    "Suggest Replies": "建议回复",
    "Subagent": "子代理",
    "Inspect Page": "查看页面",
    "Use Browser": "操作浏览器",
    "Request Takeover": "请求接管",
    "Inspect Screen": "查看屏幕",
    "Control Computer": "操作电脑",
    "Schedule Message": "定时发送",
    "Watch PR": "关注 PR",
    "Watch URL": "监控网页",
    "Unwatch URL": "取消监控",
    "Suggest App": "推荐应用",
    "Check Automations": "查看定时任务",
    "List Projects": "查看项目",
    "Check Settings": "查看设置",
    "List Skills": "查看技能",
    "List Keys": "查看密钥",
    "List Apps": "查看应用",
    "Read Docs": "查看文档",
    "Check Usage": "查看用量",
    "List Issues": "查看议题",
    "List Pull Requests": "查看 PR",
    "Check Builds": "查看构建",
    "Read Conversation": "查看对话",
    "List Threads": "查看对话列表",
    "Check Pending Items": "查看待处理项",
    Tool: "工具",
  },
  activity: {
    dispatch_task: "正在派发任务",
    inspect_task: "正在查看任务进度",
    call_helper: "正在安排助手",
    read_repo_file: "正在读取文件",
    memory_search: "正在查找记忆",
    memory_write: "正在记住",
    save_memory: "正在记住",
    list_repo_tree: "正在查看项目目录",
    preparing: "准备工作区",
    starting: "连接模型",
    awaiting_model: "等待模型响应",
    compacting: "正在压缩上下文",
  },
  retrying: (n) => `正在重试 · ${n}`,
  helperBack: "返回 Worker",
  helper: "助手",
  helperStates: {
    opening: "正在启动",
    active: "进行中",
    warm_idle: "已完成",
    completed: "已完成",
    needs_attention: "失败",
    failed: "失败",
    interrupted: "已停止",
    disposed: "已停止",
    parked_offline: "电脑离线",
  },
};

export const TRACE_TEXT: Record<TraceLocale, typeof en> = { zh, en };

export function toolTitle(title: string, locale: TraceLocale): string {
  return TRACE_TEXT[locale].tools[title] ?? title;
}

export function turnTitle(failed: boolean, durationMs: number | undefined, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  if (failed) return text.workFailed;
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return text.worked;
  const sec = Math.max(1, Math.round(durationMs / 1000));
  return text.workedFor(text.minutes(Math.floor(sec / 60), sec % 60));
}

const headlineOf = (thought: string): string =>
  [...thought.matchAll(/^\s*\*\*([^*\n]+)\*\*\s*$/gm)].at(-1)?.[1]?.trim() ?? "";

export function thoughtTitle(step: WorkStep, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  if (step.underway) {
    const headline = headlineOf(step.detail);
    return headline ? text.thinkingAbout(headline) : text.thinking;
  }
  const sec = Math.round((step.durationMs ?? 0) / 1000);
  return sec < 1 ? text.thought : text.thoughtFor(text.minutes(Math.floor(sec / 60), sec % 60));
}

export function stepDuration(durationMs: number | undefined, locale: TraceLocale): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const text = TRACE_TEXT[locale];
  const sec = Math.max(1, Math.round(durationMs / 1000));
  return text.minutes(Math.floor(sec / 60), sec % 60);
}

function mixedClause(title: string, count: number, locale: TraceLocale, isMcp = false): string {
  if (isMcp) {
    if (locale === "zh") return count === 1 ? `调用 ${title}` : `调用 ${title} ${count} 次`;
    return count === 1 ? `call ${title}` : `call ${title} (${count})`;
  }
  if (locale === "zh") {
    if (title === "Read") return `读取 ${count} 个文件`;
    if (title === "Write") return `写入 ${count} 个文件`;
    if (title === "Edit") return `编辑 ${count} 个文件`;
    if (title === "Run Command") return `运行 ${count} 条命令`;
    if (title === "Search") return `搜索 ${count} 次`;
    const label = toolTitle(title, "zh");
    return count === 1 ? label : `${label} ${count} 次`;
  }
  if (title === "Read") return count === 1 ? "read a file" : `read ${count} files`;
  if (title === "Write") return count === 1 ? "write a file" : `write ${count} files`;
  if (title === "Edit") return count === 1 ? "edit a file" : `edit ${count} files`;
  if (title === "Run Command") return count === 1 ? "run a command" : `run ${count} commands`;
  if (title === "Search") return count === 1 ? "search" : `search ${count} times`;
  const phrase = title.includes(" ") ? title.toLowerCase() : title;
  return count === 1 ? phrase : `${phrase} (${count})`;
}

function joinClauses(clauses: string[], locale: TraceLocale): string {
  if (clauses.length === 0) return "";
  if (clauses.length === 1) return clauses[0];
  if (locale === "zh") {
    return `${clauses.slice(0, -1).join("、")}和${clauses.at(-1)}`;
  }
  const head = clauses.slice(0, -1).join(", ");
  const joined = `${head} and ${clauses.at(-1)}`;
  return /^[a-z]/.test(joined) ? joined[0].toUpperCase() + joined.slice(1) : joined;
}

export function groupTitle(all: WorkStep[], active: boolean, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  const steps = all.filter((s) => s.kind === "tool");
  const lastThought = all.at(-1);
  if (steps.length === 0 && lastThought)
    return thoughtTitle({ ...lastThought, durationMs: all.reduce((sum, s) => sum + (s.durationMs ?? 0), 0) }, locale);
  const first = steps[0];
  const n = steps.length;
  if (!first) return text.thinking;
  if (active) {
    const current = steps.findLast((s) => s.status === "running") ?? all.at(-1);
    if (current) {
      if (current.kind === "thinking") return thoughtTitle({ ...current, underway: true }, locale);
      if (current.description) return current.description;
      const label =
        current.status === "running" && current.title === "Run Command"
          ? text.runningOne
          : toolTitle(current.title, locale);
      return [label, current.command?.replace(/\s+/g, " ").slice(0, 84)].filter(Boolean).join(" ");
    }
  }
  if (n === 1 && first.description) return first.description;
  if (steps.every((s) => s.status === "stopped")) return text.stopped;
  if (steps.every((s) => Boolean(s.mcpServer))) {
    const servers = [...new Set(steps.map((s) => s.mcpServer!))];
    if (servers.length === 1) {
      if (locale === "zh") {
        return n === 1
          ? `调用 ${servers[0]} ${first.command ?? ""}`.trim()
          : `调用了 ${servers[0]}（${n} 次）`;
      }
      return n === 1
        ? `Called ${servers[0]} ${first.command ?? ""}`.trim()
        : `Called ${servers[0]} (${n} times)`;
    }
    if (locale === "zh") return `调用了 ${servers.slice(0, -1).join("、")} 和 ${servers.at(-1)}`;
    return `Called ${servers.slice(0, -1).join(", ")} and ${servers.at(-1)}`;
  }
  const running = active && steps.some((s) => s.status === "running");
  if (steps.every((s) => s.title === first.title)) {
    if (first.title === "Run Command") return running ? text.running(n) : text.ran(n);
    if (first.title === "Search") return running ? text.searching(n) : text.searched(n);
    if (first.title === "Read") return running ? text.reading(n) : text.read(n);
  }
  if (n === 1) return [toolTitle(first.title, locale), first.command].filter(Boolean).join(" ");
  const counts = new Map<string, number>();
  const mcpTitles = new Set<string>();
  for (const step of steps) {
    counts.set(step.title, (counts.get(step.title) ?? 0) + 1);
    if (step.mcpServer) mcpTitles.add(step.title);
  }
  const clauses = [...counts.entries()].map(([title, count]) =>
    mixedClause(title, count, locale, mcpTitles.has(title)),
  );
  return joinClauses(clauses, locale);
}

export function latestStep(records: OarStreamRecord[], locale: TraceLocale): string {
  const step = groupOarRecords(records, true).findLast((item) => item.kind === "work")?.steps?.at(-1);
  if (!step) return "";
  if (step.kind === "thinking") return thoughtTitle({ ...step, underway: true }, locale);
  return [toolTitle(step.title, locale), step.command?.replace(/\s+/g, " ").slice(0, 120)].filter(Boolean).join(" ");
}

export function activityLabel(raw: unknown, locale: TraceLocale) {
  const p = obj(raw);
  const text = TRACE_TEXT[locale];
  const phase = str(p.phase);
  if (phase === "tool") {
    const [title, icon] = describeTool(str(p.tool));
    if (icon === "message") return "";
    return str(p.detail, text.activity[str(p.tool)], str(p.tool) && toolTitle(title, locale), text.working);
  }
  if (phase === "thinking") return text.thinking;
  if (phase === "retrying") return text.retrying(String(p.attempt ?? 1));
  return ["preparing", "starting", "awaiting_model", "compacting"].includes(phase) ? text.activity[phase] : "";
}

export function reportedBackHeading(count: number, locale: TraceLocale): string {
  if (locale === "en") return count === 1 ? "1 task reported back" : `${count} tasks reported back`;
  return `${count} 个任务已回报`;
}

export function reportFallbackLine(phase: "done" | "review" | "needs-you" | "failed" | "working", locale: TraceLocale): string {
  if (locale === "en") {
    if (phase === "failed") return "Task failed";
    if (phase === "needs-you") return "Needs your input";
    if (phase === "review") return "Ready for review";
    if (phase === "working") return "In progress";
    return "Completed";
  }
  if (phase === "failed") return "任务失败";
  if (phase === "needs-you") return "需要你处理";
  if (phase === "review") return "等待确认";
  if (phase === "working") return "进行中";
  return "已完成";
}

export function coordinatorFallbackTitle(locale: TraceLocale): string {
  return locale === "en" ? "Coordinator" : "协调者";
}
