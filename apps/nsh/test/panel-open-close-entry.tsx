import "../App";
import { allTodos, toggleRightPanel } from "../src/store/app-store";
import { openTask } from "../src/ui/task-menu";

/** Opens and closes the panel from inside, so that a test can look at it on the way. */
const timer = setInterval(() => {
  const task = allTodos()[0];
  if (!task) return;
  clearInterval(timer);
  setTimeout(() => openTask(task), 1000);
  setTimeout(toggleRightPanel, 2500);
}, 50);
