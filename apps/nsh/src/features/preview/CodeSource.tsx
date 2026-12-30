import { type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { bootstrapData, browseProjectFolder } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { FieldFrame } from "../../ui/fields";
import { BrandMark, Icon } from "../../ui/icons";
import { CONTROL_FILL, PopUpButton } from "../../ui/primitives";
import { FILL } from "../../ui/surface-tokens";
import { GithubRepoField } from "../projects/GithubRepoField";

export type CodeChoice = { repoKind: "local"; localPath: string; localMachineId?: string } | { repoKind: "github"; githubRepo: string };

export function lastSegment(raw: string): string {
  return raw.trim().replace(/\.git$/i, "").replace(/[/\\]+$/, "").split(/[/\\]/).at(-1) ?? "";
}

export class CodeSource {
  readonly kind = signal<"local" | "github" | null>(null);
  readonly target = signal("");
  readonly machineId = signal<string | null>(null);
  readonly browseAction = useFallibleAction();
  readonly picking = () => this.browseAction.pending();
  readonly #onName: (name: string) => void;

  constructor(onName: (name: string) => void = () => {}) {
    this.#onName = onName;
  }

  machines = () => bootstrapData()?.machines ?? [];

  machine = () =>
    this.machines().find((m) => m.id === this.machineId()) ??
    this.machines().find((m) => m.kind === "local" && m.online) ??
    this.machines().find((m) => m.online) ??
    this.machines()[0];

  choice = (): CodeChoice | null => {
    const target = this.target().trim();
    if (!target || !this.kind()) return null;
    if (this.kind() === "github") return { repoKind: "github", githubRepo: target };
    const localMachineId = this.machine()?.id;
    return { repoKind: "local", localPath: target, ...(localMachineId ? { localMachineId } : {}) };
  };

  put = (target: string) => {
    this.target.set(target);
    this.#onName(lastSegment(target));
  };

  clear = () => {
    this.kind.set(null);
    this.target.set("");
    this.machineId.set(null);
    this.browseAction.clearError();
  };

  browse = async () => {
    await this.browseAction.run(async () => {
      const path = await browseProjectFolder();
      if (path) {
        this.kind.set("local");
        this.put(path);
      } else if (this.machines().length > 1) this.kind.set("local");
    });
  };
}

function SourceButton(props: { testID: string; label: string; mark: JSX.Element; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-[30px] flex-row items-center gap-2 rounded-full pl-2.5 pr-3.5 ${CONTROL_FILL}`}
    >
      {props.mark}
      <Text class="text-[13px] text-foreground">{props.label}</Text>
    </Button>
  );
}

export function CodeSourceField(props: { source: CodeSource; hint?: string; wrong?: boolean; onSubmit?: () => void }) {
  const source = props.source;
  const local = () => source.kind() === "local";
  return (
    <View testID="code-source" class="gap-1.5">
      <If when={source.kind() === null}>
        <View class="flex-row items-center gap-2">
          <SourceButton
            testID="code-add-folder"
            label={t("codeSource.addFolder")}
            mark={<Icon name="folder" size={16} tone="fg" />}
            disabled={source.picking()}
            onPress={() => void source.browse()}
          />
          <SourceButton
            testID="code-add-github"
            label={t("codeSource.addGithub")}
            mark={<BrandMark vendor="github" size={16} />}
            onPress={() => source.kind.set("github")}
          />
          <If when={props.hint}>
            <Text class="min-w-0 flex-1 text-right text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>{props.hint}</Text>
          </If>
        </View>
      </If>
      <If when={source.kind() !== null}>
        <If
          when={local()}
          else={
            <GithubRepoField
              inputTestID="code-target"
              autoFocus
              accessibilityLabel={t("codeSource.githubLabel")}
              value={source.target()}
              onChange={(v) => source.put(v)}
              onSubmit={props.onSubmit}
              placeholder={t("codeSource.githubPlaceholder")}
              wrong={props.wrong}
              trailing={
                <Button
                  testID="code-clear"
                  accessibilityLabel={t("codeSource.clear")}
                  onPress={source.clear}
                  class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
                >
                  <Icon name="close" size={12} tone="muted" />
                </Button>
              }
            />
          }
        >
          <View class="flex-row items-center gap-2">
            <FieldFrame class="min-w-0 flex-1 pr-1.5" wrong={props.wrong}>
              <Icon name="folder" size={16} tone="fg" />
              <Input
                testID="code-target"
                autoFocus
                accessibilityLabel={t("codeSource.folderLabel")}
                value={source.target()}
                onChange={(e) => source.put(e.value)}
                onSubmit={() => props.onSubmit?.()}
                placeholder="/Users/you/Code/project"
                class="h-6 min-w-0 flex-1 text-[13px] text-foreground"
              />
              <Button
                testID="code-clear"
                accessibilityLabel={t("codeSource.clear")}
                onPress={source.clear}
                class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
              >
                <Icon name="close" size={12} tone="muted" />
              </Button>
            </FieldFrame>
            <If when={source.machines().length > 1}>
              <PopUpButton
                testID="code-machine"
                accessibilityLabel={t("codeSource.computerLabel")}
                look="field"
                value={deviceName(source.machine())}
                items={() =>
                  source.machines().map((m) => ({
                    label: deviceName(m),
                    checked: source.machine()?.id === m.id,
                    onSelect: () => source.machineId.set(m.id),
                  }))
                }
              />
            </If>
          </View>
        </If>
      </If>
      <If when={source.browseAction.error()}>
        {(err) => <InlineError testID="code-source-error" compact message={err()} onDismiss={source.browseAction.clearError} />}
      </If>
    </View>
  );
}
