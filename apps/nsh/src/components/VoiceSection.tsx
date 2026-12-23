import { Text, View } from "nsh";
import { Input } from "nsh/base";
import { selectTranscribeRunner } from "../lib/voice-input";
import {
  mergeVoiceHints,
  updateVoicePrefs,
  VOICE_ENGINE_LABELS,
  VOICE_ENGINE_ORDER,
  VOICE_LANGUAGE_LABELS,
  VOICE_LANGUAGE_ORDER,
  VOICE_TRIGGER_LABELS,
  VOICE_TRIGGER_ORDER,
  voicePrefs,
} from "../lib/voice-prefs";
import { activeProjects, bootstrapData } from "../store/app-store";
import { SHEET_INPUT } from "../ui/fields";
import { PopUpButton, SettingsGroup, SettingsRow, StatusDot } from "../ui/primitives";
import { ToggleSwitch } from "../ui/settings-parts";

export function VoiceSection() {
  const prefs = () => voicePrefs();
  const machines = () => bootstrapData()?.machines ?? [];
  const capableRunner = () => selectTranscribeRunner(machines(), prefs().engine);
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
    return mergeVoiceHints(out, "");
  };
  const mergedCount = () => mergeVoiceHints(autoHints(), prefs().customVocabulary).length;

  return (
    <View testID="voice-settings-section" class="gap-5">
      <SettingsGroup title="识别引擎">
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
      </SettingsGroup>

      <SettingsGroup title="输入交互">
        <SettingsRow
          label="触发方式"
          description="长按超过 300 毫秒松手自动结束；短按切换开始或停止"
        >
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
        </SettingsRow>
        <SettingsRow
          label="开始与结束提示音"
          description="开启或停止听写时播放轻提示音"
        >
          <ToggleSwitch
            testID="voice-sound-cue-toggle"
            accessibilityLabel="开始与结束提示音"
            checked={prefs().soundCue}
            onChange={(checked) => updateVoicePrefs({ soundCue: checked })}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="执行机与词库">
        <SettingsRow
          label="在线转写执行机"
          description={
            capableRunner()
              ? `当前路由：${capableRunner()!.displayName}${capableRunner()!.model ? ` · ${capableRunner()!.model}` : ""}`
              : "当前无支持 transcribe 的在线执行机，自动提示回退 macOS 系统语音识别"
          }
        >
          <View class="flex-row items-center gap-1.5">
            <StatusDot tone={capableRunner() ? "done" : "waiting"} />
            <Text class="text-[12.5px] text-muted-foreground">
              {capableRunner() ? "就绪" : "系统回退"}
            </Text>
          </View>
        </SettingsRow>
        <View class="gap-2 py-2.5">
          <View class="flex-row items-center justify-between">
            <Text class="text-[13px] text-foreground">自动同步词库</Text>
            <Text class="text-[12px] text-muted-foreground">{`共 ${mergedCount()} 词`}</Text>
          </View>
          <Text class="text-[12px] leading-[17px] text-muted-foreground">
            {autoHints().length > 0 ? autoHints().slice(0, 12).join("、") : "暂无项目或执行机词条"}
          </Text>
        </View>
        <View class="gap-2 py-2.5">
          <Text class="text-[13px] text-foreground">自定义词库</Text>
          <Input
            testID="voice-custom-vocab-input"
            accessibilityLabel="自定义词库"
            value={prefs().customVocabulary}
            placeholder="用逗号或换行分隔，例如：Cairn Control, Qwen3-ASR, Playwright"
            onChange={(e) => updateVoicePrefs({ customVocabulary: e.value })}
            class={SHEET_INPUT}
          />
          <Text class="text-[12px] leading-[17px] text-muted-foreground">
            每次向执行机发起转写时自动附带项目名、仓库名、执行机名与以上自定义词条。
          </Text>
        </View>
      </SettingsGroup>
    </View>
  );
}
