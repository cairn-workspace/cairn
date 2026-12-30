import { mount, Text, View } from "nsh";
import { Button } from "nsh/base";
import { GeneralSection } from "../src/features/settings/GeneralSection";
import {
  errorReportStatus,
  notifyClientTechnicalFailure,
  setClientErrorAutoReportEnabled,
} from "../src/lib/client-error-report";
import { hostConfig } from "../src/store/app-store/state";

let seq = 0;

function ClientErrorReportEntry() {
  hostConfig.set({ id: "test", name: "test", url: "https://cairn.test", token: "k", source: "local-config" });

  const stepStatus = () => {
    const cur = errorReportStatus();
    if (cur.kind === "idle") {
      errorReportStatus.set({ kind: "pending", mode: "sending" });
    } else if (cur.kind === "pending" && cur.mode === "sending") {
      errorReportStatus.set({ kind: "failed", reason: "rejected" });
    } else if (cur.kind === "failed") {
      errorReportStatus.set({ kind: "pending", mode: "cached" });
    } else if (cur.kind === "pending") {
      errorReportStatus.set({
        kind: "sent",
        onServer: "sent",
        issueNumber: 4321,
        issueUrl: "https://github.com/cairn-workspace/cairn/issues/4321",
      });
    } else {
      errorReportStatus.set({ kind: "idle" });
    }
  };

  return (
    <View style={{ width: 1180, height: 780 }} class="relative">
      <View class="flex-1">
        <GeneralSection />
      </View>
      <View
        class="flex-row items-center gap-1"
        style={{ position: "absolute", top: 2, right: 8, height: 22, zIndex: 999 }}
      >
        <Button
          testID="ctl-er-notify"
          class="h-[20px] px-2 rounded bg-primary"
          onPress={() => {
            seq += 1;
            void notifyClientTechnicalFailure({
              source: "update",
              errorSummary: `Update to 0.1.9804 failed: EPERM rename C:\\Users\\OwnerName\\Cairn.exe os error 5 seq${seq}`,
              technicalDetail: `token=sk-${"liveSecretKey123456789"} denied seq ${seq}`,
            });
          }}
        >
          <Text class="text-[10px] text-primary-foreground">{"notify"}</Text>
        </Button>
        <Button testID="ctl-er-step" class="h-[20px] px-2 rounded bg-foreground/[0.1]" onPress={stepStatus}>
          <Text class="text-[10px] text-foreground">{"step"}</Text>
        </Button>
        <Button
          testID="ctl-er-disable"
          class="h-[20px] px-2 rounded bg-foreground/[0.1]"
          onPress={() => setClientErrorAutoReportEnabled(false)}
        >
          <Text class="text-[10px] text-foreground">{"off"}</Text>
        </Button>
        <Button
          testID="ctl-er-enable"
          class="h-[20px] px-2 rounded bg-foreground/[0.1]"
          onPress={() => setClientErrorAutoReportEnabled(true)}
        >
          <Text class="text-[10px] text-foreground">{"on"}</Text>
        </Button>
      </View>
    </View>
  );
}

mount(ClientErrorReportEntry);
