import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { OnboardingFlow } from "../src/features/shell/OnboardingFlow";
import { ToastBanner } from "../src/features/shell/ToastBanner";
import {
  closeOnboarding,
  noteAppVersion,
  onboardingDue,
  onboardingOpen,
  openOnboarding,
  setAppUpdateStateForTest,
  updatedTo,
} from "../src/store/app-store";

openOnboarding();
setAppUpdateStateForTest({
  phase: "ready",
  version: "0.1.9450",
  notes: "Regular update without mandatory floor.",
  progress: 1,
  error: null,
});

function OnboardingUpdateEntry() {
  const noteStatus = signal("pending");
  return (
    <View testID="entry" class="flex-1 bg-background">
      <If when={onboardingOpen()}>
        <OnboardingFlow />
      </If>
      <If when={!onboardingOpen()}>
        <View testID="post-onboarding-surface" class="flex-1 items-center justify-center bg-background">
          <Text class="text-[20px] font-medium text-foreground">欢迎进入 Cairn</Text>
          <Text class="mt-2 text-[13px] text-muted-foreground">引导已完成，后台预下载的更新可按需重启生效。</Text>
        </View>
      </If>
      <View class="absolute left-3 bottom-3 flex-row gap-2 opacity-0">
        <Button
          testID="harness-mandatory"
          onPress={() =>
            setAppUpdateStateForTest({
              phase: "ready",
              version: "0.1.9500",
              notes: "minRequiredVersion: 0.1.9500\nCritical onboarding fix.",
              progress: 1,
              error: null,
            })
          }
        >
          <Text>mandatory</Text>
        </Button>
        <Button
          testID="harness-note-version"
          onPress={async () => {
            onboardingDue.set(true);
            updatedTo.set(null);
            await noteAppVersion("0.2.0");
            noteStatus.set(updatedTo() === null ? "note-checked-none" : `note-checked-${updatedTo()}`);
          }}
        >
          <Text>note</Text>
        </Button>
        <Button testID="harness-finish" onPress={() => closeOnboarding(true)}>
          <Text>finish</Text>
        </Button>
      </View>
      <Text testID="harness-note-status" class="absolute right-1 bottom-1 opacity-0">
        {noteStatus()}
      </Text>
      <ToastBanner />
    </View>
  );
}

mount(OnboardingUpdateEntry);
