import { OWN_BROWSER_TOOL } from './own-browser.js';
import { TOOL_NAMES } from './tool-names.js';

export const OWN_COMPUTER_TOOL_NAMES = [
  TOOL_NAMES.userComputerShell,
  TOOL_NAMES.userComputerObserve,
  TOOL_NAMES.userComputerAct,
  OWN_BROWSER_TOOL,
] as const;
export type OwnComputerTool = (typeof OWN_COMPUTER_TOOL_NAMES)[number];

export function isOwnComputerTool(tool: string): tool is OwnComputerTool {
  return (OWN_COMPUTER_TOOL_NAMES as readonly string[]).includes(tool);
}
