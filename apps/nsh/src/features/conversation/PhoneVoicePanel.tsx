import { colorScheme, effect, keyboardFrame, reduceMotion, safeArea, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import type { VoiceInput } from "../../lib/voice-input";
import { computeKeyboardSpringSync, configureKeyboardSpringAnimation } from "../../lib/phone-voice-bridge";
import { pickAndUploadFiles } from "../../store/app-store";
import { GlassFill } from "../../ui/glass-fill";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import {
  FILL,
  floatingGlassEdgeShadow,
  glassMaterial,
  glassOverPage,
  PHONE_HIG_DARK,
  SURFACE_PRESETS,
  surfaceShellClass,
} from "../../ui/surface-tokens";

const SEND_DARK_BORDER = "rgba(255,255,255,0.22)";

export function PhoneVoicePanel(props: { voice: VoiceInput; onSend: () => void }) {
  const dark = () => colorScheme() === "dark";
  const finishing = () => props.voice.phase() === "finishing";
  const stable = () => props.voice.partialStable().trim();
  const tentative = () => props.voice.partialTentative().trim();
  const hasWords = () => stable().length > 0 || tentative().length > 0;
  let lastKeyboardHeight = keyboardFrame().height;

  effect(() => {
    const sync = computeKeyboardSpringSync(lastKeyboardHeight, { height: keyboardFrame().height }, safeArea().bottom, reduceMotion());
    lastKeyboardHeight = sync.height;
    configureKeyboardSpringAnimation(sync);
  });

  const hairline = () => (dark() ? PHONE_HIG_DARK.hairline : undefined);
  const elevatedBg = () => (dark() ? PHONE_HIG_DARK.elevated : undefined);
  const isLiquid = glassMaterial === "liquid";

  return (
    <View
      testID="phone-voice-panel"
      style={{
        ...SURFACE_PRESETS.composer,
        ...glassOverPage(),
        borderRadius: 24,
        borderCurve: "continuous",
        ...(isLiquid
          ? { boxShadow: floatingGlassEdgeShadow(dark()) }
          : {
              backgroundColor: dark() ? PHONE_HIG_DARK.card : undefined,
              borderWidth: 0.5,
              borderColor: hairline(),
            }),
      }}
      class={`w-full ${isLiquid ? "" : "border border-border bg-card"} p-3 gap-2.5 ${surfaceShellClass("composer")}`}
    >
      <GlassFill corner={24} />

      <View testID="phone-voice-transcript-card" class="w-full gap-1.5">
        <View class="w-full flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5 pl-1">
            <If when={finishing()} else={<Icon name="microphone" size={16} tone="muted" />}>
              <Spinner size={12} />
            </If>
            <Text class="text-[12px] font-medium text-muted-foreground" style={{ numberOfLines: 1 }}>
              {finishing() ? t("voiceControls.finishing") : t("voiceControls.listeningPrompt")}
            </Text>
          </View>

          <Button
            testID="phone-voice-cancel"
            accessibilityLabel={t("voiceControls.cancelLabel")}
            onPress={props.voice.cancel}
            style={{
              width: 44,
              height: 44,
              borderRadius: 999,
              borderCurve: "continuous",
              backgroundColor: elevatedBg(),
              borderWidth: 0.5,
              borderColor: hairline(),
            }}
            class={`shrink-0 items-center justify-center bg-muted ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Icon name="close" size={16} tone="muted" />
          </Button>
        </View>

        <View class="w-full justify-center px-1 pb-1" style={{ minHeight: 44 }}>
          <If
            when={hasWords()}
            else={
              <Text class="text-[16px] leading-[22px] text-muted-foreground">
                {t("voiceControls.listeningPrompt")}
              </Text>
            }
          >
            <Text class="text-[16px] leading-[22px] text-foreground">
              {stable()}
              <If when={tentative().length > 0}>
                <Text class="text-muted-foreground">{stable().length > 0 ? ` ${tentative()}` : tentative()}</Text>
              </If>
            </Text>
          </If>
        </View>
      </View>

      <View
        class="w-full bg-border"
        style={{
          height: 0.5,
          backgroundColor: hairline(),
        }}
      />

      <View testID="phone-voice-actions" class="w-full flex-row items-center gap-2.5">
        <Button
          testID="phone-voice-plus"
          accessibilityLabel={t("voiceControls.attachLabel")}
          onPress={() => void pickAndUploadFiles()}
          style={{
            width: 44,
            height: 44,
            borderRadius: 999,
            borderCurve: "continuous",
            backgroundColor: elevatedBg(),
            borderWidth: 0.5,
            borderColor: hairline(),
          }}
          class={`shrink-0 items-center justify-center bg-muted ${FILL.idle} active:bg-foreground/[0.14]`}
        >
          <Icon name="plus" size={18} tone="fg" />
        </Button>

        <Button
          testID="phone-voice-primary"
          accessibilityLabel={finishing() ? t("voiceControls.finishing") : t("voiceControls.doneDictating")}
          disabled={finishing()}
          onPress={props.voice.finish}
          style={{
            height: 44,
            borderRadius: 999,
            borderCurve: "continuous",
            backgroundColor: elevatedBg(),
            borderWidth: 0.5,
            borderColor: hairline(),
          }}
          class={`min-w-0 flex-1 flex-row items-center justify-center gap-2 bg-muted px-4 ${FILL.idle} active:bg-foreground/[0.14]`}
        >
          <If when={finishing()} else={<Icon name="check" size={16} tone="fg" />}>
            <Spinner size={15} />
          </If>
          <Text class="text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {finishing() ? t("voiceControls.finishing") : t("voiceControls.doneDictating")}
          </Text>
        </Button>

        <Button
          testID="phone-voice-send"
          accessibilityLabel={t("voiceControls.stopSend")}
          disabled={finishing()}
          onPress={props.onSend}
          style={{
            width: 44,
            height: 44,
            borderRadius: 999,
            borderCurve: "continuous",
            backgroundColor: elevatedBg(),
            borderWidth: 0.5,
            borderColor: dark() ? SEND_DARK_BORDER : hairline(),
          }}
          class="shrink-0 items-center justify-center bg-foreground/[0.12] active:bg-foreground/[0.18]"
        >
          <Icon name="arrow-up" size={18} tone="fg" />
        </Button>
      </View>
    </View>
  );
}
