import { signal, View } from "nsh";
import { Input } from "nsh/base";
import type { ProjectIcon } from "../../../../../packages/shared/src/protocol/project-icons";
import { t } from "../../i18n";
import type { ProjectColorName } from "../../lib/project-colors";
import { createNewProjectResult, createProjectOpen, selectView } from "../../store/app-store";
import { FieldFrame, SHEET_INPUT } from "../../ui/fields";
import { SettingsIconBadge } from "../../ui/primitives";
import { FormSheet, SheetCard, SheetRow } from "../../ui/settings-parts";
import { CodeSource, CodeSourceField } from "../preview/CodeSource";
import { ProjectIconPicker } from "./ProjectIconPicker";

export function CreateProjectSheet(props?: { open?: boolean; onClose?: () => void }) {
  const name = signal("");
  const autoNamed = signal("");
  const icon = signal<ProjectIcon>("folder");
  const color = signal<ProjectColorName | null>(null);
  const description = signal("");
  const saving = signal(false);
  const error = signal<string | null>(null);
  const code = new CodeSource((candidate) => {
    if (!candidate || (name().trim() && name().trim() !== autoNamed())) return;
    name.set(candidate);
    autoNamed.set(candidate);
  });

  const close = () => {
    for (const field of [name, autoNamed, description]) field.set("");
    icon.set("folder");
    color.set(null);
    error.set(null);
    code.clear();
    if (props?.onClose) props.onClose();
    else createProjectOpen.set(false);
  };

  const ready = () => name().trim().length > 0 && (code.kind() === null || code.choice() !== null);

  const submit = async () => {
    if (!ready() || saving()) return;
    error.set(null);
    saving.set(true);
    try {
      const result = await createNewProjectResult({
        name: name(),
        icon: icon(),
        color: color() ?? undefined,
        description: description().trim() || undefined,
        ...code.choice(),
      });
      if (!result.ok) {
        error.set(result.error);
        return;
      }
      close();
      if (!props?.onClose) selectView({ kind: "project", projectId: result.id });
    } finally {
      saving.set(false);
    }
  };

  return (
    <FormSheet
      testID="create-project-sheet"
      open={props?.open ?? createProjectOpen()}
      icon={<SettingsIconBadge icon="folder" size={24} />}
      title={t("createProject.title")}
      confirm={saving() ? t("createProject.confirmBusy") : t("createProject.confirm")}
      busy={saving()}
      disabled={!ready()}
      error={error()}
      onDismissError={() => error.set(null)}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("createProject.nameIconLabel")}>
          <FieldFrame width={280} class="pr-1">
            <Input
              testID="project-name"
              autoFocus
              value={name()}
              onChange={(e) => { error.set(null); name.set(e.value); }}
              onSubmit={() => void submit()}
              placeholder={t("createProject.namePlaceholder")}
              class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
            />
            <View class="mx-1 h-3.5 w-px bg-hairline" />
            <ProjectIconPicker icon={icon()} color={color()} onIcon={(next) => icon.set(next)} onColor={(next) => color.set(next)} />
          </FieldFrame>
        </SheetRow>
        <SheetRow label={t("createProject.descriptionLabel")} hint={t("createProject.descriptionHint")}>
          <Input
            testID="project-description"
            value={description()}
            onChange={(e) => description.set(e.value)}
            placeholder={t("createProject.descriptionPlaceholder")}
            class={SHEET_INPUT}
            style={{ width: 280 }}
          />
        </SheetRow>
      </SheetCard>
      <View class="pt-3">
        <CodeSourceField source={code} hint={t("createProject.codeHint")} onSubmit={() => void submit()} />
      </View>
    </FormSheet>
  );
}
