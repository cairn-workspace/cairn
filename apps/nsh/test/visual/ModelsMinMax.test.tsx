import { expect, test } from "nsh/test";
import { captureStep } from "../capture-steps";
import { open } from "../open-app";

test("Models & Accounts fills available space cleanly at MIN (520x400) and MAX (1440x900)", async () => {
  const minApp = await open("./models-size-harness.tsx", {
    platform: "macos",
    colorScheme: "light",
    width: 520,
    height: 400,
  });
  await minApp.waitFor("models-harness-root");
  await minApp.waitFor("models-split-card");
  await minApp.wait(250);
  const minCard = minApp.layout("models-split-card")!;
  expect(minCard.width).toBeGreaterThan(280);
  await captureStep(minApp.window("main"), "03a-models-min", { label: "模型与账号 · 最小窗口 520×400" });

  await minApp.setViewport(1440, 900);
  await minApp.wait(300);
  let targetApp = minApp;
  let maxRoot = targetApp.layout("models-harness-root")!;
  if (maxRoot.width < 1200) {
    await minApp.window("main").pressClose();
    targetApp = await open("./models-size-harness.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1440,
      height: 900,
    });
    await targetApp.waitFor("models-harness-root");
    await targetApp.waitFor("models-split-card");
    await targetApp.wait(300);
    maxRoot = targetApp.layout("models-harness-root")!;
  }
  const maxCard = targetApp.layout("models-split-card")!;
  expect(maxCard.width).toBeGreaterThan(1000);
  expect(maxCard.height).toBeGreaterThan(640);
  const bottomGap = maxRoot.y + maxRoot.height - (maxCard.y + maxCard.height);
  expect(bottomGap).toBeLessThanOrEqual(36);
  expect(bottomGap).toBeGreaterThanOrEqual(0);
  await captureStep(targetApp.window("main"), "03c-models-max", { label: "模型与账号 · 最大宽屏 1440×900" });
});
