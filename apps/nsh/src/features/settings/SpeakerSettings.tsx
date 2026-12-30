import { cleanup, openUrl, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Input } from "nsh/base";
import type { VoiceCloudTtsProvider, VoiceStatusResponse } from "../../../../../packages/shared/src/protocol/voice-wire";
import type { MachineTtsModel } from "../../../../../packages/shared/src/protocol/machine-capabilities";
import { createSecret, deleteSecret, fetchSettingsSectionData, updateSecretValue } from "../../api/settings-and-integrations";
import type { CairnMachine } from "../../api/types";
import { fetchVoiceStatus } from "../../api/voice";
import { type I18nKey, t } from "../../i18n";
import { formatBytes } from "../../lib/format";
import { createReplySpeaker, refusedKey } from "../../lib/reply-speaker";
import { localModelOf, type SpeakerPref, updateVoicePrefs, voicePrefs } from "../../lib/voice-prefs";
import { bootstrapData, hostConfig, showToast } from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../../ui/settings-parts";

interface ProviderMeta {
  readonly label: string;
  readonly detailKey: I18nKey;
  readonly keys: string;
  readonly noteKey: I18nKey;
  readonly voices: readonly { readonly id: string; readonly label: () => string }[];
}

const PROVIDERS: Record<VoiceCloudTtsProvider, ProviderMeta> = {
  "fish-audio": {
    label: "Fish Audio",
    detailKey: "speakerSettings.provider.fishAudio.detail",
    keys: "https://fish.audio/app/api-keys",
    noteKey: "speakerSettings.provider.fishAudio.note",
    voices: [
      { id: "74c6aba5cbf94a15bbdc547ffce5cb38", label: () => t("speakerSettings.voice.fishYutong") },
      { id: "8b1b2413e55e495f82471aa2248561c3", label: () => t("speakerSettings.voice.fishXiaotong") },
      { id: "5d29a99739c14d4ca3e4fe42193105b2", label: () => t("speakerSettings.voice.fishZixuan") },
      { id: "fdc29e5149ea49c7b21c2556c5f05ce2", label: () => t("speakerSettings.voice.fishJianguo") },
    ],
  },
  gemini: {
    label: "Gemini",
    detailKey: "speakerSettings.provider.gemini.detail",
    keys: "https://aistudio.google.com/apikey",
    noteKey: "speakerSettings.provider.gemini.note",
    voices: [
      { id: "zh-cn-techagent-1", label: () => t("speakerSettings.voice.geminiZhFemale") },
      { id: "zh-cn-concierge-1", label: () => t("speakerSettings.voice.geminiZhMale") },
      ...["Kore", "Leda", "Aoede", "Zephyr", "Puck", "Charon", "Fenrir", "Orus"].map((name) => ({
        id: name,
        label: () => name,
      })),
    ],
  },
};

type CloudVoice = VoiceStatusResponse["cloudProviders"][number];
interface StoredSecret {
  id: string;
  name: string;
}

const here = () => {
  const host = untracked(hostConfig);
  const teamId = untracked(bootstrapData)?.teamId;
  return host && teamId ? { host, teamId } : null;
};

async function storedKey(at: NonNullable<ReturnType<typeof here>>, name: string): Promise<StoredSecret | null> {
  const data = (await fetchSettingsSectionData(at.host, at.teamId, "secrets")) as StoredSecret[] | { secrets?: StoredSecret[] };
  const all = Array.isArray(data) ? data : (data.secrets ?? []);
  return all.find((secret) => secret.name === name) ?? null;
}

const testName = (speaker: SpeakerPref) => localModelOf(speaker) ?? speaker;
const localSpeaker = (model: MachineTtsModel): SpeakerPref => `local:${model.id}`;

const readyLocal = (machines: readonly CairnMachine[]): SpeakerPref[] =>
  machines
    .filter((machine) => machine.online === true)
    .flatMap((machine) => machine.capabilities?.tts?.models ?? [])
    .filter((model) => model.state === "ready")
    .map(localSpeaker);

export function speakerInUse(chosen: SpeakerPref, cloud: readonly CloudVoice[], local: readonly SpeakerPref[]): SpeakerPref {
  const ready = [...cloud.filter((one) => one.configured).map((one) => one.provider), ...local];
  if (chosen === "system") return "system";
  if (chosen === "auto") return ready[0] ?? "system";
  return ready.includes(chosen) ? chosen : "system";
}

const setVoice = (speaker: SpeakerPref, voice: string) => {
  const { [speaker]: _, ...others } = untracked(voicePrefs).voices;
  updateVoicePrefs({ voices: voice ? { ...others, [speaker]: voice } : others });
};

function KeySheet(props: { cloud: CloudVoice; onClose: () => void; onSaved: () => Promise<void> }) {
  const { provider, envKey, configured } = props.cloud;
  const meta = PROVIDERS[provider];
  const key = signal("");
  const voice = signal(untracked(voicePrefs).voices[provider] ?? "");
  const busy = signal(false);
  const failure = signal("");
  const typed = () => key().trim();
  const change = async (run: (at: NonNullable<ReturnType<typeof here>>) => Promise<void>, done: string) => {
    const at = here();
    if (!at) return;
    failure.set("");
    busy.set(true);
    try {
      await run(at);
      await props.onSaved();
      props.onClose();
      showToast(done, { tone: "ok" });
    } catch (err) {
      failure.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };
  const save = () =>
    change(async (at) => {
      if (typed()) {
        const stored = await storedKey(at, envKey);
        if (stored) await updateSecretValue(at.host, at.teamId, stored.id, typed());
        else await createSecret(at.host, at.teamId, { name: envKey, value: typed(), delivery: "plaintext" });
        const refusal = await refusedKey(at, provider);
        if (refusal) {
          const added = stored ? null : await storedKey(at, envKey);
          if (added) await deleteSecret(at.host, at.teamId, added.id);
          throw new Error(
            refusal === "bad-key"
              ? t("speakerSettings.refusedBadKey", { label: meta.label })
              : t("speakerSettings.refusedNoScope"),
          );
        }
      }
      setVoice(provider, voice().trim());
      if (!configured) updateVoicePrefs({ speaker: provider });
    }, t("speakerSettings.saved", { label: meta.label }));
  const remove = async () => {
    const answer = await AlertDialog.show({
      title: t("speakerSettings.removeTitle", { label: meta.label }),
      description: t("speakerSettings.removeDesc"),
      actions: [
        { id: "cancel", label: t("speakerSettings.cancel"), role: "cancel" },
        { id: "remove", label: t("speakerSettings.remove"), role: "destructive" },
      ],
    });
    if (answer.action !== "remove") return;
    await change(async (at) => {
      const stored = await storedKey(at, envKey);
      if (!stored) throw new Error(t("speakerSettings.envKeyLocked", { envKey }));
      await deleteSecret(at.host, at.teamId, stored.id);
      if (untracked(voicePrefs).speaker === provider) updateVoicePrefs({ speaker: "auto" });
    }, t("speakerSettings.removed", { label: meta.label }));
  };
  return (
    <FormSheet
      testID="speaker-sheet"
      open
      width={480}
      closeOnBackdropPress
      title={meta.label}
      confirm={t("speakerSettings.save")}
      busy={busy()}
      disabled={!configured && !typed()}
      onConfirm={() => void save()}
      onClose={props.onClose}
      footer={
        configured ? (
          <SheetButton
            testID="speaker-remove"
            label={t("speakerSettings.removeEllipsis")}
            disabled={busy()}
            onPress={() => void remove()}
          />
        ) : undefined
      }
    >
      <View class="gap-3">
        <SheetCard>
          <SheetRow label={t("speakerSettings.key")} hint={configured ? t("speakerSettings.keySaved") : t("speakerSettings.keyEncrypted")}>
            <Input
              {...LITERAL_TEXT}
              testID="speaker-key-input"
              accessibilityLabel={t("speakerSettings.key")}
              autoFocus
              masked
              value={key()}
              onChange={(e) => key.set(e.value)}
              placeholder={configured ? t("speakerSettings.keyReplacePlaceholder") : ""}
              class={SHEET_INPUT}
              style={{ width: 260 }}
            />
          </SheetRow>
          <SheetRow label={t("speakerSettings.voice")}>
            <PopUpButton
              testID="speaker-voice-select"
              accessibilityLabel={t("speakerSettings.voice")}
              look="field"
              value={meta.voices.find((one) => one.id === voice())?.label() ?? t("speakerSettings.voiceDefault")}
              items={() => [
                { label: t("speakerSettings.voiceDefault"), checked: !voice(), onSelect: () => voice.set("") },
                ...meta.voices.map(({ id, label }) => ({ label: label(), checked: voice() === id, onSelect: () => voice.set(id) })),
              ]}
            />
          </SheetRow>
        </SheetCard>
        <View class="flex-row items-center justify-between gap-3 px-1">
          <Text class="flex-1 text-[12px] text-muted-foreground">{t(meta.noteKey)}</Text>
          <MacButton testID="speaker-get-key" label={t("speakerSettings.getKey")} onPress={() => void openUrl(meta.keys)} />
        </View>
        <InlineErrorSlot testID="speaker-save-error" message={failure().length > 0 ? t("speakerSettings.saveError") : null} detail={failure() || undefined} />
      </View>
    </FormSheet>
  );
}

export function SpeakerSettings(props: { machine?: CairnMachine | null } = {}) {
  const status = signal<VoiceStatusResponse | null>(null);
  const problem = signal("");
  const editing = signal<CloudVoice | null>(null);
  const trying = signal<SpeakerPref | null>(null);
  const speaker = createReplySpeaker({ onSentence: () => {} });
  cleanup(speaker.stop);
  const load = async () => {
    const at = here();
    if (!at) return;
    problem.set("");
    try {
      status.set(await fetchVoiceStatus(at.host, at.teamId));
    } catch (err) {
      problem.set(err instanceof Error ? err.message : String(err));
    }
  };
  void load();
  const cloud = () => status()?.cloudProviders ?? [];
  const inUse = () => speakerInUse(voicePrefs().speaker, cloud(), readyLocal(bootstrapData()?.machines ?? []));
  const local = () => props.machine?.capabilities?.tts?.models ?? [];
  const systemReady = () => status()?.systemTts?.available ?? false;
  const labelOf = (of: SpeakerPref) =>
    local().find((model) => localSpeaker(model) === of)?.label ?? PROVIDERS[of as VoiceCloudTtsProvider]?.label ?? "";
  const listen = async (of: SpeakerPref) => {
    if (untracked(trying) === of) return speaker.stop();
    trying.set(of);
    const outcome = await speaker.say(here(), t("speakerSettings.testSample"), of);
    if (untracked(trying) === of) trying.set(null);
    if (outcome !== "spoken" && outcome !== "stopped") {
      const label = labelOf(of);
      const why =
        of === "system" ? t("speakerSettings.tryFailedSystem")
          : outcome === "bad-key" ? t("speakerSettings.tryFailedBadKey", { label })
          : outcome === "no-scope" ? t("speakerSettings.tryFailedNoScope", { label })
          : outcome === "used-up" ? t("speakerSettings.tryFailedQuota", { label })
          : localModelOf(of) ? t("speakerSettings.tryFailedLocal", { label })
          : t("speakerSettings.tryFailedCloud", { label });
      showToast(why, { tone: "warn" });
    }
  };
  const Use = (row: { id: SpeakerPref; ready: boolean }) => (
    <>
      <If when={row.ready}>
        <MacButton
          testID={`speaker-try-${testName(row.id)}`}
          label={trying() === row.id ? t("speakerSettings.stop") : t("speakerSettings.try")}
          onPress={() => void listen(row.id)}
        />
      </If>
      <If when={status() && inUse() === row.id}>
        <View testID={`speaker-in-use-${testName(row.id)}`} class="flex-row items-center gap-1">
          <Icon name="check" size={16} tone="muted" />
          <Text class="text-[13px] text-muted-foreground">{t("speakerSettings.inUse")}</Text>
        </View>
      </If>
      <If when={status() && row.ready && inUse() !== row.id}>
        <MacButton
          testID={`speaker-use-${testName(row.id)}`}
          label={t("speakerSettings.use")}
          onPress={() => updateVoicePrefs({ speaker: row.id })}
        />
      </If>
    </>
  );
  return (
    <>
      <SettingsGroup title={t("speakerSettings.group")}>
        <SettingsRow
          label={t("speakerSettings.systemLabel")}
          description={systemReady() ? t("speakerSettings.systemReadyDesc") : t("speakerSettings.systemUnavailableDesc")}
        >
          <View class="flex-row items-center gap-2">
            <Use id="system" ready={systemReady()} />
          </View>
        </SettingsRow>
        <Each of={local()} key={(model) => model.id}>
          {(model) => (
            <SettingsRow
              label={model().label}
              description={t("speakerSettings.localDesc", { size: formatBytes(model().sizeBytes) })}
              problem={model().state === "failed" ? t("speakerSettings.downloadFailed") : undefined}
            >
              <View class="flex-row items-center gap-2">
                <Use id={localSpeaker(model())} ready={model().state === "ready"} />
              </View>
            </SettingsRow>
          )}
        </Each>
        <Each of={cloud()} key={(one) => one.provider}>
          {(one) => (
            <SettingsRow label={PROVIDERS[one().provider].label} description={t(PROVIDERS[one().provider].detailKey)}>
              <View class="flex-row items-center gap-2">
                <MacButton
                  testID={`speaker-config-${one().provider}`}
                  label={one().configured ? t("speakerSettings.manage") : t("speakerSettings.configure")}
                  accessibilityLabel={
                    one().configured
                      ? t("speakerSettings.manageLabel", { label: PROVIDERS[one().provider].label })
                      : t("speakerSettings.configureLabel", { label: PROVIDERS[one().provider].label })
                  }
                  onPress={() => editing.set(one())}
                />
                <Use id={one().provider} ready={one().configured} />
              </View>
            </SettingsRow>
          )}
        </Each>
        <If when={!status() && !problem()}>
          <SkeletonRows inGroup count={2} label={t("speakerSettings.loading")} />
        </If>
      </SettingsGroup>
      <InlineErrorSlot
        testID="speaker-load-error"
        message={problem() ? t("speakerSettings.loadError") : null}
        detail={problem() || undefined}
        onRetry={() => void load()}
      />
      <Each of={editing() ? [editing()!] : []} key={(one) => one.provider}>
        {(one) => <KeySheet cloud={one()} onClose={() => editing.set(null)} onSaved={load} />}
      </Each>
    </>
  );
}
