import type { ArtifactNoteAnchor } from "../../../../packages/shared/src/protocol/artifact-note";
import { type I18nKey, t } from "../i18n";

const ROLES: Record<string, I18nKey> = {
  button: "annotate.role.button",
  a: "annotate.role.link",
  input: "annotate.role.field",
  textarea: "annotate.role.field",
  select: "annotate.role.choice",
  img: "annotate.role.picture",
  svg: "annotate.role.icon",
  label: "annotate.role.label",
  h1: "annotate.role.heading",
  h2: "annotate.role.heading",
  h3: "annotate.role.heading",
  h4: "annotate.role.heading",
  h5: "annotate.role.heading",
  h6: "annotate.role.heading",
  p: "annotate.role.text",
  span: "annotate.role.text",
  li: "annotate.role.item",
  ul: "annotate.role.list",
  ol: "annotate.role.list",
  table: "annotate.role.table",
  td: "annotate.role.cell",
  th: "annotate.role.cell",
};

export const roleWords = (): Record<string, string> => Object.fromEntries(Object.entries(ROLES).map(([tag, key]) => [tag, t(key)]));

export function notePhrase(anchor: ArtifactNoteAnchor): string {
  if (anchor.kind === "region") return t("annotate.place.region");
  if (anchor.kind !== "element") return t("annotate.place.point");
  const role = t(ROLES[anchor.label] ?? "annotate.role.block");
  const words = anchor.name || anchor.text.slice(0, 24);
  return words ? `${role} · ${words}` : role;
}
