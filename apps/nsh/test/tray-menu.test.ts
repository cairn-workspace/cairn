import { expect, test } from "nsh/test";
import type { CairnTodo } from "../src/api/types";
import { TRAY_MAX_ROWS, trayMenuItems, trayWaitingCount } from "../src/lib/tray-menu";

const todo = (id: string): CairnTodo => ({ id, title: `任务 ${id}` });

test("each task row in the menu bar menu opens its own task, and the overflow row opens Coordinator", () => {
  const opened: string[] = [];
  const waiting = Array.from({ length: TRAY_MAX_ROWS + 2 }, (_, i) => todo(`w${i}`));
  const items = trayMenuItems(
    { sections: [{ id: "needs_input", label: "等你处理", items: waiting }, { id: "resolved", label: "已解决", items: [todo("r")] }], machines: [], userName: null },
    { openCoordinator: () => opened.push("coordinator"), openTask: (t) => opened.push(t.id), openSettings: () => opened.push("settings") },
  );
  const byLabel = (label: string) => items.find((i) => "label" in i && i.label === label) as { onSelect?: () => void } | undefined;
  byLabel("任务 w1")?.onSelect?.();
  byLabel("还有 2 项…")?.onSelect?.();
  byLabel("设置…")?.onSelect?.();
  expect(opened).toEqual(["w1", "coordinator", "settings"]);
  expect(byLabel("任务 r")).toBe(undefined);
  expect(byLabel(`任务 w${TRAY_MAX_ROWS}`)).toBe(undefined);
  expect(trayWaitingCount([{ id: "needs_input", label: "等你处理", items: waiting }])).toBe(TRAY_MAX_ROWS + 2);
});

test("with nothing waiting the menu says so instead of showing empty groups", () => {
  const items = trayMenuItems({ sections: [], machines: [], userName: "xmon" }, { openCoordinator() {}, openTask() {}, openSettings() {} });
  const labels = items.map((i) => ("label" in i ? i.label : "—"));
  expect(labels).toEqual(["Coordinator", "—", "没有等你的事", "—", "设置…", "xmon", "退出 Cairn"]);
});
