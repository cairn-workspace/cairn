import { RUNNER_OFFLINE_KIND, type RunnerOfflineContent } from "../../../../packages/shared/src/records/message";
import { machineDisplayName } from "../../../../packages/shared/src/machine-display-name";
import { type TurnErrorSource, turnErrorCopy } from "../../../../packages/shared/src/turn-error-copy";
import type { CairnMachine, CairnMessage, CairnTodo } from "../api/types";

export function phaseTone(phase?: string | null): "running" | "waiting" | "error" | "done" {
  const p = (phase ?? "").toLowerCase();
  if (
    p.includes("run") ||
    p.includes("stream") ||
    p.includes("work") ||
    p.includes("plan") ||
    p.includes("build")
  ) {
    return "running";
  }
  if (
    p.includes("wait") ||
    p.includes("ask") ||
    p.includes("need") ||
    p.includes("review") ||
    p.includes("pause")
  ) {
    return "waiting";
  }
  if (p.includes("fail") || p.includes("error") || p.includes("block")) {
    return "error";
  }
  return "done";
}

export function phaseLabel(phase?: string | null): string {
  const p = (phase ?? "").toLowerCase();
  if (!p) return "待命";
  if (p.includes("run") || p.includes("work") || p.includes("build")) return "运行中";
  if (p.includes("plan")) return "规划中";
  if (p.includes("wait") || p.includes("ask") || p.includes("need")) return "待确认";
  if (p.includes("review")) return "待验收";
  if (p.includes("fail") || p.includes("error")) return "异常";
  if (p.includes("stop") || p.includes("cancel")) return "已停止";
  if (p.includes("done") || p.includes("complete") || p.includes("merged") || p.includes("landed"))
    return "已完成";
  return phase ?? "待命";
}

export interface SystemEventView {
  kind: string;
  label: string;
  detail: string;
  tone: "running" | "waiting" | "error" | "done";
  raw: string;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function extractSystemEvent(content: unknown): SystemEventView | null {
  const obj = parseJsonObject(content);
  if (!obj) return null;

  const kind = typeof obj.kind === "string" ? obj.kind : "";
  if (kind === "toolcall") return null;
  if (kind === "oar_quota_wait") {
    const state = typeof obj.state === "string" ? obj.state : "updated";
    const quota =
      obj.quota && typeof obj.quota === "object" ? (obj.quota as Record<string, unknown>) : null;
    const provider = typeof quota?.providerId === "string" ? quota.providerId : "未知服务商";
    const reason = typeof quota?.reason === "string" ? quota.reason : "";
    const stateText =
      state === "cancelled"
        ? "已取消"
        : state === "waiting"
          ? "等待恢复"
          : state === "resumed"
            ? "已恢复"
            : state;
    return {
      kind,
      label: `配额等待${stateText} · ${provider}`,
      detail: reason || `会话配额状态已更新为 ${stateText}`,
      tone: state === "cancelled" ? "done" : state === "waiting" ? "waiting" : "running",
      raw: JSON.stringify(obj, null, 2),
    };
  }

  if (kind === "compaction") {
    return {
      kind,
      label: "上下文已完成无感压缩",
      detail: "主会话保持不中断，旧上下文摘要已自动衔接。",
      tone: "done",
      raw: JSON.stringify(obj, null, 2),
    };
  }

  const hasProse =
    typeof obj.text === "string" ||
    typeof obj.markdown === "string" ||
    typeof obj.content === "string" ||
    typeof obj.question === "string" ||
    Array.isArray(obj.parts);
  if (!hasProse && (kind || typeof obj.sessionId === "string" || typeof obj.teamId === "string")) {
    return {
      kind: kind || "system",
      label: kind ? `系统事件 · ${kind}` : "系统状态记录",
      detail: "点击展开查看原始事件数据",
      tone: "done",
      raw: JSON.stringify(obj, null, 2),
    };
  }
  return null;
}

export function turnFailureOf(content: unknown): TurnErrorSource | null {
  const obj = parseJsonObject(content);
  if (obj?.kind !== "chief_turn_error" || typeof obj.message !== "string") return null;
  return { ...obj, message: obj.message };
}

export function turnFailureText(error: TurnErrorSource): { title: string; why: string; swap: boolean } {
  const copy = turnErrorCopy(error, true);
  const vars: Record<string, string> = { ...copy.vars, provider: (error.provider ? providerName(error.provider) : "") || "该服务商" };
  const fill = (text: string) => text.replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? "");
  const usableAt = /next usable at (\S+)/.exec(error.message)?.[1];
  const at = usableAt ? new Date(usableAt) : null;
  const known = at !== null && !Number.isNaN(at.getTime());
  const day = known && at.toDateString() !== new Date().toDateString() ? `${at.getMonth() + 1}/${at.getDate()} ` : "";
  return {
    title: known ? `${fill(copy.title)}，${day}${formatTimeShort(at.getTime())} 恢复` : fill(copy.title),
    why: known ? "" : fill(copy.why),
    swap: copy.actions.includes("swap") || copy.actions.includes("pick"),
  };
}

export function extractRunnerOfflineNotice(content: unknown): RunnerOfflineContent | null {
  const obj = parseJsonObject(content);
  if (!obj || obj.kind !== RUNNER_OFFLINE_KIND) return null;
  if (typeof obj.machineId !== "string" || typeof obj.machineName !== "string") return null;
  if (!Array.isArray(obj.todos)) return null;
  const todos: RunnerOfflineContent["todos"] = [];
  for (const raw of obj.todos) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || typeof t.title !== "string") continue;
    const st = t.state;
    const state: RunnerOfflineContent["todos"][number]["state"] =
      st === "waiting" || st === "started" || st === "moved" || st === "gone" ? st : "waiting";
    todos.push({
      id: t.id,
      seqNum: typeof t.seqNum === "number" ? t.seqNum : 0,
      title: t.title,
      state,
    });
  }
  return {
    kind: RUNNER_OFFLINE_KIND,
    machineId: obj.machineId,
    machineName: obj.machineName,
    lastSeenAt: typeof obj.lastSeenAt === "number" ? obj.lastSeenAt : 0,
    todos,
    backAt: typeof obj.backAt === "number" ? obj.backAt : null,
    recoveredAt: typeof obj.recoveredAt === "number" ? obj.recoveredAt : null,
  };
}

export function isPureSystemNoise(msg: CairnMessage): boolean {
  if (turnFailureOf(msg.content)) return false;
  if (extractRunnerOfflineNotice(msg.content)) return false;
  if (msg.role === "system") return true;
  if (extractSystemEvent(msg.content) !== null) return true;
  return false;
}

export function extractMessageText(content: unknown): string {
  if (extractSystemEvent(content)) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        if (item.trim().length > 0) chunks.push(item);
        continue;
      }
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string" && rec.text.length > 0) {
          chunks.push(rec.text);
        } else if (rec.type === undefined && typeof rec.text === "string" && rec.text.length > 0) {
          chunks.push(rec.text);
        }
      }
    }
    return chunks.join("\n\n");
  }
  if (!content || typeof content !== "object") return "";
  const obj = content as Record<string, unknown>;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.markdown === "string") return obj.markdown;
  if (typeof obj.content === "string") return obj.content;
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function extractQuestionBlock(
  msg: CairnMessage,
): {
  question: string;
  options: { label: string; description?: string; recommended?: boolean }[];
} | null {
  if (!msg.content || typeof msg.content !== "object" || Array.isArray(msg.content)) return null;
  const obj = msg.content as Record<string, unknown>;
  const qText =
    typeof obj.question === "string"
      ? obj.question
      : typeof obj.prompt === "string" && Array.isArray(obj.options)
        ? obj.prompt
        : null;
  if (!qText || !Array.isArray(obj.options)) return null;
  const options: { label: string; description?: string; recommended?: boolean }[] = [];
  for (const o of obj.options) {
    if (typeof o === "string") {
      options.push({ label: o });
    } else if (o && typeof o === "object") {
      const rec = o as Record<string, unknown>;
      const label =
        typeof rec.label === "string" ? rec.label : typeof rec.title === "string" ? rec.title : "";
      if (label) {
        options.push({
          label,
          description: typeof rec.description === "string" ? rec.description : undefined,
          recommended: rec.recommended === true,
        });
      }
    }
  }
  if (options.length === 0) return null;
  return { question: qText, options };
}

export function todoSummarySubtitle(todo: CairnTodo): string {
  const parts: string[] = [phaseLabel(todo.phase)];
  if (todo.seqNum != null) parts.push(`#${todo.seqNum}`);
  if (todo.hasChanges) parts.push("有改动");
  return parts.join(" · ");
}

export function formatTimeShort(ts?: string | number | null): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 100_000) return `${Math.round(n / 1000)}K`;
  return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}K`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB`;
}

export function formatRelativeAge(ts?: string | number | null): string {
  if (!ts) return "";
  const ms = typeof ts === "number" ? ts : new Date(ts).getTime();
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

export function machineActivity(machine: CairnMachine) {
  if (!machine.online) {
    if (machine.starting) return "启动中";
    const age = formatRelativeAge(machine.lastSeenAt);
    return age ? `离线 · ${age}` : "离线";
  }
  const running = machine.running?.length ?? 0;
  return running > 0 ? `运行中 ${running}` : "空闲";
}

export function deviceName(m?: CairnMachine) {
  if (!m) return "执行机";
  return machineDisplayName({ name: m.name || m.hostname || m.id, capabilities: m.capabilities });
}

const providerNames: Record<string, string> = {
  claude: "Claude",
  "claude-code": "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  devin: "Devin",
  opencode: "OpenCode",
  codebuddy: "CodeBuddy",
  doubao: "豆包",
  "acp:doubao": "豆包",
  "opencode-go": "OpenCode Go",
  pi: "Pi",
  qoder: "Qoder",
  "minimax-code": "MiniMax Code",
  grok: "Grok",
  xai: "Grok",
  copilot: "GitHub Copilot",
  "github-copilot": "GitHub Copilot",
  dsh: "DSH",
  anthropic: "Anthropic",
  openai: "OpenAI",
};
const effortNames: Record<string, string> = {
  auto: "默认",
  none: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};

export const effortName = (level: string | null) => effortNames[level ?? "auto"] ?? level ?? "默认";

export function providerName(key: string, label?: string) {
  return providerNames[key] ?? label ?? key;
}
