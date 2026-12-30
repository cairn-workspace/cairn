import { isPhone } from "../../lib/phone";
import { linkedSignal, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { ProjectIcon } from "../../../../../packages/shared/src/protocol/project-icons";
import type { CairnProject } from "../../api/types";
import { t, type I18nKey } from "../../i18n";
import type { ProjectColorName } from "../../lib/project-colors";
import { archiveProjectResult, saveProjectDetails, saveProjectDetailsResult } from "../../store/project-settings";
import { InlineError } from "../../ui/feedback";
import { FieldFrame, SHEET_TEXTAREA } from "../../ui/fields";
import { projectIconName } from "../../ui/icons";
import { MacButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { ProjectIconPicker } from "./ProjectIconPicker";

const NAME_MAX = 120;

export function ProjectNameRow(props: { project: CairnProject }) {
  const draft = linkedSignal(() => props.project.name);
  let sending: string | null = null;
  const save = async () => {
    const next = draft().trim();
    if (next === sending) return;
    if (!next || next === props.project.name) {
      draft.set(props.project.name);
      return;
    }
    sending = next;
    const saved = await saveProjectDetails(props.project.id, { name: next });
    sending = null;
    if (!saved) draft.set(props.project.name);
  };
  return (
    <SettingsGroup>
      <SettingsRow label={t("projectDetails.nameIcon")}>
        <FieldFrame width={isPhone ? 210 : 280} class="pr-1">
          <Input
            testID="project-rename"
            accessibilityLabel={t("projectDetails.nameLabel")}
            maxLength={NAME_MAX}
            value={draft()}
            onChange={(e) => draft.set(e.value)}
            onSubmit={() => void save()}
            onBlur={() => void save()}
            class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
          />
          <View class="mx-1 h-3.5 w-px bg-hairline" />
          <ProjectIconPicker
            icon={projectIconName(props.project.icon, props.project.name) as ProjectIcon}
            color={(props.project.color ?? null) as ProjectColorName | null}
            onIcon={(icon) => void saveProjectDetails(props.project.id, { icon })}
            onColor={(color) => void saveProjectDetails(props.project.id, { color })}
          />
        </FieldFrame>
      </SettingsRow>
    </SettingsGroup>
  );
}

const TEXTS: Record<"description" | "instructions", { titleKey: I18nKey; hintKey: I18nKey; placeholderKey: I18nKey; max: number }> = {
  description: {
    titleKey: "projectDetails.goal.title",
    hintKey: "projectDetails.goal.hint",
    placeholderKey: "projectDetails.goal.placeholder",
    max: 8_000,
  },
  instructions: {
    titleKey: "projectDetails.instructions.title",
    hintKey: "projectDetails.instructions.hint",
    placeholderKey: "projectDetails.instructions.placeholder",
    max: 16_000,
  },
};

export function ProjectTextField(props: { project: CairnProject; field: keyof typeof TEXTS }) {
  const copy = TEXTS[props.field];
  const saved = () => props.project[props.field] ?? "";
  const draft = signal<string | null>(null);
  const busy = signal(false);
  const error = signal<string | null>(null);
  const changed = () => draft() !== null && draft() !== saved();
  const save = async () => {
    if (busy()) return;
    const next = draft()?.trim() ?? "";
    busy.set(true);
    error.set(null);
    try {
      const res = await saveProjectDetailsResult(props.project.id, { [props.field]: next || null });
      if (res.ok) draft.set(null);
      else error.set(res.error);
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="gap-1.5">
      <View class="h-6 flex-row items-center gap-2 px-3.5">
        <Text class="text-[13px] font-medium text-foreground">{t(copy.titleKey)}</Text>
        <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {t(copy.hintKey)}
        </Text>
        <If when={changed()}>
          <MacButton testID={`project-${props.field}-cancel`} label={t("projectDetails.cancel")} disabled={busy()} onPress={() => { draft.set(null); error.set(null); }} />
          <MacButton testID={`project-${props.field}-save`} label={t("projectDetails.save")} variant="primary" busy={busy()} onPress={() => void save()} />
        </If>
      </View>
      <Input
        testID={`project-${props.field}`}
        accessibilityLabel={t(copy.titleKey)}
        multiline
        maxLength={copy.max}
        value={draft() ?? saved()}
        onChange={(e) => { draft.set(e.value); if (error()) error.set(null); }}
        placeholder={t(copy.placeholderKey)}
        style={{ borderCurve: "continuous" }}
        class={`min-h-[72px] max-h-[220px] ${SHEET_TEXTAREA}`}
      />
      <If when={error()}>
        {(msg) => (
          <InlineError
            testID={`project-${props.field}-error`}
            message={msg()}
            onRetry={() => void save()}
            onDismiss={() => error.set(null)}
          />
        )}
      </If>
    </View>
  );
}

export function ProjectArchiveRow(props: { project: CairnProject }) {
  const busy = signal(false);
  const error = signal<string | null>(null);
  const handleArchive = async () => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      const res = await archiveProjectResult(props.project);
      if (!res.ok) error.set(res.error);
    } finally {
      busy.set(false);
    }
  };
  return (
    <SettingsGroup>
      <SettingsRow label={t("projectDetails.archiveTitle")} description={t("projectDetails.archiveDesc")}>
        <MacButton
          testID="project-archive"
          label={t("projectDetails.archiveAction")}
          busy={busy()}
          onPress={() => void handleArchive()}
        />
      </SettingsRow>
      <If when={error()}>
        {(msg) => (
          <View class="px-3 pb-2">
            <InlineError
              testID="project-archive-error"
              message={msg()}
              onRetry={() => void handleArchive()}
              onDismiss={() => error.set(null)}
            />
          </View>
        )}
      </If>
    </SettingsGroup>
  );
}
