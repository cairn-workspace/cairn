import { cleanup, computed, effect, signal, untracked } from "nsh";
import {
  acquireMobileControl,
  closeMobileSession,
  frameToDataUri,
  mobileDeviceKindFor,
  openMobileSession,
  releaseMobileControl,
  sendMobileInput,
  streamMobileFrames,
} from "../../api/mobile-bridge";
import { t } from "../../i18n";
import type { MobileControlHolder, MobileDeviceTarget, MobileToolbarAction } from "../../lib/mobile-device";
import { hostConfig, showToast } from "../../store/app-store";
import { MobileLiveView } from "./MobileLiveView";

export interface MobileLiveTabProps {
  device: MobileDeviceTarget;
  initialControl?: MobileControlHolder;
  active?: boolean;
}

function actionLabel(action: MobileToolbarAction): string {
  switch (action) {
    case "back":
      return t("mobile.action.back");
    case "home":
      return t("mobile.action.home");
    case "screenshot":
      return t("mobile.action.screenshot");
  }
}

export function MobileLiveTab(props: MobileLiveTabProps) {
  const sessionId = signal<string | null>(null);
  const liveFrameUri = signal<string | null>(null);
  const holderId = `nsh-owner-${props.device.id}`;
  let generation = 0;
  let streamAbort: AbortController | null = null;
  let heldByHuman = false;

  const teardown = () => {
    streamAbort?.abort();
    streamAbort = null;
    const host = untracked(hostConfig);
    const sid = untracked(sessionId);
    sessionId.set(null);
    if (host && sid) {
      if (heldByHuman) {
        heldByHuman = false;
        void releaseMobileControl(host, sid, "human", holderId);
      }
      void closeMobileSession(host, sid);
    }
  };

  effect(() => {
    const host = hostConfig();
    const device = props.device;
    generation += 1;
    const gen = generation;
    liveFrameUri.set(null);
    teardown();
    if (!host || !device.online) return;

    void (async () => {
      try {
        const opened = await openMobileSession(host, {
          machineId: device.id,
          deviceId: device.id,
          deviceKind: mobileDeviceKindFor(device),
        });
        if (gen !== generation) {
          void closeMobileSession(host, opened.sessionId);
          return;
        }
        sessionId.set(opened.sessionId);
        if (props.initialControl === "human") {
          const acq = await acquireMobileControl(host, opened.sessionId, "human", holderId, true);
          if (gen === generation && acq.ok) heldByHuman = true;
        }
        const ac = new AbortController();
        streamAbort = ac;
        void streamMobileFrames(
          host,
          opened.sessionId,
          { holder: "human", holderId },
          (frame) => {
            if (gen !== generation) return;
            const uri = frameToDataUri(frame);
            if (uri) liveFrameUri.set(uri);
          },
          ac.signal,
        ).catch(() => undefined);
      } catch {
      }
    })();
  });

  cleanup(teardown);
  effect(() => {
    if (props.active !== false) return;
    untracked(() => {
      const host = hostConfig();
      const sid = sessionId();
      if (host && sid && heldByHuman) {
        heldByHuman = false;
        void releaseMobileControl(host, sid, "human", holderId);
      }
    });
  });

  const mergedDevice = computed<MobileDeviceTarget>(() => ({
    ...props.device,
    frameUri: liveFrameUri() ?? props.device.frameUri ?? null,
  }));

  const handleControlChange = async (holder: MobileControlHolder): Promise<boolean> => {
    const host = hostConfig();
    const sid = sessionId();
    if (!host || !sid) return true;
    if (holder === "human") {
      const res = await acquireMobileControl(host, sid, "human", holderId, true);
      if (!res.ok) {
        showToast(t("mobile.control.conflict"), { tone: "warn" });
        return false;
      }
      heldByHuman = true;
      return true;
    }
    heldByHuman = false;
    await releaseMobileControl(host, sid, "human", holderId);
    return true;
  };

  const handleAction = async (action: MobileToolbarAction) => {
    const host = hostConfig();
    const sid = sessionId();
    if (!host || !sid) {
      showToast(t("mobile.action.bridgePending", { action: actionLabel(action) }), { tone: "info" });
      return;
    }
    const res = await sendMobileInput(host, sid, "human", holderId, { kind: action });
    if (!res.ok) {
      showToast(t("mobile.action.controlConflict"), { tone: "warn" });
      return;
    }
    if (action === "screenshot") {
      showToast(t("mobile.action.screenshotDone"), { tone: "ok" });
      return;
    }
    showToast(t("mobile.action.sent", { action: actionLabel(action) }), { tone: "ok" });
  };

  const handleTap = async (x: number, y: number) => {
    const host = hostConfig();
    const sid = sessionId();
    if (!host || !sid) return;
    const res = await sendMobileInput(host, sid, "human", holderId, { kind: "tap", x, y });
    if (!res.ok) {
      showToast(t("mobile.action.controlConflict"), { tone: "warn" });
    }
  };

  return (
    <MobileLiveView
      device={mergedDevice()}
      initialControl={props.initialControl}
      onAction={(action) => void handleAction(action)}
      onControlChange={handleControlChange}
      onTap={(x, y) => void handleTap(x, y)}
    />
  );
}
