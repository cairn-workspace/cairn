import { colorScheme, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { PROJECT_ICONS, type ProjectIcon } from "../../../../packages/shared/src/records/project-icons";
import { deviceName } from "../lib/format";
import { PROJECT_COLOR_LABELS, PROJECT_COLOR_NAMES, type ProjectColorName, projectColorValue } from "../lib/project-colors";
import {
  appZoom,
  bootstrapData,
  browseProjectFolder,
  createNewProject,
  createProjectOpen,
  openNativeMenu,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { NativePopover, SettingsIconBadge } from "../ui/primitives";
import { SearchField } from "../ui/search-field";
import { FormSheet, SHEET_CONTROL, SHEET_INPUT, SheetCard, SheetRow } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";

type Source = "none" | "local" | "github";

const SOURCE_LABELS: Record<Source, string> = { none: "不关联代码", local: "电脑上的文件夹", github: "GitHub 仓库" };

const SUGGESTED: readonly ProjectIcon[] = [
  "folder",
  "code",
  "terminal",
  "globe",
  "rocket",
  "book-open",
  "palette",
  "smartphone",
  "server",
  "database",
  "bot",
  "flask-conical",
  "chart-column",
  "lightbulb",
];

function lastSegment(raw: string): string {
  return raw.trim().replace(/\.git$/i, "").replace(/\/+$/, "").split("/").at(-1) ?? "";
}

function IconGrid(props: { icons: readonly ProjectIcon[]; selected: ProjectIcon; tint?: string; onPick: (icon: ProjectIcon) => void }) {
  return (
    <View class="flex-row flex-wrap">
      <Each of={props.icons} key={(name) => name}>
        {(name) => (
          <Button
            testID={`project-icon-${name()}`}
            accessibilityLabel={name()}
            selected={props.selected === name()}
            onPress={() => props.onPick(name())}
            class={`h-9 w-9 items-center justify-center rounded-[9px] ${props.selected === name() ? FILL.selected : FILL.idle}`}
          >
            <Icon name={name()} size={17} tone="fg" color={props.tint} />
          </Button>
        )}
      </Each>
    </View>
  );
}

function IconPicker(props: {
  icon: ProjectIcon;
  color: ProjectColorName | null;
  onIcon: (icon: ProjectIcon) => void;
  onColor: (color: ProjectColorName | null) => void;
}) {
  const open = signal(false);
  const query = signal("");
  const dark = () => colorScheme() === "dark";
  const tint = () => projectColorValue(props.color, dark());
  const matches = () => PROJECT_ICONS.filter((name) => name.includes(query().trim().toLowerCase()));
  return (
    <NativePopover
      testID="project-icon-popover"
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        if (!next) query.set("");
      }}
      zoom={appZoom()}
      width={284}
      fixedHeight={368}
      placement="bottom"
      align="end"
      offset={6}
      trigger={({ measure, toggle }) => (
        <Button
          testID="project-icon-btn"
          accessibilityLabel="选择图标和颜色"
          onPress={toggle}
          class="relative h-6 flex-row items-center gap-1 rounded-[6px] px-1.5 hover:bg-foreground/[0.07]"
        >
          {measure}
          <Icon name={props.icon} size={15} tone="fg" color={tint()} />
          <Icon name="chevron-down" size={11} tone="muted" />
        </Button>
      )}
    >
      <View testID="project-icon-picker" class="flex-1 gap-3 p-4">
        <SearchField testID="project-icon-search" value={query()} onChange={(v) => query.set(v)} placeholder="搜索图标（英文名）" />
        <View class="flex-row items-center justify-between">
          <Each of={[null, ...PROJECT_COLOR_NAMES]} key={(c) => c ?? "auto"}>
            {(color) => (
              <Button
                testID={`project-color-${color() ?? "auto"}`}
                accessibilityLabel={color() ? PROJECT_COLOR_LABELS[color()!] : "默认"}
                selected={props.color === color()}
                onPress={() => props.onColor(color())}
                class={`h-6 w-6 items-center justify-center rounded-full border-[1.5px] ${
                  props.color === color() ? "border-foreground/50" : "border-transparent hover:border-foreground/[0.18]"
                }`}
              >
                <View
                  class={`h-4 w-4 rounded-full ${color() ? "" : "bg-foreground"}`}
                  style={color() ? { backgroundColor: projectColorValue(color(), dark()) } : undefined}
                />
              </Button>
            )}
          </Each>
        </View>
        <Scroll class="flex-1" contentClass="gap-2 pb-1">
          <If when={query().trim().length === 0}>
            <Text class="text-[12px] text-muted-foreground">推荐</Text>
            <IconGrid icons={SUGGESTED} selected={props.icon} tint={tint()} onPick={props.onIcon} />
            <Text class="pt-1 text-[12px] text-muted-foreground">全部图标</Text>
          </If>
          <IconGrid icons={matches()} selected={props.icon} tint={tint()} onPick={props.onIcon} />
          <If when={matches().length === 0}>
            <Text class="py-6 text-center text-[12px] text-muted-foreground">没有匹配的图标</Text>
          </If>
        </Scroll>
      </View>
    </NativePopover>
  );
}

export function CreateProjectSheet() {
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
    createProjectOpen.set(false);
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
    if (created) close();
  };

  return (
    <FormSheet
      testID="create-project-sheet"
      open={createProjectOpen()}
      icon={<SettingsIconBadge icon="folder" tone="blue" size={24} />}
      title="新建项目"
      confirm={saving() ? "创建中…" : "创建项目"}
      busy={saving()}
      disabled={!ready()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="名称与图标">
          <View
            style={{ width: 240 }}
            class="h-7 flex-row items-center rounded-[8px] border border-field-border bg-field pl-2 pr-0.5"
          >
            <Input
              testID="project-name"
              autoFocus
              value={name()}
              onChange={(e) => name.set(e.value)}
              onSubmit={() => void submit()}
              placeholder="项目名称"
              class="h-6 min-w-0 flex-1 text-[13px] text-foreground"
            />
            <View class="mx-1 h-3.5 w-px bg-hairline" />
            <IconPicker icon={icon()} color={color()} onIcon={(next) => icon.set(next)} onColor={(next) => color.set(next)} />
          </View>
        </SheetRow>
        <SheetRow label="代码位置">
          <Button
            testID="project-source"
            onPress={() =>
              openNativeMenu(
                (["none", "local", "github"] as const).map((id) => ({
                  label: SOURCE_LABELS[id],
                  checked: source() === id,
                  onSelect: () => source.set(id),
                })),
              )
            }
            style={{ width: 240 }}
            class={SHEET_CONTROL}
          >
            <Text class="text-[13px] text-foreground">{SOURCE_LABELS[source()]}</Text>
            <Icon name="chevron-down" size={12} tone="muted" />
          </Button>
        </SheetRow>
        <If when={source() === "local" && machines().length > 1}>
          <SheetRow label="电脑">
            <Button
              testID="project-machine"
              onPress={() =>
                openNativeMenu(
                  machines().map((m) => ({
                    label: deviceName(m),
                    checked: machine()?.id === m.id,
                    onSelect: () => machineId.set(m.id),
                  })),
                )
              }
              style={{ width: 240 }}
              class={SHEET_CONTROL}
            >
              <Text class="text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                {deviceName(machine())}
              </Text>
              <Icon name="chevron-down" size={12} tone="muted" />
            </Button>
          </SheetRow>
        </If>
        <If when={source() === "local"}>
          <SheetRow label="文件夹">
            <View style={{ width: 240 }} class="flex-row items-center gap-1.5">
              <Input
                testID="project-path"
                value={localPath()}
                onChange={(e) => {
                  localPath.set(e.value);
                  suggestName(lastSegment(e.value));
                }}
                placeholder="/Users/you/Code/project"
                class={`${SHEET_INPUT} min-w-0 flex-1`}
              />
              <Button testID="project-browse" disabled={picking()} onPress={() => void browse()} class={SHEET_CONTROL}>
                <Text class="text-[13px] text-foreground">浏览</Text>
              </Button>
            </View>
          </SheetRow>
        </If>
        <If when={source() === "github"}>
          <SheetRow label="仓库">
            <Input
              testID="project-repo"
              value={githubRepo()}
              onChange={(e) => {
                githubRepo.set(e.value);
                suggestName(lastSegment(e.value));
              }}
              placeholder="owner/repo 或仓库链接"
              class={SHEET_INPUT}
              style={{ width: 240 }}
            />
          </SheetRow>
        </If>
        <SheetRow label="说明" hint="可选，Agent 会读到">
          <Input
            testID="project-description"
            value={description()}
            onChange={(e) => description.set(e.value)}
            placeholder="这个项目要做什么"
            class={SHEET_INPUT}
            style={{ width: 240 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
