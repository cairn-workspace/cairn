import { effect, signal, untracked } from "nsh";
import { Input } from "nsh/base";
import { groupedProjects } from "../store/app-store";
import { groupingProject, putInGroup } from "../store/sidebar-names";
import { SHEET_INPUT } from "../ui/fields";
import { EscapeDismiss } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";

const NAME_MAX = 80;

export function InlineName(props: { testID: string; label: string; name: string; onDone: (typed: string) => void }) {
  const draft = signal(untracked(() => props.name));
  let done = false;
  const finish = (typed: string) => {
    if (done) return;
    done = true;
    props.onDone(typed);
  };
  return (
    <>
      <EscapeDismiss onEscape={() => finish(props.name)} />
      <Input
        testID={props.testID}
        accessibilityLabel={props.label}
        autoFocus
        selectTextOnFocus
        maxLength={NAME_MAX}
        value={draft()}
        onChange={(e) => draft.set(e.value)}
        onSubmit={() => finish(draft())}
        onBlur={() => finish(draft())}
        class="-ml-1.5 h-6 min-w-0 flex-1 rounded-small bg-background px-1.5 text-body text-foreground"
      />
    </>
  );
}

export function NewGroupSheet() {
  const name = signal("");
  effect(() => {
    if (groupingProject()) name.set("");
  });
  const taken = () => groupedProjects().some((group) => group.name === name().trim());
  const save = () => {
    const project = untracked(groupingProject);
    if (!project || !untracked(name).trim()) return;
    putInGroup(project, untracked(name));
    groupingProject.set(null);
  };
  return (
    <FormSheet
      testID="new-group-sheet"
      open={groupingProject() !== null}
      icon={<Icon name="folder" size={18} tone="fg" />}
      title="新建分组"
      confirm={taken() ? "移到这个分组" : "新建"}
      disabled={!name().trim()}
      onConfirm={save}
      onClose={() => groupingProject.set(null)}
    >
      <SheetCard>
        <SheetRow label="分组名称">
          <Input
            testID="new-group-input"
            autoFocus
            maxLength={NAME_MAX}
            value={name()}
            onChange={(e) => name.set(e.value)}
            onSubmit={save}
            class={SHEET_INPUT}
            style={{ width: 280 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
