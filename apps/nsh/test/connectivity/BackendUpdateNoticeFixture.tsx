import "../../App";
import { hostRestartNoticeVisible, hostRestartPendingOnIdle } from "../../src/store/app-store";

setTimeout(() => {
  hostRestartPendingOnIdle.set(true);
  hostRestartNoticeVisible.set(true);
}, 600);
