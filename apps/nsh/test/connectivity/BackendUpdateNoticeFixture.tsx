import "../../App";
import { hostRestartPendingOnIdle } from "../../src/store/app-store";

setTimeout(() => {
  hostRestartPendingOnIdle.set(true);
}, 600);
