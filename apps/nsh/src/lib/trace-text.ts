import { joinWords } from "./task-standing";
import { cairnTool } from "./tool-words";
import type { OarStreamRecord } from "../api/types";
import { describeTool, groupOarRecords, obj, str, type TraceItem, type WorkStep } from "./work-trace";

export type TraceLocale = "zh" | "en";

export function resolveTraceLocale(chosen: string | null | undefined): TraceLocale {
  return chosen === "en" ? "en" : "zh";
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const andList = (names: string[]) =>
  names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;

const en = {
  thinking: "Thinking",
  thinkingAbout: (headline: string) => `Thinking: ${headline}`,
  thought: "Thought",
  thoughtFor: (time: string) => `Thought for ${time}`,
  minutes: (min: number, sec: number) => [min ? `${min}m` : "", sec ? `${sec}s` : ""].filter(Boolean).join(" "),
  foundTools: (n: number) => (n > 1 ? `Searched tools ${n} times` : "Find Tools"),
  working: "Working",
  worked: "Worked",
  workedFor: (time: string) => `Worked for ${time}`,
  workFailed: "Work failed",
  workStopped: "Stopped",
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
  ran: (n: number) => (n === 1 ? "ran a command" : `ran ${n} commands`),
  read: (n: number, only: string) => `read ${only || plural(n, "file")}`,
  changed: (n: number, only: string) => `edited ${only || plural(n, "file")}`,
  searchedFiles: "searched files",
  searchedWeb: "searched the web",
  readPages: "read web pages",
  used: (known: string[], others: string[]) => [`used ${andList([...known, ...others])}`],
  together: (did: string[]) => andList(did),
  andMore: (did: string[], _steps: number) => `${did.join(", ")}, and more`,
  someFailed: (n: number) => ` (${n} failed)`,
  reported: (n: number) => `${plural(n, "task")} reported back`,
  reportsFailed: (n: number) => `${n} failed`,
  reportsNeedYou: (n: number) => `${plural(n, "task")} ${n === 1 ? "needs" : "need"} you`,
  from: (place: string) => `From ${place}`,
  workingDirectory: "Working directory created",
  loadEarlier: "Load earlier records",
  loadingEarlier: "Loading earlier records…",
  tools: {} as Record<string, string>,
  activity: {
    dispatch_task: "Dispatching a task",
    inspect_task: "Checking task progress",
    call_helper: "Starting a helper",
    read_repo_file: "Reading a file",
    memory_search: "Searching memory",
    list_repo_tree: "Looking through the project",
    preparing: "Preparing the workspace",
    starting: "Connecting to the model",
    awaiting_model: "Waiting for the model",
    compacting: "Compacting context",
  } as Record<string, string>,
  retrying: (n: string) => `Retrying · ${n}`,
  sendNow: "Send Now",
  voiceStart: "Talk",
  voiceEnd: "End conversation",
  voiceSay: "Send",
  voiceBreakIn: "Interrupt",
  voiceMute: "Mute",
  voiceUnmute: "Unmute, or hold to talk",
  voiceMuted: "Muted. Hold the microphone to talk",
  voiceUnspoken: "This computer has no voice, replies are text only",
  voiceStandIn: "The chosen voice did not answer, the downloaded one is reading instead",
  voiceFailed: "The reply could not be read aloud, check the voice in Settings",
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
  minutes: (min, sec) => [min ? `${min} 分` : "", sec ? `${sec} 秒` : ""].filter(Boolean).join(" "),
  foundTools: (n) => (n > 1 ? `查找了 ${n} 次工具` : "查找工具"),
  working: "处理中",
  worked: "已处理",
  workedFor: (time) => `用时 ${time}`,
  workFailed: "处理失败",
  workStopped: "已停止",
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
  ran: (n) => `运行了 ${n} 次命令`,
  read: (n, only) => `读取 ${only || `${n} 个文件`}`,
  changed: (n, only) => `修改 ${only || `${n} 个文件`}`,
  searchedFiles: "搜索文件",
  searchedWeb: "搜索网页",
  readPages: "阅读网页",
  used: (known, others) => [...known, ...others.map((name) => `使用 ${name}`)],
  together: (did) => (did.length > 1 ? joinWords(did.slice(0, -1).join("、"), "和", did.at(-1) ?? "") : (did[0] ?? "")),
  andMore: (did, steps) => joinWords(did.join("、"), `等 ${steps} 步`),
  someFailed: (n) => `（${n} 步失败）`,
  reported: (n) => `${n} 个任务已回报`,
  reportsFailed: (n) => `${n} 个失败`,
  reportsNeedYou: (n) => `${n} 个任务在等你`,
  from: (place) => joinWords("来自", place),
  workingDirectory: "已创建工作目录",
  loadEarlier: "查看更早的记录",
  loadingEarlier: "正在读取更早的记录…",
  tools: {
    "Run Command": "运行命令",
    Search: "搜索",
    "Find Files": "查找文件",
    Read: "读取",
    Write: "写入",
    Edit: "编辑",
    "Open Web Page": "打开网页",
    "Search the Web": "搜索网页",
    "Ask a Question": "向你提问",
    "Request a Key": "向你要密钥",
    "Request Approval": "请求批准",
    "Find Tools": "查找工具",
    "Call Helper": "调用助手",
    "Wait for Helpers": "等待助手",
    Tool: "工具",
  },
  activity: {
    dispatch_task: "正在派发任务",
    inspect_task: "正在查看任务进度",
    call_helper: "正在安排助手",
    read_repo_file: "正在读取文件",
    memory_search: "正在查找记忆",
    list_repo_tree: "正在查看项目目录",
    preparing: "准备工作区",
    starting: "连接模型",
    awaiting_model: "等待模型响应",
    compacting: "正在压缩上下文",
  },
  retrying: (n) => `正在重试 · ${n}`,
  sendNow: "现在发送",
  voiceStart: "语音对话",
  voiceEnd: "结束语音对话",
  voiceSay: "发送",
  voiceBreakIn: "打断",
  voiceMute: "静音",
  voiceUnmute: "点击取消静音，按住说话",
  voiceMuted: "已静音，按住麦克风说话",
  voiceUnspoken: "这台电脑没有朗读语音，回复只显示文字",
  voiceStandIn: "选的声音没有读出来，先用本地声音读",
  voiceFailed: "这次没有读出来，请检查朗读设置",
  helperBack: "返回任务",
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

const knownTitle = (title: string, locale: TraceLocale): string | undefined =>
  TRACE_TEXT[locale].tools[title] ?? cairnTool(title)?.[locale];

function plainToolName(name: string): string {
  if (name.includes(" ")) return name;
  const last = name.split(/__|[./:]/).filter(Boolean).at(-1) ?? name;
  return last
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_-]+/)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

export const toolTitle = (title: string, locale: TraceLocale): string => knownTitle(title, locale) ?? plainToolName(title);

export function turnTitle(
  failedOrState: boolean | TraceItem["state"],
  durationMs: number | undefined,
  locale: TraceLocale,
): string {
  const text = TRACE_TEXT[locale];
  if (failedOrState === true || failedOrState === "failed") return text.workFailed;
  if (failedOrState === "stopped") return text.workStopped;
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

export function stepTime(step: WorkStep, locale: TraceLocale): string {
  const sec = Math.round((step.durationMs ?? 0) / 1000);
  return sec < 1 ? "" : TRACE_TEXT[locale].minutes(Math.floor(sec / 60), sec % 60);
}

const FILES_READ = ["Read"];
const FILES_CHANGED = ["Edit", "Write"];
const FILES_SEARCHED = ["Search", "Find Files"];
const PHRASES_SHOWN = 3;

function filesPhrase(steps: WorkStep[], say: (n: number, only: string) => string): string {
  const files = [...new Set(steps.map((s) => s.command ?? ""))];
  return say(files.length, files.length === 1 ? (files[0]?.split("/").at(-1) ?? "") : "");
}

function whatWasDone(steps: WorkStep[], locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  const kinds: { titles: string[]; say: (own: WorkStep[]) => string }[] = [
    { titles: FILES_READ, say: (own) => filesPhrase(own, text.read) },
    { titles: FILES_CHANGED, say: (own) => filesPhrase(own, text.changed) },
    { titles: FILES_SEARCHED, say: () => text.searchedFiles },
    { titles: ["Run Command"], say: (own) => text.ran(own.length) },
    { titles: ["Search the Web"], say: () => text.searchedWeb },
    { titles: ["Open Web Page"], say: () => text.readPages },
  ];
  const did: string[] = [];
  const known = new Set<string>();
  const others = new Set<string>();
  const told = new Set<string[]>();
  for (const step of steps) {
    const kind = kinds.find((k) => k.titles.includes(step.title));
    if (!kind) {
      const title = knownTitle(step.title, locale);
      if (title) known.add(title);
      else others.add(plainToolName(step.title));
    } else if (!told.has(kind.titles)) {
      told.add(kind.titles);
      did.push(kind.say(steps.filter((s) => kind.titles.includes(s.title))));
    }
  }
  if (known.size + others.size > 0) did.push(...text.used([...known], [...others]));
  const all = did.length > PHRASES_SHOWN ? text.andMore(did.slice(0, PHRASES_SHOWN - 1), steps.length) : text.together(did);
  return all.charAt(0).toUpperCase() + all.slice(1);
}

export function stepTitle(step: WorkStep, locale: TraceLocale): string {
  if (step.kind === "thinking") return thoughtTitle(step, locale);
  if (step.description) return step.description;
  const text = TRACE_TEXT[locale];
  if (step.title === "Find Tools") return text.foundTools(step.count ?? 1);
  if (step.title === "Run Command") {
    const title = step.status === "running" ? text.runningOne : toolTitle(step.title, locale);
    return [title, step.command?.replace(/\s+/g, " ").slice(0, 120)].filter(Boolean).join(" ");
  }
  return toolTitle(step.title, locale);
}

export function groupTitle(all: WorkStep[], active: boolean, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  const steps = all.filter((s) => s.kind === "tool");
  const lastStep = all.at(-1);
  if (steps.length === 0 && lastStep)
    return thoughtTitle({ ...lastStep, durationMs: all.reduce((sum, s) => sum + (s.durationMs ?? 0), 0) }, locale);
  if (active) {
    const current = steps.findLast((s) => s.status === "running") ?? (lastStep?.underway ? lastStep : undefined);
    return current ? stepTitle(current, locale) : text.thinking;
  }
  const work = steps.filter((s) => s.title !== "Find Tools");
  const told = work.length > 0 ? work : steps;
  if (told.length === 1 && told[0]) return stepTitle(told[0], locale);
  if (steps.every((s) => s.status === "stopped")) return text.stopped;
  const failed = steps.filter((s) => s.status === "failed").length;
  return `${whatWasDone(told, locale)}${failed > 0 ? text.someFailed(failed) : ""}`;
}

export function reportsTitle(counts: { all: number; failed: number; waiting: number }, locale: TraceLocale): string {
  const text = TRACE_TEXT[locale];
  const back = counts.all - counts.waiting;
  return [
    back > 0 ? text.reported(back) : "",
    counts.failed > 0 ? text.reportsFailed(counts.failed) : "",
    counts.waiting > 0 ? text.reportsNeedYou(counts.waiting) : "",
  ]
    .filter(Boolean)
    .join(locale === "zh" ? "，" : ", ");
}

export function latestStep(records: OarStreamRecord[], locale: TraceLocale): string {
  const step = groupOarRecords(records, true).findLast((item) => item.kind === "work")?.steps?.at(-1);
  if (!step) return "";
  return stepTitle(step.kind === "thinking" ? { ...step, underway: true } : step, locale);
}

export function activityLabel(raw: unknown, locale: TraceLocale) {
  const p = obj(raw);
  const text = TRACE_TEXT[locale];
  const phase = str(p.phase);
  if (phase === "tool") {
    const [title] = describeTool(str(p.tool));
    if (title === "Ask a Question" || title === "Request Approval") return "";
    return str(p.detail, text.activity[str(p.tool)], str(p.tool) && toolTitle(title, locale), text.working);
  }
  if (phase === "thinking") return text.thinking;
  if (phase === "retrying") return text.retrying(String(p.attempt ?? 1));
  return ["preparing", "starting", "awaiting_model", "compacting"].includes(phase) ? text.activity[phase] : "";
}
