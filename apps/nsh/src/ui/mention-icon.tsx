import type { CairnTodo } from "../api/types";
import { isImageAttachmentExt } from "../../../../packages/shared/src/attachment-token";
import type { Mention } from "../lib/mentions";
import { isPageFile, isTextFile } from "../lib/message-attachments";
import type { QuestionAttachment } from "../lib/pending-question";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { activeProjects, activeTodos, bootstrapData, connectedApps } from "../store/app-store";
import { AppMark, Icon, type IconSize, MachineMark, ModelMark, ProjectMark } from "./icons";
import { TaskSign } from "./state-sign";

const GLYPHS: Partial<Record<Mention["kind"], string>> = { skill: "layers", agent: "sparkles" };

export const modelMentionId = (model: { provider: string; modelId: string }) => `${model.provider}/${model.modelId}`;

function modelOf(id: string) {
  const at = id.indexOf("/");
  return { provider: id.slice(0, at), modelId: id.slice(at + 1) };
}

export const machineOf = (id: string) => bootstrapData()?.machines.find((machine) => machine.id === id);
export const todoOf = (id: string) => activeTodos().find((todo) => todo.id === id);
export const resolveTodo = (id: string, todos?: readonly CairnTodo[]) =>
  todos?.find((todo) => todo.id === id) ?? todoOf(id) ?? activeTodos().find((todo) => todo.id === id);
export const skillOf = (id: string) => bootstrapData()?.skills?.find((skill) => skill.id === id);
export const appOf = (slug: string) => connectedApps().find((app) => app.slug === slug);
export const projectOf = (id: string) => activeProjects().find((project) => project.id === id);
export const attachmentOf = (id: string, attachments?: readonly QuestionAttachment[]) =>
  attachments?.find((att) => att.attachmentId === id);

function attachmentIconName(mention: Mention, attachments?: readonly QuestionAttachment[]): string {
  const att = attachmentOf(mention.id, attachments);
  const ext = (att?.ext ?? mention.label.split(".").pop() ?? "").toLowerCase();
  if (isPageFile(ext)) return "globe";
  if (isImageAttachmentExt(ext)) return "image";
  if (isTextFile(ext) || ext === "pdf") return "file-text";
  return "paperclip";
}

export function MentionIcon(props: {
  mention: Mention;
  size: IconSize;
  report?: ThreadReportItem;
  todos?: readonly CairnTodo[];
  attachments?: readonly QuestionAttachment[];
}) {
  const is = (kind: Mention["kind"]) => props.mention.kind === kind;
  return (
    <>
      <If when={is("model")}>
        <ModelMark {...modelOf(props.mention.id)} size={props.size} />
      </If>
      <If when={is("machine")}>
        <MachineMark machine={machineOf(props.mention.id)} size={props.size} />
      </If>
      <If when={is("project")}>
        <ProjectMark project={projectOf(props.mention.id) ?? { name: props.mention.label }} size={props.size} />
      </If>
      <If when={is("todo")}>
        <TaskSign todo={resolveTodo(props.mention.id, props.todos)} phase={props.report?.phase} />
      </If>
      <If when={is("app")}>
        <AppMark slug={props.mention.id} name={props.mention.label} size={props.size} />
      </If>
      <If when={is("attachment")}>
        <Icon name={attachmentIconName(props.mention, props.attachments)} size={props.size} tone="fg" />
      </If>
      <If when={GLYPHS[props.mention.kind]}>{(name) => <Icon name={name()} size={props.size} tone="fg" />}</If>
    </>
  );
}
