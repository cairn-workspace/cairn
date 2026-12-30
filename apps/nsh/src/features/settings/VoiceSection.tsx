import { LITERAL_TEXT } from "../../ui/literal-text";
import { isPhone } from "../../lib/phone";
import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { changeSpeechModel } from "../../api/http";
import type { SpeechModelState } from "../../api/types";
import { t } from "../../i18n";
import { deviceName, formatBytes } from "../../lib/format";
import { speechMachines, speechModelInUse, systemEngineLabel } from "../../lib/voice-input";
import {
  updateVoicePrefs,
  VOICE_LANGUAGE_LABELS,
  VOICE_LANGUAGE_ORDER,
  VOICE_TRIGGER_LABELS,
  VOICE_TRIGGER_ORDER,
  voicePrefs,
} from "../../lib/voice-prefs";
import {
  addLearnedWord,
  mergeVocabLists,
  removeLearnedWord,
  setAutoLearnVocab,
  voiceVocabState,
} from "../../lib/voice-vocab";
import { activeProjects, bootstrapData, hostConfig } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { MacButton, PopUpButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { KeyCaps } from "../../ui/key-cap";
import { ToggleSwitch } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";
import { SpeakerSettings } from "./SpeakerSettings";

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
            accessibilityLabel={t("voiceSection.remove", { label: props.label })}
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
            <Text class="text-[13px] text-muted-foreground">{t("voiceSection.inUse")}</Text>
          </View>
        </If>
        <If when={props.usable && !props.inUse}>
          <MacButton
            testID={`voice-engine-use-${props.id}`}
            label={t("voiceSection.use")}
            onPress={() => updateVoicePrefs({ engine: props.id })}
          />
        </If>
      </View>
    </SettingsRow>
  );
}

function ModelRow(props: { machineId: string; model: SpeechModelState; recommended: boolean; inUse: boolean }) {
  const action = useFallibleAction<"POST" | "DELETE">({ resetOn: () => `${props.machineId}:${props.model.id}` });
  const lastMethod = signal<"POST" | "DELETE" | null>(null);
  const change = async (method: "POST" | "DELETE") => {
    const host = hostConfig();
    if (!host) return;
    lastMethod.set(method);
    const ok = await action.run(
      async () => {
        await changeSpeechModel(host, props.machineId, props.model.id, method);
      },
      { key: method, fallbackError: t("voiceSection.failedRetry") },
    );
    if (ok && method === "POST") updateVoicePrefs({ engine: props.model.id });
  };
  const state = () => props.model.state;
  const facts = () =>
    [
      t("voiceSection.autoLanguages", { count: props.model.languages }),
      props.model.vocabulary ? t("voiceSection.vocabSupported") : t("voiceSection.vocabUnsupported"),
      formatBytes(props.model.sizeBytes),
    ].join(" · ");
  return (
    <View>
      <EngineRow
        id={props.model.id}
        label={props.recommended ? t("voiceSection.recommended", { label: props.model.label }) : props.model.label}
        description={facts()}
        problem={state() === "failed" ? t("voiceSection.downloadFailed") : undefined}
        inUse={props.inUse}
        usable={state() === "ready"}
      >
        <If when={state() === "absent" || state() === "failed"}>
          <MacButton
            testID={`voice-model-install-${props.model.id}`}
            label={state() === "failed" ? t("voiceSection.retry") : t("voiceSection.download")}
            busy={action.pending()}
            onPress={() => void change("POST")}
          />
        </If>
        <If when={state() === "downloading"}>
          <Text testID={`voice-model-progress-${props.model.id}`} class="text-[13px] tabular-nums text-muted-foreground">
            {`${Math.round((props.model.progress ?? 0) * 100)}%`}
          </Text>
          <MacButton label={t("voiceSection.cancel")} busy={action.pending()} onPress={() => void change("DELETE")} />
        </If>
        <If when={state() === "ready"}>
          <MacButton
            testID={`voice-model-remove-${props.model.id}`}
            label={t("voiceSection.delete")}
            busy={action.pending()}
            onPress={() => void change("DELETE")}
          />
        </If>
      </EngineRow>
      <If when={action.error()}>
        {(err) => (
          <InlineError
            testID={`voice-model-error-${props.model.id}`}
            message={err()}
            onRetry={() => {
              const method = lastMethod();
              if (method) void change(method);
            }}
            onDismiss={action.clearError}
            compact
            class="mb-1.5"
          />
        )}
      </If>
    </View>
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
      <SettingsGroup title={t("voiceSection.engineGroup")}>
        <If when={hosts().length > 1}>
          <SettingsRow label={t("voiceSection.installTo")}>
            <PopUpButton
              testID="voice-machine-select"
              accessibilityLabel={t("voiceSection.installTo")}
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
          label={systemEngineLabel()}
          description={t("voiceSection.systemDesc")}
          inUse={inUse() === null}
          usable
        >
          <PopUpButton
            testID="voice-language-select"
            accessibilityLabel={t("voiceSection.systemLang")}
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

      <If when={!isPhone}>
        <SettingsGroup title={t("voiceSection.shortcutsGroup")}>
          <SettingsRow
            label={t("voiceSection.triggerMode")}
            description={t("voiceSection.triggerDesc")}
          >
            <View class="flex-row items-center gap-2">
              <KeyCaps keys={["⇧", "⌘", "D"]} />
              <PopUpButton
                testID="voice-trigger-select"
                accessibilityLabel={t("voiceSection.triggerMode")}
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
      </If>

      <SettingsGroup title={t("voiceSection.vocabGroup")} note={usesWords() ? undefined : t("voiceSection.vocabNotSupported")}>
        <SettingsRow
          label={t("voiceSection.autoLearn")}
          description={t("voiceSection.autoLearnDesc")}
        >
          <ToggleSwitch
            testID="voice-auto-learn-toggle"
            accessibilityLabel={t("voiceSection.autoLearnLabel")}
            checked={vocab().autoLearn}
            onChange={(checked) => setAutoLearnVocab(checked)}
          />
        </SettingsRow>
        <View class="gap-2.5 py-2.5">
          <View class="flex-row items-center justify-between">
            <Text class="text-[12px] font-medium text-muted-foreground">
              {t("voiceSection.autoHintsHeading", { count: autoHints().length })}
            </Text>
            <MacButton
              testID="voice-vocab-add-toggle"
              label={adding() ? t("voiceSection.collapse") : t("voiceSection.addToggle")}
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
                {...LITERAL_TEXT} testID="voice-vocab-add-input"
                accessibilityLabel={t("voiceSection.addLabel")}
                value={newWord()}
                placeholder={t("voiceSection.addPlaceholder")}
                onChange={(e) => newWord.set(e.value)}
                class={`flex-1 ${SHEET_INPUT}`}
              />
              <MacButton testID="voice-vocab-add-confirm" label={t("voiceSection.addConfirm")} onPress={submitWord} />
            </View>
          </If>
          <If when={vocab().learned.length > 0}>
            <View class="gap-1.5 pt-1">
              <Text class="text-[12px] font-medium text-muted-foreground">
                {t("voiceSection.learnedHeading", { count: vocab().learned.length })}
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
      <SpeakerSettings machine={machine()} />
    </View>
  );
}
