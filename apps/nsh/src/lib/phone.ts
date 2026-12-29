import { keyboardFrame, safeArea, setFontScale } from "nsh";
import { isPhonePlatform } from "./platform/index";

export const isPhone = isPhonePlatform();

const PHONE_TEXT_SCALE = 1.15;
const BAR_PX = 52;
const DOCK_FOOT_PX = 12;

export const fieldWidth = (px: number): number | "100%" => (isPhone ? "100%" : px);

export const barTop = () => (isPhone ? safeArea().top : 0);
export const barHeight = () => barTop() + BAR_PX;
export const footRoom = () => (isPhone ? safeArea().bottom : 0);
export const dockFoot = () => (isPhone && keyboardFrame().height === 0 ? Math.max(DOCK_FOOT_PX, safeArea().bottom) : DOCK_FOOT_PX);

export function usePhoneTextSize(systemScale: number) {
  if (isPhone) setFontScale(systemScale * PHONE_TEXT_SCALE);
}
