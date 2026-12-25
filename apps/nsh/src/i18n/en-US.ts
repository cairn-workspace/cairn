import { enUSAccounts } from "./en-US/accounts";
import { enUSApps } from "./en-US/apps";
import { enUSConversation } from "./en-US/conversation";
import { enUSCore } from "./en-US/core";
import { enUSMachines } from "./en-US/machines";
import { enUSMobile } from "./en-US/mobile";
import { enUSProjects } from "./en-US/projects";
import type { I18nKey } from "./zh-CN";

export const enUS: Record<I18nKey, string> = {
  ...enUSCore,
  ...enUSMobile,
  ...enUSMachines,
  ...enUSAccounts,
  ...enUSApps,
  ...enUSProjects,
  ...enUSConversation,
};
