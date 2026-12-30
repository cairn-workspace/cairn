import { type App, type OpenOptions } from "nsh/test";
import { openChinese as open } from "../test/open-app";
import { type Feature, pathTo, type Step } from "./map";
import { NETWORK, SIGNED_IN, SITUATIONS } from "./world";

export interface FeatureAuditResult {
  id: string;
  title: string;
  colorScheme: "light" | "dark";
  status: "pass" | "fail";
  durationMs: number;
  consoleErrors: string[];
  error: string | null;
}

async function take(app: App, step: Step): Promise<void> {
  if ("key" in step) return app.keyboard.press(step.key);
  if ("choose" in step) return app.chooseMenuItem(step.choose);
  if ("link" in step) return app.openWithUrl(step.link);
  if ("scroll" in step) {
    await app.waitFor(step.scroll);
    return app.scroll(step.scroll, step.by);
  }
  const target = "press" in step ? step.press : "rightClick" in step ? step.rightClick : "hover" in step ? step.hover : "switchOn" in step ? step.switchOn : step.into;
  await app.waitFor(target);
  if ("switchOn" in step) return app.nativeEvent(step.switchOn, "change", { checked: true });
  if ("press" in step) return app.press(step.press);
  if ("rightClick" in step) return app.rightClick(step.rightClick);
  if ("hover" in step) return app.hover(step.hover);
  return app.type(step.into, step.type);
}

export async function visit(feature: Feature, { colorScheme, platform = "macos", network = {}, clock, modules }: Pick<OpenOptions, "clock" | "modules"> & { colorScheme?: "light" | "dark"; platform?: "macos" | "windows"; network?: Exclude<OpenOptions["network"], "live" | null | undefined> } = {}): Promise<App> {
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
          modules: modules ?? situation.modules,
        }),
    colorScheme,
    clock,
  });
  await app.waitFor(path[0]!.on === "phone" ? "phone-home" : start === "signed-out" ? "pairing-view" : "nav-coordinator");
  for (const stop of path) {
    for (const step of stop.enter) await take(app, step);
    await app.waitFor(stop.shows);
  }
  return app;
}

export async function auditFeature(
  feature: Feature,
  options: Pick<OpenOptions, "clock" | "modules"> & {
    colorScheme?: "light" | "dark";
    platform?: "macos" | "windows";
    network?: Exclude<OpenOptions["network"], "live" | null | undefined>;
  } = {},
): Promise<FeatureAuditResult> {
  const colorScheme = options.colorScheme ?? "light";
  const startedAt = Date.now();
  const consoleErrors: string[] = [];
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    consoleErrors.push(args.map((arg) => (typeof arg === "string" ? arg : String(arg))).join(" "));
    originalConsoleError(...args);
  };
  let errorMessage: string | null = null;
  try {
    const app = await visit(feature, { ...options, colorScheme });
    for (const id of feature.also ?? []) {
      await app.waitFor(id);
    }
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
  } finally {
    console.error = originalConsoleError;
  }
  if (!errorMessage && consoleErrors.length > 0) {
    errorMessage = `console.error emitted (${consoleErrors.length}): ${consoleErrors[0]}`;
  }
  return {
    id: feature.id,
    title: feature.title,
    colorScheme,
    status: errorMessage ? "fail" : "pass",
    durationMs: Date.now() - startedAt,
    consoleErrors,
    error: errorMessage,
  };
}
