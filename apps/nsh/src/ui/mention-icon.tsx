import type { CairnTodo } from "../api/types";
import { isImageAttachmentExt } from "../../../../packages/shared/src/protocol/attachment-token";
import type { Mention } from "../lib/mentions";
import { isPageFile, isTextFile } from "../lib/message-attachments";
import type { QuestionAttachment } from "../lib/pending-question";
import type { ThreadReportItem } from "../lib/reported-tasks";
import { activeProjects, activeTodos, artifacts, bootstrapData, connectedApps } from "../store/app-store";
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
const ATTACHMENT_KEY_RE = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)\.([a-z0-9]{1,10})$/i;
const SIMPLE_ATTACHMENT_ID_RE = /^[A-Za-z0-9_-]+$/;
const extOfName = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot >= 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
};

export const attachmentOf = (id: string, attachments?: readonly QuestionAttachment[]) =>
  attachments?.find((att) => att.attachmentId === id || att.key === id);

export function resolveAttachmentMention(
  mention: Mention,
  attachments?: readonly QuestionAttachment[],
): QuestionAttachment | null {
  if (mention.kind !== "attachment") return null;
  const exact = attachmentOf(mention.id, attachments);
  if (exact) return exact;
  let id = "";
  let key = mention.id;
  let extFromId = "";
  const keyMatch = ATTACHMENT_KEY_RE.exec(mention.id);
  if (keyMatch) {
    id = keyMatch[2]!;
    extFromId = keyMatch[3]!.toLowerCase();
  } else if (SIMPLE_ATTACHMENT_ID_RE.test(mention.id)) {
    id = mention.id;
  } else {
    return null;
  }
  const artifact = artifacts().find((art) => art.attachmentId === id);
  if (artifact) {
    return {
      attachmentId: artifact.attachmentId,
      key,
      label: mention.label || artifact.fileName,
      ext: extOfName(artifact.fileName) || extFromId || extOfName(mention.label),
      ...(artifact.seq > 0 ? { seq: artifact.seq } : {}),
    };
  }
  return {
    attachmentId: id,
    key,
    label: mention.label,
    ext: extFromId || extOfName(mention.label),
  };
}

function attachmentIconName(mention: Mention, attachments?: readonly QuestionAttachment[]): string {
  const att = resolveAttachmentMention(mention, attachments);
  const ext = (att?.ext || extOfName(mention.label)).toLowerCase();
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
