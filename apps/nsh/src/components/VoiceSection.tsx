import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { changeSpeechModel } from "../api/http";
import type { SpeechModelState } from "../api/types";
import { deviceName, formatBytes } from "../lib/format";
import { speechMachines, speechModelInUse, SYSTEM_ENGINE_LABEL } from "../lib/voice-input";
import {
  TALK_MODE_LABELS,
  TALK_MODE_ORDER,
  updateVoicePrefs,
  VOICE_LANGUAGE_LABELS,
  VOICE_LANGUAGE_ORDER,
  VOICE_TRIGGER_LABELS,
  VOICE_TRIGGER_ORDER,
  voicePrefs,
} from "../lib/voice-prefs";
import {
  addLearnedWord,
  mergeVocabLists,
  removeLearnedWord,
  setAutoLearnVocab,
  voiceVocabState,
} from "../lib/voice-vocab";
import { activeProjects, bootstrapData, hostConfig, showToast } from "../store/app-store";
import { SHEET_INPUT } from "../ui/fields";
import { Icon } from "../ui/icons";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { KeyCaps } from "../ui/key-cap";
import { SpeakerSettings } from "./SpeakerSettings";
import { ToggleSwitch } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";

function VocabChip(props: { label: string; onRemove?: () => void }) {
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class="flex-row items-center gap-1 rounded-small bg-fill px-2 py-0.5"
    >
      <Text class="text-note text-foreground">{props.label}</Text>
      <If when={props.onRemove}>
        {(remove) => (
          <Button
            accessibilityLabel={`移除 ${props.label}`}
            onPress={() => remove()()}
            class={`h-3.5 w-3.5 items-center justify-center rounded-full ${FILL.idle}`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        )}
      </If>
    </View>
  );
}

function EngineRow(props: {
  id: string;
  label: string;
  description: string;
  problem?: string;
  inUse: boolean;
  usable: boolean;
  children?: JSX.Element;
}) {
  return (
    <SettingsRow label={props.label} description={props.description} problem={props.problem}>
      <View class="flex-row items-center gap-2">
        {props.children}
        <If when={props.inUse}>
          <View class="flex-row items-center gap-1">
            <Icon name="check" size={16} tone="muted" />
            <Text class="text-body text-muted-foreground">使用中</Text>
          </View>
        </If>
        <If when={props.usable && !props.inUse}>
          <MacButton
            testID={`voice-engine-use-${props.id}`}
            label="使用"
            onPress={() => updateVoicePrefs({ engine: props.id })}
          />
        </If>
      </View>
    </SettingsRow>
  );
}

function ModelRow(props: { machineId: string; model: SpeechModelState; recommended: boolean; inUse: boolean }) {
  const asking = signal(false);
  const change = async (method: "POST" | "DELETE") => {
    const host = hostConfig();
    if (!host || asking()) return;
    asking.set(true);
    if (method === "POST") updateVoicePrefs({ engine: props.model.id });
    await changeSpeechModel(host, props.machineId, props.model.id, method)
      .catch((err: unknown) => showToast(err instanceof Error ? err.message : "没有成功，请重试", { tone: "warn" }))
      .finally(() => asking.set(false));
  };
  const state = () => props.model.state;
  const facts = () =>
    [
      `自动识别 ${props.model.languages} 种语言`,
      props.model.vocabulary ? "支持词库" : "不支持词库",
      formatBytes(props.model.sizeBytes),
    ].join(" · ");
  return (
    <EngineRow
      id={props.model.id}
      label={props.recommended ? `${props.model.label}（推荐）` : props.model.label}
      description={facts()}
      problem={state() === "failed" ? "下载失败" : undefined}
      inUse={props.inUse}
      usable={state() === "ready"}
    >
      <If when={state() === "absent" || state() === "failed"}>
        <MacButton
          testID={`voice-model-install-${props.model.id}`}
          label={state() === "failed" ? "重试" : "下载"}
          busy={asking()}
          onPress={() => void change("POST")}
        />
      </If>
      <If when={state() === "downloading"}>
        <Text testID={`voice-model-progress-${props.model.id}`} class="text-body tabular-nums text-muted-foreground">
          {`${Math.round((props.model.progress ?? 0) * 100)}%`}
        </Text>
        <MacButton label="取消" busy={asking()} onPress={() => void change("DELETE")} />
      </If>
      <If when={state() === "ready"}>
        <MacButton
          testID={`voice-model-remove-${props.model.id}`}
          label="删除"
          busy={asking()}
          onPress={() => void change("DELETE")}
        />
      </If>
    </EngineRow>
  );
}

export function VoiceSection() {
  const adding = signal(false);
  const newWord = signal("");
  const pickedMachine = signal<string | null>(null);
  const prefs = () => voicePrefs();
  const vocab = () => voiceVocabState();
  const machines = () => bootstrapData()?.machines ?? [];
  const inUse = () => speechModelInUse(machines(), prefs().engine);
  const hosts = () => speechMachines(machines());
  const machine = () => hosts().find((m) => m.id === (pickedMachine() ?? inUse()?.machineId)) ?? hosts()[0] ?? null;
  const models = () => machine()?.capabilities?.transcribe?.models ?? [];
  const usesWords = () => inUse()?.model.vocabulary === true;
  const autoHints = () => {
    const out: string[] = [];
    for (const p of activeProjects()) {
      if (p.name) out.push(p.name);
      if (p.repoName) out.push(p.repoName);
      if (p.githubRepo) out.push(p.githubRepo);
    }
    for (const m of machines()) {
      if (m.capabilities?.computerName) out.push(m.capabilities.computerName);
      else if (m.name) out.push(m.name);
    }
    return mergeVocabLists(out);
  };
  const submitWord = () => {
    const trimmed = newWord().trim();
    if (!trimmed) return;
    addLearnedWord(trimmed);
    newWord.set("");
    adding.set(false);
  };

  return (
    <View testID="voice-settings-section" class="gap-5">
      <SettingsGroup title="识别引擎">
        <If when={hosts().length > 1}>
          <SettingsRow label="安装到">
            <PopUpButton
              testID="voice-machine-select"
              accessibilityLabel="安装到"
              value={deviceName(machine()!)}
              items={() =>
                hosts().map((m) => ({
                  label: deviceName(m),
                  checked: m.id === machine()?.id,
                  onSelect: () => pickedMachine.set(m.id),
                }))
              }
            />
          </SettingsRow>
        </If>
        <Each of={models()} key={(model) => model.id}>
          {(model, index) => (
            <ModelRow
              machineId={machine()!.id}
              model={model()}
              recommended={index() === 0}
              inUse={inUse()?.model.id === model().id && inUse()?.machineId === machine()?.id}
            />
          )}
        </Each>
        <EngineRow
          id="system"
          label={SYSTEM_ENGINE_LABEL}
          description="无需下载 · 一次识别一种语言 · 不支持词库"
          inUse={inUse() === null}
          usable
        >
          <PopUpButton
            testID="voice-language-select"
            accessibilityLabel="系统识别语言"
            value={VOICE_LANGUAGE_LABELS[prefs().language]}
            items={() =>
              VOICE_LANGUAGE_ORDER.map((id) => ({
                label: VOICE_LANGUAGE_LABELS[id],
                checked: prefs().language === id,
                onSelect: () => updateVoicePrefs({ language: id }),
              }))
            }
          />
        </EngineRow>
      </SettingsGroup>

      <SpeakerSettings />

      <SettingsGroup title="语音对话">
        <SettingsRow
          label="说话方式"
          description={prefs().talkMode === "hold" ? "按住麦克风说话，松开就发送，适合嘈杂的地方" : "停下来就发送，话没说完会多等一会儿"}
        >
          <PopUpButton
            testID="voice-talk-mode"
            accessibilityLabel="说话方式"
            value={TALK_MODE_LABELS[prefs().talkMode]}
            items={() =>
              TALK_MODE_ORDER.map((id) => ({
                label: TALK_MODE_LABELS[id],
                checked: prefs().talkMode === id,
                onSelect: () => updateVoicePrefs({ talkMode: id }),
              }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="听写">
        <SettingsRow
          label="触发方式"
          description="按住说话，松开结束；或点一下开始，再点一下停止"
        >
          <View class="flex-row items-center gap-2">
            <KeyCaps keys={["⇧", "⌘", "D"]} />
            <PopUpButton
              testID="voice-trigger-select"
              accessibilityLabel="触发方式"
              value={VOICE_TRIGGER_LABELS[prefs().triggerMode]}
              items={() =>
                VOICE_TRIGGER_ORDER.map((id) => ({
                  label: VOICE_TRIGGER_LABELS[id],
                  checked: prefs().triggerMode === id,
                  onSelect: () => updateVoicePrefs({ triggerMode: id }),
                }))
              }
            />
          </View>
        </SettingsRow>
        <SettingsRow label="提示音" description="开始和结束听写、语音对话时各响一声">
          <ToggleSwitch
            testID="voice-sounds-toggle"
            accessibilityLabel="提示音"
            checked={prefs().sounds}
            onChange={(sounds) => updateVoicePrefs({ sounds })}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="智能词库" note={usesWords() ? undefined : "当前引擎不支持"}>
        <SettingsRow
          label="自动学习"
          description="发送前改过的专有名词自动加入词库"
        >
          <ToggleSwitch
            testID="voice-auto-learn-toggle"
            accessibilityLabel="自动学习修正词"
            checked={vocab().autoLearn}
            onChange={(checked) => setAutoLearnVocab(checked)}
          />
        </SettingsRow>
        <View class="gap-2.5 py-2.5">
          <View class="flex-row items-center justify-between">
            <Text class="text-note font-medium text-muted-foreground">
              {`项目和电脑名 · ${autoHints().length}`}
            </Text>
            <MacButton
              testID="voice-vocab-add-toggle"
              label={adding() ? "收起" : "+ 添加"}
              onPress={() => adding.update((v) => !v)}
            />
          </View>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={autoHints()} key={(w) => `auto:${w}`}>
              {(w) => <VocabChip label={w()} />}
            </Each>
          </View>
          <If when={adding()}>
            <View class="flex-row items-center gap-2 pt-1">
              <Input
                testID="voice-vocab-add-input"
                accessibilityLabel="添加词条"
                value={newWord()}
                placeholder="输入项目名或专有名词"
                onChange={(e) => newWord.set(e.value)}
                class={`flex-1 ${SHEET_INPUT}`}
              />
              <MacButton testID="voice-vocab-add-confirm" label="添加" onPress={submitWord} />
            </View>
          </If>
          <If when={vocab().learned.length > 0}>
            <View class="gap-1.5 pt-1">
              <Text class="text-note font-medium text-muted-foreground">
                {`我的词 · ${vocab().learned.length}`}
              </Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={vocab().learned} key={(w) => `learned:${w}`}>
                  {(w) => <VocabChip label={w()} onRemove={() => removeLearnedWord(w())} />}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </SettingsGroup>
    </View>
  );
}
