import { mount, signal, Text, View } from "nsh";
import type { ProjectIcon } from "../../../packages/shared/src/protocol/project-icons";
import { ProjectIconPicker } from "../src/features/projects/ProjectIconPicker";
import type { ProjectColorName } from "../src/lib/project-colors";
import { loadSystemIcons } from "../src/lib/system-icons";
import { CopyButton } from "../src/ui/copy-button";
import { DeviceMark, Icon, ProjectMark } from "../src/ui/icons";

const TOOLBAR_ICONS = [
  "sidebar-left",
  "search",
  "settings",
  "compose",
  "refresh",
  "external-link",
  "check-circle",
  "trash",
  "microphone",
  "microphone-off",
] as const;

const SAMPLE_PROJECTS: ReadonlyArray<{ icon: ProjectIcon; color: ProjectColorName | null; name: string }> = [
  { icon: "folder", color: null, name: "Workspace" },
  { icon: "code", color: "slate", name: "Core" },
  { icon: "terminal", color: "moss", name: "Shell" },
  { icon: "rocket", color: "amber", name: "Launch" },
  { icon: "database", color: "plum", name: "Data" },
  { icon: "flask-conical", color: "rose", name: "Lab" },
  { icon: "globe", color: "teal", name: "Web" },
  { icon: "cpu", color: "rose", name: "Engine" },
  { icon: "git-branch", color: "slate", name: "Branch" },
  { icon: "bot", color: "amber", name: "Agent" },
  { icon: "palette", color: "rose", name: "Design" },
  { icon: "coffee", color: null, name: "Notes" },
];

function IconsUnifyEntry() {
  void loadSystemIcons();
  const pickedIcon = signal<ProjectIcon>("rocket");
  const pickedColor = signal<ProjectColorName | null>("slate");

  return (
    <View testID="icons-unify-root" class="flex-1 gap-5 bg-background p-6">
      <View class="gap-2">
        <Text class="text-[13px] font-semibold text-foreground">Copy & Toolbar Icons</Text>
        <View class="flex-row flex-wrap items-center gap-3">
          <CopyButton testID="copy-btn-icon" text={() => "hello"} label="Copy" copiedLabel="Copied" />
          <CopyButton testID="copy-btn-pill" text={() => "hello"} label="Copy" copiedLabel="Copied" showLabel />
          <Each of={TOOLBAR_ICONS} key={(name) => name}>
            {(name) => (
              <View class="h-8 w-8 items-center justify-center rounded-md bg-foreground/[0.05]">
                <Icon name={name()} size={16} tone="fg" />
              </View>
            )}
          </Each>
        </View>
      </View>

      <View class="gap-2">
        <View class="flex-row items-center justify-between">
          <Text class="text-[13px] font-semibold text-foreground">ProjectIconPicker & ProjectMark</Text>
          <ProjectIconPicker
            icon={pickedIcon()}
            color={pickedColor()}
            onIcon={(icon) => pickedIcon.set(icon)}
            onColor={(color) => pickedColor.set(color)}
          />
        </View>
        <View class="flex-row flex-wrap gap-2.5">
          <Each of={SAMPLE_PROJECTS} key={(item) => item.icon}>
            {(item) => (
              <View class="flex-row items-center gap-2 rounded-lg border-[0.5px] border-hairline px-2.5 py-1.5">
                <ProjectMark project={item()} size={16} />
                <Text class="text-[12px] text-foreground">{item().name}</Text>
              </View>
            )}
          </Each>
        </View>
      </View>

      <View class="gap-2">
        <Text class="text-[13px] font-semibold text-foreground">Hardware Device Marks</Text>
        <View class="flex-row flex-wrap items-center gap-4">
          <View class="items-center gap-1">
            <DeviceMark name="Mac Studio" osPlatform="darwin" size={32} />
            <Text class="text-[11px] text-muted-foreground">Mac Studio</Text>
          </View>
          <View class="items-center gap-1">
            <DeviceMark name="MacBook Air" osPlatform="darwin" size={32} />
            <Text class="text-[11px] text-muted-foreground">MacBook Air</Text>
          </View>
          <View class="items-center gap-1">
            <DeviceMark name="iPhone 16 Pro" osPlatform="ios" size={32} />
            <Text class="text-[11px] text-muted-foreground">iPhone</Text>
          </View>
          <View class="items-center gap-1">
            <DeviceMark name="iPad Pro" osPlatform="ios" size={32} />
            <Text class="text-[11px] text-muted-foreground">iPad</Text>
          </View>
          <View class="items-center gap-1">
            <DeviceMark name="Ubuntu Server" osPlatform="linux" osDistribution="ubuntu" size={32} />
            <Text class="text-[11px] text-muted-foreground">Ubuntu</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

mount(IconsUnifyEntry);
