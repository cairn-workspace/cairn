import { cleanup, effect, signal, Text, View } from "nsh";
import { VOICE_CLOUD_TTS_PROVIDERS, type VoiceStatusResponse } from "../../../../packages/shared/src/protocol/voice-wire";
import { fetchVoiceStatus } from "../api/voice";
import { t } from "../i18n";
import { createReplySpeaker } from "../lib/reply-speaker";
import { type TtsProviderPref, updateVoicePrefs, voicePrefs } from "../lib/voice-prefs";
import { bootstrapData, hostConfig, showToast } from "../store/app-store";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { ToggleSwitch } from "../ui/settings-parts";

const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  minimax: "MiniMax",
  doubao: "Doubao",
  "fish-audio": "Fish Audio",
};

function providerLabel(value: TtsProviderPref): string {
  return value === "auto" ? t("speakerSettings.providerAuto") : (PROVIDER_LABELS[value] ?? value);
}

function activeVoiceLabel(status: VoiceStatusResponse | null): string {
  const active = status?.activeVoice;
  if (!active || active.backend === "none") return t("speakerSettings.engineNone");
  if (active.backend === "system") {
    return status?.systemTts?.engine
      ? `${t("speakerSettings.engineSystem")} (${status.systemTts.engine})`
      : t("speakerSettings.engineSystem");
  }
  return active.provider ? (PROVIDER_LABELS[active.provider] ?? active.provider) : active.backend;
}

export function SpeakerSettings() {
  const status = signal<VoiceStatusResponse | null>(null);
  const speaker = createReplySpeaker();
  cleanup(() => speaker.stop());

  effect(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (!host || !teamId) return;
    let cancelled = false;
    void fetchVoiceStatus(host, teamId)
      .then((next) => {
        if (!cancelled) status.set(next);
      })
      .catch(() => {});
    cleanup(() => {
      cancelled = true;
    });
  });

  const testSpeak = async () => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (!host || !teamId) return;
    if (speaker.speaking()) {
      speaker.stop();
      return;
    }
    const outcome = await speaker.say({ host, teamId }, t("speakerSettings.testSample"));
    if (outcome === "failed") {
      showToast(t("speakerSettings.testFailed"), { tone: "warn" });
    }
  };

  return (
    <SettingsGroup title={t("speakerSettings.group")}>
      <SettingsRow
        label={t("speakerSettings.autoRead")}
        description={t("speakerSettings.autoReadDesc")}
      >
        <ToggleSwitch
          testID="speaker-auto-read-toggle"
          accessibilityLabel={t("speakerSettings.autoRead")}
          checked={voicePrefs().ttsEnabled}
          onChange={(ttsEnabled) => updateVoicePrefs({ ttsEnabled })}
        />
      </SettingsRow>
      <SettingsRow
        label={t("speakerSettings.provider")}
        description={t("speakerSettings.providerDesc")}
      >
        <PopUpButton
          testID="speaker-provider-select"
          accessibilityLabel={t("speakerSettings.provider")}
          value={providerLabel(voicePrefs().ttsProvider)}
          items={() => [
            {
              label: t("speakerSettings.providerAuto"),
              checked: voicePrefs().ttsProvider === "auto",
              onSelect: () => updateVoicePrefs({ ttsProvider: "auto" }),
            },
            ...VOICE_CLOUD_TTS_PROVIDERS.map((p) => ({
              label: PROVIDER_LABELS[p] ?? p,
              checked: voicePrefs().ttsProvider === p,
              onSelect: () => updateVoicePrefs({ ttsProvider: p }),
            })),
          ]}
        />
      </SettingsRow>
      <SettingsRow label={t("speakerSettings.activeEngine")}>
        <View testID="speaker-status-row" class="flex-row items-center gap-2">
          <Text class="text-[12px] text-muted-foreground">{activeVoiceLabel(status())}</Text>
          <MacButton
            testID="speaker-test-btn"
            label={speaker.speaking() ? t("speakerSettings.testing") : t("speakerSettings.test")}
            onPress={() => void testSpeak()}
          />
        </View>
      </SettingsRow>
    </SettingsGroup>
  );
}
