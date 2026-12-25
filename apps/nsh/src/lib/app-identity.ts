import { appInfo } from "nsh";
import { homedir } from "os";

const RELEASED_ID = "dev.cairn.nsh";

function appId(): string {
  try {
    return appInfo().id || RELEASED_ID;
  } catch {
    return RELEASED_ID;
  }
}

export const isDevApp = (): boolean => appId() === `${RELEASED_ID}.dev`;

export const appCacheFolder = (): string => `${homedir()}/Library/Caches/${appId()}`;
