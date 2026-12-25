import { OWN_BROWSER_TOOL, type OwnBrowserSetup, ownBrowserSetupOf } from "../../../../packages/shared/src/protocol/own-browser";
import type { OarStreamRecord } from "../api/types";
import { callIdOf, obj } from "./work-trace";

export interface BrowserSetupStop {
  setup: OwnBrowserSetup;
  at: number;
}

export function browserSetupStop(records: readonly OarStreamRecord[]): BrowserSetupStop | null {
  const calls = new Set<string>();
  let stop: BrowserSetupStop | null = null;
  for (const record of records) {
    if (record.kind !== "tool") continue;
    const payload = obj(record.payload);
    const id = callIdOf(payload);
    const text = JSON.stringify(payload);
    if (text.includes(OWN_BROWSER_TOOL)) calls.add(id);
    if (!calls.has(id)) continue;
    const setup = ownBrowserSetupOf(text);
    if (setup) stop = { setup, at: record.at };
    else if (payload.stage === "ended") stop = null;
  }
  return stop;
}

export function browserSetupWords(setup: OwnBrowserSetup): { title: string; body: string } {
  if (setup.state === "not-connected") return { title: "连接你的 Chrome", body: "在 Chrome 里安装 Browser MCP 扩展，并保持 Chrome 打开。" };
  if (setup.state === "paused") return { title: "Browser MCP 已暂停", body: "在扩展弹窗里点 Resume。" };
  return {
    title: "在 Browser MCP 扩展里点 Allow",
    body: setup.code ? "先核对扩展弹窗里的代码和这里一致。" : "扩展正在询问是否允许 Cairn 使用这个浏览器。",
  };
}
