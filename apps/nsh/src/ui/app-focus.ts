import { lifecycle } from "nsh";
import { isAvailable } from "nsh/desktop";

export const inFront = () => !isAvailable || lifecycle() === "active";

export const dimmedBehind = () => (inFront() ? "" : "opacity-40");
