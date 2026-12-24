import { linkedSignal, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { ProjectIcon } from "../../../../packages/shared/src/records/project-icons";
import type { CairnProject } from "../api/types";
import type { ProjectColorName } from "../lib/project-colors";
import { archiveProject, saveProjectDetails } from "../store/project-settings";
import { FieldFrame, SHEET_TEXTAREA } from "../ui/fields";
import { projectIconName } from "../ui/icons";
import { MacButton, SettingsGroup, SettingsRow } from "../ui/primitives";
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
      <SettingsRow label="名称与图标">
        <FieldFrame width={280} class="pr-1">
          <Input
            testID="project-rename"
            accessibilityLabel="项目名称"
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

const TEXTS = {
  description: {
    title: "目标",
    hint: "Coordinator 拆任务时会参考。",
    placeholder: "这个项目想做成什么？",
    max: 8_000,
  },
  instructions: {
    title: "项目说明",
    hint: "每个任务开始前都会读到。",
    placeholder: "例如：改动后运行 pnpm lint；等检查全绿再用 squash 合并。",
    max: 16_000,
  },
} as const;

export function ProjectTextField(props: { project: CairnProject; field: keyof typeof TEXTS }) {
  const copy = TEXTS[props.field];
  const saved = () => props.project[props.field] ?? "";
  const draft = signal<string | null>(null);
  const busy = signal(false);
  const changed = () => draft() !== null && draft() !== saved();
  const save = async () => {
    const next = draft()?.trim() ?? "";
    busy.set(true);
    try {
      if (await saveProjectDetails(props.project.id, { [props.field]: next || null })) draft.set(null);
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="gap-1.5">
      <View class="h-6 flex-row items-center gap-2 px-3.5">
        <Text class="text-[13px] font-medium text-foreground">{copy.title}</Text>
        <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {copy.hint}
        </Text>
        <If when={changed()}>
          <MacButton testID={`project-${props.field}-cancel`} label="取消" disabled={busy()} onPress={() => draft.set(null)} />
          <MacButton testID={`project-${props.field}-save`} label="保存" variant="primary" busy={busy()} onPress={() => void save()} />
        </If>
      </View>
      <Input
        testID={`project-${props.field}`}
        accessibilityLabel={copy.title}
        multiline
        maxLength={copy.max}
        value={draft() ?? saved()}
        onChange={(e) => draft.set(e.value)}
        placeholder={copy.placeholder}
        style={{ borderCurve: "continuous" }}
        class={`min-h-[72px] max-h-[220px] ${SHEET_TEXTAREA}`}
      />
    </View>
  );
}

export function ProjectArchiveRow(props: { project: CairnProject }) {
  const busy = signal(false);
  return (
    <SettingsGroup>
      <SettingsRow label="归档项目" description="从左侧栏移走，对话和任务都保留，以后可以恢复。">
        <MacButton
          testID="project-archive"
          label="归档"
          busy={busy()}
          onPress={() => {
            busy.set(true);
            void archiveProject(props.project).finally(() => busy.set(false));
          }}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
