import type { Mention } from "../lib/mentions";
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
export const skillOf = (id: string) => bootstrapData()?.skills?.find((skill) => skill.id === id);
export const appOf = (slug: string) => connectedApps().find((app) => app.slug === slug);
export const projectOf = (id: string) => activeProjects().find((project) => project.id === id);

export function MentionIcon(props: { mention: Mention; size: IconSize }) {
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
        <TaskSign todo={todoOf(props.mention.id)} />
      </If>
      <If when={is("app")}>
        <AppMark slug={props.mention.id} name={props.mention.label} size={props.size} />
      </If>
      <If when={GLYPHS[props.mention.kind]}>{(name) => <Icon name={name()} size={props.size} tone="fg" />}</If>
    </>
  );
}
