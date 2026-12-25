import { type CodeCardContent, codeCardOf } from "../../../../packages/shared/src/protocol/code-request";
import { questionCardOf } from "./pending-question";
import { secretCardOf } from "./secret-card";

export { type CodeCardContent, codeCardOf };

export const isCardMessage = (content: unknown) => Boolean(questionCardOf(content) || secretCardOf(content) || codeCardOf(content));
