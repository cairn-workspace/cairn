import type { CairnMachine, ComputerRecord } from "../api/types";

export interface MachineSurface {
  id: "desktop" | "browser" | "terminal";
  label: string;
  icon: string;
  detail: string;
  computerId?: string;
  available: boolean;
}

const DESKTOP_REASONS: Record<string, string> = {
  "unsupported-platform": "这台机器不支持",
  "no-display": "没有接显示器",
  "not-installed": "还没装桌面组件",
  installing: "正在安装桌面组件",
  "install-failed": "桌面组件安装失败",
  "needs-permission": "等待系统授权",
  "screen-sharing-off": "屏幕共享没开",
};

function desktopDetail(machine: CairnMachine): { available: boolean; detail: string } {
  const desktop = machine.capabilities?.desktop;
  if (!desktop) return { available: false, detail: "需要更新这台机器上的 Cairn" };
  if (!desktop.ready) return { available: false, detail: DESKTOP_REASONS[desktop.reason ?? ""] ?? "暂时打不开" };
  return { available: true, detail: desktop.screenLocked ? "已锁屏" : "" };
}

export function machineSurfaces(machine: CairnMachine, computers: readonly ComputerRecord[]): MachineSurface[] {
  if (!machine.online) return [];
  const own = computers.filter((c) => c.machine?.id === machine.id);
  const surfaces: MachineSurface[] = [];
  const desktop = own.find((c) => c.kind === "desktop");
  if (desktop) {
    surfaces.push({ id: "desktop", label: "桌面", icon: "monitor", computerId: desktop.id, ...desktopDetail(machine) });
  }
  for (const browser of own.filter((c) => c.kind === "browser" && c.state === "running")) {
    const page = browser.activity?.title?.trim() || browser.activity?.url || "";
    surfaces.push({ id: "browser", label: "浏览器", icon: "globe", detail: page, computerId: browser.id, available: true });
  }
  surfaces.push({ id: "terminal", label: "终端", icon: "terminal", detail: "", available: true });
  return surfaces;
}

export function orderMachines(machines: readonly CairnMachine[]): CairnMachine[] {
  return [...machines].sort((a, b) => Number(Boolean(b.online)) - Number(Boolean(a.online)));
}
