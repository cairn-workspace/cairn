import "../../App";
import { openServerConnectionSheet } from "../../src/features/settings/ServerConnectionSheet";
import { bootstrapData } from "../../src/store/app-store";

const timer = setInterval(() => {
  if (!bootstrapData()) return;
  clearInterval(timer);
  openServerConnectionSheet("move", {
    targetMachine: {
      id: "m-mini",
      name: "Mac mini Studio",
      hostname: "macmini.tail-demo.ts.net",
    },
  });
}, 150);
