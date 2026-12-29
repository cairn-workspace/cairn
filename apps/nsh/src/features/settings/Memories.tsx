import { effect, linkedSignal, signal, Text, untracked, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import type { CairnMemory } from "../../api/types";
import { t } from "../../i18n";
import { formatRelativeAge } from "../../lib/format";
import { memoryPreview } from "../../lib/memory-preview";
import { sortByTimestampDesc } from "../../lib/recency-order";
import { bootstrapData, loadMemories, memories, memoriesError, memoriesLoading, removeMemoryResult, saveMemoryEdit } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { useFallibleAction } from "../../ui/fallible-action";
import { SHEET_TEXTAREA } from "../../ui/fields";
import { SkeletonRows } from "../../ui/loading";
import { OptionDetail, OptionHeading } from "../../ui/option-row";
import { SettingsGroup } from "../../ui/primitives";
import { EmptyState, SearchField } from "../../ui/search-field";
import { FormSheet, SheetButton } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";

const nameOf = (memory: CairnMemory) => memory.title ?? memory.name ?? memory.path ?? memory.id;
const textOf = (memory: CairnMemory) => memory.content ?? memory.body ?? "";

function MemorySheet(props: { memory: CairnMemory | null; onClose: () => void }) {
  const editing = () => props.memory;
  const draft = linkedSignal(() => (editing() ? textOf(editing()!) : ""));
  const action = useFallibleAction({ resetOn: editing });
  const close = () => {
    action.clearError();
    props.onClose();
  };
  const run = async (work: (memory: CairnMemory) => Promise<{ ok: true } | { ok: false; error: string }>) => {
    const memory = editing();
    if (!memory) return;
    const ok = await action.run(() => work(memory));
    if (ok) close();
  };
  const askToRemove = async () => {
    const memory = editing();
    if (!memory) return;
    const answer = await AlertDialog.show({
      title: t("memories.deleteTitle", { name: nameOf(memory) }),
      description: t("memories.deleteDesc"),
      actions: [
        { id: "cancel", label: t("memories.cancel"), role: "cancel" },
        { id: "delete", label: t("memories.delete"), role: "destructive" },
      ],
    });
    if (answer.action === "delete") await run((held) => removeMemoryResult(held.id));
  };
  return (
    <FormSheet
      testID="memory-sheet"
      open={editing() !== null}
      width={600}
      title={editing() ? nameOf(editing()!) : ""}
      named
      headerAccessory={
        <Text class="text-[12px] text-muted-foreground">{editing() ? t("memories.updatedAt", { age: formatRelativeAge(editing()!.updatedAt) }) : ""}</Text>
      }
      confirm={t("memories.save")}
      busy={action.pending()}
      disabled={!draft().trim() || (editing() !== null && draft() === textOf(editing()!))}
      error={action.error()}
      onDismissError={action.clearError}
      onConfirm={() => void run((memory) => saveMemoryEdit(memory.id, draft(), memory.title ?? undefined))}
      onClose={close}
      footer={<SheetButton testID="memory-delete" label={t("memories.deleteEllipsis")} disabled={action.pending()} onPress={() => void askToRemove()} />}
    >
      <Input
        testID="memory-editor"
        accessibilityLabel={t("memories.contentLabel")}
        autoFocus
        multiline
        value={draft()}
        onChange={(e) => {
          action.clearError();
          draft.set(e.value);
        }}
        style={{ borderCurve: "continuous" }}
        class={`min-h-[200px] max-h-[420px] ${SHEET_TEXTAREA}`}
      />
    </FormSheet>
  );
}

function MemoryRow(props: { memory: CairnMemory; onOpen: () => void }) {
  const preview = () => memoryPreview(textOf(props.memory), nameOf(props.memory));
  return (
    <Button
      testID={`memory-row-${props.memory.id}`}
      onPress={props.onOpen}
      style={{ borderCurve: "continuous" }}
      class={`gap-0.5 rounded-[10px] px-2 py-2 ${FILL.idle}`}
    >
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
          {nameOf(props.memory)}
        </Text>
        <OptionDetail text={formatRelativeAge(props.memory.updatedAt)} />
      </View>
      <If when={preview()}>
        <Text class="text-[12px] text-muted-foreground leading-[17px]" style={{ numberOfLines: 1 }}>
          {preview()}
        </Text>
      </If>
    </Button>
  );
}

const FIRST_MEMORIES = 3;

export function ProjectMemories(props: { projectId: string }) {
  const editing = signal<CairnMemory | null>(null);
  const all = signal(false);
  const mine = () =>
    sortByTimestampDesc(
      memories().filter((m) => m.projectId === props.projectId),
      (m) => m.updatedAt,
      (m) => m.id,
    );
  const shown = () => (all() ? mine() : mine().slice(0, FIRST_MEMORIES));
  effect(() => {
    if (props.projectId) untracked(() => void loadMemories());
  });
  return (
    <SettingsGroup title={t("memories.projectTitle")} note={mine().length > 0 ? t("memories.countSuffix", { count: mine().length }) : undefined}>
      <View testID="project-memories" class="-mx-2 py-1.5">
        <If when={mine().length === 0}>
          <Text class="px-2 py-1.5 text-[13px] text-muted-foreground">
            {memoriesError() ? t("memories.loadError") : memoriesLoading() ? t("memories.loading") : t("memories.emptyProjectHint")}
          </Text>
        </If>
        <Each of={shown()} key={(m) => m.id}>
          {(m) => <MemoryRow memory={m()} onOpen={() => editing.set(m())} />}
        </Each>
        <If when={mine().length > FIRST_MEMORIES}>
          <Button
            testID="project-memories-all"
            onPress={() => all.update((on) => !on)}
            style={{ borderCurve: "continuous" }}
            class={`rounded-[10px] px-2 py-2 ${FILL.idle}`}
          >
            <Text class="text-[13px] text-muted-foreground">{all() ? t("memories.collapse") : t("memories.showAll", { count: mine().length })}</Text>
          </Button>
        </If>
      </View>
      <MemorySheet memory={editing()} onClose={() => editing.set(null)} />
    </SettingsGroup>
  );
}

export function MemoryPanel() {
  const editing = signal<CairnMemory | null>(null);
  const query = signal("");
  const scope = (id?: string | null) => (id ? (bootstrapData()?.projects.find((p) => p.id === id)?.name ?? t("memories.scopeProjectFallback")) : t("memories.scopeGlobal"));
  const matches = () => {
    const wanted = query().trim().toLowerCase();
    return sortByTimestampDesc(
      memories().filter(
        (m) => [scope(m.projectId), m.title, m.name, m.path, m.content, m.body].join(" ").toLowerCase().includes(wanted),
      ),
      (m) => m.updatedAt,
      (m) => m.id,
    );
  };
  const groups = () => {
    const byScope = new Map<string, CairnMemory[]>();
    for (const m of matches()) byScope.set(scope(m.projectId), [...(byScope.get(scope(m.projectId)) ?? []), m]);
    return [...byScope].map(([name, items]) => ({ name, items })).sort((a, b) => Number(b.name === t("memories.scopeGlobal")) - Number(a.name === t("memories.scopeGlobal")));
  };
  const loadingFirst = () => memoriesLoading() && memories().length === 0;

  return (
    <View class="flex-1">
      <View class="px-3 pb-2 pt-1">
        <SearchField testID="memory-search" value={query()} onChange={(v) => query.set(v)} placeholder={t("memories.searchPlaceholder")} />
      </View>
      <AppScroll fadeEdges class="flex-1" contentClass="px-3 pb-6 min-h-full">
        <If when={loadingFirst()}>
          <SkeletonRows label={t("memories.loadingList")} icon={false} count={5} />
        </If>
        <If when={memoriesError()}>
          <EmptyState title={t("memories.loadError")} detail={memoriesError() ?? undefined} action={{ label: t("memories.retry"), onPress: () => void loadMemories() }} />
        </If>
        <If when={!memoriesLoading() && !memoriesError() && memories().length === 0}>
          <EmptyState title={t("memories.emptyTitle")} detail={t("memories.emptyDetail")} />
        </If>
        <If when={memories().length > 0 && matches().length === 0}>
          <EmptyState title={t("memories.emptyMatch")} />
        </If>
        <Each of={groups()} key={(g) => g.name}>
          {(group) => (
            <View>
              <OptionHeading label={group().name} />
              <Each of={group().items} key={(m) => m.id}>
                {(m) => <MemoryRow memory={m()} onOpen={() => editing.set(m())} />}
              </Each>
            </View>
          )}
        </Each>
      </AppScroll>
      <MemorySheet memory={editing()} onClose={() => editing.set(null)} />
    </View>
  );
}
