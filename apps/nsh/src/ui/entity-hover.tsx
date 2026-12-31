import { effect, type JSX, Text, View } from "nsh";
import type { CairnTodo } from "../api/types";
import { t } from "../i18n";
import { executionAccountParts } from "../lib/accounts";
import { effortDisplayLabel, formatRelativeAge, machineSpecs, projectSubtitle } from "../lib/format";
import { aboutApp, CATEGORY_LABELS } from "../lib/mcp-directory";
import type { Mention } from "../lib/mentions";
import { fileTypeName } from "../lib/message-attachments";
import { isFavoriteModel } from "../lib/model-settings";
import type { QuestionAttachment } from "../lib/pending-question";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { skillGroupOf } from "../lib/settings-presenters";
import { taskStanding, withLatinSpaces } from "../lib/task-standing";
import { reportFallbackLine } from "../lib/trace-text";
import {
  activeTodos,
  appTrouble,
  bootstrapData,
  catalogLabel,
  ensureTodoDetail,
  modelCatalog,
  modelMetaOf,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  settingsCache,
  tasksUnderWay,
  traceLocale,
} from "../store/app-store";
import type { FloatingPlacement } from "./floating-primitives";
import { AppMark, CairnMark, Icon, ModelMark, ProjectMark, SourceMark } from "./icons";
import { appOf, machineOf, MentionIcon, modelMentionId, projectOf, resolveAttachmentMention, resolveTodo, skillOf } from "./mention-icon";
import { NativeTooltip } from "./native-tooltip";
import { Tag } from "./primitives";
import { reportSign, StateSign, TaskSign } from "./state-sign";
import { TABULAR_STYLE } from "./typography-tokens";

export type Entity = Omit<Mention, "kind"> & { kind: Mention["kind"] | "coordinator" };

interface TagSpec {
  label: string;
  icon?: JSX.Element;
  testID?: string;
}

interface Fact {
  mark?: JSX.Element;
  text?: string | null;
  singleLine?: boolean;
  tabular?: boolean;
  testID?: string;
}

interface SplitRow {
  testID?: string;
  left: Fact[];
  right?: Fact | null;
  rightTag?: TagSpec | null;
}

interface Card {
  state?: Fact;
  tag?: string | TagSpec | null;
  rows: Fact[][];
  footerRows?: SplitRow[];
}

const CARD_DELAY_MS = 600;
const glyph = (name: string) => <Icon name={name} size={15} tone="muted" />;
const gone = (text: string): Card => ({ rows: [[{ mark: glyph("info"), text }]] });

function catalogEntry(id: string) {
  for (const group of modelCatalog()) {
    if (group.key === "favorites") continue;
    const model = group.models.find((candidate) => modelMentionId(candidate) === id);
    if (model) return { group, model };
  }
  return null;
}

function choosesNow(id: string): boolean {
  const choice = selectedModelChoice();
  return choice !== null && modelMentionId(choice) === id;
}

function modelCard(id: string): Card {
  const entry = catalogEntry(id);
  if (!entry) return gone(t("hover.unusable"));
  const { group, model } = entry;
  const usable = group.runnable !== false && model.runnable !== false;
  return {
    tag: usable ? model.thinkingDefault && t("hover.model.default", { level: effortDisplayLabel(model.thinkingDefault) }) : t("hover.unusable"),
    rows: [
      [
        { mark: <SourceMark provider={group.key} size={14} />, text: group.label },
        { mark: glyph("zap"), text: model.supportsFastMode ? t("hover.model.fast") : null },
      ],
      [{ mark: glyph("brain"), text: model.thinkingLevels?.map(effortDisplayLabel).join(" / ") }],
      [
        { mark: <CairnMark size={14} tone="muted" />, text: choosesNow(id) ? t("hover.model.inUse") : null },
        { mark: glyph("star"), text: isFavoriteModel(bootstrapData()?.topModels?.models, model.provider, model.modelId) ? t("hover.model.favorite") : null },
      ],
    ],
  };
}

function underWay(todos: readonly CairnTodo[]): Fact {
  const { working, waiting, failed, upNext } = tasksUnderWay(todos);
  const parts = [
    working > 0 && t("hover.tasks.working", { count: working }),
    waiting > 0 && t("hover.tasks.waiting", { count: waiting }),
    failed > 0 && t("hover.tasks.failed", { count: failed }),
    upNext > 0 && t("hover.tasks.upNext", { count: upNext }),
  ].filter(Boolean);
  return { mark: glyph("list-checks"), text: parts.join(" · ") };
}

function coordinatorCard(): Card {
  const choice = selectedModelChoice();
  const source = choice && modelMetaOf(choice) ? catalogEntry(modelMentionId(choice))?.group : undefined;
  const level = selectedThinkingLevel() ?? modelMetaOf(choice)?.thinkingDefault;
  const now = underWay(activeTodos());
  return {
    tag: choice && selectedModelLabel(),
    rows: [
      [{ text: t("hover.coordinator.about") }],
      [{ ...now, text: now.text || t("hover.coordinator.idle") }],
      [
        { mark: source && <SourceMark provider={source.key} size={14} />, text: source?.label },
        { mark: glyph("brain"), text: level && effortDisplayLabel(level) },
      ],
    ],
  };
}

function taskCard(id: string, report?: ThreadReportItem, todos?: readonly CairnTodo[]): Card {
  const todo = resolveTodo(id, todos);
  if (!todo) {
    if (!report) return gone(t("hover.archived"));
    const sign = reportSign(report.phase);
    const snapshot = report.line?.trim();
    return {
      state: { mark: <StateSign state={sign.state} tone={sign.tone} />, text: reportFallbackLine(report.phase, traceLocale()), singleLine: true },
      tag: t("hover.archived"),
      rows: snapshot ? [[{ mark: glyph("message"), text: withLatinSpaces(snapshot) }]] : [],
    };
  }
  const { provider, modelId, machineId } = todo.execution ?? {};
  const project = projectOf(todo.projectId ?? "");
  const machine = machineId ? machineOf(machineId) : undefined;
  const snapshot = report?.line?.trim();
  const modelLabel = modelId ? catalogLabel(provider ?? "", modelId) : null;
  const modelTag: TagSpec | null =
    modelId && modelLabel
      ? {
          label: modelLabel,
          icon: <ModelMark provider={provider} modelId={modelId} size={12} />,
          testID: "hover-todo-model-tag",
        }
      : null;

  const contextLeft: Fact[] = [];
  if (project?.name) {
    contextLeft.push({
      testID: "hover-todo-project",
      mark: <ProjectMark project={project} size={15} />,
      text: project.name,
      singleLine: true,
    });
  }
  if (machine?.name) {
    contextLeft.push({
      testID: "hover-todo-machine",
      mark: machineId ? <MentionIcon mention={{ kind: "machine", id: machineId, label: "" }} size={15} /> : undefined,
      text: machine.name,
      singleLine: true,
    });
  }
  const relativeAge = formatRelativeAge(todo.lastRunAt);
  const ageFact: Fact | null = relativeAge
    ? { testID: "hover-todo-age", text: relativeAge, singleLine: true, tabular: true }
    : null;

  const footerRows: SplitRow[] = [];
  if (contextLeft.length > 0) {
    footerRows.push({
      testID: "hover-todo-context-row",
      left: contextLeft,
      right: ageFact,
    });
  } else if (ageFact) {
    footerRows.push({
      testID: "hover-todo-context-row",
      left: [ageFact],
    });
  }

  const account = executionAccountParts(todo.execution);
  if (account) {
    if (account.label) {
      footerRows.push({
        testID: "hover-todo-account-row",
        left: [{ testID: "hover-todo-account", mark: glyph("user"), text: account.label, singleLine: true }],
        rightTag: account.plan ? { label: account.plan, testID: "hover-todo-plan-tag" } : null,
      });
    } else if (account.plan) {
      footerRows.push({
        testID: "hover-todo-account-row",
        left: [{ testID: "hover-todo-account", mark: glyph("user"), text: null }],
        rightTag: { label: account.plan, testID: "hover-todo-plan-tag" },
      });
    }
  }

  const conflictReason = todo.mergeConflict?.state === "stuck" ? todo.mergeConflict.reason.trim() : "";
  const shipDetail = todo.ship?.reason?.trim() || todo.ship?.detail?.trim() || "";
  const detailLine = snapshot || conflictReason || shipDetail || null;
  return {
    state: { testID: "hover-todo-status", mark: <TaskSign todo={todo} />, text: taskStanding(todo), singleLine: true },
    tag: modelTag,
    rows: detailLine ? [[{ mark: glyph("message"), text: withLatinSpaces(detailLine) }]] : [],
    footerRows,
  };
}

function machineCard(id: string): Card {
  const machine = machineOf(id);
  if (!machine) return gone(t("hover.removed"));
  const { system, state, chip, memory, disk } = machineSpecs(machine);
  return {
    tag: state,
    rows: [
      [{ mark: glyph("cpu"), text: [system, chip].filter(Boolean).join(" · ") }],
      [
        { mark: glyph("memory-stick"), text: memory && t("hover.machine.memory", { size: memory }) },
        { mark: glyph("hard-drive"), text: disk && t("hover.machine.disk", { left: disk }) },
      ],
    ],
  };
}

function projectCard(id: string): Card {
  const project = projectOf(id);
  if (!project) return gone(t("hover.archived"));
  const github = project.githubRepo || project.repoKind === "github";
  const tasks = activeTodos().filter((todo) => todo.projectId === id);
  return {
    tag: tasks.length > 0 ? t("hover.project.tasks", { count: tasks.length }) : t("hover.project.noTasks"),
    rows: [
      [{ text: project.description?.trim() }],
      [
        { mark: github ? <AppMark slug="github" size={14} /> : glyph("folder"), text: projectSubtitle(project) || t("hover.project.noRepo") },
        { mark: glyph("git-branch"), text: projectSubtitle(project) && project.baseBranch },
      ],
      [underWay(tasks)],
    ],
  };
}

function cardOf(entity: Entity, report?: ThreadReportItem, todos?: readonly CairnTodo[], attachments?: readonly QuestionAttachment[]): Card {
  switch (entity.kind) {
    case "coordinator":
      return coordinatorCard();
    case "model":
      return modelCard(entity.id);
    case "todo":
      return taskCard(entity.id, report, todos);
    case "machine":
      return machineCard(entity.id);
    case "project":
      return projectCard(entity.id);
    case "app": {
      const app = appOf(entity.id);
      const about = aboutApp(entity.id, entity.label);
      return {
        tag: app ? (appTrouble(app) ?? t("hover.app.connected")) : settingsCache().apps?.data ? t("hover.app.missing") : "",
        rows: [
          [{ text: about?.description ?? t("hover.app.own") }],
          [{ mark: glyph("grid"), text: about?.categories.filter((kind) => kind !== "other").map((kind) => CATEGORY_LABELS[kind]).join("、") }],
        ],
      };
    }
    case "skill": {
      const skill = skillOf(entity.id);
      if (!skill) return gone(t("hover.removed"));
      const machines = skill.machineIds?.length;
      return {
        tag: skill.enabled === false ? t("hover.skill.off") : "",
        rows: [
          [{ text: skill.description?.replace(/\s+/g, " ").trim() }],
          [
            { mark: glyph("layers"), text: skillGroupOf(skill).title },
            { mark: glyph("monitor"), text: skill.computerName ? null : machines ? t("hover.skill.machines", { count: machines }) : t("hover.skill.everywhere") },
          ],
        ],
      };
    }
    case "agent":
      return { rows: [] };
    case "attachment": {
      const att = resolveAttachmentMention(entity as Mention, attachments);
      if (!att) return gone(t("hover.unusable"));
      const kindLabel = fileTypeName(att.ext);
      const tag = att.seq && att.seq > 0 ? `${kindLabel} · v${att.seq}` : kindLabel;
      return {
        tag,
        rows: [[{ mark: glyph("paperclip"), text: att.label }]],
      };
    }
  }
}

function FactItem(props: { fact: Fact; leads: boolean }) {
  return (
    <View
      testID={props.fact.testID}
      class={`min-w-0 shrink flex-row ${props.fact.singleLine ? "items-center" : "items-start"} ${props.leads ? "gap-2" : "gap-1.5"}`}
    >
      <If when={props.fact.mark}>
        <View class={`h-[17px] shrink-0 items-center justify-center ${props.leads ? "w-[18px]" : "w-[15px]"}`}>{props.fact.mark}</View>
      </If>
      <If when={props.fact.text}>
        <Text
          class="min-w-0 shrink text-[12px] leading-[17px] text-muted-foreground"
          style={{
            numberOfLines: props.fact.singleLine ? 1 : 3,
            ...(props.fact.tabular ? TABULAR_STYLE : {}),
          }}
        >
          {props.fact.text}
        </Text>
      </If>
    </View>
  );
}

function CardTag(props: { tag?: string | TagSpec | null }) {
  const spec = (): TagSpec | null => {
    if (!props.tag) return null;
    return typeof props.tag === "string" ? { label: props.tag } : props.tag;
  };
  return (
    <If when={spec()}>
      {(item) => (
        <View class="h-[20px] min-w-0 max-w-[152px] shrink justify-center">
          <Tag label={item().label} icon={item().icon} testID={item().testID} />
        </View>
      )}
    </If>
  );
}

function HoverCard(props: { entity: Entity; report?: ThreadReportItem; todos?: readonly CairnTodo[]; attachments?: readonly QuestionAttachment[] }) {
  const card = () => cardOf(props.entity, props.report, props.todos, props.attachments);
  effect(() => {
    if (props.entity.kind === "todo") void ensureTodoDetail(props.entity.id);
  });
  const rows = () => card().rows.map((row) => row.filter((fact) => fact.text)).filter((row) => row.length > 0);
  const footerRows = () =>
    (card().footerRows ?? [])
      .map((row) => ({
        ...row,
        left: row.left.filter((fact) => Boolean(fact.text || fact.mark)),
      }))
      .filter((row) => row.left.length > 0 || Boolean(row.right?.text) || Boolean(row.rightTag));
  return (
    <View class="w-[280px] gap-1.5 py-1.5">
      <If when={card().state}>
        {(state) => (
          <View class="flex-row items-center justify-between gap-2">
            <View class="shrink-0">
              <FactItem fact={state()} leads />
            </View>
            <CardTag tag={card().tag} />
          </View>
        )}
      </If>
      <View class="flex-row items-start gap-2">
        <If when={!card().state}>
          <View class="h-[20px] w-[18px] shrink-0 items-center justify-center">
            <CardMark entity={props.entity} report={props.report} todos={props.todos} attachments={props.attachments} />
          </View>
        </If>
        <Text class="min-w-0 flex-1 text-[14px] leading-[20px] font-semibold text-popover-foreground" style={{ numberOfLines: 2 }}>
          {withLatinSpaces(props.entity.label)}
        </Text>
        <If when={!card().state}>
          <CardTag tag={card().tag} />
        </If>
      </View>
      <Each of={rows()} key="index">
        {(row) => (
          <View class="flex-row flex-wrap gap-x-3 gap-y-1">
            <Each of={row()} key="index">
              {(fact, index) => <FactItem fact={fact()} leads={index() === 0} />}
            </Each>
          </View>
        )}
      </Each>
      <If when={footerRows().length > 0}>
        <View class="mt-0.5 gap-1.5 border-t-[0.5px] border-hairline pt-2">
          <Each of={footerRows()} key="index">
            {(row) => (
              <If
                when={row().left.length > 0 && row().left.every((fact) => !fact.text)}
                else={
                  <View testID={row().testID} class="flex-row items-center justify-between gap-2">
                    <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                      <Each of={row().left} key="index">
                        {(fact) => <FactItem fact={fact()} leads={false} />}
                      </Each>
                    </View>
                    <If when={row().right?.text}>
                      <View class="shrink-0">
                        <FactItem fact={row().right!} leads={false} />
                      </View>
                    </If>
                    <CardTag tag={row().rightTag} />
                  </View>
                }
              >
                <View testID={row().testID} class="flex-row items-center gap-2">
                  <Each of={row().left} key="index">
                    {(fact) => <FactItem fact={fact()} leads={false} />}
                  </Each>
                  <CardTag tag={row().rightTag} />
                </View>
              </If>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

function CardMark(props: { entity: Entity; report?: ThreadReportItem; todos?: readonly CairnTodo[]; attachments?: readonly QuestionAttachment[] }) {
  return (
    <If when={props.entity.kind === "coordinator"} else={<MentionIcon mention={props.entity as Mention} size={18} report={props.report} todos={props.todos} attachments={props.attachments} />}>
      <CairnMark size={18} tone="fg" />
    </If>
  );
}

export function EntityHover(props: { entity: Entity; report?: ThreadReportItem; todos?: readonly CairnTodo[]; attachments?: readonly QuestionAttachment[]; placement?: FloatingPlacement; disabled?: boolean; class?: string; children: JSX.Element }) {
  return (
    <NativeTooltip
      testID={`hover-${props.entity.kind}`}
      placement={props.placement}
      delay={CARD_DELAY_MS}
      disabled={props.disabled}
      class={props.class}
      content={<HoverCard entity={props.entity} report={props.report} todos={props.todos} attachments={props.attachments} />}
    >
      {props.children}
    </NativeTooltip>
  );
}
