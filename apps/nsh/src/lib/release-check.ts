import { Storage } from "nsh";
import { STORAGE_KEYS } from "./storage-keys";

/** The release checks close the window to end the app through its own quit path; people quit from
 * the tray. The checks write this key into their own profile (`scripts/release/verify-*.mjs`). */
export async function releaseCheckQuitsOnClose(): Promise<boolean> {
  return (await Storage.getItem(STORAGE_KEYS.RELEASE_CHECK_QUIT_ON_CLOSE).catch(() => null)) === "1";
}
