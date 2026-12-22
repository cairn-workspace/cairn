import { lifecycle } from "nsh";

export const dimmedBehind = () => (lifecycle() === "active" ? "" : "opacity-40");
