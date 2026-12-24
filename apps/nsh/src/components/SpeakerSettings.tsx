import { cleanup, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import type { VoiceCloudTtsProvider, VoiceStatusResponse } from "../../../../packages/shared/src/protocol/voice-wire";
import { fetchVoiceStatus } from "../api/http";
import { createSecret, deleteSecret, fetchSettingsSectionData, updateSecretValue } from "../api/settings-and-integrations";
import { createReplySpeaker } from "../lib/reply-speaker";
import { systemVoiceFor, systemVoices } from "../lib/system-voice";
import { type SpeakerPref, updateVoicePrefs, voicePrefs } from "../lib/voice-prefs";
import { bootstrapData, hostConfig, showToast } from "../store/app-store";
import { confirmed } from "../ui/confirm";
import { InlineError } from "../ui/feedback";
import { SHEET_INPUT } from "../ui/fields";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

const SAMPLE = "你好，我是 Cairn。改好了我就告诉你。";

const PROVIDERS: Record<VoiceCloudTtsProvider, { label: string; detail: string; voices?: readonly string[]; example?: string }> = {
  openai: { label: "OpenAI", detail: "多种语言", voices: ["alloy", "ash", "ballad", "coral", "echo", "sage"] },
  minimax: { label: "MiniMax", detail: "中文自然，声音多", example: "female-shaonv" },
  doubao: { label: "豆包", detail: "火山引擎的中文声音", example: "zh_female_shuangkuaisisi_moon_bigtts" },
  "fish-audio": { label: "Fish Audio", detail: "可以用自己克隆的声音", example: "声音页面里的 ID" },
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

export function speakerInUse(chosen: SpeakerPref, cloud: readonly CloudVoice[]): SpeakerPref {
  const ready = cloud.filter((one) => one.configured).map((one) => one.provider);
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
      }
      setVoice(provider, voice().trim());
      if (!configured) updateVoicePrefs({ speaker: provider });
    }, `已保存 ${meta.label}`);
  const remove = async () => {
    const sure = await confirmed({ title: `移除 ${meta.label}？`, description: "服务器会删掉这个密钥，再用时要重填。", action: "移除" });
    if (!sure) return;
    await change(async (at) => {
      const stored = await storedKey(at, envKey);
      if (!stored) throw new Error(`密钥写在服务器的环境变量里，请在服务器上删除 ${envKey}`);
      await deleteSecret(at.host, at.teamId, stored.id);
      if (untracked(voicePrefs).speaker === provider) updateVoicePrefs({ speaker: "auto" });
    }, `已移除 ${meta.label}`);
  };
  return (
    <FormSheet
      testID="speaker-sheet"
      open
      width={480}
      closeOnBackdropPress
      title={meta.label}
      confirm="保存"
      busy={busy()}
      disabled={!configured && !typed()}
      onConfirm={() => void save()}
      onClose={props.onClose}
      footer={configured ? <SheetButton testID="speaker-remove" label="移除…" disabled={busy()} onPress={() => void remove()} /> : undefined}
    >
      <View class="gap-3">
        <SheetCard>
          <SheetRow label="密钥" hint={configured ? "密钥已保存" : "加密保存在服务器上"}>
            <Input
              testID="speaker-key-input"
              accessibilityLabel="密钥"
              autoFocus
              masked
              value={key()}
              onChange={(e) => key.set(e.value)}
              placeholder={configured ? "填入新的即可替换" : ""}
              class={SHEET_INPUT}
              style={{ width: 260 }}
            />
          </SheetRow>
          <SheetRow label="声音" hint={meta.voices ? undefined : "填声音 ID，留空用默认的"}>
            <If
              when={meta.voices}
              else={
                <Input
                  testID="speaker-voice-input"
                  accessibilityLabel="声音"
                  value={voice()}
                  onChange={(e) => voice.set(e.value)}
                  placeholder={meta.example ?? ""}
                  class={SHEET_INPUT}
                  style={{ width: 260 }}
                />
              }
            >
              {(voices) => (
                <PopUpButton
                  testID="speaker-voice-select"
                  accessibilityLabel="声音"
                  look="field"
                  value={voice() || "默认"}
                  items={() => [
                    { label: "默认", checked: !voice(), onSelect: () => voice.set("") },
                    ...voices().map((name) => ({ label: name, checked: voice() === name, onSelect: () => voice.set(name) })),
                  ]}
                />
              )}
            </If>
          </SheetRow>
        </SheetCard>
        <If when={failure().length > 0}>
          <InlineError testID="speaker-save-error" message="没有保存" detail={failure()} />
        </If>
      </View>
    </FormSheet>
  );
}

export function SpeakerSettings() {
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
  const inUse = () => speakerInUse(voicePrefs().speaker, cloud());
  const chinese = systemVoices("zh");
  const systemVoice = () => systemVoiceFor(SAMPLE, voicePrefs().voices.system);
  const listen = async (of: SpeakerPref) => {
    if (untracked(trying) === of) return speaker.stop();
    trying.set(of);
    const outcome = await speaker.say(here(), SAMPLE, of);
    if (untracked(trying) === of) trying.set(null);
    if (outcome === "failed" || outcome === "unspoken") {
      showToast(of === "system" ? "系统没有读出来，请换一个声音" : `${PROVIDERS[of as VoiceCloudTtsProvider].label} 没有读出来，请检查密钥和声音`, { tone: "warn" });
    }
  };
  const Use = (row: { id: SpeakerPref; ready: boolean }) => (
    <>
      <If when={row.ready}>
        <MacButton testID={`speaker-try-${row.id}`} label={trying() === row.id ? "停止" : "试听"} onPress={() => void listen(row.id)} />
      </If>
      <If when={status() && inUse() === row.id}>
        <View testID={`speaker-in-use-${row.id}`} class="flex-row items-center gap-1">
          <Icon name="check" size={16} tone="muted" />
          <Text class="text-body text-muted-foreground">使用中</Text>
        </View>
      </If>
      <If when={status() && row.ready && inUse() !== row.id}>
        <MacButton testID={`speaker-use-${row.id}`} label="使用" onPress={() => updateVoicePrefs({ speaker: row.id })} />
      </If>
    </>
  );
  return (
    <>
      <SettingsGroup title="朗读">
        <SettingsRow label="系统自带" description={chinese.length > 0 ? "无需密钥，不联网" : "这台电脑没有中文声音"}>
          <View class="flex-row items-center gap-2">
            <If when={chinese.length > 1}>
              <PopUpButton
                testID="speaker-system-voice"
                accessibilityLabel="系统声音"
                value={systemVoice()?.name ?? ""}
                items={() =>
                  chinese.map((voice) => ({
                    label: voice.name,
                    checked: systemVoice()?.id === voice.id,
                    onSelect: () => setVoice("system", voice.id),
                  }))
                }
              />
            </If>
            <Use id="system" ready={chinese.length > 0} />
          </View>
        </SettingsRow>
        <Each of={cloud()} key={(one) => one.provider}>
          {(one) => (
            <SettingsRow label={PROVIDERS[one().provider].label} description={PROVIDERS[one().provider].detail}>
              <View class="flex-row items-center gap-2">
                <MacButton
                  testID={`speaker-config-${one().provider}`}
                  label={one().configured ? "管理…" : "配置…"}
                  accessibilityLabel={`${one().configured ? "管理" : "配置"} ${PROVIDERS[one().provider].label}`}
                  onPress={() => editing.set(one())}
                />
                <Use id={one().provider} ready={one().configured} />
              </View>
            </SettingsRow>
          )}
        </Each>
        <If when={!status() && !problem()}>
          <SkeletonRows inGroup count={4} label="正在读取朗读服务" />
        </If>
      </SettingsGroup>
      <If when={problem()}>
        <InlineError testID="speaker-load-error" message="没有读到朗读服务" detail={problem()} onRetry={() => void load()} />
      </If>
      <Each of={editing() ? [editing()!] : []} key={(one) => one.provider}>
        {(one) => <KeySheet cloud={one()} onClose={() => editing.set(null)} onSaved={load} />}
      </Each>
    </>
  );
}
