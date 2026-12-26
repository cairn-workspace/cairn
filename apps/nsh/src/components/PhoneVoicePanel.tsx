import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import type { VoiceInput } from "../lib/voice-input";
import { pickAndUploadFiles } from "../store/app-store";
import { Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";

export function PhoneVoicePanel(props: { voice: VoiceInput; onSend: () => void }) {
  const finishing = () => props.voice.phase() === "finishing";
  const stable = () => props.voice.partialStable().trim();
  const tentative = () => props.voice.partialTentative().trim();
  const hasWords = () => stable().length > 0 || tentative().length > 0;

  return (
    <View testID="phone-voice-panel" class="w-full gap-3 px-1 pt-1">
      <View
        testID="phone-voice-transcript-card"
        style={{
          backgroundColor: "#202020",
          borderRadius: 20,
          borderCurve: "continuous",
          borderWidth: 0.5,
          borderColor: "#ffffff14",
          minHeight: 76,
        }}
        class="w-full justify-center px-4 py-3.5"
      >
        <If
          when={hasWords()}
          else={
            <Text class="text-[16px] leading-[22px] text-[#98989f]">
              {t("voiceControls.listeningPrompt")}
            </Text>
          }
        >
          <Text class="text-[16px] leading-[22px] text-[#fdfaf7]">
            {stable()}
            <If when={tentative().length > 0}>
              <Text class="text-[#98989f]">{stable().length > 0 ? ` ${tentative()}` : tentative()}</Text>
            </If>
          </Text>
        </If>
      </View>

      <View testID="phone-voice-actions" class="w-full flex-row items-center gap-3">
        <Button
          testID="phone-voice-plus"
          accessibilityLabel={t("voiceControls.attachLabel")}
          onPress={() => void pickAndUploadFiles()}
          style={{ width: 48, height: 48, borderRadius: 999, backgroundColor: "#282828" }}
          class="shrink-0 items-center justify-center active:opacity-75"
        >
          <Icon name="plus" size={20} tone="fg" />
        </Button>

        <Button
          testID="phone-voice-primary"
          accessibilityLabel={finishing() ? t("voiceControls.finishing") : t("voiceControls.doneDictating")}
          disabled={finishing()}
          onPress={props.voice.finish}
          style={{ height: 48, borderRadius: 999, backgroundColor: "#18a5ff" }}
          class="min-w-0 flex-1 flex-row items-center justify-center gap-2 px-5 active:opacity-80"
        >
          <If when={finishing()}>
            <Spinner size={16} />
          </If>
          <Text class="text-[16px] font-semibold text-white" style={{ numberOfLines: 1 }}>
            {finishing() ? t("voiceControls.finishing") : t("voiceControls.doneDictating")}
          </Text>
        </Button>

        <Button
          testID="phone-voice-send"
          accessibilityLabel={t("voiceControls.stopSend")}
          disabled={finishing()}
          onPress={props.onSend}
          style={{ width: 48, height: 48, borderRadius: 999, backgroundColor: "#fdfaf7" }}
          class="shrink-0 items-center justify-center active:opacity-80"
        >
          <Icon name="arrow-up" size={20} tone="primary-fg" />
        </Button>
      </View>

      <View class="w-full items-center">
        <Button
          testID="phone-voice-cancel"
          accessibilityLabel={t("voiceControls.cancelLabel")}
          onPress={props.voice.cancel}
          style={{ minHeight: 44, minWidth: 88 }}
          class="items-center justify-center rounded-full px-4 active:opacity-70"
        >
          <Text class="text-[15px] font-medium text-[#b5b5ba]">
            {t("voiceControls.cancel")}
          </Text>
        </Button>
      </View>
    </View>
  );
}
