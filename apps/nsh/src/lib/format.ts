import { machineDisplayName } from "../../../../packages/shared/src/machine-display-name";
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

export function isPureSystemNoise(msg: CairnMessage): boolean {
  if (msg.role === "system") return true;
  if (extractSystemEvent(msg.content) !== null) return true;
  return false;
}

export interface ExtractedWorkStep {
  key: string;
  kind: "thinking" | "tool";
  title: string;
  command?: string;
  detail: string;
  status?: string;
  icon: "terminal" | "file" | "search" | "git-branch" | "plug";
}

function guessToolIcon(name: string): ExtractedWorkStep["icon"] {
  const n = name.toLowerCase();
  if (n.includes("git")) return "git-branch";
  if (n.includes("search") || n.includes("grep") || n.includes("find") || n.includes("scan"))
    return "search";
  if (n.includes("read") || n.includes("write") || n.includes("edit") || n.includes("file"))
    return "file";
  if (n.includes("mcp") || n.includes("fetch") || n.includes("http")) return "plug";
  return "terminal";
}

function extractCommandString(obj: Record<string, unknown>): string | undefined {
  for (const k of ["command", "cmd"]) {
    if (typeof obj[k] === "string" && obj[k].trim()) return obj[k].trim();
  }
  for (const k of ["input", "args", "rawInput", "arguments"]) {
    const v = obj[k];
    if (!v || typeof v !== "object") continue;
    const rec = v as Record<string, unknown>;
    if (typeof rec.command === "string" && rec.command.trim()) return rec.command.trim();
    if (typeof rec.CommandLine === "string" && rec.CommandLine.trim()) return rec.CommandLine.trim();
    if (typeof rec.cmd === "string" && rec.cmd.trim()) return rec.cmd.trim();
    if (typeof rec.path === "string" && rec.path.trim()) return rec.path.trim();
    if (typeof rec.query === "string" && rec.query.trim()) return rec.query.trim();
  }
  return undefined;
}

export function extractMessageWorkSteps(msg: CairnMessage): ExtractedWorkStep[] {
  const content = msg.content;
  if (!Array.isArray(content)) return [];
  const steps: ExtractedWorkStep[] = [];
  content.forEach((raw, idx) => {
    if (!raw || typeof raw !== "object") return;
    const rec = raw as Record<string, unknown>;
    const t = typeof rec.type === "string" ? rec.type : "";
    if (t === "thinking") {
      const txt =
        typeof rec.thinking === "string" ? rec.thinking : typeof rec.text === "string" ? rec.text : "";
      if (txt.trim()) {
        steps.push({
          key: `${msg.id}-th-${idx}`,
          kind: "thinking",
          title: "思考",
          detail: txt.trim(),
          icon: "search",
        });
      }
    } else if (t === "toolCall" || t === "tool_use" || t === "tool_call") {
      const name =
        (typeof rec.name === "string" && rec.name) ||
        (typeof rec.title === "string" && rec.title) ||
        "Tool";
      const command = extractCommandString(rec);
      const rawArg = rec.input ?? rec.args ?? rec.rawInput ?? rec.arguments;
      const detail =
        rawArg !== undefined && rawArg !== null
          ? typeof rawArg === "string"
            ? rawArg
            : JSON.stringify(rawArg, null, 2)
          : "";
      steps.push({
        key: `${msg.id}-tc-${idx}`,
        kind: "tool",
        title: name,
        command,
        detail,
        icon: guessToolIcon(name),
      });
    } else if (t === "toolResult" || t === "tool_result") {
      const rawOut = rec.output ?? rec.content ?? rec.result ?? rec.text;
      const outStr =
        rawOut !== undefined && rawOut !== null
          ? typeof rawOut === "string"
            ? rawOut
            : JSON.stringify(rawOut, null, 2)
          : "";
      const lastTool = [...steps].reverse().find((s) => s.kind === "tool");
      if (lastTool) {
        if (outStr) lastTool.detail = outStr;
        if (rec.isError === true) lastTool.status = "error";
        else if (!lastTool.status) lastTool.status = "ok";
      } else if (outStr) {
        steps.push({
          key: `${msg.id}-tr-${idx}`,
          kind: "tool",
          title: (typeof rec.name === "string" && rec.name) || "Result",
          detail: outStr,
          status: rec.isError === true ? "error" : "ok",
          icon: "terminal",
        });
      }
    }
  });
  return steps;
}

export function extractThinkingText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const item of content) {
    if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (rec.type === "thinking") {
        const t =
          typeof rec.thinking === "string" ? rec.thinking : typeof rec.text === "string" ? rec.text : "";
        if (t.trim().length > 0) chunks.push(t.trim());
      }
    }
  }
  return chunks.join("\n\n");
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

export function formatDurationShort(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
}

export function machineActivity(machine: CairnMachine) {
  if (!machine.online) {
    if (machine.starting) return "启动中";
    const age = formatRelativeAge(machine.lastSeenAt);
    return age ? `离线 · ${age}` : "离线";
  }
  const running = machine.running?.length ?? 0;
  const queued = machine.queued?.length ?? 0;
  return running || queued ? `运行中 ${running}    排队 ${queued}` : "空闲";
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
  dsh: "DSH",
  anthropic: "Anthropic",
  openai: "OpenAI",
};
export function providerName(key: string, label?: string) {
  return providerNames[key] ?? label ?? key;
}
