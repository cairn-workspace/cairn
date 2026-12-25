import { effect } from "nsh";
import { expect, test } from "nsh/test";
import {
  dismissToast,
  pauseToastDismiss,
  resumeToastDismiss,
  showToast,
  toastDuration,
  toastMessage,
  toastState,
  toastTone,
} from "../src/lib/toast";
import { emsOf, SLIDE_REST_MS, slideMs, slidesWhenLong } from "../src/lib/notice-line";

test("showToast and dismissToast update toastState and toastMessage atomically", () => {
  dismissToast();
  const snapshots: Array<{ msg: string | null; stateMsg: string | null; hasAction: boolean }> = [];
  effect(() => {
    const msg = toastMessage();
    const state = toastState();
    snapshots.push({
      msg,
      stateMsg: state?.message ?? null,
      hasAction: Boolean(state?.action),
    });
  });

  showToast("A", { loading: true });
  showToast("B", { tone: "ok", action: { label: "查看", onPress: () => {} } });
  dismissToast();

  for (const snap of snapshots) {
    expect(snap.msg).toBe(snap.stateMsg);
  }
  expect(snapshots).toEqual([
    { msg: null, stateMsg: null, hasAction: false },
    { msg: "A", stateMsg: "A", hasAction: false },
    { msg: "B", stateMsg: "B", hasAction: true },
    { msg: null, stateMsg: null, hasAction: false },
  ]);
});

test("loading suppresses auto-dismiss and hover pause freezes timer", async () => {
  dismissToast();
  showToast("加载中", { tone: "info", loading: true, durationMs: 40 });
  await new Promise((r) => setTimeout(r, 100));
  expect(toastMessage()).toBe("加载中");
  expect(toastState()?.loading).toBe(true);

  showToast("可暂停", { tone: "warn", durationMs: 50 });
  pauseToastDismiss();
  await new Promise((r) => setTimeout(r, 120));
  expect(toastMessage()).toBe("可暂停");
  expect(toastState()?.message).toBe("可暂停");

  resumeToastDismiss();
  expect(toastMessage()).toBe("可暂停");
  dismissToast();
  expect(toastMessage()).toBe(null);
  expect(toastState()).toBe(null);
});

test("a failure stays longer than a confirmation, and long text gets time to be read", () => {
  expect(toastTone({ message: "默认模型没有保存，请检查连接后再试" })).toBe("error");
  expect(toastDuration({ message: "已保存" })).toBe(2600);
  expect(toastDuration({ message: "保存失败" })).toBe(6000);
  expect(toastDuration({ message: "已归档「网店」", action: { label: "撤销", onPress: () => {} } })).toBe(4200);
  expect(toastDuration({ message: "长".repeat(80) })).toBe(8200);
  expect(toastDuration({ message: "长".repeat(400) })).toBe(12_000);
  expect(toastDuration({ message: "保存失败", durationMs: 50 })).toBe(50);
});

test("a line that slides has shown its last word before the notice goes away", () => {
  const ROOM = 330;
  const FONT = 13;
  for (const unit of ["存", "word "])
    for (let n = 1; n < 140; n++) {
      const message = unit.repeat(n);
      if (!slidesWhenLong(message)) continue;
      const over = emsOf(message) * FONT - ROOM + 14;
      if (over > 0) expect(SLIDE_REST_MS + slideMs(over)).toBeLessThan(toastDuration({ message, tone: "ok" }));
    }
});
