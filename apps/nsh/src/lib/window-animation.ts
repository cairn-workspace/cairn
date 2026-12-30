import { currentPlatformOs, isPlatformCapabilityNative } from "./platform/index";
import { run } from "process";

const WINDOW_ANIMATION_SCRIPT = [
  'app=$(ps -o comm= -p "$PPID")',
  'case "$app" in *.app/Contents/MacOS/*) ;; *) exit 0 ;; esac',
  'id=$(/usr/bin/defaults read "${app%/MacOS/*}/Info" CFBundleIdentifier) || exit 1',
  '/usr/bin/defaults write "$id" NSAutomaticWindowAnimationsEnabled -bool false',
].join("\n");

export async function turnOffAutomaticWindowAnimation(): Promise<void> {
  if (!isPlatformCapabilityNative("window_zoom_suppression", currentPlatformOs())) return;
  await run("/bin/zsh", ["-c", WINDOW_ANIMATION_SCRIPT], { timeoutMs: 4000 }).catch(() => {});
}
