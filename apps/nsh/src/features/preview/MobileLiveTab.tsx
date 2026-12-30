import { cleanup, computed, effect, signal, untracked, View } from "nsh";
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
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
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
  const actionState = useFallibleAction<"control" | "action" | "tap">({ resetOn: () => props.device.id });
  const retryHandler = signal<(() => void) | null>(null);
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
        actionState.clearError();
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
      } catch (err) {
        if (gen === generation) {
          retryHandler.set(null);
          actionState.setError(err instanceof Error ? err.message : String(err));
        }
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
    retryHandler.set(() => void handleControlChange(holder));
    return actionState.run(
      async () => {
        if (holder === "human") {
          const res = await acquireMobileControl(host, sid, "human", holderId, true);
          if (!res.ok) return { ok: false, error: t("mobile.control.conflict") };
          heldByHuman = true;
          return { ok: true };
        }
        heldByHuman = false;
        await releaseMobileControl(host, sid, "human", holderId);
        return { ok: true };
      },
      { key: "control", fallbackError: t("mobile.control.conflict") },
    );
  };

  const handleAction = async (action: MobileToolbarAction) => {
    const host = hostConfig();
    const sid = sessionId();
    if (!host || !sid) {
      showToast(t("mobile.action.bridgePending", { action: actionLabel(action) }), { tone: "info" });
      return;
    }
    retryHandler.set(() => void handleAction(action));
    const ok = await actionState.run(
      async () => {
        const res = await sendMobileInput(host, sid, "human", holderId, { kind: action });
        if (!res.ok) return { ok: false, error: t("mobile.action.controlConflict") };
        return { ok: true };
      },
      { key: "action", fallbackError: t("mobile.action.controlConflict") },
    );
    if (!ok) return;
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
    retryHandler.set(() => void handleTap(x, y));
    await actionState.run(
      async () => {
        const res = await sendMobileInput(host, sid, "human", holderId, { kind: "tap", x, y });
        if (!res.ok) return { ok: false, error: t("mobile.action.controlConflict") };
        return { ok: true };
      },
      { key: "tap", fallbackError: t("mobile.action.controlConflict") },
    );
  };

  return (
    <View class="relative flex-1">
      <MobileLiveView
        device={mergedDevice()}
        initialControl={props.initialControl}
        onAction={(action) => void handleAction(action)}
        onControlChange={handleControlChange}
        onTap={(x, y) => void handleTap(x, y)}
      />
      <If when={actionState.error() !== null}>
        <View class="absolute left-3 right-3 top-3">
          <InlineError
            testID="mobile-live-action-error"
            compact
            message={actionState.error() ?? ""}
            onRetry={retryHandler() ?? undefined}
            onDismiss={actionState.clearError}
          />
        </View>
      </If>
    </View>
  );
}
