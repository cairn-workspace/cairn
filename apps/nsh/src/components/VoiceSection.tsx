import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { selectTranscribeRunner } from "../lib/voice-input";
import {
  updateVoicePrefs,
  VOICE_ENGINE_LABELS,
  VOICE_ENGINE_ORDER,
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
import { KeyCap, MacButton, PopUpButton, SettingsGroup, SettingsRow, StatusDot } from "../ui/primitives";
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
          label="默认引擎"
          description={
            prefs().engine === "system"
              ? "仅在本机使用 macOS 系统语音识别"
              : "优先路由到在线且支持转写的执行机，不可用时提示回退系统识别"
          }
        >
          <PopUpButton
            testID="voice-engine-select"
            accessibilityLabel="默认引擎"
            value={VOICE_ENGINE_LABELS[prefs().engine]}
            items={() =>
              VOICE_ENGINE_ORDER.map((id) => ({
                label: VOICE_ENGINE_LABELS[id],
                checked: prefs().engine === id,
                onSelect: () => updateVoicePrefs({ engine: id }),
              }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="当前转写执行机"
          description={
            capableRunner()?.model
              ? capableRunner()!.model
              : capableRunner()
                ? "已就绪"
                : "无在线转写执行机，自动回退 macOS 系统语音识别"
          }
        >
          <View class="flex-row items-center gap-2">
            <If when={runnerMachine()}>
              {(machine) => (
                <View class="flex-row items-center gap-1.5">
                  <MachineMark machine={machine()} size={20} />
                  <Text class="text-[12.5px] text-foreground">{capableRunner()!.displayName}</Text>
                </View>
              )}
            </If>
            <StatusDot tone={capableRunner() ? "running" : "waiting"} size={6} testID="voice-runner-status-dot" />
            <Text class="text-[12.5px] text-muted-foreground">
              {capableRunner() ? "就绪" : "系统回退"}
            </Text>
          </View>
        </SettingsRow>
        <SettingsRow
          label="识别语言"
          description="中英混说适合夹杂项目名、代码符号与英文术语的对话"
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
          description="长按超过 300 毫秒松手自动结束；短按切换开始或停止"
        >
          <View class="flex-row items-center gap-2">
            <KeyCap label="⇧⌘D" />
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
          description="发送前手动修改过的英文词、专有名词与项目词会自动加入词库"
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
