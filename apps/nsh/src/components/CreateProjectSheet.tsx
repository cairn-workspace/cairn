import { LITERAL_TEXT } from "../ui/literal-text";
import { fieldWidth } from "../lib/phone";
import { signal, View } from "nsh";
import { Input } from "nsh/base";
import type { ProjectIcon } from "../../../../packages/shared/src/records/project-icons";
import { t, type I18nKey } from "../i18n";
import { deviceName } from "../lib/format";
import type { ProjectColorName } from "../lib/project-colors";
import {
  bootstrapData,
  browseProjectFolder,
  createNewProject,
  createProjectOpen,
  selectView,
} from "../store/app-store";
import { PopUpButton, SettingsIconBadge } from "../ui/primitives";
import { FieldFrame, SHEET_INPUT } from "../ui/fields";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";
import { ProjectIconPicker } from "./ProjectIconPicker";

type Source = "none" | "local" | "github";

const SOURCE_LABEL_KEYS: Record<Source, I18nKey> = {
  none: "createProject.source.none",
  local: "createProject.source.local",
  github: "createProject.source.github",
};

function lastSegment(raw: string): string {
  return raw.trim().replace(/\.git$/i, "").replace(/\/+$/, "").split("/").at(-1) ?? "";
}

export function CreateProjectSheet(props?: { open?: boolean; onClose?: () => void }) {
  const name = signal("");
  const autoNamed = signal("");
  const icon = signal<ProjectIcon>("folder");
  const color = signal<ProjectColorName | null>(null);
  const source = signal<Source>("none");
  const localPath = signal("");
  const machineId = signal<string | null>(null);
  const githubRepo = signal("");
  const description = signal("");
  const picking = signal(false);
  const saving = signal(false);

  const machines = () => bootstrapData()?.machines ?? [];
  const machine = () =>
    machines().find((m) => m.id === machineId()) ??
    machines().find((m) => m.kind === "local" && m.online) ??
    machines().find((m) => m.online) ??
    machines()[0];

  const suggestName = (candidate: string) => {
    if (!candidate || (name().trim() && name().trim() !== autoNamed())) return;
    name.set(candidate);
    autoNamed.set(candidate);
  };

  const close = () => {
    for (const field of [name, autoNamed, localPath, githubRepo, description]) field.set("");
    icon.set("folder");
    color.set(null);
    source.set("none");
    machineId.set(null);
    if (props?.onClose) props.onClose();
    else createProjectOpen.set(false);
  };

  const ready = () =>
    name().trim().length > 0 &&
    (source() !== "local" || localPath().trim().length > 0) &&
    (source() !== "github" || githubRepo().trim().length > 0);

  const browse = async () => {
    if (picking()) return;
    picking.set(true);
    const path = await browseProjectFolder();
    picking.set(false);
    if (!path) return;
    localPath.set(path);
    suggestName(lastSegment(path));
  };

  const submit = async () => {
    if (!ready() || saving()) return;
    saving.set(true);
    const created = await createNewProject({
      name: name(),
      icon: icon(),
      color: color() ?? undefined,
      description: description().trim() || undefined,
      ...(source() === "local"
        ? { repoKind: "local" as const, localPath: localPath().trim(), localMachineId: machine()?.id }
        : {}),
      ...(source() === "github" ? { repoKind: "github" as const, githubRepo: githubRepo().trim() } : {}),
    });
    saving.set(false);
    if (!created) return;
    close();
    if (!props?.onClose) selectView({ kind: "project", projectId: created });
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
              onChange={(e) => name.set(e.value)}
              onSubmit={() => void submit()}
              placeholder={t("createProject.namePlaceholder")}
              class="h-7 min-w-0 flex-1 text-[13px] text-foreground"
            />
            <View class="mx-1 h-3.5 w-px bg-hairline" />
            <ProjectIconPicker icon={icon()} color={color()} onIcon={(next) => icon.set(next)} onColor={(next) => color.set(next)} />
          </FieldFrame>
        </SheetRow>
        <SheetRow label={t("createProject.locationLabel")}>
          <PopUpButton
            testID="project-source"
            accessibilityLabel={t("createProject.locationLabel")}
            look="field"
            value={t(SOURCE_LABEL_KEYS[source()])}
            items={() =>
              (["none", "local", "github"] as const).map((id) => ({
                label: t(SOURCE_LABEL_KEYS[id]),
                checked: source() === id,
                onSelect: () => source.set(id),
              }))
            }
          />
        </SheetRow>
        <If when={source() === "local" && machines().length > 1}>
          <SheetRow label={t("createProject.computerLabel")}>
            <PopUpButton
              testID="project-machine"
              accessibilityLabel={t("createProject.computerLabel")}
              look="field"
              value={deviceName(machine())}
              items={() =>
                machines().map((m) => ({
                  label: deviceName(m),
                  checked: machine()?.id === m.id,
                  onSelect: () => machineId.set(m.id),
                }))
              }
            />
          </SheetRow>
        </If>
        <If when={source() === "local"}>
          <SheetRow label={t("createProject.folderLabel")}>
            <View style={{ width: fieldWidth(280) }} class="flex-row items-center gap-1.5">
              <Input
                {...LITERAL_TEXT} testID="project-path"
                value={localPath()}
                onChange={(e) => {
                  localPath.set(e.value);
                  suggestName(lastSegment(e.value));
                }}
                placeholder="/Users/you/Code/project"
                class={`${SHEET_INPUT} min-w-0 flex-1`}
              />
              <SheetButton testID="project-browse" label={t("createProject.browse")} disabled={picking()} onPress={() => void browse()} />
            </View>
          </SheetRow>
        </If>
        <If when={source() === "github"}>
          <SheetRow label={t("createProject.repoLabel")}>
            <Input
              {...LITERAL_TEXT} testID="project-repo"
              value={githubRepo()}
              onChange={(e) => {
                githubRepo.set(e.value);
                suggestName(lastSegment(e.value));
              }}
              placeholder={t("createProject.repoPlaceholder")}
              class={SHEET_INPUT}
              style={{ width: fieldWidth(280) }}
            />
          </SheetRow>
        </If>
        <SheetRow label={t("createProject.descriptionLabel")} hint={t("createProject.descriptionHint")}>
          <Input
            testID="project-description"
            value={description()}
            onChange={(e) => description.set(e.value)}
            placeholder={t("createProject.descriptionPlaceholder")}
            class={SHEET_INPUT}
            style={{ width: fieldWidth(280) }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
