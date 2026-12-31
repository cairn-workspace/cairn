import { type CodeCardContent, codeCardOf } from "../../../../packages/shared/src/protocol/code-request";
import { type ConnectorCardContent, connectorCardOf } from "../../../../packages/shared/src/protocol/connector-request";
import { type ProjectCreateCardContent, projectCreateCardOf } from "../../../../packages/shared/src/protocol/project-create-request";
import { questionCardOf } from "./pending-question";
import { secretCardOf } from "./secret-card";

export {
  type CodeCardContent,
  codeCardOf,
  type ConnectorCardContent,
  connectorCardOf,
  type ProjectCreateCardContent,
  projectCreateCardOf,
};

export const isCardMessage = (content: unknown) =>
  Boolean(
    questionCardOf(content) ||
      secretCardOf(content) ||
      codeCardOf(content) ||
      connectorCardOf(content) ||
      projectCreateCardOf(content),
  );
