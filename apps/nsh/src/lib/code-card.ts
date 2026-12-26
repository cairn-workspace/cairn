import { type CodeCardContent, codeCardOf } from "../../../../packages/shared/src/protocol/code-request";
import { type CreateProjectCardContent, createProjectCardOf } from "../../../../packages/shared/src/protocol/project-create-request";
import { questionCardOf } from "./pending-question";
import { secretCardOf } from "./secret-card";

export { type CodeCardContent, codeCardOf, type CreateProjectCardContent, createProjectCardOf };

export const isCardMessage = (content: unknown) =>
  Boolean(questionCardOf(content) || secretCardOf(content) || codeCardOf(content) || createProjectCardOf(content));
