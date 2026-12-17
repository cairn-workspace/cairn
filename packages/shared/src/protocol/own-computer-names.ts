import { OWN_BROWSER_TOOL } from './own-browser.js';

export const OWN_COMPUTER_TOOL_NAMES = [
  'user_computer_shell',
  'user_computer_observe',
  'user_computer_act',
  OWN_BROWSER_TOOL,
] as const;
export type OwnComputerTool = (typeof OWN_COMPUTER_TOOL_NAMES)[number];

export function isOwnComputerTool(tool: string): tool is OwnComputerTool {
  return (OWN_COMPUTER_TOOL_NAMES as readonly string[]).includes(tool);
}
