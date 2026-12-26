import { type App, open, type OpenOptions } from "nsh/test";
import { type Feature, pathTo, type Step } from "./map";
import { NETWORK, SIGNED_IN, SITUATIONS } from "./world";

async function take(app: App, step: Step): Promise<void> {
  if ("key" in step) return app.keyboard.press(step.key);
  if ("choose" in step) return app.chooseMenuItem(step.choose);
  if ("link" in step) return app.openWithUrl(step.link);
  const target = "press" in step ? step.press : "rightClick" in step ? step.rightClick : "hover" in step ? step.hover : "switchOn" in step ? step.switchOn : step.into;
  await app.waitFor(target);
  if ("switchOn" in step) return app.nativeEvent(step.switchOn, "change", { checked: true });
  if ("press" in step) return app.press(step.press);
  if ("rightClick" in step) return app.rightClick(step.rightClick);
  if ("hover" in step) return app.hover(step.hover);
  return app.type(step.into, step.type);
}

export async function visit(feature: Feature, { colorScheme, platform = "macos", network = {}, clock, reducedMotion, modules }: Pick<OpenOptions, "clock" | "reducedMotion" | "modules"> & { colorScheme?: "light" | "dark"; platform?: "macos" | "windows"; network?: Exclude<OpenOptions["network"], "live" | null | undefined> } = {}): Promise<App> {
  const path = pathTo(feature.id);
  const start = path[0]!.start;
  const given = path.map((stop) => stop.given).find(Boolean);
  const situation = given ? SITUATIONS[given] : {};
  const app = await open("../App.tsx", {
    ...(path[0]!.on === "phone"
      ? { platform: "ios" as const, width: 393, height: 852 }
      : { platform, ...(platform === "windows" ? { width: 1000, height: 660 } : { width: 1280, height: 820 }) }),
    ...(start === "signed-out"
      ? {
          storage: {},
          network: { ...NETWORK, "GET *api/bootstrap": { status: 401, body: { error: "Unauthorized" } } },
          modules: { os: { homedir: () => "/nobody" }, "cairn/native": { "LocalHost.available": true } },
        }
      : {
          storage: { ...SIGNED_IN, ...situation.storage },
          network: { ...NETWORK, ...situation.network, ...network },
          modules: { ...situation.modules, ...modules, "cairn/native": { "Graphics.hasCard": true, ...situation.modules?.["cairn/native"], ...modules?.["cairn/native"] } },
        }),
    colorScheme,
    clock,
    reducedMotion,
  });
  await app.waitFor(path[0]!.on === "phone" ? "phone-home" : start === "signed-out" ? "pairing-view" : "nav-coordinator");
  for (const stop of path) {
    for (const step of stop.enter) await take(app, step);
    await app.waitFor(stop.shows);
  }
  return app;
}
