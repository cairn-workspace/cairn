import { type Cadence, DEFAULT_CADENCE, EVERY_DAY, WEEKDAYS } from "../lib/automation-cadence";

export interface AutomationTemplate {
  id: string;
  group: "代码" | "工作" | "这台电脑";
  icon: string;
  title: string;
  prompt: string;
  cadence: Cadence;
}

const at = (hour: number, minute = 0, days: number[] = WEEKDAYS): Cadence => ({ ...DEFAULT_CADENCE, hour, minute, days });
const every = (hours: number, days: number[] = WEEKDAYS): Cadence => ({ ...DEFAULT_CADENCE, every: "hours", hours, days });

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
  {
    id: "main-red",
    group: "代码",
    icon: "bug",
    title: "主分支为什么红了",
    prompt: "检查主分支最近一次 CI。如果是红的，找出第一个让它变红的提交和失败的原因，给出修复建议；全绿就不用回复。",
    cadence: at(8, 30),
  },
  {
    id: "review-commits",
    group: "代码",
    icon: "search",
    title: "检查今天的提交",
    prompt: "检查今天所有提交里的缺陷：逻辑错误、漏掉的失败路径、没迁移完的调用方。只列真实的问题，每条带文件和行号。",
    cadence: at(18),
  },
  {
    id: "triage-issues",
    group: "代码",
    icon: "list-checks",
    title: "整理新 issue",
    prompt: "读过去一小时新开的 issue，判断类型和优先级，指出重复的，并为能直接动手的写出第一步。没有新 issue 就不用回复。",
    cadence: every(1),
  },
  {
    id: "deploy-check",
    group: "代码",
    icon: "rocket",
    title: "核对线上部署",
    prompt: "核对线上运行的版本是否包含主分支最新提交，并检查健康状态。一切正常就不用回复，不一致时说明差了哪些提交。",
    cadence: every(2),
  },
  {
    id: "dependencies",
    group: "代码",
    icon: "package",
    title: "更新依赖",
    prompt: "检查过期和有安全公告的依赖，把能安全升级的升级掉并跑测试，剩下的说明为什么不升。",
    cadence: at(10, 0, [1]),
  },
  {
    id: "release-notes",
    group: "代码",
    icon: "book-open",
    title: "起草更新说明",
    prompt: "根据本周合并的改动起草一份更新说明，按用户能感受到的变化来写，不写内部重构。",
    cadence: at(15, 0, [5]),
  },
  {
    id: "standup",
    group: "工作",
    icon: "list-filter",
    title: "写今天的进展",
    prompt: "总结上一个工作日完成的任务、正在进行的任务和卡住的地方，写成三段简短的站会内容。",
    cadence: at(9),
  },
  {
    id: "waiting",
    group: "工作",
    icon: "bell",
    title: "提醒我还没回的事",
    prompt: "列出所有在等我确认、验收或回答的任务，按等待时间排序，每条写明我需要做什么决定。没有就不用回复。",
    cadence: at(17),
  },
  {
    id: "competitors",
    group: "工作",
    icon: "compass",
    title: "看同类产品的更新",
    prompt: "查看同类产品这一周的更新日志，挑出值得我们借鉴的，说明它解决了什么问题，附原始链接。",
    cadence: at(10, 0, [1]),
  },
  {
    id: "downloads",
    group: "这台电脑",
    icon: "folder",
    title: "整理桌面和下载",
    prompt: "把桌面和下载文件夹里的文件按类型归类到子文件夹，不删除任何东西，最后列出移动了哪些。",
    cadence: at(18, 0, EVERY_DAY),
  },
  {
    id: "disk",
    group: "这台电脑",
    icon: "hard-drive",
    title: "看看磁盘被什么占了",
    prompt: "找出占用磁盘最多的缓存、旧构建产物和大文件，列出可以清理的清单和大小，等我确认后再清理。",
    cadence: at(16, 0, [5]),
  },
];
