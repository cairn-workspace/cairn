import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { selectTranscribeRunner, voiceEngineItems } from "../lib/voice-input";
import {
  updateVoicePrefs,
  VOICE_ENGINE_LABELS,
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
import { activeProjects, bootstrapData } from "../store/app-store";
import { SHEET_INPUT } from "../ui/fields";
import { Icon, MachineMark } from "../ui/icons";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { KeyCap } from "../ui/key-cap";
import { ToggleSwitch } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";

function VocabChip(props: { label: string; onRemove?: () => void }) {
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class="flex-row items-center gap-1 rounded-[7px] bg-foreground/[0.06] px-2 py-0.5"
    >
      <Text class="text-[12px] text-foreground">{props.label}</Text>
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

export function VoiceSection() {
  const adding = signal(false);
  const newWord = signal("");
  const prefs = () => voicePrefs();
  const vocab = () => voiceVocabState();
  const machines = () => bootstrapData()?.machines ?? [];
  const capableRunner = () => selectTranscribeRunner(machines(), prefs().engine);
  const runnerMachine = () => {
    const chosen = capableRunner();
    return chosen ? (machines().find((m) => m.id === chosen.id) ?? null) : null;
  };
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
      <SettingsGroup title="语音识别">
        <SettingsRow
          label="识别引擎"
          description="自动会优先用执行机上的语音模型，没有就用系统自带的"
        >
          <PopUpButton
            testID="voice-engine-select"
            accessibilityLabel="识别引擎"
            value={VOICE_ENGINE_LABELS[prefs().engine]}
            items={() => voiceEngineItems(machines())}
          />
        </SettingsRow>
        <SettingsRow
          label="现在使用"
          description={capableRunner() ? "语音在这台执行机上转成文字" : "还没有执行机装好语音模型"}
        >
          <If when={runnerMachine()}>
            {(machine) => (
              <View class="flex-row items-center gap-1.5">
                <MachineMark machine={machine()} size={20} />
                <Text class="text-[13px] text-muted-foreground">{capableRunner()!.displayName}</Text>
              </View>
            )}
          </If>
          <If when={!runnerMachine()}>
            <Text testID="voice-engine-now" class="text-[13px] text-muted-foreground">{VOICE_ENGINE_LABELS.system}</Text>
          </If>
        </SettingsRow>
        <SettingsRow
          label="识别语言"
          description="话里夹着项目名、代码和英文词时选中英混说"
        >
          <PopUpButton
            testID="voice-language-select"
            accessibilityLabel="识别语言"
            value={VOICE_LANGUAGE_LABELS[prefs().language]}
            items={() =>
              VOICE_LANGUAGE_ORDER.map((id) => ({
                label: VOICE_LANGUAGE_LABELS[id],
                checked: prefs().language === id,
                onSelect: () => updateVoicePrefs({ language: id }),
              }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="触发方式"
          description="按住说话，松手就结束；点一下开始，再点一下停止"
        >
          <View class="flex-row items-center gap-2">
            <View class="flex-row items-center gap-1">
              <Each of={["⇧", "⌘", "D"]}>{(key) => <KeyCap label={key()} />}</Each>
            </View>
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
      </SettingsGroup>

      <SettingsGroup title="智能词库">
        <SettingsRow
          label="自动学习修正词"
          description="发送前你改过的英文词和专有名词会记进词库"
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
            <Text class="text-[12.5px] font-medium text-muted-foreground">
              {`已同步（项目与执行机）· ${autoHints().length}`}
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
              <Text class="text-[12.5px] font-medium text-muted-foreground">
                {`已学习词条 · ${vocab().learned.length}`}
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
