import { fieldWidth } from "../lib/phone";
import { effect, signal, untracked } from "nsh";
import { Input } from "nsh/base";
import { t } from "../i18n";
import { SHEET_INPUT } from "../ui/fields";
import { Icon } from "../ui/icons";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";
import { renameTask, renamingTask } from "../ui/task-menu";

const TITLE_MAX_CHARS = 200;

export function RenameTaskSheet() {
  const title = signal("");
  const busy = signal(false);
  effect(() => {
    const task = renamingTask();
    if (task) title.set(task.title);
  });
  const save = async () => {
    const task = untracked(renamingTask);
    const next = untracked(title).trim();
    if (!task || !next || untracked(busy)) return;
    if (next === task.title) {
      renamingTask.set(null);
      return;
    }
    busy.set(true);
    try {
      if (await renameTask(task.id, next)) renamingTask.set(null);
    } finally {
      busy.set(false);
    }
  };
  return (
    <FormSheet
      testID="rename-task-sheet"
      open={renamingTask() !== null}
      icon={<Icon name="compose" size={18} tone="fg" />}
      title={t("renameTask.title")}
      confirm={t("renameTask.save")}
      busy={busy()}
      disabled={!title().trim()}
      onConfirm={() => void save()}
      onClose={() => renamingTask.set(null)}
    >
      <SheetCard>
        <SheetRow label={t("renameTask.nameLabel")}>
          <Input
            testID="rename-task-input"
            autoFocus
            selectTextOnFocus
            maxLength={TITLE_MAX_CHARS}
            value={title()}
            onChange={(e) => title.set(e.value)}
            onSubmit={() => void save()}
            class={SHEET_INPUT}
            style={{ width: fieldWidth(280) }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
